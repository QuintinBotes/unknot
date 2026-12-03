// Whether an obligation's evidence still counts for a slice's current diff, and whether a slice is
// proven by machine verdicts alone (no person attested anything): the condition a delegation (#496)
// needs before it may accept a change.

import { digest } from '../core/canonical.mjs';
import { architecturePolicyDigest } from '../graph/architecture-rules.mjs';
import { coveragePolicyDigest } from './touched-coverage.mjs';
import { mutationPolicyDigest } from './touched-mutation.mjs';

export function evidenceValid(ctx, slice, o, config) {
  if (o.status !== 'pass' || !o.evidence_id) return false;
  const ev = ctx.store.get('SELECT verdict, diff_hash, record FROM evidence WHERE id = ?', o.evidence_id);
  if (!ev || ev.verdict !== 'pass' || ev.diff_hash !== slice.diff_hash) return false;
  const record = JSON.parse(ev.record);
  if (o.kind === 'transform-reproducible' && (record.kind !== 'builtin' || record.transform_reproducible?.baseline !== slice.baseline_commit ||
      record.transform_reproducible?.replayed_diff_hash !== slice.diff_hash || record.transform_reproducible?.transform_digest !== digest(slice.body.transform))) return false;
  if (o.kind === 'architecture-rules' && (record.kind !== 'builtin' ||
      record.architecture_rules?.policy_digest !== architecturePolicyDigest(config))) return false;
  if (o.kind === 'characterization' && config.commands?.test_coverage && record.kind !== 'human') {
    if (!record.touched_coverage?.measured || record.touched_coverage.policy_digest !== coveragePolicyDigest(config)) return false;
  }
  if (o.kind === 'mutation' && record.kind !== 'human' && (record.kind !== 'builtin' || !record.touched_mutation?.measured ||
      record.touched_mutation.policy_digest !== mutationPolicyDigest(config))) return false;
  const want = digest(record);
  for (const e of ctx.store.all("SELECT payload FROM events WHERE type = 'evidence.recorded' AND slice_id = ?", slice.id)) {
    const p = JSON.parse(e.payload);
    if (p.evidence === o.evidence_id && p.obligation === o.id && p.record_digest === want && p.verdict === 'pass' && p.diff_hash === slice.diff_hash) return true;
  }
  return false;
}

/** Every obligation of the slice passed for its current diff, by a command or a built-in check, none by a person. */
export function machineProven(ctx, slice, config) {
  const all = ctx.store.all('SELECT * FROM proof_obligations WHERE slice_id = ?', slice.id).map((o) => ({ ...o, body: JSON.parse(o.body) }));
  const problems = [];
  if (!all.length) problems.push('the slice has no proof obligations');
  for (const o of all) {
    const kind = o.evidence_id ? JSON.parse(ctx.store.get('SELECT record FROM evidence WHERE id = ?', o.evidence_id)?.record ?? '{}').kind : null;
    if (o.requires_human || kind === 'human') problems.push(`${o.id} ${o.kind} needs a person`);
    else if (!evidenceValid(ctx, slice, o, config)) problems.push(`${o.id} ${o.kind} has no passing evidence for this diff`);
  }
  return { ok: problems.length === 0, problems };
}
