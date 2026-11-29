// The grant names the plan a person approved, independent of the new slice and obligation IDs.
// Every actual check, command, scope, pin, budget and prerequisite stays in the digest.
import { matchAny } from '../core/glob.mjs';
import { digest } from '../core/canonical.mjs';
import { git } from './git.mjs';

export function transformGrant(ctx, slice) {
  const { id, proof_obligations, status, ...plan } = slice.body;
  const obligations = proof_obligations.map((key) => {
    const row = ctx.store.get('SELECT body FROM proof_obligations WHERE id=? AND slice_id=?', key, id);
    if (!row) return null;
    const { id: obligationId, slice_id, status, evidence_id, ...definition } = JSON.parse(row.body);
    return definition;
  });
  // Convention reports refer to the local obligation IDs in their generated display text.
  const positions = new Map(proof_obligations.map((key, index) => [key, index]));
  plan.conventions = (plan.conventions ?? []).map((rule) => ({ ...rule,
    verification: rule.verification?.replace(/\bPO-\d+\b/g, (key) => positions.has(key) ? 'obligation[' + positions.get(key) + ']' : key) ?? null }));
  return digest({ purpose: 'unknot-descendant-transform-v1', plan, obligations });
}

export function descendant(root, older, newer) {
  return /^[a-f0-9]{40,64}$/.test(older) && /^[a-f0-9]{40,64}$/.test(newer) && older !== newer &&
    git(root, ['merge-base', '--is-ancestor', older, newer], { check: false }).status === 0;
}

export function rebaseOrigin(ctx, id) {
  const row = ctx.store.get("SELECT payload FROM events WHERE type='transform.rebased' AND slice_id=? ORDER BY seq DESC LIMIT 1", id);
  return row ? JSON.parse(row.payload) : null;
}


// A normal finish may also prune the architecture baseline. Such a path outside the
// approved recipe scope still needs an ordinary change signature on this revision.
export function patchWithinGrant(slice) {
  if (!slice.worktree || !slice.baseline_commit) return false;
  const names = git(slice.worktree, ['diff', '--cached', '--name-only', '--no-renames', '-z', slice.baseline_commit, '--']).stdout.split('\0').filter(Boolean);
  const { scope, transform } = slice.body;
  return names.length > 0 && names.every((p) => matchAny(p, [transform.scope]) && matchAny(p, scope.include) && !matchAny(p, scope.exclude));
}
