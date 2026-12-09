// `unknot setup` (#647): one terminal step that registers the person as an approver for every
// role the approval rules name and accepts the configuration. An agent's shell cannot run it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { newApprovers, setupRoles, withApprover } from '../../../runtime/cli/commands/setup.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

test('the approver gets every role the approval rules name, the proposal\'s own rules included', () => {
  assert.deepEqual(setupRoles({}), ['code-owner', 'affected-owner', 'specialist-owner']);
  assert.deepEqual(setupRoles({ approvals: { high: ['code-owner', 'security-owner'] } }), ['code-owner', 'affected-owner', 'security-owner', 'specialist-owner']);
});

test('the new credential replaces any key or passkey already under that name (it may be planted)', () => {
  const p = withApprover({ mode: 'plan', approvers: { alice: { roles: ['data-owner'], public_key: 'K', passkey: { alg: -8 } }, bob: { roles: ['x'] } } }, 'alice', ['code-owner'], { passkey: { alg: -7 } });
  assert.deepEqual(p.approvers.alice, { roles: ['data-owner', 'code-owner'], passkey: { alg: -7 } });
  assert.deepEqual(withApprover({ approvers: { alice: { roles: [], passkey: { alg: -7 } } } }, 'alice', ['r'], { public_key: 'K' }).approvers.alice, { roles: ['r'], public_key: 'K' });
  assert.deepEqual(p.approvers.bob, { roles: ['x'] });
  assert.equal(p.mode, 'plan');
});

test('approvers a proposal adds beyond the person and the accepted config are named', () => {
  assert.deepEqual(newApprovers({ approvers: { me: {}, bob: {}, eve: {} } }, { approvers: { bob: {} } }, 'me'), ['eve']);
  assert.deepEqual(newApprovers({ approvers: { me: {}, eve: {} } }, null, 'me'), ['eve']);
});

test('setup refuses without an interactive terminal, so an agent cannot register itself', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-setup-'));
  let err = '';
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, '../../../bin/unknot'), 'setup', '--as', 'alice'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, UNKNOT_HOME: join(dir, 'home') } });
  } catch (e) {
    err = String(e.stderr);
  }
  assert.match(err, /UK_POLICY_DENIED/);
});
