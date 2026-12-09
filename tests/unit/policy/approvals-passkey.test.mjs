// recordApproval with a passkey signature (#647): verified before it is kept, at a ledger head
// that is still in the chain; events added while the person confirms do not void it.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { makePasskey } from '../../helpers/passkey.mjs';
import { anchoredText, bindingFor, recordApproval } from '../../../runtime/policy/approvals.mjs';
import { approvalStatement, laneStatement } from '../../../runtime/core/statements.mjs';
import { recordLane } from '../../../runtime/policy/lanes.mjs';
import { appendEvent } from '../../../runtime/state/ledger.mjs';

after(() => K.cleanup());

function setup() {
  const p = K.makeProject({ config: 'version: 1\nmode: plan\n' });
  const pk = makePasskey();
  const config = { approvers: { alice: { roles: ['code-owner'], passkey: pk.passkey }, bob: { roles: ['code-owner'], public_key: 'x' } } };
  const slice = { id: 'UK-0001', campaign_id: 'CMP-1', risk: 'low', body: { id: 'UK-0001', version: 1, objective: 'o', scope: { include: ['a.js'] } } };
  const binding = bindingFor({ slice, stage: 'plan', commit: 'c0ffee', policyDigest: 'sha256:p' });
  return { p, pk, config, slice, binding };
}

test('a passkey approval is kept with its fingerprint and no checkpoint, also after the ledger moved on', () => {
  const { p, pk, config, slice, binding } = setup();
  const text = anchoredText(p.ctx, binding, () => approvalStatement(binding, 'code-owner', 'alice'));
  appendEvent(p.ctx, { type: 'run.started', actor: 'model:main', payload: {} }); // the agent kept working
  const row = recordApproval(p.ctx, { config, slice, binding, role: 'code-owner', approver: 'alice', signature: pk.assert(text) });
  assert.match(row.key_fingerprint, /^sha256:/);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM events WHERE type = 'ledger.checkpoint'").n, 0);
});

test('a signature over another statement, a head no longer in the chain, or an approver without a passkey records nothing', () => {
  const { p, pk, config, slice, binding } = setup();
  const text = anchoredText(p.ctx, binding, () => approvalStatement(binding, 'code-owner', 'alice'));
  assert.throws(() => recordApproval(p.ctx, { config, slice, binding, role: 'code-owner', approver: 'alice', signature: pk.assert(`${text}x`) }), /UK_POLICY_DENIED|not alice's/);
  assert.throws(() => recordApproval(p.ctx, { config, slice, binding, role: 'code-owner', approver: 'alice', signature: makePasskey().assert(text) }), /not alice's/);
  assert.throws(() => recordApproval(p.ctx, { config, slice, binding: { ...binding, ledger_head: { seq: 99, hash: 'sha256:x' } }, role: 'code-owner', approver: 'alice', signature: pk.assert(text) }), /no longer in the chain/);
  assert.throws(() => recordApproval(p.ctx, { config, slice, binding, role: 'code-owner', approver: 'bob', signature: pk.assert(text) }), /no registered passkey/);
  assert.equal(p.ctx.store.get('SELECT count(*) AS n FROM approvals').n, 0);
});

test('a lane signed with a passkey is kept without a checkpoint; another key or statement records nothing', () => {
  const { p, pk, config } = setup();
  const lane = { campaign_id: 'CMP-1', slices: { 'UK-0001': {} }, role: 'code-owner', kinds: ['deletion'], max_changed_files: 2, max_diff_lines: 40, expires_at: '2099-01-01T00:00:00.000Z' };
  const text = anchoredText(p.ctx, lane, () => laneStatement(lane, 'alice'));
  assert.throws(() => recordLane(p.ctx, { config, lane, approver: 'alice', signature: makePasskey().assert(text) }), /not alice's/);
  const row = recordLane(p.ctx, { config, lane, approver: 'alice', signature: pk.assert([text, 'another statement']) });
  assert.match(row.id, /^LN-/);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM events WHERE type = 'ledger.checkpoint'").n, 0);
});
