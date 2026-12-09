// Approvals (spec §16.3, §20). An approval is an Ed25519 signature by a registered
// approver over the exact thing approved: commit, slice version and digest, diff hash,
// infra plan hash and state serial, policy digest, environment and expiry. Any material
// change produces a different binding, so the old signature simply stops matching.

import { canonicalJSON, digest, randomId } from '../core/canonical.mjs';
import { addMs, now, nowISO, parseDuration } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { keyFingerprint, publicKeyOf, signText } from '../core/keys.mjs';
import { passkeyFingerprint, verifyApprover } from '../core/webauthn.mjs';
import { approvalStatement } from '../core/statements.mjs';
import { appendEvent, GENESIS, ledgerHead, signCheckpoint } from '../state/ledger.mjs';

/** The role a proven deletion needs by default: satisfied by any registered approver. */
export const ANY_APPROVER = 'any-approver';
/** Whether a registered approver may sign as `role` (any registered approver may as ANY_APPROVER). */
export const holdsRole = (reg, role) => Boolean(reg) && (role === ANY_APPROVER || reg.roles.includes(role));

export const STAGES = Object.freeze(['plan', 'change', 'rollback']);

/** The digest of a slice's approvable content: everything except its lifecycle fields. */
export function sliceDigest(body) {
  const { status, state, approvals_recorded, updated_at, ...rest } = body;
  return digest(rest);
}

export function bindingFor({ slice, stage, commit, policyDigest, diffHash = null, planHash = null, stateSerial = null, environment = 'local', expiry = '72h', guidanceDigests = null }) {
  if (!STAGES.includes(stage)) throw new UnknotError('UK_SCHEMA_INVALID', `bad approval stage ${stage}`);
  if (stage !== 'plan' && !diffHash) throw new UnknotError('UK_APPROVAL_REQUIRED', `${stage} approval needs a diff hash`);
  return {
    commit,
    slice_id: slice.id,
    slice_version: slice.body.version ?? 1,
    slice_digest: sliceDigest(slice.body),
    ...(slice.body.transform && { transform: slice.body.transform }),
    diff_hash: diffHash,
    plan_hash: planHash,
    state_serial: stateSerial,
    policy_digest: policyDigest,
    environment,
    stage,
    // Content of the guidance files the slice's convention report came from (null before reports existed).
    ...(guidanceDigests && { guidance_digests: guidanceDigests }),
    expires_at: addMs(nowISO(), parseDuration(expiry)),
  };
}

const statement = approvalStatement;

/** Refuse unless `privateKey` is the registered key of approver `approver`. */
export function assertRegisteredKey(config, approver, privateKey) {
  const reg = config?.approvers?.[approver];
  if (!reg) throw new UnknotError('UK_POLICY_DENIED', `${approver} is not a registered approver in .unknot/config.yaml`);
  if (!reg.public_key || keyFingerprint(publicKeyOf(privateKey)) !== keyFingerprint(reg.public_key)) throw new UnknotError('UK_POLICY_DENIED', `the unlocked key is not ${approver}'s registered key`);
}

/** `textOf()` for `body` signed at the current ledger head (#506): the statement a person signs. */
export function anchoredText(ctx, body, textOf) {
  body.ledger_head = ledgerHead(ctx.store);
  return textOf();
}

/**
 * The signature `approver` (config entry `reg`) gives `body`, whose statement is `textOf()`, and its
 * key fingerprint. With `privateKey` (unlocked with a passphrase on a TTY) the statement is signed
 * here, at the current ledger head (#506). Otherwise `signature` is a passkey assertion the person
 * made over the statement on Unknot's page (#647), at the head `body.ledger_head` names; events may
 * be added while they confirm, but that head must still be in the chain. Throws when it does not verify.
 */
export function approverSignature(ctx, { reg, approver, body, textOf, privateKey, signature, details }) {
  if (privateKey) {
    const pub = publicKeyOf(privateKey);
    if (!reg.public_key || keyFingerprint(pub) !== keyFingerprint(reg.public_key)) throw new UnknotError('UK_POLICY_DENIED', `the unlocked key is not ${approver}'s registered key`);
    return { signature: signText(privateKey, anchoredText(ctx, body, textOf)), fingerprint: keyFingerprint(pub) };
  }
  if (!reg.passkey) throw new UnknotError('UK_POLICY_DENIED', `${approver} has no registered passkey`);
  const at = body.ledger_head;
  const hash = at?.seq === 0 ? GENESIS : ctx.store.get('SELECT hash FROM events WHERE seq = ?', at?.seq ?? -1)?.hash;
  if (!at || hash !== at.hash) throw new UnknotError('UK_STATE_CONFLICT', `the ledger ${approver} signed at is no longer in the chain; nothing recorded, approve again`, details);
  if (!verifyApprover(reg, textOf(), signature)) throw new UnknotError('UK_POLICY_DENIED', `the passkey signature is not ${approver}'s over this statement; nothing recorded`, details);
  return { signature, fingerprint: passkeyFingerprint(reg.passkey) };
}

/**
 * Record an approval. Either the private key comes from an approver key unlocked with a passphrase
 * on a TTY (see cli/approve), and the runtime never sees the passphrase; or `signature` is the
 * passkey assertion a person made over anchoredText (#647), verified here before anything is kept.
 */
export function recordApproval(ctx, { config, slice, binding, role, approver, privateKey, signature: passkeySig, actor }) {
  const reg = config.approvers?.[approver];
  if (!reg) throw new UnknotError('UK_POLICY_DENIED', `${approver} is not a registered approver in .unknot/config.yaml`);
  if (!holdsRole(reg, role)) throw new UnknotError('UK_POLICY_DENIED', `${approver} does not hold role ${role}`);
  if (slice.body.proposed_by && slice.body.proposed_by === `human:${approver}` && ['high', 'critical'].includes(slice.risk)) {
    throw new UnknotError('UK_POLICY_DENIED', `${approver} proposed ${slice.id}; a ${slice.risk}-risk slice needs a different approver`);
  }
  const { signature, fingerprint } = approverSignature(ctx, { reg, approver, body: binding, textOf: () => statement(binding, role, approver), privateKey, signature: passkeySig, details: { slice_id: slice.id } });
  const row = {
    id: `AP-${randomId(5)}`,
    slice_id: slice.id,
    stage: binding.stage,
    role,
    approver,
    key_fingerprint: fingerprint,
    binding,
    binding_hash: digest(binding),
    signature,
    expires_at: binding.expires_at,
    created_at: nowISO(),
  };
  ctx.store.tx(() => {
    ctx.store.insert('approvals', row);
    appendEvent(ctx, {
      type: 'approval.recorded',
      slice_id: slice.id,
      campaign_id: slice.campaign_id,
      actor: actor ?? `human:${approver}`,
      payload: { approval_id: row.id, stage: binding.stage, role, binding_hash: row.binding_hash },
    });
  });
  // A passkey approval is one tap: its binding already anchors the ledger head (#506).
  if (privateKey) signCheckpoint(ctx, { approver, privateKey, actor });
  return row;
}

/** The guidance files whose content digest differs between two bindings' `guidance_digests`. */
export function conventionChanges(bound, current) {
  if (!bound && !current) return [];
  const a = bound ?? {};
  const b = current ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => (a[f] ?? null) !== (b[f] ?? null)).sort();
}

const BOUND_FIELDS = ['commit', 'slice_id', 'slice_version', 'slice_digest', 'diff_hash', 'plan_hash', 'state_serial', 'policy_digest', 'environment', 'stage'];

/** Why a bound approval no longer matches the current binding; empty when it still does. */
export function bindingStaleReasons(binding, current) {
  const reasons = [];
  if ((binding.transform || current.transform) && canonicalJSON(binding.transform ?? null) !== canonicalJSON(current.transform ?? null)) reasons.push('transform changed');
  for (const f of BOUND_FIELDS) if ((binding[f] ?? null) !== (current[f] ?? null)) reasons.push(`${f} changed`);
  for (const file of conventionChanges(binding.guidance_digests, current.guidance_digests)) reasons.push(`conventions changed (${file})`);
  if (!(new Date(binding.expires_at) > now())) reasons.push('expired');
  return reasons;
}

/**
 * Evaluate approvals for a stage against the current binding.
 * @returns {{satisfied: boolean, valid: object[], stale: {id: string, reasons: string[]}[], missing_roles: string[], approvers: number, needed: {roles: string[], min_approvers: number}}}
 */
export function evaluateApprovals(ctx, { config, slice, current, needed, inherited = null, requiredGrant = null, delegated = null }) {
  const query = 'SELECT * FROM approvals WHERE slice_id = ? AND stage = ? AND revoked_at IS NULL';
  const rows = ctx.store.all(query, slice.id, current.stage);
  if (inherited) rows.push(...ctx.store.all(query, inherited.sliceId, current.stage));
  const valid = [];
  const stale = [];
  for (const r of rows) {
    const binding = JSON.parse(r.binding);
    const reasons = [];
    const reg = config.approvers?.[r.approver];
    // A row recorded under a delegation (#496) carries the delegation's signature over its bounds;
    // it counts only while the caller re-derives that the bounds still cover this slice and diff.
    if (binding.delegation_id) reasons.push(...(delegated ? delegated(r, binding) : ['a delegated approval is not checked here']));
    else if (!reg) reasons.push('approver no longer registered');
    else if (!holdsRole(reg, r.role)) reasons.push('approver no longer holds the role');
    else if (!verifyApprover(reg, statement(binding, r.role, r.approver), r.signature)) reasons.push('signature does not verify');
    const carried = r.slice_id !== slice.id;
    if ((carried || requiredGrant) && binding.transform_rebase !== (carried ? inherited.grant : requiredGrant)) reasons.push('approval covers only the original base');
    reasons.push(...bindingStaleReasons(binding, carried ? inherited.binding : current));
    if (reasons.length) stale.push({ id: r.id, role: r.role, approver: r.approver, reasons });
    else valid.push({ id: r.id, role: r.role, approver: r.approver, ...(carried && { from_slice: r.slice_id }), ...(binding.delegation_id && { delegation: binding.delegation_id }) });
  }
  const covered = new Set(valid.map((v) => v.role));
  const missing = needed.roles.filter((role) => !covered.has(role));
  const people = new Set(valid.map((v) => v.approver)).size;
  return {
    satisfied: missing.length === 0 && people >= needed.min_approvers,
    valid,
    stale,
    missing_roles: missing,
    approvers: people,
    needed,
  };
}

/** Revoke every live approval of a slice (any stage) after a material change. */
export function invalidateApprovals(ctx, slice, reason, actor = 'runtime:unknot') {
  const rows = ctx.store.all('SELECT id, stage FROM approvals WHERE slice_id = ? AND revoked_at IS NULL', slice.id);
  if (!rows.length) return 0;
  ctx.store.tx(() => {
    for (const r of rows) {
      ctx.store.run('UPDATE approvals SET revoked_at = ?, revoked_reason = ? WHERE id = ?', nowISO(), reason, r.id);
    }
    appendEvent(ctx, { type: 'approval.invalidated', slice_id: slice.id, actor, payload: { reason, approvals: rows.map((r) => r.id) } });
  });
  return rows.length;
}
