// A successor preserves the original worktree, review and recovery history.
import { UnknotError } from '../core/errors.mjs';
import { nowISO } from '../core/clock.mjs';
import { evaluateApprovals } from '../policy/approvals.mjs';
import { modeRank } from '../policy/defaults.mjs';
import { createSlice, persistRevision } from '../plan/campaign.mjs';
import { activeRun, setRunSlice } from '../state/runs.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { verifySlice } from '../verify/verify.mjs';
import { approvalStatus, currentBinding, finishApply, loadSlice, neededApprovals, startApply } from './apply.mjs';
import { descendant, rebaseOrigin, transformGrant } from './transform-approval.mjs';
import { head } from './git.mjs';
import { assertCleanBaseline } from './worktree.mjs';

function approvedBase(ctx, cfg, source, base, grant) {
  const rows = ctx.store.all("SELECT DISTINCT json_extract(binding,'$.commit') AS sha FROM approvals WHERE slice_id=? AND stage='plan' AND revoked_at IS NULL ORDER BY created_at DESC", source.id);
  for (const { sha } of rows) {
    if (!descendant(ctx.root, sha, base)) continue;
    const current = currentBinding(ctx, source, 'plan', { cfg, commit: sha });
    const status = evaluateApprovals(ctx, { config: cfg.config, slice: source, current, requiredGrant: grant, needed: neededApprovals(source, cfg.config, ctx) });
    if (status.satisfied) return sha;
  }
  return null;
}

export function prepareTransformRebase(ctx, { cfg, sliceId, actor }) {
  if (modeRank(cfg.config.mode) < modeRank('assist')) throw new UnknotError('UK_POLICY_DENIED', 'Rebasing a transform requires assist mode or higher.');
  const requested = loadSlice(ctx, sliceId);
  const base = head(ctx.root);
  assertCleanBaseline(ctx.root);
  if (!requested.body.transform || ['ROLLED_BACK', 'ABANDONED', 'NEEDS_REPLAN'].includes(requested.state)) {
    throw new UnknotError('UK_STATE_CONFLICT', 'Rebase requires a live pinned transform slice.');
  }
  const parent = rebaseOrigin(ctx, requested.id);
  const grant = transformGrant(ctx, requested);
  let source = requested;
  let approved = approvedBase(ctx, cfg, source, base, grant);
  if (!approved && parent) {
    source = loadSlice(ctx, parent.source);
    if (transformGrant(ctx, source) === grant) approved = approvedBase(ctx, cfg, source, base, grant);
  }
  if (['ROLLED_BACK', 'ABANDONED', 'NEEDS_REPLAN'].includes(source.state)) throw new UnknotError('UK_STATE_CONFLICT', 'The source plan is no longer active.');
  if (!approved) throw new UnknotError('UK_APPROVAL_REQUIRED', 'A signed transform plan must authorize descendant commits. Use --allow-transform-rebase when approving the plan, or approve a fresh plan at the new base.');
  // A later revision may have its own change approval. Its signer decides whether
  // that change may be carried again, even when the plan grant came from the original.
  const localChange = ctx.store.get("SELECT id FROM approvals WHERE slice_id=? AND stage='change' LIMIT 1", requested.id);
  const changeSource = localChange ? requested.id : parent?.change_source ?? source.id;
  function bindActiveRun(id) {
    const run = activeRun(ctx.store);
    if (run) setRunSlice(ctx, run.id, id, actor, { mode: cfg.config.mode });
  }
  const result = ctx.store.tx(() => {
    const existing = ctx.store.get("SELECT slice_id FROM events WHERE type='transform.rebased' AND json_extract(payload,'$.source')=? AND json_extract(payload,'$.base')=? ORDER BY seq DESC LIMIT 1", source.id, base);
    const campaign = ctx.store.get('SELECT * FROM campaigns WHERE id=?', source.campaign_id);
    const body = JSON.parse(campaign.body);
    if (existing) {
      bindActiveRun(existing.slice_id);
      return { slice: loadSlice(ctx, existing.slice_id), campaign: body };
    }
    const { command, args, scope } = source.body.transform;
    const { id } = createSlice(ctx, { campaignId: source.campaign_id, config: cfg.config, actor,
      draft: { ...source.body, transform: { command, args, scope } } }, { persistFile: false, proposedBy: source.body.proposed_by });
    const slice = loadSlice(ctx, id);
    if (transformGrant(ctx, slice) !== grant) throw new UnknotError('UK_APPROVAL_REQUIRED', 'The tool pins, plan or verification requirements changed. Review and approve a new plan.');
    bindActiveRun(id);
    body.slices.push(id);
    ctx.store.update('campaigns', campaign.id, campaign.version, { body, updated_at: nowISO() });
    appendEvent(ctx, { type: 'transform.rebased', slice_id: id, campaign_id: campaign.id, actor, payload: { source: source.id, change_source: changeSource, approved_base: approved, base, grant } });
    return { slice, campaign: body };
  });
  persistRevision(ctx, { ...result.slice.body, status: result.slice.state }, result.campaign);
  return { source: source.id, slice: result.slice.id, base };
}

export async function applyRebasedTransform(ctx, { cfg, run, actor, revision }) {
  const opts = { cfg, run, actor, sliceId: revision.slice };
  if (head(ctx.root) !== revision.base) throw new UnknotError('UK_STATE_CONFLICT', 'The base advanced again. Retry the rebase.');
  let slice = loadSlice(ctx, opts.sliceId);
  if (slice.state === 'AWAITING_APPROVAL') await startApply(ctx, opts);
  slice = loadSlice(ctx, opts.sliceId);
  if (slice.state === 'PATCHING') await finishApply(ctx, opts);
  const verification = loadSlice(ctx, opts.sliceId).state === 'VERIFYING' ? await verifySlice(ctx, opts) : null;
  slice = loadSlice(ctx, opts.sliceId);
  if (slice.state === 'REVIEW_READY') {
    const status = approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash });
    if (status.satisfied && status.valid.some((v) => v.from_slice)) {
      const { accept } = await import('../cli/commands/approve.mjs');
      await accept(ctx, cfg, slice, status, null, { actor: 'runtime:transform-rebase' });
    }
  }
  const proof = ctx.store.get("SELECT payload FROM events WHERE slice_id=? AND type='transform.approvals_reused' ORDER BY seq DESC LIMIT 1", opts.sliceId);
  return { ...revision, state: loadSlice(ctx, opts.sliceId).state, verification, carried_change_approvals: proof ? JSON.parse(proof.payload).approvals : [] };
}
