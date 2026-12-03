// #505: apply finish, verify, accept and rollback confirm a slice's worktree, branch and baseline
// from git and the ledger, for person-approved slices too, before running or measuring anything.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const { recordApproval } = await import('../../runtime/policy/approvals.mjs');
const { currentBinding, finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { anchorProblems } = await import('../../runtime/apply/anchors.mjs');
const { verifySlice } = await import('../../runtime/verify/verify.mjs');
const { accept } = await import('../../runtime/cli/commands/approve.mjs');
const { startRun, endRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
const UTIL = 'export function total(items) {\n  let sum = 0;\n  for (const i of items) sum += i.price;\n  return sum;\n}\n';
const REDUCED = 'export function total(items) {\n  return items.reduce((sum, i) => sum + i.price, 0);\n}\n';

/** A person-approved slice in PATCHING; its unit command leaves a marker wherever it runs. */
async function approvedSlice(name) {
  const dir = mkTmp(join(tmpdir(), `uk-anchor-${name}-`));
  for (const d of ['src', 'test', 'db']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  writeFileSync(join(dir, 'db/schema.sql'), 'create table orders (id int);\n');
  writeFileSync(join(dir, 'test/util.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { writeFileSync } from 'node:fs';\nimport { total } from '../src/util.mjs';\ntest('t', () => { writeFileSync('ran-here.txt', 'x'); assert.equal(total([{ price: 2 }, { price: 3 }]), 5); });\n");
  writeFileSync(join(dir, '.gitignore'), 'ran-here.txt\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey(name, 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', protected_paths: ['db/**'], commands: { test_unit: ['node', '--test'] }, approvers: { [name]: { roles: ['code-owner'], public_key: pub } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'cfg');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Simplify totals', proposal: { slices: [{ objective: 'Use reduce in total', kind: 'code', scope: { include: ['src/util.mjs'] } }] } });
  const sid = slices[0].id;
  const key = loadApproverKey(name, 'correct horse battery');
  const head = g(dir, 'rev-parse', 'HEAD').trim();
  recordApproval(ctx, { config: cfg.config, slice: loadSlice(ctx, sid), binding: currentBinding(ctx, loadSlice(ctx, sid), 'plan', { cfg, commit: head }), role: 'code-owner', approver: name, privateKey: key });
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: sid, config: cfg.config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId: sid, actor: 'model:main' });
  const wt = loadSlice(ctx, sid).worktree;
  rmSync(join(wt, 'ran-here.txt'), { force: true }); // left by the baseline check at start
  return { dir, ctx, cfg, sid, run, key, wt, name, end: () => endRun(ctx, run.id) };
}

test('a person-approved slice pointed at the main checkout is refused by apply finish and verify before anything runs', { timeout: 180_000 }, async () => {
  const t = await approvedSlice('wt');
  assert.deepEqual(anchorProblems(t.ctx, loadSlice(t.ctx, t.sid)), [], 'a genuine slice passes');
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  t.ctx.store.run('UPDATE slices SET worktree = ? WHERE id = ?', t.dir, t.sid);
  writeFileSync(join(t.dir, 'src/util.mjs'), REDUCED);
  await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), (e) => e.code === 'UK_STATE_CONFLICT' && /apply finish refused/.test(e.message) && /the slice worktree is the main checkout/.test(e.message));
  assert.equal(g(t.dir, 'diff', '--cached', '--name-only'), '', 'nothing was staged in the main checkout');
  // Point it back, finish for real, then move it again before verify.
  t.ctx.store.run('UPDATE slices SET worktree = ? WHERE id = ?', t.wt, t.sid);
  await finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  t.ctx.store.run('UPDATE slices SET worktree = ? WHERE id = ?', t.dir, t.sid);
  await assert.rejects(verifySlice(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), (e) => /verify refused/.test(e.message) && /main checkout/.test(e.message));
  assert.equal(existsSync(join(t.dir, 'ran-here.txt')), false, 'no command ran in the main checkout');
  t.end();
});

test('a baseline rewritten to a commit made in the worktree is refused by apply finish and verify', { timeout: 180_000 }, async () => {
  const t = await approvedSlice('base');
  writeFileSync(join(t.wt, 'db/schema.sql'), 'drop table orders;\n');
  g(t.wt, 'add', '-A');
  g(t.wt, 'commit', '-qm', 'wip');
  const x = g(t.wt, 'rev-parse', 'HEAD').trim();
  t.ctx.store.run('UPDATE slices SET baseline_commit = ? WHERE id = ?', x, t.sid);
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await assert.rejects(finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), (e) => /apply finish refused/.test(e.message) && /is not the commit the slice started from/.test(e.message) && /no local branch other than slice branches/.test(e.message));
  // Even with the slice moved on to VERIFYING by a row edit, verify refuses before running anything.
  t.ctx.store.run("UPDATE slices SET state = 'VERIFYING', diff_hash = 'sha256:x' WHERE id = ?", t.sid);
  await assert.rejects(verifySlice(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' }), (e) => /verify refused/.test(e.message) && /not the commit the slice started from/.test(e.message));
  assert.equal(existsSync(join(t.wt, 'ran-here.txt')), false, 'no command ran in the worktree');
  t.end();
});

test('accept and rollback check the anchors too; a genuine slice is accepted', { timeout: 180_000 }, async () => {
  const t = await approvedSlice('acc');
  writeFileSync(join(t.wt, 'src/util.mjs'), REDUCED);
  await finishApply(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  const v = await verifySlice(t.ctx, { cfg: t.cfg, run: t.run, sliceId: t.sid, actor: 'model:main' });
  assert.equal(v.state, 'REVIEW_READY', JSON.stringify(v.results));
  let slice = loadSlice(t.ctx, t.sid);
  recordApproval(t.ctx, { config: t.cfg.config, slice, binding: currentBinding(t.ctx, slice, 'change', { cfg: t.cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }), role: 'code-owner', approver: t.name, privateKey: t.key });
  const { approvalStatus } = await import('../../runtime/apply/apply.mjs');
  const status = approvalStatus(t.ctx, slice, 'change', { cfg: t.cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash });
  await assert.rejects(accept(t.ctx, t.cfg, { ...slice, worktree: t.dir }, status, t.name), /accept refused.*main checkout/);
  await accept(t.ctx, t.cfg, slice, status, t.name);
  slice = loadSlice(t.ctx, t.sid);
  assert.equal(slice.state, 'ACCEPTED');
  // Rollback reads the baseline the approval binds: a rewritten one is refused before anything is reverted.
  const { run: rollback } = await import('../../runtime/cli/commands/rollback.mjs');
  t.end();
  t.ctx.store.run('UPDATE slices SET baseline_commit = ? WHERE id = ?', g(t.dir, 'rev-parse', 'HEAD~1').trim(), t.sid);
  await assert.rejects(rollback({ positional: [t.sid], flags: { cwd: t.dir } }), /rollback refused.*not the commit the slice started from/);
});
