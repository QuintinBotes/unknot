// #506: a person's approver key signs the ledger head at every human action, and every
// human-signed row records the head it was signed at. An agent that reads the audit key and
// re-signs a rewritten chain no longer gets past ledgerProblems, `audit verify` or a delegation.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
delete process.env.CLAUDECODE;
delete process.env.CLAUDE_CODE_ENTRYPOINT;

const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { generateApproverKey, loadApproverKey, auditPrivateKey, signText } = await import('../../runtime/core/keys.mjs');
const { canonicalJSON, digest } = await import('../../runtime/core/canonical.mjs');
const { GENESIS, ledgerProblems } = await import('../../runtime/state/ledger.mjs');
const D = await import('../../runtime/policy/delegations.mjs');
const { finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { startRun, endRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');

const BIN = new URL('../../bin/unknot', import.meta.url).pathname;
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

async function project(name) {
  const dir = mkTmp(join(tmpdir(), `uk-cp-${name}-`));
  for (const d of ['src', 'test']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), 'export function total(items) {\n  let sum = 0;\n  for (const i of items) sum += i.price;\n  return sum;\n}\n');
  writeFileSync(join(dir, 'test/util.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../src/util.mjs';\ntest('t', () => assert.equal(total([{ price: 2 }]), 2));\n");
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey(name, 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', commands: { test_unit: ['node', '--test'] }, approvers: { [name]: { roles: ['code-owner'], public_key: pub } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'cfg');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Simplify totals', proposal: { slices: [{ objective: 'Use reduce in total', kind: 'code', scope: { include: ['src/util.mjs'] } }] } });
  const key = loadApproverKey(name, 'correct horse battery');
  return { dir, ctx, cfg, key, name, sid: slices[0].id };
}

/** What an agent holding the audit key could do: drop the append-only triggers, edit or delete events, re-sign every hash. */
function rewriteAndResign(ctx, { edit = () => {}, drop = () => false }) {
  const S = ctx.store;
  for (const t of ['events_append_only_u', 'events_append_only_d', 'events_append_only_i']) S.run(`DROP TRIGGER IF EXISTS ${t}`);
  const key = auditPrivateKey(ctx.projectId);
  const j = (v) => (v === null ? null : JSON.parse(v));
  let prev = GENESIS;
  for (const row of S.all('SELECT * FROM events ORDER BY seq')) {
    if (drop(row)) {
      S.run('DELETE FROM events WHERE seq = ?', row.seq);
      continue;
    }
    const payload = JSON.parse(row.payload);
    edit(row, payload);
    const body = { schema_version: row.schema_version, id: row.id, type: row.type, run_id: row.run_id, campaign_id: row.campaign_id, slice_id: row.slice_id, actor: row.actor, capability_id: row.capability_id, scope: j(row.scope), budget: j(row.budget), policy_decision: j(row.policy_decision), payload, at: row.at, prev_hash: prev };
    const hash = digest(body);
    S.run('UPDATE events SET payload = ?, prev_hash = ?, hash = ?, signature = ? WHERE seq = ?', canonicalJSON(payload), prev, hash, signText(key, hash), row.seq);
    prev = hash;
  }
}

const auditVerify = (dir) => spawnSync(process.execPath, [BIN, 'audit', 'verify', '--cwd', dir], { encoding: 'utf8', env: { ...process.env } });

test('a person-signed checkpoint and the head inside the signed delegation catch a re-signed rewrite', { timeout: 180_000 }, async () => {
  const t = await project('rewrite');
  const d = D.recordDelegation(t.ctx, { config: t.cfg.config, delegation: D.draftDelegation(t.ctx, { cfg: t.cfg, scope: ['src/**'], role: 'code-owner' }), approver: t.name, privateKey: t.key });
  const last = t.ctx.store.get('SELECT type, payload FROM events ORDER BY seq DESC LIMIT 1');
  assert.equal(last.type, 'ledger.checkpoint', 'the human action ends with a checkpoint');
  assert.equal(JSON.parse(last.payload).approver, t.name);
  assert.ok(D.getDelegation(t.ctx, d.id).body.ledger_head, 'the delegation signs the head it was made at');
  assert.deepEqual(ledgerProblems(t.ctx, t.cfg.config), []);
  assert.equal(auditVerify(t.dir).status, 0);

  // Rewrite the slice's planned risk (before the checkpoint), then re-sign the whole chain with the audit key.
  rewriteAndResign(t.ctx, { edit: (row, payload) => { if (row.type === 'slice.created') payload.risk = 'critical'; } });
  const problems = ledgerProblems(t.ctx, t.cfg.config);
  assert.match(problems.join(' '), /checkpoint .*no longer matches/);
  assert.match(problems.join(' '), new RegExp(`delegation ${d.id} signed the ledger`));
  const audit = auditVerify(t.dir);
  assert.equal(audit.status, 4, audit.stdout + audit.stderr);
  assert.match(audit.stdout, /LEDGER BROKEN/);

  // A delegated slice gets nowhere on the rewritten ledger.
  const run = startRun(t.ctx, { command: 'apply', actor: 'model:main', slice_id: t.sid, config: t.cfg.config, configDigest: t.cfg.digest });
  await startApply(t.ctx, { cfg: t.cfg, run, sliceId: t.sid, actor: 'model:main' }).catch(() => {});
  const slice = loadSlice(t.ctx, t.sid);
  if (slice.state === 'PATCHING') {
    writeFileSync(join(slice.worktree, 'src/util.mjs'), 'export function total(items) {\n  return items.reduce((sum, i) => sum + i.price, 0);\n}\n');
    await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run, sliceId: t.sid, actor: 'model:main' }), /ledger is broken/);
  }
  assert.notEqual(loadSlice(t.ctx, t.sid).state, 'ACCEPTED');
  endRun(t.ctx, run.id);
});

test('deleting a checkpoint and re-signing is caught by the next person-signed head; a revocation is signed after its event', { timeout: 180_000 }, async () => {
  const t = await project('delete');
  const d = D.recordDelegation(t.ctx, { config: t.cfg.config, delegation: D.draftDelegation(t.ctx, { cfg: t.cfg, scope: ['src/**'], role: 'code-owner' }), approver: t.name, privateKey: t.key });
  const first = t.ctx.store.get("SELECT seq FROM events WHERE type = 'ledger.checkpoint' ORDER BY seq LIMIT 1").seq;
  // A later human action: revoking with the key signs the head after the revocation event.
  D.revokeDelegation(t.ctx, d.id, { reason: 'done', actor: `human:${t.name}`, approver: t.name, privateKey: t.key, config: t.cfg.config });
  const tail = t.ctx.store.all('SELECT type FROM events ORDER BY seq DESC LIMIT 2').map((r) => r.type);
  assert.deepEqual(tail, ['ledger.checkpoint', 'delegation.revoked']);
  assert.deepEqual(ledgerProblems(t.ctx, t.cfg.config), []);
  // Delete the first checkpoint and re-chain: the numbering now has a gap.
  rewriteAndResign(t.ctx, { drop: (row) => row.seq === first });
  assert.match(ledgerProblems(t.ctx, t.cfg.config).join(' '), new RegExp(`event ${first} is missing`));
  // Renumber to close the gap as well: the later checkpoint no longer matches the chain.
  t.ctx.store.run('UPDATE events SET seq = seq + 1000000 WHERE seq > ?', first);
  t.ctx.store.run('UPDATE events SET seq = seq - 1000001 WHERE seq > 1000000');
  assert.match(ledgerProblems(t.ctx, t.cfg.config).join(' '), /checkpoint .*no longer matches/);
  assert.equal(auditVerify(t.dir).status, 4);
  // A revocation without the person's key is refused at the command; with someone else's key it is refused here.
  generateApproverKey('mallory', 'mallory-passphrase');
  assert.throws(() => D.revokeDelegation(t.ctx, D.recordDelegation(t.ctx, { config: t.cfg.config, delegation: D.draftDelegation(t.ctx, { cfg: t.cfg, scope: ['src/**'], role: 'code-owner' }), approver: t.name, privateKey: t.key }).id, { reason: 'x', actor: 'human:mallory', approver: 'mallory', privateKey: loadApproverKey('mallory', 'mallory-passphrase'), config: t.cfg.config }), /not a registered approver/);
});

test('an unsigned junk row cannot block the ledger check; a deleted event shows as a gap', { timeout: 120_000 }, async () => {
  const t = await project('junk');
  D.recordDelegation(t.ctx, { config: t.cfg.config, delegation: D.draftDelegation(t.ctx, { cfg: t.cfg, scope: ['src/**'], role: 'code-owner' }), approver: t.name, privateKey: t.key });
  t.ctx.store.insert('approvals', { id: 'AP-junk', slice_id: t.sid, stage: 'plan', role: 'code-owner', approver: t.name, key_fingerprint: 'x', binding: { ledger_head: { seq: 1, hash: 'sha256:junk' } }, binding_hash: 'x', signature: 'x', expires_at: '2000-01-01T00:00:00Z', created_at: '2000-01-01T00:00:00Z' });
  t.ctx.store.insert('lanes', { id: 'LN-junk', campaign_id: 'CMP-1', body: { ledger_head: { seq: 1, hash: 'sha256:junk' } }, approver: 'nobody', key_fingerprint: 'x', signature: 'x', expires_at: '2000-01-01T00:00:00Z', created_at: '2000-01-01T00:00:00Z' });
  assert.deepEqual(ledgerProblems(t.ctx, t.cfg.config), [], 'rows whose signature does not verify are not anchors');
  // A naive deletion (no re-chain) leaves a gap in the numbering.
  for (const tr of ['events_append_only_d']) t.ctx.store.run(`DROP TRIGGER IF EXISTS ${tr}`);
  t.ctx.store.run('DELETE FROM events WHERE seq = 2');
  assert.match(ledgerProblems(t.ctx, t.cfg.config).join(' '), /event 2 is missing/);
});
