// Signed delegation (#496): a lane generalised beyond deletions and tests. A person signs, once,
// bounds: the scope globs (and optionally one campaign), the change kinds, the highest risk, per-slice
// caps on files and lines, and an expiry. While it holds, a slice inside those bounds needs no
// per-slice plan approval, and its change is accepted against the same signature when every proof
// obligation passed by a machine verdict. Anything a person must attest, and anything outside the
// bounds, falls back to the normal approvals.
//
// The authority is the signature over the bounds; nothing stored next to it extends them. A change
// is accepted under a delegation only by the verify run that just executed every obligation itself
// (verdicts held in memory, never read back from the store), on the diff re-read from git. A change
// approval recorded under a delegation is re-derived every time it is read: the delegation must
// still verify, the slice must still be covered, the diff re-read from the worktree must fit and
// every obligation must still be machine-proven.

import { digest, randomId } from '../core/canonical.mjs';
import { addMs, now, nowISO, parseDuration } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { delegationStatement } from '../core/statements.mjs';
import { matchAny, scopeReachesOnly } from '../core/glob.mjs';
import { verifyApprover } from '../core/webauthn.mjs';
import { anchorProblems, signedBaseBranch } from '../apply/anchors.mjs';
import { stagePatch, stagedStat } from '../apply/worktree.mjs';
import { appendEvent, ledgerProblems, signCheckpoint } from '../state/ledger.mjs';
import { approverSignature, assertRegisteredKey, holdsRole, sliceDigest } from './approvals.mjs';
import { modulePaths } from './evidence.mjs';
import { forgeVia } from './forge.mjs';
import { riskRank } from './defaults.mjs';
import { CHANGE_KINDS, diffKinds, plannedKinds, refusedKinds } from './kinds.mjs';
import { laneOfSlice, laneProblems } from './lanes.mjs';
import { provenDeletion } from './proven.mjs';
import { classifyRisk, requiredApprovals } from './risk.mjs';
import { machineProven } from '../verify/evidence-valid.mjs';

export const DELEGATION_RISKS = Object.freeze(['low', 'medium']);
export const DELEGATION_DEFAULTS = Object.freeze({ kinds: ['deletion', 'refactor', 'tests'], max_risk: 'low', max_changed_files: 5, max_diff_lines: 100, expiry: '72h' });

const forbidden = (config) => config.approvals?.delegation === false;

/**
 * The role a delegation signs as: the one a change approval needs for a slice at or under its
 * max risk (`coverageProblems` covers a slice only when the roles match), so another role would
 * record a delegation that covers nothing. Defaults to the max-risk level's role when the approver holds it.
 */
export function delegationRole(config, held, { role = null, maxRisk = DELEGATION_DEFAULTS.max_risk } = {}) {
  if (!DELEGATION_RISKS.includes(maxRisk)) return role; // draftDelegation refuses the risk itself
  const neededAt = (risk) => requiredApprovals({ risk, specialists: [], proven: false }, config);
  const top = neededAt(maxRisk);
  // laneProblems never covers a slice that needs several roles or approvers.
  if (top.roles.length !== 1 || top.min_approvers > 1) throw new UnknotError('UK_CONFIG_INVALID', `approvals.${maxRisk} needs ${top.roles.join(' and ') || 'no role'}; a delegation signs as one role and so cannot cover ${maxRisk}-risk slices here (use --max-risk low)`);
  const needed = [...new Set(DELEGATION_RISKS.filter((r) => riskRank(r) <= riskRank(maxRisk)).map((r) => neededAt(r).roles[0]))];
  if (role) {
    if (needed.includes(role)) return role;
    throw new UnknotError('UK_CONFIG_INVALID', `a delegation up to ${maxRisk} risk must sign as ${needed.join(' or ')} (the role a change approval needs at that risk), not ${role}`);
  }
  if (held.includes(top.roles[0])) return top.roles[0];
  throw new UnknotError('UK_POLICY_DENIED', `a delegation up to ${maxRisk} risk signs as ${top.roles[0]}, which this approver does not hold (holds ${held.join(', ') || 'none'})`);
}

/** The delegation a person would sign, checked against the config; throws on bad bounds. */
export function draftDelegation(ctx, { cfg, scope, baseBranch = null, campaignId = null, kinds = DELEGATION_DEFAULTS.kinds, maxRisk = DELEGATION_DEFAULTS.max_risk, maxFiles = DELEGATION_DEFAULTS.max_changed_files, maxLines = DELEGATION_DEFAULTS.max_diff_lines, expiry = DELEGATION_DEFAULTS.expiry, role, slices = null }) {
  const config = cfg.config;
  if (forbidden(config)) throw new UnknotError('UK_POLICY_DENIED', 'approvals.delegation is false in this configuration (or the organization policy): delegations are not allowed');
  if (!Array.isArray(scope) || !scope.length || scope.some((g) => typeof g !== 'string' || !g.trim())) throw new UnknotError('UK_CONFIG_INVALID', 'a delegation needs at least one scope glob (--scope "src/**")');
  const bad = kinds.filter((k) => !CHANGE_KINDS.includes(k));
  if (!kinds.length || bad.length) throw new UnknotError('UK_CONFIG_INVALID', `delegation kinds must be some of ${CHANGE_KINDS.join(', ')}${bad.length ? `; got ${bad.join(', ')}` : ''}`);
  if (!DELEGATION_RISKS.includes(maxRisk)) throw new UnknotError('UK_CONFIG_INVALID', `--max-risk must be ${DELEGATION_RISKS.join(' or ')}`);
  if (![maxFiles, maxLines].every((n) => Number.isInteger(n) && n > 0)) throw new UnknotError('UK_CONFIG_INVALID', 'delegation caps must be positive integers');
  if (maxFiles > config.limits.max_changed_files || maxLines > config.limits.max_diff_lines) {
    throw new UnknotError('UK_POLICY_DENIED', `delegation caps cannot exceed the configured limits (${config.limits.max_changed_files} files, ${config.limits.max_diff_lines} lines)`);
  }
  if (!role) throw new UnknotError('UK_CONFIG_INVALID', 'a delegation needs the role it signs as (--role)');
  if (campaignId && !ctx.store.get('SELECT id FROM campaigns WHERE id = ?', campaignId)) throw new UnknotError('UK_NOT_FOUND', `no campaign ${campaignId}`);
  // The base branch is the signed trust line slice baselines must come from; never a detached HEAD or a slice branch.
  const base = signedBaseBranch(ctx.root, baseBranch, 'a delegation');
  return {
    purpose: 'unknot-delegation-v1',
    scope: [...new Set(scope.map((g) => g.trim()))].sort(),
    base_branch: base,
    campaign_id: campaignId,
    kinds: [...new Set(kinds)].sort(),
    max_risk: maxRisk,
    max_changed_files: maxFiles,
    max_diff_lines: maxLines,
    role,
    policy_digest: cfg.digest,
    expires_at: addMs(nowISO(), parseDuration(expiry)),
    // One approval per slice (#647): only these slices, as planned when signed (id -> slice digest).
    ...(slices && { slices }),
  };
}

const statement = delegationStatement;

/** Sign and store a delegation. The private key was unlocked with a passphrase on a TTY. */
export function recordDelegation(ctx, { config, delegation, approver, privateKey, signature: passkeySig, actor }) {
  if (forbidden(config)) throw new UnknotError('UK_POLICY_DENIED', 'approvals.delegation is false: delegations are not allowed');
  const reg = config.approvers?.[approver];
  if (!reg) throw new UnknotError('UK_POLICY_DENIED', `${approver} is not a registered approver in .unknot/config.yaml`);
  if (!holdsRole(reg, delegation.role)) throw new UnknotError('UK_POLICY_DENIED', `${approver} does not hold role ${delegation.role}`);
  const { signature, fingerprint } = approverSignature(ctx, { reg, approver, body: delegation, textOf: () => statement(delegation, approver), privateKey, signature: passkeySig });
  const row = {
    id: `DG-${randomId(5)}`,
    body: delegation,
    approver,
    key_fingerprint: fingerprint,
    signature,
    expires_at: delegation.expires_at,
    created_at: nowISO(),
  };
  ctx.store.tx(() => {
    ctx.store.insert('delegations', row);
    appendEvent(ctx, { type: 'delegation.approved', campaign_id: delegation.campaign_id, actor: actor ?? `human:${approver}`, payload: { delegation_id: row.id, delegation_hash: digest(delegation), scope: delegation.scope, kinds: delegation.kinds, max_risk: delegation.max_risk, caps: [delegation.max_changed_files, delegation.max_diff_lines] } });
  });
  if (privateKey) signCheckpoint(ctx, { approver, privateKey, actor }); // a passkey's anchor is the signed ledger_head
  return row;
}

const parse = (row) => ({ ...row, body: typeof row.body === 'string' ? JSON.parse(row.body) : row.body });

export function getDelegation(ctx, id) {
  const row = ctx.store.get('SELECT * FROM delegations WHERE id = ?', id);
  if (!row) throw new UnknotError('UK_NOT_FOUND', `no delegation ${id}`);
  return parse(row);
}

export const allDelegations = (ctx) => ctx.store.all('SELECT * FROM delegations ORDER BY created_at').map(parse);

/** The ledger's revocation of a delegation or lane, if any: clearing the column does not undo it. */
export const revokedEvent = (ctx, type, key, id) => {
  const row = ctx.store.get(`SELECT payload FROM events WHERE type = ? AND json_extract(payload, '$.${key}') = ? ORDER BY seq LIMIT 1`, type, id);
  return row ? JSON.parse(row.payload) : null;
};

/** Why a delegation no longer holds (empty when it does), checked against the current config and the ledger. */
export function delegationValidity(d, cfg, ctx) {
  const reasons = [];
  if (forbidden(cfg.config)) reasons.push('approvals.delegation is false');
  const revoked = revokedEvent(ctx, 'delegation.revoked', 'delegation_id', d.id);
  if (d.revoked_at || revoked) reasons.push(`revoked: ${d.revoked_reason ?? revoked?.reason ?? 'no reason given'}`);
  // The signed body is authoritative; the columns only index it.
  if (!(new Date(d.body.expires_at) > now())) reasons.push('expired');
  if (d.body.policy_digest !== cfg.digest) reasons.push('the configuration changed since it was signed');
  const reg = cfg.config.approvers?.[d.approver];
  if (!reg) reasons.push('approver no longer registered');
  else if (!holdsRole(reg, d.body.role)) reasons.push('approver no longer holds the role');
  else if (!verifyApprover(reg, statement(d.body, d.approver), d.signature)) reasons.push('signature does not verify');
  return reasons;
}

/** The higher of the slice row's risk and the risk the ledger recorded when it was planned (a row edit cannot lower it). */
export function plannedRisk(ctx, slice) {
  let risk = slice.risk ?? 'low';
  for (const r of ctx.store.all("SELECT payload FROM events WHERE type = 'slice.created' AND slice_id = ?", slice.id)) {
    const planned = JSON.parse(r.payload).risk;
    if (riskRank(planned) > riskRank(risk)) risk = planned;
  }
  return risk;
}

/** Why this delegation's bounds do not cover the slice's plan (empty when they do). */
export function coverageProblems(ctx, d, slice, config) {
  const b = d.body;
  const problems = [];
  if (b.slices && !(slice.id in b.slices)) problems.push(`${slice.id} is not a slice ${Object.keys(b.slices).join(', ')} names`);
  else if (b.slices && b.slices[slice.id] !== sliceDigest(slice.body)) problems.push(`${slice.id} changed since it was approved`);
  if (b.campaign_id && slice.campaign_id !== b.campaign_id) problems.push(`${slice.id} is not in ${b.campaign_id}`);
  const inScope = (p) => matchAny(p, b.scope);
  const include = slice.body.scope?.include ?? [];
  const known = modulePaths(ctx);
  const planned = (slice.body.changes ?? []).map((c) => c.path).filter(Boolean);
  if (!include.length || !scopeReachesOnly(include, inScope, known) || !planned.every(inScope)) problems.push(`scope ${include.join(', ') || '(none)'} reaches outside ${b.scope.join(', ')}`);
  const refused = refusedKinds({ apply: { allowed_kinds: b.kinds } }, plannedKinds(ctx, slice.body));
  if (refused.length) problems.push(`planned kinds ${[...new Set(refused)].join(', ')} are not delegated`);
  const risk = slice.id && ctx.store ? plannedRisk(ctx, slice) : slice.risk;
  problems.push(...laneProblems({ ...slice, risk, state: 'AWAITING_APPROVAL' }, config, ctx, { maxRisk: b.max_risk }));
  const needed = requiredApprovals(classifyRisk(slice.body, { ctx, config, surfaces: slice.body.surfaces ?? {}, proven: provenDeletion(ctx, slice, { config }) }), config);
  if (!problems.length && needed.roles[0] !== b.role) problems.push(`${slice.id} needs role ${needed.roles[0]}, not ${b.role}`);
  return problems;
}

/**
 * The delegation that approves this slice's plan right now, or the reasons none does.
 * @returns {{delegation: object|null, reasons: string[]}}
 */
export function delegationFor(ctx, { cfg, slice }) {
  const reasons = [];
  for (const d of allDelegations(ctx).reverse()) {
    const why = [...delegationValidity(d, cfg, ctx), ...coverageProblems(ctx, d, slice, cfg.config)];
    if (!why.length) return { delegation: d, reasons: [] };
    reasons.push(`${d.id}: ${why.join('; ')}`);
  }
  return { delegation: null, reasons };
}

/** Whether a staged patch stays inside the delegation: caps, scope, protected paths, and change kinds of the diff itself. */
export function checkDelegatedDiff(d, body, stat, { publicSurfaceRemoved = false, protectedPaths = [] } = {}) {
  const b = d.body ?? d;
  const problems = [];
  if (stat.files > b.max_changed_files) problems.push(`${stat.files} files changed (delegation cap ${b.max_changed_files})`);
  if (stat.lines > b.max_diff_lines) problems.push(`${stat.lines} lines changed (delegation cap ${b.max_diff_lines})`);
  const outside = stat.paths.filter((p) => !matchAny(p, b.scope));
  if (outside.length) problems.push(`changes outside ${b.scope.join(', ')} (${outside.slice(0, 3).join(', ')})`);
  const guarded = stat.paths.filter((p) => matchAny(p, protectedPaths, { nocase: true }));
  if (guarded.length) problems.push(`changes protected paths (${guarded.slice(0, 3).join(', ')})`);
  const refused = refusedKinds({ apply: { allowed_kinds: b.kinds } }, diffKinds(body, stat, { publicSurfaceRemoved }));
  if (refused.length) problems.push(`the patch is ${[...new Set(refused)].join(', ')}, which is not delegated`);
  return { ok: problems.length === 0, problems };
}

/** The delegation a slice was started under, from the ledger (null when a person or a lane approved its plan). */
export function delegationOfSlice(ctx, sliceId) {
  const row = ctx.store.get("SELECT payload FROM events WHERE type = 'lane.applied' AND slice_id = ? ORDER BY seq DESC LIMIT 1", sliceId);
  const id = row ? JSON.parse(row.payload).delegation_id : null;
  return id ? getDelegation(ctx, id) : null;
}

/** Slice id → delegation id, for every slice whose latest start was under a delegation. */
export function delegatedSlices(ctx) {
  const out = {};
  for (const r of ctx.store.all("SELECT slice_id, payload FROM events WHERE type = 'lane.applied' ORDER BY seq")) out[r.slice_id] = JSON.parse(r.payload).delegation_id ?? null;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

/**
 * The anchor options for a slice, from the cover it started under: a delegation's signed base branch
 * (the only anchor), a lane's signed base branch, or (a person's plan approval) the recorded start branch.
 * A lane signed before lanes named a base branch adds none.
 */
export function anchorOptions(ctx, slice, config) {
  const d = delegationOfSlice(ctx, slice.id);
  if (d) return { baseBranch: d.body.base_branch ?? null, delegated: true, config };
  const lane = laneOfSlice(ctx, slice.id);
  return lane?.body.base_branch ? { baseBranch: lane.body.base_branch, config } : { config };
}

/** The slice's anchors from git, with the delegation's signed base branch as the only anchor for its baseline. */
export const delegatedAnchorProblems = (ctx, slice, d, config) => anchorProblems(ctx, slice, { baseBranch: d.body.base_branch ?? null, delegated: true, config });

/** The diff in the slice worktree, re-read from git: never a stat a stored row reports. */
export function worktreeDiff(slice) {
  try {
    const { diff_hash } = stagePatch(slice.worktree, slice.baseline_commit);
    return { diff_hash, stat: stagedStat(slice.worktree, slice.baseline_commit) };
  } catch {
    return null;
  }
}

/**
 * Why a change approval recorded under a delegation does not count (empty when it does). Re-derived
 * from the signed delegation and the ledger, never from the approval row alone.
 */
export function delegatedApprovalProblems(ctx, { cfg, slice, row, binding }) {
  const reasons = [];
  if (binding.stage !== 'change') return ['a delegation approves only changes'];
  if (forgeVia(cfg.config) !== 'local') return ['with forge approvals the change approval is the pull request review'];
  // Everything below reads the ledger (the slice's start, its planned risk): it must verify first.
  const ledger = ledgerProblems(ctx, cfg.config);
  if (ledger.length) return ledger;
  let d;
  try {
    d = getDelegation(ctx, binding.delegation_id);
  } catch {
    return [`no delegation ${binding.delegation_id}`];
  }
  if (row.approver !== d.approver || row.role !== d.body.role || row.signature !== d.signature) reasons.push('the approval does not match its delegation');
  reasons.push(...delegationValidity(d, cfg, ctx));
  if (delegationOfSlice(ctx, slice.id)?.id !== d.id) reasons.push(`${slice.id} was not started under ${d.id}`);
  reasons.push(...coverageProblems(ctx, d, slice, cfg.config));
  // The diff is read only from a worktree whose anchors git confirms.
  const anchors = delegatedAnchorProblems(ctx, slice, d, cfg.config);
  reasons.push(...anchors);
  const diff = anchors.length ? null : worktreeDiff(slice);
  if (!anchors.length && !diff) reasons.push('the patch cannot be re-read from the slice worktree');
  else if (diff && (diff.diff_hash !== slice.diff_hash || diff.diff_hash !== binding.diff_hash)) reasons.push('the worktree does not hold the approved diff');
  else if (diff) reasons.push(...checkDelegatedDiff(d, slice.body, diff.stat, { protectedPaths: cfg.config.protected_paths ?? [] }).problems);
  const proof = machineProven(ctx, slice, cfg.config);
  if (!proof.ok) reasons.push(...proof.problems);
  return reasons;
}

/** A change approval row recorded against a delegation: its signature is the delegation's own. */
export function recordDelegatedApproval(ctx, { d, slice, binding }) {
  const bound = { ...binding, delegation_id: d.id };
  const row = {
    id: `AP-${randomId(5)}`,
    slice_id: slice.id,
    stage: 'change',
    role: d.body.role,
    approver: d.approver,
    key_fingerprint: d.key_fingerprint,
    binding: bound,
    binding_hash: digest(bound),
    signature: d.signature,
    expires_at: bound.expires_at,
    created_at: nowISO(),
  };
  ctx.store.tx(() => {
    ctx.store.insert('approvals', row);
    appendEvent(ctx, { type: 'approval.recorded', slice_id: slice.id, campaign_id: slice.campaign_id, actor: `runtime:delegation/${d.id}`, payload: { approval_id: row.id, stage: 'change', role: row.role, binding_hash: row.binding_hash, delegation_id: d.id } });
  });
  return row;
}

/** Revoke a delegation; with a person's unlocked key (the CLI's case) the ledger head after it is signed (#506). */
export function revokeDelegation(ctx, id, { reason, actor, approver = null, privateKey = null, config = null }) {
  const d = getDelegation(ctx, id);
  if (d.revoked_at) return d;
  if (privateKey) assertRegisteredKey(config, approver, privateKey);
  ctx.store.tx(() => {
    ctx.store.run('UPDATE delegations SET revoked_at = ?, revoked_reason = ? WHERE id = ?', nowISO(), reason ?? null, id);
    appendEvent(ctx, { type: 'delegation.revoked', campaign_id: d.body.campaign_id, actor, payload: { delegation_id: id, reason: reason ?? null } });
  });
  if (privateKey) signCheckpoint(ctx, { approver, privateKey, actor });
  return getDelegation(ctx, id);
}
