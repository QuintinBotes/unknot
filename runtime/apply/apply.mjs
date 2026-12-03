// Patch execution (spec §18). `start` revalidates the slice, policy and the exact-plan
// approval, creates the worktree from the approved baseline, runs baseline checks, and
// moves the slice to PATCHING; the hooks then confine edits to that worktree and scope.
// `finish` stages the patch, binds its hash and moves to VERIFYING. Nothing here merges,
// pushes or deploys.

import { upgradeHold } from '../plan/upgrade.mjs';
import { MUTATION_DESCRIPTION, TOUCHED_COVERAGE_DESCRIPTION } from '../plan/obligations.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { guidanceDigests } from '../core/guidance.mjs';
import { brokerExec } from '../broker/broker.mjs';
import { bindingFor, evaluateApprovals, invalidateApprovals } from '../policy/approvals.mjs';
import { checkDiffBudget, sliceDiffLimits } from '../policy/budget.mjs';
import { withForge } from '../policy/forge.mjs';
import { anchorOptions, checkDelegatedDiff, delegatedApprovalProblems, delegationFor, delegationOfSlice } from '../policy/delegations.mjs';
import { checkLaneDiff, laneFor, laneOfSlice, protectedScope } from '../policy/lanes.mjs';
import { modeRank, riskRank } from '../policy/defaults.mjs';
import { assertEvidence } from '../policy/evidence.mjs';
import { assertKindsAllowed, diffKinds, plannedKinds } from '../policy/kinds.mjs';
import { provenDeletion, reclassifySlice, settleProven } from '../policy/proven.mjs';
import { classifyRisk, requiredApprovals } from '../policy/risk.mjs';
import { casPut } from '../state/cas.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { transitionSlice } from '../state/machine.mjs';
import { digest } from '../core/canonical.mjs';
import { applyTransform } from './transform.mjs';
import { descendant, patchWithinGrant, rebaseOrigin, transformGrant } from './transform-approval.mjs';
import { assertAnchors, inBranch } from './anchors.mjs';
import { git, head } from './git.mjs';
import { assertCleanBaseline, createWorktree, diffStat, removeWorktree, stagePatch, stagedStat } from './worktree.mjs';

function assertSharedDecision(slice) {
  if (slice.state === 'BLOCKED_SHARED_CONFLICT') throw new UnknotError('UK_STATE_CONFLICT', 'resolve the competing shared ledger events for ' + slice.id + ' before acting on this slice');
}

export function loadSlice(ctx, id) {
  const row = ctx.store.get('SELECT * FROM slices WHERE id = ?', id);
  if (!row) throw new UnknotError('UK_NOT_FOUND', `no slice ${id}`);
  assertSharedDecision(row);
  return { ...row, body: JSON.parse(row.body) };
}

export function currentBinding(ctx, slice, stage, { cfg, commit, diffHash = null, allowTransformRebase = false }) {
  assertSharedDecision(slice);
  const binding = bindingFor({
    slice,
    stage,
    commit,
    policyDigest: cfg.digest,
    diffHash,
    planHash: slice.body.infra?.plan_hash ?? null,
    stateSerial: slice.body.infra?.state_serial ?? null,
    environment: slice.body.infra?.environment ?? 'local',
    expiry: cfg.config.approvals.expiry,
    guidanceDigests: guidanceDigests(ctx.root, slice.body),
  });
  if (allowTransformRebase && slice.body.transform && ['plan', 'change'].includes(stage)) binding.transform_rebase = transformGrant(ctx, slice);
  return binding;
}

export function neededApprovals(slice, config, ctx = null) {
  const proven = ctx ? provenDeletion(ctx, slice, { config }) : null;
  return requiredApprovals(classifyRisk(slice.body, { ctx, config, surfaces: slice.body.surfaces ?? {}, proven }), config);
}

function inheritedApproval(ctx, slice, stage, { cfg, commit, diffHash }) {
  if (!slice.body.transform || stage === 'rollback') return null;
  const origin = rebaseOrigin(ctx, slice.id);
  if (!origin || origin.base !== commit || !descendant(ctx.root, origin.approved_base, commit) || transformGrant(ctx, slice) !== origin.grant) return null;
  const source = loadSlice(ctx, origin.source);
  if (source.campaign_id !== slice.campaign_id || ['ABANDONED', 'ROLLED_BACK', 'NEEDS_REPLAN'].includes(source.state) || transformGrant(ctx, source) !== origin.grant) return null;
  const base = { cfg, commit: origin.approved_base };
  if (stage === 'change') {
    if (slice.state !== 'REVIEW_READY' || diffHash !== slice.diff_hash || !patchWithinGrant(slice)) return null;
    const plan = evaluateApprovals(ctx, { config: cfg.config, slice: source, current: currentBinding(ctx, source, 'plan', base),
      requiredGrant: origin.grant, needed: neededApprovals(source, cfg.config, ctx) });
    if (!plan.satisfied) return null;
    const change = origin.change_source && origin.change_source !== source.id ? loadSlice(ctx, origin.change_source) : source;
    if (change.state !== 'ACCEPTED' || !change.diff_hash || change.campaign_id !== slice.campaign_id ||
        transformGrant(ctx, change) !== origin.grant || !descendant(ctx.root, change.baseline_commit, commit)) return null;
    return { sliceId: change.id, grant: origin.grant, binding: currentBinding(ctx, change, stage, { cfg, commit: change.baseline_commit, diffHash: change.diff_hash }) };
  }
  return { sliceId: source.id, grant: origin.grant, binding: currentBinding(ctx, source, stage, base) };
}

export function approvalStatus(ctx, slice, stage, { cfg, commit, diffHash }) {
  const current = currentBinding(ctx, slice, stage, { cfg, commit, diffHash });
  const inherited = inheritedApproval(ctx, slice, stage, { cfg, commit, diffHash });
  const delegated = (row, binding) => (row.slice_id === slice.id ? delegatedApprovalProblems(ctx, { cfg, slice, row, binding }) : ['a delegated approval is not carried to another slice']);
  const status = evaluateApprovals(ctx, { config: cfg.config, slice, current, needed: neededApprovals(slice, cfg.config, ctx), inherited, delegated });
  return withForge(ctx, status, { config: cfg.config, slice, current });
}

/**
 * Why a test run that passes outside Unknot can fail inside its sandbox, from the output.
 * Only names the cause and the setting a human may choose; never relaxes anything itself.
 */
export function sandboxHint(output, config) {
  const t = String(output);
  const hints = [];
  if (/(listen|connect) EPERM[^\n]*127\.0\.0\.1|EPERM[^\n]*(listen|connect)[^\n]*127\.0\.0\.1|address: '127\.0\.0\.1'/.test(t) && config?.security?.sandbox_loopback !== true) {
    hints.push('The tests open local servers on 127.0.0.1, which the sandbox blocks; a human can set security.sandbox_loopback: true (on macOS that also reaches other local services)');
  }
  if (/spawn(Sync)? (ps|sudo|su|ping|top|login)\b[^\n]*EPERM|execvp\(\) of '[^']*' failed: Operation not permitted/.test(t)) {
    hints.push('The tests run a setuid program (such as ps), which the macOS sandbox cannot execute; exclude those tests from the configured command or run them outside Unknot');
  }
  return hints.join('. ');
}

function assertUpgradeReady(ctx, slice) {
  if (!slice.body.upgrade) return;
  const reason = upgradeHold(ctx, slice.body.upgrade, head(ctx.root));
  if (reason) throw new UnknotError('UK_INSUFFICIENT_EVIDENCE', reason, { slice_id: slice.id });
}

/** Start patching an approved slice. */
async function startApplyInner(ctx, { cfg, run, sliceId, actor }) {
  const config = cfg.config;
  if (modeRank(config.mode) < modeRank('assist')) {
    throw new UnknotError('UK_POLICY_DENIED', `mode ${config.mode} does not permit patching; a human sets mode: assist (or higher) in .unknot/config.yaml`, { slice_id: sliceId, details: { policy: 'mode.write', required_mode: 'assist' } });
  }
  let slice = loadSlice(ctx, sliceId);
  assertUpgradeReady(ctx, slice);
  // Checked on every start, resumes included: a list narrowed since planning applies at once.
  assertKindsAllowed(config, plannedKinds(ctx, slice.body), { sliceId, from: 'its plan' });
  if (slice.state === 'REVIEW_READY' && !(run.scope ?? []).includes(sliceId) && !String(actor).startsWith('human:')) {
    // Changes after review are the reviewer's request, so a person names the slice.
    throw new UnknotError('UK_POLICY_DENIED', `slice ${sliceId} is ready for review; going back to patching is requested by a person (/unknot:apply ${sliceId})`, { slice_id: sliceId, details: { policy: 'review.reopen' } });
  }
  if (slice.state === 'VERIFICATION_FAILED' || slice.state === 'REVIEW_READY') {
    // Fixing within scope after a failed verification, or changes requested in review:
    // back to PATCHING in the same worktree. Change approvals no longer describe the diff.
    invalidateApprovals(ctx, slice, `re-entered PATCHING from ${slice.state}`);
    slice = transitionSlice(ctx, { slice, to: 'PATCHING', actor, reason: `resume patching from ${slice.state}`, run_id: run.id });
    return { slice: loadSlice(ctx, sliceId), resumed: true };
  }
  if (slice.state === 'PATCHING') return { slice, resumed: true };
  if (slice.state !== 'AWAITING_APPROVAL') throw new UnknotError('UK_STATE_CONFLICT', `slice ${sliceId} is ${slice.state}; only AWAITING_APPROVAL slices can be applied`, { slice_id: sliceId });
  for (const pre of slice.body.preconditions) {
    const p = ctx.store.get('SELECT state FROM slices WHERE id = ?', pre);
    if (!p || p.state !== 'ACCEPTED') throw new UnknotError('UK_POLICY_DENIED', `precondition ${pre} is ${p?.state ?? 'missing'}, not ACCEPTED`, { slice_id: sliceId });
  }
  assertEvidence(ctx, slice, config);
  // A slice planned as a proven deletion whose findings have since gone stale is judged as it
  // stands now: reclassified (risk only goes up here), which also voids approvals given to the old plan.
  const now = classifyRisk(slice.body, { ctx, config, surfaces: slice.body.surfaces ?? {}, proven: provenDeletion(ctx, slice, { config }) });
  if (riskRank(now.risk) > riskRank(slice.risk)) {
    reclassifySlice(ctx, { config, slice, reason: 'the slice no longer qualifies for its planned risk' });
    slice = loadSlice(ctx, sliceId);
  }
  assertCleanBaseline(ctx.root);
  const commit = head(ctx.root);
  const approvals = approvalStatus(ctx, slice, 'plan', { cfg, commit });
  // A person's signed lane can stand in for the plan approval of a slice it covers.
  const lane = approvals.satisfied ? { lane: null, reasons: [] } : laneFor(ctx, { cfg, slice });
  // Then a person's signed delegation (#496), whose bounds the slice must sit inside.
  const delegation = approvals.satisfied || lane.lane ? { delegation: null, reasons: [] } : delegationFor(ctx, { cfg, slice });
  const guard = () => ({
    ok: approvals.satisfied || Boolean(lane.lane) || Boolean(delegation.delegation),
    id: 'approval.plan',
    detail: approvals.satisfied ? 'plan approved' : lane.lane ? `plan approved within lane ${lane.lane.id}` : delegation.delegation ? `plan approved within delegation ${delegation.delegation.id}` : `plan approval missing: roles ${approvals.missing_roles.join(', ') || '—'}; approvers ${approvals.approvers}/${approvals.needed.min_approvers}${approvals.stale.length ? `; stale: ${approvals.stale.map((s) => `${s.id} (${s.reasons.join(', ')})`).join('; ')}` : ''}${slice.campaign_id && !/^no lane/.test(lane.reasons[0] ?? '') ? `; lanes: ${lane.reasons.join('; ')}` : ''}${delegation.reasons.length ? `; delegations: ${delegation.reasons.join('; ')}` : ''}`,
  });
  if (!guard().ok) {
    throw new UnknotError('UK_APPROVAL_REQUIRED', guard().detail, { slice_id: sliceId, details: { missing_roles: approvals.missing_roles, stale: approvals.stale, needed: approvals.needed, lanes: lane.reasons, delegations: delegation.reasons } });
  }
  // Where the slice starts from (#505). A person's plan approval binds this exact commit. A lane or a
  // delegation binds a base branch instead: the commit must be in its history, and never a detached checkout.
  const startBranch = git(ctx.root, ['symbolic-ref', '-q', '--short', 'HEAD'], { check: false }).stdout.trim() || null;
  if (!approvals.satisfied) {
    const cover = lane.lane ?? delegation.delegation;
    const signed = cover.body.base_branch;
    const what = lane.lane ? `lane ${cover.id}` : `delegation ${cover.id}`;
    if (!startBranch) throw new UnknotError('UK_POLICY_DENIED', `the checkout is detached; a slice covered by ${what} starts only from a branch (a person's plan approval binds an exact commit instead)`, { slice_id: sliceId, details: { policy: 'slice.start_branch' } });
    if (!signed) throw new UnknotError('UK_POLICY_DENIED', `${what} names no base branch; re-sign it`, { slice_id: sliceId });
    if (!inBranch(ctx.root, commit, signed)) throw new UnknotError('UK_POLICY_DENIED', `${commit.slice(0, 12)} (the checkout, on ${startBranch}) is not in the history of ${signed}, the base branch ${what} signed`, { slice_id: sliceId, details: { policy: 'slice.start_branch' } });
  }
  const configuredBase = delegation.delegation ? null : config.approvals?.forge?.base;
  if (configuredBase && !inBranch(ctx.root, commit, configuredBase)) throw new UnknotError('UK_POLICY_DENIED', `${commit.slice(0, 12)} is not in the history of ${configuredBase} (approvals.forge.base)`, { slice_id: sliceId, details: { policy: 'slice.start_branch' } });
  const protectedTouched = protectedScope(ctx, slice.body.scope.include, config);
  if (protectedTouched.length && !['high', 'critical'].includes(slice.risk)) {
    throw new UnknotError('UK_POLICY_DENIED', `scope includes protected paths (${protectedTouched.join(', ')}) but the slice is ${slice.risk} risk`, { slice_id: sliceId });
  }
  const wt = createWorktree(ctx, sliceId, commit, { files: config.apply?.worktree_files ?? [], protectedPaths: config.protected_paths ?? [] });
  // Baseline focused checks (spec §18 step 4): the tests must pass before the change, or
  // passing after it proves nothing about preservation.
  const unit = config.commands?.test_unit;
  let baseline = null;
  if (unit) {
    const r = await brokerExec(ctx, { argv: unit, cwd: wt.path, origin: 'configured', run, config, writable: [wt.path], timeoutMs: (config.limits.max_runtime_minutes ?? 30) * 60_000, sliceId });
    baseline = r.record;
    ctx.store.insert('evidence', { id: r.record.id, obligation_id: null, slice_id: sliceId, run_id: run.id, record: { ...r.record, kind: 'baseline' }, verdict: r.record.verdict, diff_hash: null, at: nowISO() });
    if (r.record.verdict !== 'pass') {
      removeWorktree(ctx, sliceId, { deleteBranch: !wt.reused });
      const hint = sandboxHint(`${r.stdoutTail}\n${r.stderrTail}`, config);
      throw new UnknotError('UK_BASELINE_INVALID', `baseline ${unit.join(' ')} does not pass before any change (exit ${r.record.exit_code}); fix the baseline first${hint ? `. ${hint}` : ''}`, { slice_id: sliceId, details: { evidence: r.record.id, stderr: r.stderrTail.slice(-1500), ...(hint && { hint }) } });
    }
  }
  const transform = slice.body.transform ? await applyTransform(ctx, { config, slice, base: commit, run, worktree: wt.path }) : null;
  ctx.store.tx(() => {
    transitionSlice(ctx, {
      slice, to: 'PATCHING', actor, reason: 'approved plan; worktree created', run_id: run.id, guards: [guard],
      extra: { worktree: wt.path, branch: wt.branch, baseline_commit: commit },
    });
    if (transform) ctx.store.insert('evidence', { id: transform.id, obligation_id: null, slice_id: sliceId, run_id: run.id,
      record: transform, verdict: 'pass', diff_hash: transform.diff_hash, at: nowISO() });
  });
  appendEvent(ctx, { type: 'apply.started', run_id: run.id, slice_id: sliceId, actor, payload: { worktree: wt.path, branch: wt.branch, baseline: commit, base_branch: startBranch, linked_dependencies: wt.linked, copied_files: wt.copied?.copied.length ?? 0, skipped_files: wt.copied?.skipped ?? [], baseline_check: baseline?.verdict ?? 'no test_unit configured' } });
  // Recorded even when null, so a later lane never outlives a person's own approval.
  appendEvent(ctx, { type: 'lane.applied', run_id: run.id, slice_id: sliceId, campaign_id: slice.campaign_id, actor, payload: { lane_id: lane.lane?.id ?? null, delegation_id: delegation.delegation?.id ?? null } });
  return { slice: loadSlice(ctx, sliceId), worktree: wt, baseline, ...(transform && { transform }) };
}

/** Whether the staged patch removes public surface, by the same API check verify runs. */
async function publicSurfaceRemoved(ctx, { config, slice }) {
  const { CHECKS, changedPaths, graphPair } = await import('../verify/checks.mjs');
  const changes = changedPaths(slice.worktree, slice.baseline_commit);
  const pair = await graphPair(ctx, { config, worktree: slice.worktree, base: slice.baseline_commit, changes });
  return CHECKS.api({ pair, changes }).verdict === 'fail';
}

/**
 * Refuse a staged patch whose kinds apply.allowed_kinds does not accept (#149): at finish, and again
 * before a change is accepted, since the list may have narrowed after the patch was made. The diff and
 * the API check decide, not the slice's label. Exports are a declared public interface unless a person
 * set repository.publishes_api: false; the graph pair is only built when the list could refuse that.
 */
export async function assertPatchKinds(ctx, { config, slice, stat = stagedStat(slice.worktree, slice.baseline_commit) }) {
  assertUpgradeReady(ctx, slice);
  const allowed = config.apply?.allowed_kinds;
  if (!Array.isArray(allowed)) return;
  assertKindsAllowed(config, plannedKinds(ctx, slice.body), { sliceId: slice.id, from: 'its plan' });
  const checkApi = !allowed.includes('public-interface') && config.repository?.publishes_api !== false;
  const removed = checkApi ? await publicSurfaceRemoved(ctx, { config, slice }) : false;
  assertKindsAllowed(config, diffKinds(slice.body, stat, { publicSurfaceRemoved: removed }), { sliceId: slice.id, from: 'the staged diff' });
}

/** Stage the patch, bind its hash, move to VERIFYING. */
export async function finishApply(ctx, { cfg, run, sliceId, actor }) {
  let slice = loadSlice(ctx, sliceId);
  if (slice.state !== 'PATCHING') throw new UnknotError('UK_STATE_CONFLICT', `slice ${sliceId} is ${slice.state}, not PATCHING`, { slice_id: sliceId });
  // The worktree, branch and baseline are confirmed from git before anything is staged (#505);
  // under a delegation the baseline must be in its signed base branch.
  const delegated = delegationOfSlice(ctx, sliceId);
  assertAnchors(ctx, slice, delegated ? `apply finish under delegation ${delegated.id}` : 'apply finish', anchorOptions(ctx, slice, cfg.config));
  if (diffStat(slice.worktree).files === 0) throw new UnknotError('UK_STATE_CONFLICT', `slice ${sliceId} has no changes in its worktree`, { slice_id: sliceId });
  let staged = stagePatch(slice.worktree, slice.baseline_commit);
  let provenance = null;
  if (slice.body.transform) {
    const execution = ctx.store.get(`SELECT id,diff_hash FROM evidence WHERE slice_id=? AND verdict='pass'
      AND json_extract(record,'$.kind')='transform' AND json_extract(record,'$.baseline')=?
      AND json_extract(record,'$.transform_digest')=? ORDER BY at DESC LIMIT 1`,
      sliceId, slice.baseline_commit, digest(slice.body.transform));
    if (!execution) throw new UnknotError('UK_STATE_CONFLICT', 'no recorded transform execution for this plan and base');
    provenance = { produced_by: execution.diff_hash === staged.diff_hash ? 'transform' : 'modified-after-transform',
      execution: execution.id, transform_diff_hash: execution.diff_hash };
  }
  if (Object.keys(cfg.config.architecture?.rules ?? {}).length) {
    const { pruneArchitectureBaseline } = await import('../verify/architecture-rules.mjs');
    if (await pruneArchitectureBaseline(ctx, cfg.config, slice, staged)) staged = stagePatch(slice.worktree, slice.baseline_commit);
  }
  const { patch, diff_hash, files } = staged;
  // Budget and lane fit are measured on what was staged against the baseline: that is what is
  // hashed and approved, whatever the worktree's own history says.
  const stat = stagedStat(slice.worktree, slice.baseline_commit);
  const budget = checkDiffBudget(sliceDiffLimits(cfg.config.limits, slice.body), stat);
  await assertPatchKinds(ctx, { config: cfg.config, slice, stat });
  // Under a lane the patch itself must fit: only deletions or only tests, within its caps.
  const lane = laneOfSlice(ctx, sliceId);
  if (lane) {
    const fit = checkLaneDiff(lane, stat);
    if (!fit.ok) {
      throw new UnknotError('UK_POLICY_DENIED', `the patch leaves lane ${lane.id}: ${fit.problems.join('; ')}. Shrink it to fit, run \`unknot apply ${sliceId} replan --reason "..."\`, or a person approves this slice's plan (unknot approve ${sliceId} --stage plan)`, { slice_id: sliceId, details: { policy: 'lane.fit', lane: lane.id, problems: fit.problems } });
    }
  }
  // Under a delegation the patch must stay inside its bounds: caps, scope and the diff's own kinds.
  const delegation = delegated;
  if (delegation) {
    const removed = delegation.body.kinds.includes('public-interface') || cfg.config.repository?.publishes_api === false ? false : await publicSurfaceRemoved(ctx, { config: cfg.config, slice });
    const fit = checkDelegatedDiff(delegation, slice.body, stat, { publicSurfaceRemoved: removed, protectedPaths: cfg.config.protected_paths ?? [] });
    if (!fit.ok) {
      throw new UnknotError('UK_POLICY_DENIED', `the patch leaves delegation ${delegation.id}: ${fit.problems.join('; ')}. Shrink it to fit, run \`unknot apply ${sliceId} replan --reason "..."\`, or a person approves this slice's plan (unknot approve ${sliceId} --stage plan)`, { slice_id: sliceId, details: { policy: 'delegation.fit', delegation: delegation.id, problems: fit.problems } });
    }
  }
  // A proven deletion must still be one when the patch exists: a line added, or a second file, ends it.
  const proven = settleProven(ctx, { config: cfg.config, slice, stat, actor });
  if (proven.lost) slice = loadSlice(ctx, sliceId);
  const dir = join(ctx.paths.runs, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'diff.patch'), patch);
  const ref = casPut(ctx, patch, { mediaType: 'text/x-diff', runId: run.id, label: `${sliceId}.diff` });
  transitionSlice(ctx, {
    slice,
    to: 'VERIFYING',
    actor,
    reason: `patch staged (${files.length} files)`,
    run_id: run.id,
    guards: [() => ({ ok: budget.ok, id: 'diff-budget', detail: budget.problems.join('; ') })],
    extra: { diff_hash },
  });
  // A human fallback applied to the previous diff. Give a changed patch its own measurement.
  if (slice.diff_hash !== diff_hash) {
    for (const [builtin, description] of [['touched-coverage', TOUCHED_COVERAGE_DESCRIPTION], ['touched-mutation', MUTATION_DESCRIPTION]]) {
      ctx.store.run(`UPDATE proof_obligations SET requires_human = 0,
        body = json_set(body, '$.requires_human', json('false'), '$.description', ?)
        WHERE slice_id = ? AND requires_human = 1 AND json_extract(body, '$.builtin') = ?
        AND json_type(body, '$.command') = 'array'`, description, sliceId, builtin);
    }
  }
  // Any previous verification described a different diff.
  ctx.store.run("UPDATE proof_obligations SET status = 'open', evidence_id = NULL, version = version + 1 WHERE slice_id = ? AND requires_human = 0", sliceId);
  const { settleRefactorReview } = await import('../verify/refactor-edits.mjs');
  const edits = settleRefactorReview(ctx, slice, stat);
  appendEvent(ctx, { type: 'apply.finished', run_id: run.id, slice_id: sliceId, actor, payload: { diff_hash, files, stat, patch_ref: ref, ...provenance, ...(edits.length && { non_refactoring_edits: edits }) } });
  return { diff_hash, files, stat, ...provenance, ...(proven.lost && { proven_deletion_lost: proven.problems }), ...(edits.length && { non_refactoring_edits: edits }) };
}

export function replan(ctx, { run, sliceId, actor, reason }) {
  if (!reason || reason.length < 10) throw new UnknotError('UK_SCHEMA_INVALID', 'say what assumption turned out false (--reason, at least 10 characters)');
  const slice = loadSlice(ctx, sliceId);
  transitionSlice(ctx, { slice, to: 'NEEDS_REPLAN', actor, reason, run_id: run?.id });
  invalidateApprovals(ctx, slice, 'replanned');
  return loadSlice(ctx, sliceId);
}

export function abandon(ctx, { run, sliceId, actor, reason }) {
  const slice = loadSlice(ctx, sliceId);
  transitionSlice(ctx, { slice, to: 'ABANDONED', actor, reason: reason ?? 'abandoned', run_id: run?.id });
  invalidateApprovals(ctx, slice, 'abandoned');
  if (slice.worktree) removeWorktree(ctx, sliceId, { deleteBranch: true });
  return loadSlice(ctx, sliceId);
}

/** Instrumented entry point (spec §27); a no-op span when telemetry is disabled. */
export async function startApply(ctx, opts) {
  const { withSpan } = await import('../telemetry/otel.mjs');
  return withSpan('apply', {}, () => startApplyInner(ctx, opts));
}
