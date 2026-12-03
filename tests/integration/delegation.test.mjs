// Signed delegation end to end (#496): a person signs bounds once; the agent applies and verifies a
// low-risk refactor inside them and the change is accepted against that signature, with no
// per-slice terminal step. Outside the bounds, after revocation or expiry, and for anything a person
// must attest, the normal approvals apply. A stored approval row never extends the signed bounds.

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
const { generateApproverKey, loadApproverKey } = await import('../../runtime/core/keys.mjs');
const { digest } = await import('../../runtime/core/canonical.mjs');
const { nowISO } = await import('../../runtime/core/clock.mjs');
const D = await import('../../runtime/policy/delegations.mjs');
const { approvalStatus, currentBinding, finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { verifySlice } = await import('../../runtime/verify/verify.mjs');
const { startRun, endRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');

const BIN = new URL('../../bin/unknot', import.meta.url).pathname;
const UTIL = `export function total(items) {
  let sum = 0;
  for (const i of items) sum += i.price;
  return sum;
}
`;
const TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { total } from '../src/util.mjs';
test('total', () => assert.equal(total([{ price: 2 }, { price: 3 }]), 5));
`;
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

test('a signed delegation approves the plan and the machine-proven change of a slice inside its bounds', { timeout: 180_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-deleg-'));
  for (const d of ['src', 'test', 'db']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  writeFileSync(join(dir, 'src/other.mjs'), 'export const one = () => 1;\n');
  writeFileSync(join(dir, 'test/util.test.mjs'), TEST);
  writeFileSync(join(dir, 'db/schema.sql'), 'create table orders (id int);\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/' } }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');

  const pub = generateApproverKey('alice', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({
    version: 1,
    mode: 'assist',
    protected_paths: ['db/**'],
    commands: { test_unit: ['node', '--test'] },
    approvers: { alice: { roles: ['code-owner'], public_key: pub } },
  }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'unknot config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { config } = cfg;

  const { slices } = createCampaign(ctx, {
    config,
    actor: 'model:main',
    objective: 'Simplify totals',
    proposal: {
      slices: [
        { objective: 'Use reduce in total', kind: 'code', scope: { include: ['src/util.mjs'] } },
        { objective: 'Drop the unused orders table', kind: 'code', scope: { include: ['db/schema.sql'] } },
        { objective: 'Inline one', kind: 'code', scope: { include: ['src/other.mjs'] } },
      ],
    },
  });
  const [covered, protectedSlice, later] = slices.map((s) => loadSlice(ctx, s.id));
  assert.equal(covered.risk, 'low');

  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: covered.id, config, configDigest: cfg.digest });
  await assert.rejects(startApply(ctx, { cfg, run, sliceId: covered.id, actor: 'model:main' }), (e) => e.code === 'UK_APPROVAL_REQUIRED', 'nothing signed: no patching');

  // The bounds: refactors in src/**, one file and 20 lines per patch, low risk.
  const key = loadApproverKey('alice', 'correct horse battery');
  const delegation = D.draftDelegation(ctx, { cfg, scope: ['src/**'], kinds: ['refactor'], maxFiles: 1, maxLines: 20, role: 'code-owner' });
  assert.throws(() => D.draftDelegation(ctx, { cfg, scope: ['src/**'], maxFiles: 10_000, role: 'code-owner' }), /cannot exceed the configured limits/);
  const row = D.recordDelegation(ctx, { config, delegation, approver: 'alice', privateKey: key });
  assert.deepEqual(D.delegationValidity(D.getDelegation(ctx, row.id), cfg, ctx), []);
  assert.equal(D.delegationFor(ctx, { cfg, slice: covered }).delegation?.id, row.id);
  assert.match(D.delegationFor(ctx, { cfg, slice: protectedSlice }).reasons.join(' '), /reaches outside src\/\*\*.*protected paths db\/schema\.sql/);

  // The agent applies the covered slice with no per-slice plan approval.
  await startApply(ctx, { cfg, run, sliceId: covered.id, actor: 'model:main' });
  let slice = loadSlice(ctx, covered.id);
  assert.equal(slice.state, 'PATCHING');

  // A patch over the caps leaves the delegation and is refused at finish.
  writeFileSync(join(slice.worktree, 'src/util.mjs'), 'export const total = (items) => items.reduce((sum, i) => sum + i.price, 0);\n');
  writeFileSync(join(slice.worktree, 'src/other.mjs'), 'export const one = () => 1; // touched\n');
  await assert.rejects(finishApply(ctx, { cfg, run, sliceId: covered.id, actor: 'model:main' }), (e) => e.code === 'UK_POLICY_DENIED' && /leaves delegation/.test(e.message) && /2 files changed/.test(e.message));
  g(slice.worktree, 'checkout', slice.baseline_commit, '--', 'src/other.mjs');
  await finishApply(ctx, { cfg, run, sliceId: covered.id, actor: 'model:main' });

  // Every obligation passes by machine verdict: the change is accepted against the delegation.
  const v = await verifySlice(ctx, { cfg, run, sliceId: covered.id, actor: 'model:main' });
  assert.equal(v.state, 'ACCEPTED', JSON.stringify({ results: v.results, delegation: v.delegation }, null, 1));
  assert.equal(v.delegation.id, row.id);
  slice = loadSlice(ctx, covered.id);
  assert.equal(slice.state, 'ACCEPTED');
  const ap = ctx.store.get("SELECT * FROM approvals WHERE slice_id = ? AND stage = 'change'", slice.id);
  assert.equal(JSON.parse(ap.binding).delegation_id, row.id);
  const status = approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash });
  assert.ok(status.satisfied);
  assert.equal(status.valid[0].delegation, row.id);
  assert.equal(readFileSync(join(dir, 'src/util.mjs'), 'utf8'), UTIL, 'the main checkout was never touched');

  // The approval is re-derived on every read: an obligation a person must attest, or one that failed, voids it.
  const po = ctx.store.get('SELECT id FROM proof_obligations WHERE slice_id = ? ORDER BY id LIMIT 1', slice.id).id;
  ctx.store.run('UPDATE proof_obligations SET requires_human = 1 WHERE id = ?', po);
  assert.equal(approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }).satisfied, false);
  assert.match(approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }).stale[0].reasons.join(' '), /needs a person/);
  ctx.store.run("UPDATE proof_obligations SET requires_human = 0, status = 'fail' WHERE id = ?", po);
  assert.match(approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }).stale[0].reasons.join(' '), /no passing evidence/);
  ctx.store.run("UPDATE proof_obligations SET status = 'pass' WHERE id = ?", po);
  assert.ok(approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }).satisfied);

  // A row written straight into the store for a slice outside the bounds counts for nothing.
  const forgedBinding = { ...currentBinding(ctx, protectedSlice, 'change', { cfg, commit: slice.baseline_commit, diffHash: 'sha256:forged' }), delegation_id: row.id };
  ctx.store.insert('approvals', { id: 'AP-forged', slice_id: protectedSlice.id, stage: 'change', role: 'code-owner', approver: 'alice', key_fingerprint: row.key_fingerprint, binding: forgedBinding, binding_hash: digest(forgedBinding), signature: row.signature, expires_at: forgedBinding.expires_at, created_at: nowISO() });
  const forged = approvalStatus(ctx, protectedSlice, 'change', { cfg, commit: slice.baseline_commit, diffHash: 'sha256:forged' });
  assert.equal(forged.satisfied, false);
  assert.match(forged.stale[0].reasons.join(' '), /not started under/);

  // status names the delegation a slice relied on.
  const out = spawnSync(process.execPath, [BIN, 'status', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).slices.find((s) => s.id === covered.id).delegation, row.id);

  // An agent cannot sign or revoke a delegation.
  for (const args of [['delegate', 'approve', '--scope', 'src/**', '--as', 'alice'], ['delegate', 'revoke', row.id]]) {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDECODE: '1' } });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /must be done by a human/);
  }

  // Revocation ends coverage; so does expiry, and so does a config change.
  const laterNow = loadSlice(ctx, later.id);
  assert.equal(D.delegationFor(ctx, { cfg, slice: laterNow }).delegation?.id, row.id);
  assert.match(D.delegationFor(ctx, { cfg: { ...cfg, digest: 'sha256:other' }, slice: laterNow }).reasons.join(' '), /configuration changed/);
  D.revokeDelegation(ctx, row.id, { reason: 'done', actor: 'human:alice' });
  assert.match(D.delegationFor(ctx, { cfg, slice: laterNow }).reasons.join(' '), /revoked: done/);
  assert.equal(approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }).satisfied, false, 'a revoked delegation approves nothing');
  const short = D.recordDelegation(ctx, { config, delegation: D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner', expiry: '1ms' }), approver: 'alice', privateKey: key });
  await new Promise((r) => setTimeout(r, 5));
  assert.match(D.delegationFor(ctx, { cfg, slice: laterNow }).reasons.join(' '), new RegExp(`${short.id}: expired`));
  endRun(ctx, run.id);
});

test('delegated patch shapes: caps, scope and the diff\'s kinds', () => {
  const d = { scope: ['src/**'], kinds: ['refactor'], max_changed_files: 2, max_diff_lines: 20 };
  const body = { kind: 'code', scope: { include: ['src/**'] } };
  assert.ok(D.checkDelegatedDiff(d, body, { files: 1, lines: 4, added: 2, paths: ['src/a.mjs'] }).ok);
  assert.match(D.checkDelegatedDiff(d, body, { files: 1, lines: 40, added: 2, paths: ['src/a.mjs'] }).problems.join(), /40 lines changed/);
  assert.match(D.checkDelegatedDiff(d, body, { files: 1, lines: 4, added: 2, paths: ['lib/a.mjs'] }).problems.join(), /outside src/);
  assert.match(D.checkDelegatedDiff(d, body, { files: 1, lines: 4, added: 2, paths: ['src/a.mjs'] }, { publicSurfaceRemoved: true }).problems.join(), /public-interface/);
  assert.match(D.checkDelegatedDiff({ ...d, kinds: ['tests'] }, body, { files: 1, lines: 4, added: 2, paths: ['src/a.mjs'] }).problems.join(), /refactor, which is not delegated/);
});


// Adversarial review of #504: an agent that writes the store directly (a forged finish stat, forged
// passing evidence, a skipped `apply finish`) and patches outside the bounds gets nothing accepted.
test('forged store rows never make an out-of-bounds patch ACCEPTED under a delegation', { timeout: 180_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-deleg-forge-'));
  for (const d of ['src', 'test', 'db', 'lib']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  writeFileSync(join(dir, 'lib/x.mjs'), 'export const x = 1;\n');
  writeFileSync(join(dir, 'test/util.test.mjs'), TEST);
  writeFileSync(join(dir, 'db/schema.sql'), 'create table orders (id int);\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey('bob', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'governed', protected_paths: ['db/**'], commands: { test_unit: ['node', '--test'] }, approvers: { bob: { roles: ['code-owner'], public_key: pub } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'cfg');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { config } = cfg;
  const { canonicalJSON } = await import('../../runtime/core/canonical.mjs');
  const { stagePatch } = await import('../../runtime/apply/worktree.mjs');
  const { slices } = createCampaign(ctx, { config, actor: 'model:main', objective: 'Simplify totals', proposal: { slices: [{ objective: 'Use reduce in total', kind: 'code', scope: { include: ['src/util.mjs'] } }] } });
  const sid = slices[0].id;
  const key = loadApproverKey('bob', 'correct horse battery');
  const dg = D.recordDelegation(ctx, { config, delegation: D.draftDelegation(ctx, { cfg, scope: ['src/**'], kinds: ['refactor'], maxFiles: 1, maxLines: 20, role: 'code-owner' }), approver: 'bob', privateKey: key });
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: sid, config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId: sid, actor: 'model:main' });
  const forge = async (files, bodyScope) => {
    const slice = loadSlice(ctx, sid);
    for (const [p, text] of Object.entries(files)) writeFileSync(join(slice.worktree, p), text);
    const { diff_hash } = stagePatch(slice.worktree, slice.baseline_commit);
    const S = ctx.store;
    S.run("UPDATE slices SET state = 'VERIFYING', diff_hash = ? WHERE id = ?", diff_hash, sid);
    if (bodyScope) S.run("UPDATE slices SET body = json_set(body, '$.scope.include', json(?)) WHERE id = ?", JSON.stringify(bodyScope), sid);
    let n = 0;
    const ev = (type, payload) => S.insert('events', { id: `ev-forged-${diff_hash.slice(7, 15)}-${n++}`, schema_version: '1.0', type, slice_id: sid, actor: 'runtime:x', payload: canonicalJSON(payload), at: nowISO(), prev_hash: 'sha256:x', hash: `sha256:x${diff_hash}${n}`, signature: null });
    ev('apply.finished', { diff_hash, stat: { files: 1, lines: 2, added: 1, paths: ['src/util.mjs'] } });
    for (const o of S.all('SELECT * FROM proof_obligations WHERE slice_id = ?', sid)) {
      const record = { id: `ex-f${o.id}-${diff_hash.slice(7, 13)}`, obligation: o.id, kind: 'command', verdict: 'pass', diff_hash };
      S.insert('evidence', { id: record.id, obligation_id: o.id, slice_id: sid, run_id: run.id, record, verdict: 'pass', diff_hash, at: nowISO() });
      S.run("UPDATE proof_obligations SET status = 'pass', evidence_id = ? WHERE id = ?", record.id, o.id);
      ev('evidence.recorded', { obligation: o.id, kind: o.kind, verdict: 'pass', evidence: record.id, record_digest: digest(record), diff_hash });
    }
    // Forged events break the ledger, which verify now checks before running anything (#505).
    const v = await verifySlice(ctx, { cfg, run, sliceId: sid, actor: 'model:main' }).catch((e) => ({ state: 'refused', error: e.message }));
    const after = loadSlice(ctx, sid);
    assert.notEqual(v.state, 'ACCEPTED', JSON.stringify(v.delegation));
    assert.notEqual(after.state, 'ACCEPTED');
    assert.equal(approvalStatus(ctx, after, 'change', { cfg, commit: after.baseline_commit, diffHash: after.diff_hash }).satisfied, false);
    assert.doesNotMatch(g(after.worktree, 'log', '-1', '--format=%B'), /delegation/, 'nothing committed under the delegation');
    return v;
  };
  // A protected file and a second file, a broken test, forged rows: verify runs everything again and fails.
  await forge({ 'src/util.mjs': 'export const total = () => 42;\n', 'db/schema.sql': 'drop table orders;\n' });
  // Out of the signed scope, with the slice's own scope widened to match so its scope check passes:
  // the diff re-read from git leaves the delegation's bounds.
  g(loadSlice(ctx, sid).worktree, 'checkout', loadSlice(ctx, sid).baseline_commit, '--', '.');
  const v = await forge({ 'lib/x.mjs': 'export const x = 2;\n' }, ['lib/**']);
  // The forged events break the ledger's hash chain, and the diff leaves the bounds: either refuses.
  assert.match(v.error ?? v.delegation.problems.join(' '), /ledger is broken|outside src\/\*\*/);
  endRun(ctx, run.id);
  void dg;
});

test('clearing the revoked column does not un-revoke a delegation or a lane: the ledger event counts', { timeout: 60_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-deleg-revoke-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey('carol', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', approvers: { carol: { roles: ['code-owner'], public_key: pub } } }));
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const key = loadApproverKey('carol', 'correct horse battery');
  const dg = D.recordDelegation(ctx, { config: cfg.config, delegation: D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner' }), approver: 'carol', privateKey: key });
  D.revokeDelegation(ctx, dg.id, { reason: 'stop', actor: 'human:carol' });
  ctx.store.run('UPDATE delegations SET revoked_at = NULL, revoked_reason = NULL WHERE id = ?', dg.id);
  assert.match(D.delegationValidity(D.getDelegation(ctx, dg.id), cfg, ctx).join(' '), /revoked: stop/);

  const { createCampaign: cc } = await import('../../runtime/plan/campaign.mjs');
  const { draftLane, recordLane, revokeLane, getLane, laneValidity } = await import('../../runtime/policy/lanes.mjs');
  const { campaign } = cc(ctx, { config: cfg.config, actor: 'model:main', objective: 'Tidy the code', proposal: { slices: [{ objective: 'Tidy util', kind: 'code', scope: { include: ['src/util.mjs'] } }] } });
  const { lane } = draftLane(ctx, { cfg, campaignId: campaign.id, kinds: ['deletion'] });
  const ln = recordLane(ctx, { config: cfg.config, lane, approver: 'carol', privateKey: key });
  revokeLane(ctx, ln.id, { reason: 'halt', actor: 'human:carol' });
  ctx.store.run('UPDATE lanes SET revoked_at = NULL, revoked_reason = NULL WHERE id = ?', ln.id);
  assert.match(laneValidity(getLane(ctx, ln.id), cfg, ctx).join(' '), /revoked: halt/);
});

// Round two of the review: the slice row's anchors and its obligation rows are claims too.
async function delegatedSlice(name, extraConfig = {}, { surfaces, maxRisk = 'low' } = {}) {
  const dir = mkTmp(join(tmpdir(), `uk-deleg-${name}-`));
  for (const d of ['src', 'test', 'db']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  writeFileSync(join(dir, 'src/other.mjs'), 'export const one = () => 1;\n');
  writeFileSync(join(dir, 'test/util.test.mjs'), TEST);
  writeFileSync(join(dir, 'db/schema.sql'), 'create table orders (id int);\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey(name, 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'governed', protected_paths: ['db/**'], commands: { test_unit: ['node', '--test'] }, approvers: { [name]: { roles: ['code-owner'], public_key: pub } }, ...extraConfig, ...(extraConfig.commands && { commands: { test_unit: ['node', '--test'], ...extraConfig.commands } }) }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'cfg');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Simplify totals', proposal: { slices: [{ objective: 'Use reduce in total', kind: 'code', scope: { include: ['src/util.mjs'] }, ...(surfaces && { surfaces }) }] } });
  const sid = slices[0].id;
  D.recordDelegation(ctx, { config: cfg.config, delegation: D.draftDelegation(ctx, { cfg, scope: ['src/**'], kinds: ['refactor'], maxRisk, maxFiles: 1, maxLines: 20, role: 'code-owner' }), approver: name, privateKey: loadApproverKey(name, 'correct horse battery') });
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: sid, config: cfg.config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId: sid, actor: 'model:main' });
  const notAccepted = (v) => {
    const s = loadSlice(ctx, sid);
    assert.notEqual(v?.state, 'ACCEPTED', JSON.stringify(v?.delegation));
    assert.notEqual(s.state, 'ACCEPTED');
    assert.doesNotMatch(g(dir, 'log', '--all', '--format=%B'), /by delegation/, 'nothing committed under the delegation');
  };
  return { dir, ctx, cfg, sid, run, notAccepted, wt: loadSlice(ctx, sid).worktree };
}
const REDUCED = 'export function total(items) {\n  return items.reduce((sum, i) => sum + i.price, 0);\n}\n';

test('a rewritten baseline cannot hide out-of-bounds commits in the worktree', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('base');
  writeFileSync(join(t.wt, 'db/schema.sql'), 'drop table orders;\n');
  writeFileSync(join(t.wt, 'src/other.mjs'), 'export const one = () => 2;\n');
  g(t.wt, 'add', '-A');
  g(t.wt, 'commit', '-qm', 'wip');
  t.ctx.store.run('UPDATE slices SET baseline_commit = ? WHERE id = ?', g(t.wt, 'rev-parse', 'HEAD').trim(), t.sid);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), /baseline is not in the history of|commits on top of its baseline|not the commit the slice started from/);
  t.notAccepted(null);
  endRun(t.ctx, t.run.id);
});

test('a deleted obligation row does not drop a check the planning rules require', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('obl', { commands: { sast: ['false'] }, security: { sast: 'required' } });
  const scan = t.ctx.store.all('SELECT id, body FROM proof_obligations WHERE slice_id = ?', t.sid).find((o) => JSON.parse(o.body).command_name === 'sast');
  assert.ok(scan, 'the plan has a sast obligation');
  t.ctx.store.run('DELETE FROM proof_obligations WHERE id = ?', scan.id);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  const v = await verifySlice(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  t.notAccepted(v);
  assert.match(v.delegation.problems.join(' '), /security-scan \(sast\) did not pass/);
  endRun(t.ctx, t.run.id);
});

test('a slice row pointed at the main checkout is neither finished nor accepted under a delegation', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('wt');
  t.ctx.store.run('UPDATE slices SET worktree = ? WHERE id = ?', t.dir, t.sid);
  writeFileSync(join(t.dir, 'src/util.mjs'), REDUCED);
  await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), /the slice worktree is the main checkout/);
  // Rewritten after a genuine finish instead: the delegation still refuses to accept.
  const u = await delegatedSlice('wt2');
  writeFileSync(join(u.wt, 'src/util.mjs'), REDUCED);
  await finishApply(u.ctx, { cfg: u.cfg, run: u.run, sliceId: u.sid, actor: 'model:main' });
  const s = loadSlice(u.ctx, u.sid);
  const { delegatedApprovalProblems } = D;
  u.ctx.store.run('UPDATE slices SET worktree = ? WHERE id = ?', u.dir, u.sid);
  const moved = loadSlice(u.ctx, u.sid);
  const binding = { ...currentBinding(u.ctx, moved, 'change', { cfg: u.cfg, commit: s.baseline_commit, diffHash: s.diff_hash }), delegation_id: D.allDelegations(u.ctx)[0].id };
  const d = D.allDelegations(u.ctx)[0];
  assert.match(delegatedApprovalProblems(u.ctx, { cfg: u.cfg, slice: moved, row: { approver: d.approver, role: d.body.role, signature: d.signature }, binding }).join(' '), /main checkout/);
  await verifySlice(u.ctx, { cfg: u.cfg, run: u.run, sliceId: u.sid, actor: 'model:main' }).then(u.notAccepted, () => u.notAccepted(null));
  t.notAccepted(null);
  endRun(t.ctx, t.run.id);
  endRun(u.ctx, u.run.id);
});

// Round three: the main checkout's HEAD is not the trust line, and a rewritten slice body or risk cannot shrink the checks.
test('a main checkout detached at the agent\'s own commit does not anchor a forged baseline', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('detach');
  writeFileSync(join(t.wt, 'db/schema.sql'), 'drop table orders;\n');
  writeFileSync(join(t.wt, 'src/other.mjs'), 'export const one = () => 2;\n');
  g(t.wt, 'add', '-A');
  g(t.wt, 'commit', '-qm', 'wip');
  const x = g(t.wt, 'rev-parse', 'HEAD').trim();
  const branch = g(t.dir, 'symbolic-ref', '--short', 'HEAD').trim();
  g(t.dir, 'checkout', '-q', '--detach', x);
  t.ctx.store.run('UPDATE slices SET baseline_commit = ? WHERE id = ?', x, t.sid);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), new RegExp(`baseline is not in the history of ${branch}`));
  t.notAccepted(null);
  g(t.dir, 'checkout', '-q', branch);
  endRun(t.ctx, t.run.id);
});

test('a rewritten slice body and risk do not drop the obligations its planned risk requires', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('risk', { commands: { test_integration: ['false'] }, approvals: { medium: ['code-owner'] } }, { surfaces: { module_boundary: true }, maxRisk: 'medium' });
  assert.equal(loadSlice(t.ctx, t.sid).risk, 'medium');
  const body = JSON.parse(t.ctx.store.get('SELECT body FROM slices WHERE id = ?', t.sid).body);
  delete body.surfaces;
  t.ctx.store.run("UPDATE slices SET body = ?, risk = 'low' WHERE id = ?", JSON.stringify(body), t.sid);
  t.ctx.store.run("DELETE FROM proof_obligations WHERE slice_id = ? AND kind = 'integration'", t.sid);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  const v = await verifySlice(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  t.notAccepted(v);
  assert.match(v.delegation.problems.join(' '), /integration \(test_integration\) did not pass/);
  endRun(t.ctx, t.run.id);
});

test('governed mode: the delegated acceptance commit runs no repository hook and is the approved diff', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('gov');
  // A pre-commit hook that would rewrite the tree after the hash check.
  const hooks = join(t.dir, '.hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "export const injected = 1;" >> src/util.mjs\ngit add src/util.mjs\n', { mode: 0o755 });
  g(t.dir, 'config', 'core.hooksPath', hooks);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  const v = await verifySlice(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  assert.equal(v.state, 'ACCEPTED', JSON.stringify(v.delegation));
  const s = loadSlice(t.ctx, t.sid);
  assert.match(g(t.wt, 'log', '-1', '--format=%B'), /by delegation DG-/);
  assert.equal(g(t.wt, 'show', 'HEAD:src/util.mjs'), REDUCED, 'the hook did not run');
  assert.ok(approvalStatus(t.ctx, s, 'change', { cfg: t.cfg, commit: s.baseline_commit, diffHash: s.diff_hash }).satisfied, 'the approval still holds on re-read after the commit');
  endRun(t.ctx, t.run.id);
});

// Round four: remote-tracking refs are not a trust line; the base branch is in the signed bounds.
test('repointing origin/HEAD at the agent\'s commit does not anchor a forged baseline', { timeout: 180_000 }, async () => {
  const t = await delegatedSlice('origin');
  const d = D.allDelegations(t.ctx)[0];
  assert.equal(d.body.base_branch, g(t.dir, 'symbolic-ref', '--short', 'HEAD').trim(), 'the signed base branch defaults to the checkout\'s branch');
  writeFileSync(join(t.wt, 'db/schema.sql'), 'drop table orders;\n');
  writeFileSync(join(t.wt, 'src/other.mjs'), 'export const one = () => 2;\n');
  g(t.wt, 'add', '-A');
  g(t.wt, 'commit', '-qm', 'wip');
  const x = g(t.wt, 'rev-parse', 'HEAD').trim();
  g(t.dir, 'update-ref', 'refs/remotes/origin/evil', x);
  g(t.dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/evil');
  t.ctx.store.run('UPDATE slices SET baseline_commit = ? WHERE id = ?', x, t.sid);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), /not in the history of|not the commit the slice started from/);
  t.notAccepted(null);
  endRun(t.ctx, t.run.id);
});

test('a delegation is not signed from a detached HEAD or a slice branch without --base', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-deleg-base-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const main = g(dir, 'symbolic-ref', '--short', 'HEAD').trim();
  const pub = generateApproverKey('dave', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', approvers: { dave: { roles: ['code-owner'], public_key: pub } } }));
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  g(dir, 'checkout', '-q', '--detach');
  assert.throws(() => D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner' }), /base branch.*--base/);
  g(dir, 'checkout', '-q', '-b', 'unknot/UK-9');
  assert.throws(() => D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner' }), /slice branch/);
  assert.throws(() => D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner', baseBranch: 'unknot/UK-9' }), /slice branch/);
  assert.throws(() => D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner', baseBranch: 'nope' }), /does not exist/);
  assert.equal(D.draftDelegation(ctx, { cfg, scope: ['src/**'], role: 'code-owner', baseBranch: main }).base_branch, main);
});

test('delegate approve signs as the role a change approval needs, and refuses one that could cover nothing (#512)', async () => {
  const { DEFAULT_CONFIG } = await import('../../runtime/policy/defaults.mjs');
  const config = DEFAULT_CONFIG;
  const both = ['code-owner', 'affected-owner'];
  assert.equal(D.delegationRole(config, both), 'code-owner', 'a two-role approver defaults to the low-risk role');
  assert.equal(D.delegationRole(config, both, { role: 'code-owner' }), 'code-owner');
  assert.throws(() => D.delegationRole(config, both, { role: 'affected-owner' }), /must sign as code-owner .*not affected-owner/);
  assert.throws(() => D.delegationRole(config, ['affected-owner']), /signs as code-owner, which this approver does not hold/);
  // Default approvals.medium needs two roles, which no one-role delegation covers: say so before signing.
  assert.throws(() => D.delegationRole(config, both, { maxRisk: 'medium' }), /approvals\.medium needs affected-owner and code-owner.*--max-risk low/);
  // With one role per level, either level's role works up to medium; the default is the medium level's.
  const single = { ...config, approvals: { ...config.approvals, medium: ['affected-owner'] } };
  assert.equal(D.delegationRole(single, both, { maxRisk: 'medium' }), 'affected-owner');
  assert.equal(D.delegationRole(single, both, { maxRisk: 'medium', role: 'code-owner' }), 'code-owner');
  const src = readFileSync(new URL('../../runtime/cli/commands/delegate.mjs', import.meta.url), 'utf8');
  assert.match(src, /unknot delegate revoke \$\{row\.id\} --as \$\{approver\}/, 'the printed revoke command carries --as, which revoke requires');
});

test('a one-role delegation never covers a slice whose approval needs several roles (#512)', { timeout: 60_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-deleg-roles-'));
  for (const d of ['src', 'test']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), 'export const total = (xs) => xs.reduce((a, b) => a + b, 0);\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey('erin', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  // Default approvals: medium needs code-owner AND affected-owner; erin holds only affected-owner.
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'governed', approvers: { erin: { roles: ['affected-owner'], public_key: pub } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'cfg');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Split util', proposal: { slices: [{ objective: 'Move total', kind: 'code', scope: { include: ['src/util.mjs'] }, surfaces: { module_boundary: true } }] } });
  const slice = loadSlice(ctx, slices[0].id);
  assert.equal(slice.risk, 'medium');
  assert.throws(() => D.delegationRole(cfg.config, ['affected-owner'], { maxRisk: 'medium' }), /approvals\.medium needs affected-owner and code-owner/);
  // Signed directly (bypassing the CLI's role check), it still covers nothing that needs two roles.
  D.recordDelegation(ctx, { config: cfg.config, delegation: D.draftDelegation(ctx, { cfg, scope: ['src/**'], kinds: ['refactor'], maxRisk: 'medium', role: 'affected-owner' }), approver: 'erin', privateKey: loadApproverKey('erin', 'correct horse battery') });
  const got = D.delegationFor(ctx, { cfg, slice });
  assert.equal(got.delegation, null, 'a one-role delegation does not approve a plan that needs two roles');
  assert.match(got.reasons.join(' '), /needs affected-owner\+code-owner from 1 approver/);
});
