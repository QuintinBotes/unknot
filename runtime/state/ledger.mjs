// The append-only event ledger (spec §6.1, §6.2, §16.3).
//
// Each event's hash covers the previous event's hash, so editing or deleting any row
// breaks every hash after it; each hash is also signed with the project's audit key, so
// rebuilding the whole chain requires that key. Current state everywhere else in the
// store is a projection that can be rebuilt from this table.

import { readFileSync } from 'node:fs';
import { canonicalJSON, digest, randomId } from '../core/canonical.mjs';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { approvalStatement, delegationStatement, laneStatement } from '../core/statements.mjs';
import { auditPrivateKey, auditPublicKeyPem, keyFingerprint, publicKeyOf, signText, verifyText } from '../core/keys.mjs';
import { verifyApprover } from '../core/webauthn.mjs';

export const EVENT_SCHEMA_VERSION = '1.0';
export const GENESIS = 'sha256:genesis';
const TYPE = /^[a-z]+(?:\.[a-z_]+)+$/;

const ACTOR = /^(human|model|runtime|hook|daemon|ci):[A-Za-z0-9@._:/-]{1,128}$/;

/**
 * Append one event. Every operation carries run, campaign, slice, scope, actor,
 * capability, budget and policy decision (spec §6.1); absent ones are recorded as null.
 */
export function appendEvent(ctx, event) {
  const { store, projectId } = ctx;
  if (!TYPE.test(event.type ?? '')) throw new UnknotError('UK_SCHEMA_INVALID', `bad event type ${event.type}`);
  if (!ACTOR.test(event.actor ?? '')) throw new UnknotError('UK_SCHEMA_INVALID', `bad event actor ${event.actor}`);
  return store.tx(() => {
    const prev = store.get('SELECT hash FROM events ORDER BY seq DESC LIMIT 1')?.hash ?? GENESIS;
    const body = {
      schema_version: EVENT_SCHEMA_VERSION,
      id: `ev-${randomId(8)}`,
      type: event.type,
      run_id: event.run_id ?? null,
      campaign_id: event.campaign_id ?? null,
      slice_id: event.slice_id ?? null,
      actor: event.actor,
      capability_id: event.capability_id ?? null,
      scope: event.scope ?? null,
      budget: event.budget ?? null,
      policy_decision: event.policy_decision ?? null,
      payload: event.payload ?? {},
      at: event.at ?? nowISO(),
      prev_hash: prev,
    };
    const hash = digest(body);
    let signature = null;
    if (projectId) signature = signText(auditPrivateKey(projectId), hash);
    store.insert('events', {
      ...body,
      scope: body.scope,
      budget: body.budget,
      policy_decision: body.policy_decision,
      payload: canonicalJSON(body.payload),
      hash,
      signature,
    });
    return { ...body, hash, signature };
  });
}

function rowToBody(row) {
  const j = (v) => (v === null ? null : JSON.parse(v));
  return {
    schema_version: row.schema_version,
    id: row.id,
    type: row.type,
    run_id: row.run_id,
    campaign_id: row.campaign_id,
    slice_id: row.slice_id,
    actor: row.actor,
    capability_id: row.capability_id,
    scope: j(row.scope),
    budget: j(row.budget),
    policy_decision: j(row.policy_decision),
    payload: JSON.parse(row.payload),
    at: row.at,
    prev_hash: row.prev_hash,
  };
}

export function readEvents(store, { runId, sliceId, type, afterSeq = 0, limit = 10_000 } = {}) {
  const where = ['seq > ?'];
  const params = [afterSeq];
  if (runId) where.push('run_id = ?'), params.push(runId);
  if (sliceId) where.push('slice_id = ?'), params.push(sliceId);
  if (type) where.push('type = ?'), params.push(type);
  return store
    .all(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY seq LIMIT ?`, ...params, limit)
    .map((row) => ({ seq: row.seq, ...rowToBody(row), hash: row.hash, signature: row.signature }));
}

/**
 * Recompute the chain. Returns the first broken link instead of throwing, so `doctor`
 * and the audit export can report exactly where tampering starts.
 */
export function verifyLedger(store, publicKeyPem) {
  let prev = GENESIS;
  let count = 0;
  for (const row of store.iterate('SELECT * FROM events ORDER BY seq')) {
    // Events are numbered without gaps: a deleted one shows even before the hashes are checked.
    if (row.seq !== count + 1) return { ok: false, count, broken_at: row.seq, reason: `event ${count + 1} is missing (seq jumps to ${row.seq})` };
    const body = rowToBody(row);
    if (body.prev_hash !== prev) return { ok: false, count, broken_at: row.seq, reason: 'prev_hash does not link' };
    const hash = digest(body);
    if (hash !== row.hash) return { ok: false, count, broken_at: row.seq, reason: 'hash does not match content' };
    if (publicKeyPem && !(row.signature && verifyText(publicKeyPem, row.hash, row.signature))) {
      return { ok: false, count, broken_at: row.seq, reason: 'signature invalid or missing' };
    }
    prev = row.hash;
    count++;
  }
  return { ok: true, count, head: prev };
}

export const CHECKPOINT_FORMAT = 'unknot-audit-checkpoint';

/** A checkpoint of a verified ledger, for the operator to store outside the agent's reach. */
export function ledgerCheckpoint(store, publicKeyPem) {
  if (!publicKeyPem) throw new UnknotError('UK_INTEGRITY', 'no audit public key: a checkpoint needs one to anchor signatures');
  const r = verifyLedger(store, publicKeyPem);
  if (!r.ok) throw new UnknotError('UK_INTEGRITY', `refusing to checkpoint a ledger that does not verify (broken at event ${r.broken_at}: ${r.reason})`);
  return { format: CHECKPOINT_FORMAT, version: 1, project_id: store.meta('project_id') ?? null, count: r.count, head: r.head, audit_public_key: publicKeyPem, at: nowISO() };
}

/** Read an anchor file; refuses anything that is not a well-formed checkpoint. */
export function readCheckpoint(path) {
  if (typeof path !== 'string' || !path) throw new UnknotError('UK_CONFIG_INVALID', '--anchor needs a path');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new UnknotError('UK_NOT_FOUND', `no anchor file ${path}`);
  }
  let a;
  try {
    a = JSON.parse(text);
  } catch {
    throw new UnknotError('UK_CONFIG_INVALID', 'anchor is not JSON');
  }
  if (a?.format !== CHECKPOINT_FORMAT || a.version !== 1 || !Number.isSafeInteger(a.count) || a.count < 0 || typeof a.head !== 'string' || typeof a.audit_public_key !== 'string' || !a.audit_public_key) {
    throw new UnknotError('UK_CONFIG_INVALID', 'anchor is not an Unknot audit checkpoint');
  }
  return a;
}

/**
 * Verify the ledger against an independent anchor: every signature under the anchored key,
 * and the anchored head at the anchored position. The anchor, not the store, is the trust
 * root, so an attacker who rewrites the store (even holding the audit key) cannot pass.
 * `reason` is one of 'key', 'rewritten', 'truncated'.
 */
export function verifyAgainstAnchor(store, anchor) {
  const fail = (reason, detail) => ({ ok: false, reason, detail });
  if (store.meta('audit_public_key') !== anchor.audit_public_key) return fail('key', 'the ledger is signed under a different audit key than the anchored one');
  const r = verifyLedger(store, anchor.audit_public_key);
  if (!r.ok) return fail('rewritten', `broken at event ${r.broken_at}: ${r.reason}`);
  if (r.count < anchor.count) return fail('truncated', `the ledger has ${r.count} events but the anchor recorded ${anchor.count}`);
  const at = anchor.count === 0 ? GENESIS : store.get('SELECT hash FROM events ORDER BY seq LIMIT 1 OFFSET ?', anchor.count - 1).hash;
  if (at !== anchor.head) return fail('rewritten', `event ${anchor.count} is not the anchored head`);
  return { ok: true, count: r.count, head: r.head, anchored: { count: anchor.count, head: anchor.head } };
}

// Human checkpoints (#506). The audit key signs every event, so an agent that can read it could
// rewrite and re-sign the whole chain. A person's approver key cannot be read that way: it is
// passphrase-protected and unlocked only in a human terminal. So every human action that unlocks it
// also signs the ledger head with it, as a `ledger.checkpoint` event, and every human-signed row
// (approvals, lanes, delegations) carries the head it was signed at inside its signed statement.
// The chain must still have that hash at that seq; a rewrite at or before it fails, re-signed or not.

/** The newest event's seq and hash (seq 0 and the genesis hash for an empty ledger). */
export function ledgerHead(store) {
  const row = store.get('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1');
  return row ? { seq: row.seq, hash: row.hash } : { seq: 0, hash: GENESIS };
}

const checkpointStatement = ({ seq, hash, approver }) => canonicalJSON({ purpose: 'unknot-ledger-checkpoint-v1', seq, hash, approver });

/**
 * Sign the ledger head with a person's unlocked approver key, after the events of their action, so a
 * later rewrite of anything up to here fails even when the audit key re-signs the chain.
 */
export function signCheckpoint(ctx, { approver, privateKey, actor }) {
  const head = ledgerHead(ctx.store);
  const signature = signText(privateKey, checkpointStatement({ ...head, approver }));
  return appendEvent(ctx, { type: 'ledger.checkpoint', actor: actor ?? `human:${approver}`, payload: { ...head, approver, key_fingerprint: keyFingerprint(publicKeyOf(privateKey)), signature } });
}

/**
 * Why the chain no longer matches what people signed (empty when it does): every checkpoint whose
 * signer is a registered approver and whose signature verifies against that approver's registered
 * key, and the head recorded in every approval, lane and delegation row, must name a hash the chain
 * still has at that seq. Checkpoints are found by scanning the events. A row whose recorded head an
 * agent edited no longer verifies against its own signature: such a row approves nothing and is skipped here.
 */
export function humanAnchorProblems(store, config) {
  const hashes = new Map([[0, GENESIS]]);
  for (const row of store.iterate('SELECT seq, hash FROM events ORDER BY seq')) hashes.set(row.seq, row.hash);
  const problems = [];
  const check = (what, head) => {
    if (head && hashes.get(head.seq) !== head.hash) problems.push(`${what} signed the ledger at event ${head.seq}, and the chain there no longer matches`);
  };
  for (const row of store.iterate("SELECT seq, payload FROM events WHERE type = 'ledger.checkpoint' ORDER BY seq")) {
    const p = JSON.parse(row.payload);
    const key = config?.approvers?.[p.approver]?.public_key;
    if (key && typeof p.signature === 'string' && verifyText(key, checkpointStatement(p), p.signature)) check(`${p.approver}'s checkpoint (event ${row.seq})`, p);
  }
  // Only rows a registered approver's key signed: a row that does not verify approves nothing, and
  // must not be able to block everything else with a junk head either.
  const signed = (approver, text, signature) => verifyApprover(config?.approvers?.[approver], text, signature);
  for (const r of store.all('SELECT id, role, approver, binding, signature FROM approvals')) {
    const binding = JSON.parse(r.binding);
    if (binding.ledger_head && signed(r.approver, approvalStatement(binding, r.role, r.approver), r.signature)) check(`approval ${r.id}`, binding.ledger_head);
  }
  for (const [table, what, text] of [['lanes', 'lane', laneStatement], ['delegations', 'delegation', delegationStatement]]) {
    for (const r of store.all(`SELECT id, approver, body, signature FROM ${table}`)) {
      const body = JSON.parse(r.body);
      if (body.ledger_head && signed(r.approver, text(body, r.approver), r.signature)) check(`${what} ${r.id}`, body.ledger_head);
    }
  }
  for (const r of store.all("SELECT slice_id, record FROM evidence WHERE json_extract(record, '$.kind') = 'human' AND json_extract(record, '$.ledger_head') IS NOT NULL")) {
    const a = JSON.parse(r.record);
    const statement = canonicalJSON({ obligation: a.obligation, slice: r.slice_id, diff_hash: a.diff_hash, result: a.verdict, note: a.note, approver: a.approver, purpose: 'unknot-attestation-v1', ledger_head: a.ledger_head });
    if (signed(a.approver, statement, a.signature)) check(`attestation ${a.id}`, a.ledger_head);
  }
  return problems;
}

/**
 * Why the ledger cannot be trusted (empty when it can): its hash chain and signatures verify against
 * the audit key in UNKNOT_HOME, and it still matches every head a person signed (`config` names the
 * registered approvers whose checkpoints count).
 */
export function ledgerProblems(ctx, config) {
  let pub;
  try {
    pub = auditPublicKeyPem(ctx.projectId);
  } catch {
    return ['the ledger cannot be verified: no audit key for this project in UNKNOT_HOME'];
  }
  const r = verifyLedger(ctx.store, pub);
  if (!r.ok) return [`the ledger is broken at event ${r.broken_at} (${r.reason})`];
  return humanAnchorProblems(ctx.store, config).map((p) => `the ledger is broken: ${p}`);
}
