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

import { canonicalJSON, digest, randomId } from '../core/canonical.mjs';
import { addMs, now, nowISO, parseDuration } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { matchAny, scopeReachesOnly } from '../core/glob.mjs';
import { keyFingerprint, publicKeyOf, signText, verifyText } from '../core/keys.mjs';
import { realpathSync } from 'node:fs';
import { git } from '../apply/git.mjs';
import { branchName, stagePatch, stagedStat, worktreePath } from '../apply/worktree.mjs';
import { auditPublicKeyPem } from '../core/keys.mjs';
import { appendEvent, verifyLedger } from '../state/ledger.mjs';
import { holdsRole } from './approvals.mjs';
import { modulePaths } from './evidence.mjs';
import { forgeVia } from './forge.mjs';
import { riskRank } from './defaults.mjs';
import { CHANGE_KINDS, diffKinds, plannedKinds, refusedKinds } from './kinds.mjs';
import { laneProblems } from './lanes.mjs';
import { provenDeletion } from './proven.mjs';
import { classifyRisk, requiredApprovals } from './risk.mjs';
import { machineProven } from '../verify/evidence-valid.mjs';

export const DELEGATION_RISKS = Object.freeze(['low', 'medium']);
export const DELEGATION_DEFAULTS = Object.freeze({ kinds: ['deletion', 'refactor', 'tests'], max_risk: 'low', max_changed_files: 5, max_diff_lines: 100, expiry: '72h' });

const forbidden = (config) => config.approvals?.delegation === false;

/** The delegation a person would sign, checked against the config; throws on bad bounds. */
export function draftDelegation(ctx, { cfg, scope, baseBranch = null, campaignId = null, kinds = DELEGATION_DEFAULTS.kinds, maxRisk = DELEGATION_DEFAULTS.max_risk, maxFiles = DELEGATION_DEFAULTS.max_changed_files, maxLines = DELEGATION_DEFAULTS.max_diff_lines, expiry = DELEGATION_DEFAULTS.expiry, role }) {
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
  const base = baseBranch ?? (git(ctx.root, ['symbolic-ref', '-q', '--short', 'HEAD'], { check: false }).stdout.trim() || null);
  const baseBad = baseProblem(ctx, base);
  if (baseBad) throw new UnknotError('UK_CONFIG_INVALID', `a delegation names the base branch slices start from: ${baseBad}${baseBranch ? '' : ' (the checkout is detached or on a slice branch; name it with --base <branch>)'}`);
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
  };
}

const statement = (delegation, approver) => canonicalJSON({ delegation, approver, purpose: 'unknot-delegation-approval-v1' });

/** Sign and store a delegation. The private key was unlocked with a passphrase on a TTY. */
export function recordDelegation(ctx, { config, delegation, approver, privateKey, actor }) {
  if (forbidden(config)) throw new UnknotError('UK_POLICY_DENIED', 'approvals.delegation is false: delegations are not allowed');
  const reg = config.approvers?.[approver];
  if (!reg) throw new UnknotError('UK_POLICY_DENIED', `${approver} is not a registered approver in .unknot/config.yaml`);
  if (!holdsRole(reg, delegation.role)) throw new UnknotError('UK_POLICY_DENIED', `${approver} does not hold role ${delegation.role}`);
  const pub = publicKeyOf(privateKey);
  if (keyFingerprint(pub) !== keyFingerprint(reg.public_key)) throw new UnknotError('UK_POLICY_DENIED', `the unlocked key is not ${approver}'s registered key`);
  const row = {
    id: `DG-${randomId(5)}`,
    body: delegation,
    approver,
    key_fingerprint: keyFingerprint(pub),
    signature: signText(privateKey, statement(delegation, approver)),
    expires_at: delegation.expires_at,
    created_at: nowISO(),
  };
  ctx.store.tx(() => {
    ctx.store.insert('delegations', row);
    appendEvent(ctx, { type: 'delegation.approved', campaign_id: delegation.campaign_id, actor: actor ?? `human:${approver}`, payload: { delegation_id: row.id, delegation_hash: digest(delegation), scope: delegation.scope, kinds: delegation.kinds, max_risk: delegation.max_risk, caps: [delegation.max_changed_files, delegation.max_diff_lines] } });
  });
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
  else if (!verifyText(reg.public_key, statement(d.body, d.approver), d.signature)) reasons.push('signature does not verify');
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

/** Why the ledger cannot be trusted (empty when its hash chain and signatures verify against the audit key in UNKNOT_HOME). */
export function ledgerProblems(ctx) {
  let pub;
  try {
    pub = auditPublicKeyPem(ctx.projectId);
  } catch {
    return ['the ledger cannot be verified: no audit key for this project in UNKNOT_HOME'];
  }
  const r = verifyLedger(ctx.store, pub);
  return r.ok ? [] : [`the ledger is broken at event ${r.broken_at} (${r.reason})`];
}

/** Whether `name` can be a delegation's base branch: a local branch that exists, never an unknot/* slice branch. */
const baseProblem = (ctx, name) => {
  if (!name) return 'no base branch';
  if (/^unknot\//.test(name)) return `${name} is a slice branch, not a base branch`;
  if (git(ctx.root, ['check-ref-format', '--branch', name], { check: false }).status !== 0) return `${name} is not a branch name`;
  if (git(ctx.root, ['rev-parse', '-q', '--verify', `refs/heads/${name}^{commit}`], { check: false }).status !== 0) return `refs/heads/${name} does not exist`;
  return null;
};

/** Why this delegation's bounds do not cover the slice's plan (empty when they do). */
export function coverageProblems(ctx, d, slice, config) {
  const b = d.body;
  const problems = [];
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
 * Why the slice's worktree, branch and baseline, as git shows them, are not the ones Unknot made
 * (empty when they are). The slice row's `worktree`, `branch` and `baseline_commit` are only
 * claims: the worktree must be the linked worktree Unknot derives for this slice, on its branch,
 * with no commit of its own on top of the baseline (one, Unknot's acceptance commit, once ACCEPTED),
 * and the baseline must be the commit the slice started from, in the history of the signed base branch.
 * Anything that cannot be checked fails.
 */
export function anchorProblems(ctx, slice, d) {
  const problems = [];
  try {
    const real = (p) => realpathSync(p);
    const wt = real(slice.worktree);
    if (wt !== real(worktreePath(ctx, slice.id))) problems.push(`the slice worktree is not ${worktreePath(ctx, slice.id)}`);
    if (wt === real(ctx.root)) problems.push('the slice worktree is the main checkout');
    const gitDir = real(git(wt, ['rev-parse', '--absolute-git-dir']).stdout.trim());
    const common = real(git(ctx.root, ['rev-parse', '--absolute-git-dir']).stdout.trim());
    if (gitDir === common || real(git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim()) !== common) problems.push('the slice worktree is not a linked worktree of this repository');
    const branch = git(wt, ['symbolic-ref', '-q', '--short', 'HEAD'], { check: false }).stdout.trim();
    if (branch !== branchName(slice.id) || slice.branch !== branch) problems.push(`the slice worktree is on ${branch || 'a detached HEAD'}, not ${branchName(slice.id)}`);
    const head = git(wt, ['rev-parse', 'HEAD']).stdout.trim();
    const base = git(ctx.root, ['rev-parse', '--verify', '-q', `${slice.baseline_commit}^{commit}`], { check: false }).stdout.trim();
    if (!base) problems.push('the baseline is not a commit');
    else {
      const parent = git(wt, ['rev-parse', '-q', '--verify', 'HEAD^1'], { check: false }).stdout.trim();
      const accepted = slice.state === 'ACCEPTED' && parent === base && git(wt, ['rev-list', '--count', `${base}..HEAD`]).stdout.trim() === '1';
      if (head !== base && !accepted) problems.push('the slice worktree has commits on top of its baseline');
      // The anchor is the base branch the person signed, as a local branch: no remote-tracking ref or checkout state.
      const bad = baseProblem(ctx, d.body.base_branch);
      if (bad) problems.push(`the delegation's base branch cannot anchor the baseline: ${bad}`);
      else if (git(ctx.root, ['merge-base', '--is-ancestor', base, `refs/heads/${d.body.base_branch}`], { check: false }).status !== 0) problems.push(`the baseline is not in the history of ${d.body.base_branch}`);
      // And it is the commit the slice started from, as the ledger recorded it.
      const started = ctx.store.get("SELECT payload FROM events WHERE type = 'apply.started' AND slice_id = ? ORDER BY seq DESC LIMIT 1", slice.id);
      if (!started || JSON.parse(started.payload).baseline !== base) problems.push('the baseline is not the commit the slice started from');
    }
  } catch (e) {
    problems.push(`the slice worktree cannot be checked (${e.message})`);
  }
  return problems;
}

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
  const ledger = ledgerProblems(ctx);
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
  const anchors = anchorProblems(ctx, slice, d);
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

export function revokeDelegation(ctx, id, { reason, actor }) {
  const d = getDelegation(ctx, id);
  if (d.revoked_at) return d;
  ctx.store.tx(() => {
    ctx.store.run('UPDATE delegations SET revoked_at = ?, revoked_reason = ? WHERE id = ?', nowISO(), reason ?? null, id);
    appendEvent(ctx, { type: 'delegation.revoked', campaign_id: d.body.campaign_id, actor, payload: { delegation_id: id, reason: reason ?? null } });
  });
  return getDelegation(ctx, id);
}
