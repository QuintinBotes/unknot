import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as K from '../helpers/kernel.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { approvalStatus, currentBinding, finishApply, loadSlice, startApply } from '../../runtime/apply/apply.mjs';
import { planTransform, transformPatch } from '../../runtime/apply/transform.mjs';
import { verifySlice } from '../../runtime/verify/verify.mjs';
import { sliceDiffLimits } from '../../runtime/policy/budget.mjs';
import { applyOrgPolicy } from '../../runtime/policy/merge.mjs';

after(K.cleanup);
const actor = 'model:planner';
const command = 'transform_rename';
const recipe = `import {readFileSync,writeFileSync} from 'node:fs';
const path = process.argv[2];
writeFileSync(path, readFileSync(path,'utf8').replace('const a', 'const answer'));
`;
const proposal = (args) => ({ command, args, scope: 'src/**' });
const configFor = () => K.cfg({ mode: 'assist', commands: { [command]: [process.execPath, 'rewrite.mjs'] }, protected_paths: [] });
const hasSandbox = K.sandbox.detectSandbox() !== 'none';

test('planning derives the pins and approval binds the command, arguments, scope and script bytes', () => {
  const p = K.makeProject({ files: { 'rewrite.mjs': recipe } });
  const config = configFor();
  const planned = planTransform(p.dir, config, proposal(['src/a.js']));
  assert.deepEqual(planned.argv, [process.execPath, 'rewrite.mjs', 'src/a.js']);
  assert.equal(planned.inputs[0].digest, K.canonical.digest(recipe));
  assert.equal(planned.executable.digest, K.canonical.digest(readFileSync(process.execPath)));
  assert.throws(() => planTransform(p.dir, config, { ...proposal([]), inputs: [] }), /accepts command/);
  assert.throws(() => planTransform(p.dir, config, { ...proposal([]), command: 'unknown' }), /configured command/);
  const bind = (transform) => K.approvals.bindingFor({ slice: { id: 'UK-0001', body: { transform } }, commit: p.commit, policyDigest: 'd', stage: 'plan' });
  const signed = bind(planned);
  for (const edit of [{ args: [] }, { scope: '**' }, { inputs: [] }]) {
    const current = bind({ ...planned, ...edit });
    assert.ok(K.approvals.bindingStaleReasons(signed, current).includes('transform changed'));
  }
});

test('a changed script or a patch outside the approved transform scope cannot be applied', { skip: !hasSandbox }, async () => {
  const p = K.makeProject({ files: { 'rewrite.mjs': recipe } });
  const config = configFor();
  const planned = planTransform(p.dir, config, proposal(['src/a.js']));
  writeFileSync(join(p.dir, 'rewrite.mjs'), recipe + '\n');
  K.git(p.dir, 'commit', '-qam', 'revise recipe');
  const base = K.git(p.dir, 'rev-parse', 'HEAD');
  const run = K.startTestRun(p, { command: 'apply' }).run;
  const patch = (transform) => transformPatch(p.ctx, { config, base, run, slice: { id: 'UK-0001', body: { transform, scope: { include: ['src/**'], exclude: [] } } } });
  await assert.rejects(patch(planned), { code: 'UK_APPROVAL_REQUIRED' });
  const narrow = planTransform(p.dir, config, { ...proposal(['src/a.js']), scope: 'src/b.js' });
  await assert.rejects(patch(narrow), { code: 'UK_SCOPE_VIOLATION' });
  assert.equal(readFileSync(join(p.dir, 'src/a.js'), 'utf8'), 'export const a = 1;\n');
});

async function approveTransform(p, config, args, approver) {
  const pass = 'transform test passphrase';
  config.approvers = { [approver]: { roles: ['code-owner', 'affected-owner'], public_key: K.keys.generateApproverKey(approver, pass) } };
  const cfg = { config, digest: K.canonical.digest(config) };
  const { slices } = createCampaign(p.ctx, { config, actor, objective: 'Rename a constant', proposal: {
    slices: [{ objective: 'Rename a constant', scope: { include: ['src/**'] }, transform: proposal(args) }] } });
  const sliceId = slices[0].id;
  const slice = loadSlice(p.ctx, sliceId);
  const run = K.runs.startRun(p.ctx, { command: 'apply', actor, config, configDigest: cfg.digest, slice_id: sliceId });
  const opts = { cfg, run, sliceId, actor };
  await assert.rejects(startApply(p.ctx, opts), { code: 'UK_APPROVAL_REQUIRED' });
  const binding = currentBinding(p.ctx, slice, 'plan', { cfg, commit: p.commit });
  for (const role of slice.body.approvals) K.approvals.recordApproval(p.ctx, { config, slice, binding, role, approver, privateKey: K.keys.loadApproverKey(approver, pass) });
  assert.ok(approvalStatus(p.ctx, slice, 'plan', { cfg, commit: p.commit }).satisfied);
  return { opts, binding };
}

test('independent verification names a manual edit and proves the restored patch', { skip: !hasSandbox }, async () => {
  const source = 'const a = 1;\nexport default 1;\n';
  const p = K.makeProject({ files: { 'rewrite.mjs': recipe, 'src/a.js': source, 'package.json': '{"type":"module"}',
    'test/constant.mjs': "import result from '../src/a.js'; import assert from 'node:assert/strict'; assert.equal(result, 1);" } });
  const config = configFor();
  config.commands.test_unit = [process.execPath, 'test/constant.mjs'];
  const { opts, binding } = await approveTransform(p, config, ['src/a.js'], 'alice');
  const { run } = opts;
  const started = await startApply(p.ctx, opts);
  assert.equal(started.transform.verdict, 'pass');
  assert.equal((await startApply(p.ctx, opts)).resumed, true);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM evidence WHERE json_extract(record,'$.kind')='transform'").n, 1);
  const file = join(started.worktree.path, 'src/a.js');
  const produced = readFileSync(file, 'utf8');
  assert.match(produced, /const answer/);
  writeFileSync(file, produced + '// extra edit\n');
  assert.equal((await finishApply(p.ctx, opts)).produced_by, 'modified-after-transform');
  const failed = await verifySlice(p.ctx, opts);
  assert.equal(failed.state, 'VERIFICATION_FAILED');
  const mismatch = failed.results.find((o) => o.kind === 'transform-reproducible');
  assert.equal(mismatch.verdict, 'fail');
  assert.match(mismatch.detail, /src\/a\.js/);
  await startApply(p.ctx, opts);
  writeFileSync(file, produced);
  const finished = await finishApply(p.ctx, opts);
  assert.equal(finished.produced_by, 'transform');
  assert.equal(finished.diff_hash, started.transform.diff_hash);
  const verified = await verifySlice(p.ctx, opts);
  assert.equal(verified.state, 'REVIEW_READY', JSON.stringify(verified));
  const proof = JSON.parse(readFileSync(join(p.ctx.paths.runs, run.id, 'transform.json')));
  assert.equal(proof.execution, started.transform.id);
  assert.deepEqual(proof.transform, binding.transform);
  assert.equal(proof.reproducibility.verdict, 'pass');
  assert.equal(proof.reproducibility.replayed_diff_hash, finished.diff_hash);
  assert.notEqual(proof.execution, proof.reproducibility.execution);
  assert.deepEqual(proof.reproducibility.differing_paths, []);
  const log = readFileSync(join(p.ctx.paths.runs, run.id, 'command-log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(log.find((entry) => entry.id === proof.reproducibility.execution)?.kind, 'transform-replay');
  assert.equal(readFileSync(join(p.dir, 'src/a.js'), 'utf8'), source);
});

test('a recipe that embeds its temporary worktree path fails independent replay', { skip: !hasSandbox }, async () => {
  const p = K.makeProject({ files: { 'rewrite.mjs': "import {appendFileSync} from 'node:fs'; appendFileSync('src/b.js', '// ' + process.cwd());" } });
  const { opts } = await approveTransform(p, configFor(), [], 'chris');
  await startApply(p.ctx, opts);
  assert.equal((await finishApply(p.ctx, opts)).produced_by, 'transform');
  const verified = await verifySlice(p.ctx, opts);
  assert.equal(verified.state, 'VERIFICATION_FAILED');
  assert.match(verified.results.find((o) => o.kind === 'transform-reproducible').detail, /src\/b\.js/);
});

test('the broker requires the approved tool and refuses network for a transform', async () => {
  const p = K.makeProject();
  const wt = K.worktree.createWorktree(p.ctx, 'UK-0001', p.commit);
  const config = configFor();
  config.commands[command] = [process.execPath];
  const planned = planTransform(p.dir, config, proposal(['--version']));
  const req = { origin: 'transform', argv: planned.argv, cwd: wt.path, config,
    transform: { ...planned, executable: { ...planned.executable, digest: K.canonical.digest('different executable') } } };
  await assert.rejects(K.broker.brokerExec(p.ctx, { ...req, argv: [process.execPath, '--help'] }), { code: 'UK_POLICY_DENIED' });
  await assert.rejects(K.broker.brokerExec(p.ctx, { ...req, network: true }), { code: 'UK_POLICY_DENIED' });
  await assert.rejects(K.broker.brokerExec(p.ctx, { ...req, cwd: p.dir }), { code: 'UK_POLICY_DENIED' });
  await assert.rejects(K.broker.brokerExec(p.ctx, req), { code: hasSandbox ? 'UK_APPROVAL_REQUIRED' : 'UK_SANDBOX_REQUIRED' });
});

test('the transform sandbox allows its worktree and private temp but denies writes to the main checkout', { skip: !hasSandbox }, async () => {
  const p = K.makeProject();
  const config = configFor();
  config.security.require_os_sandbox = false;
  config.security.sandbox_loopback = true;
  const wt = K.worktree.createWorktree(p.ctx, 'UK-0001', p.commit);
  const code = `const fs=require('node:fs'), path=require('node:path');
    fs.writeFileSync(path.join(process.env.TMPDIR,'scratch'),'ok');
    fs.writeFileSync('result.txt','ok');
    try { fs.writeFileSync(process.argv[1], 'changed'); process.exitCode=1; } catch (err) {
      if (!['EPERM','EACCES','EROFS'].includes(err.code)) throw err;
    }`;
  config.commands[command] = [process.execPath, '-e', code, join(p.dir, 'README.md')];
  const transform = planTransform(p.dir, config, proposal([]));
  const r = await K.broker.brokerExec(p.ctx, { origin: 'transform', argv: transform.argv, transform, cwd: wt.path, config });
  assert.equal(r.record.verdict, 'pass', r.stderrTail);
  assert.equal(readFileSync(join(wt.path, 'result.txt'), 'utf8'), 'ok');
  assert.equal(readFileSync(join(p.dir, 'README.md'), 'utf8'), '# t\n');
});

test('the same recipe rewrites 30 source files across languages only within the accepted file budget', { skip: !hasSandbox }, async () => {
  const rewrite = `import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
for (const name of readdirSync('src')) {
  const path = 'src/' + name;
  const before = readFileSync(path, 'utf8');
  if (before.includes('legacyApi()')) writeFileSync(path, before.replaceAll('legacyApi()', 'modernApi()'));
}`;
  const contents = [
    ['js', 'const legacyApi = () => 7, modernApi = () => 7; export const run = () => legacyApi();'],
    ['cs', 'class Sample { int Run() => legacyApi(); }'],
    ['py', 'def run(): return legacyApi()'],
    ['go', 'package main\nfunc run() { legacyApi() }'],
  ];
  const files = { 'rewrite.mjs': rewrite, 'package.json': '{"type":"module"}',
    'test/sample.mjs': "import {run} from '../src/sample0.js'; import assert from 'node:assert/strict'; assert.equal(run(), 7);" };
  for (let i = 0; i < 30; i++) {
    const [ext, source] = contents[i % contents.length];
    files['src/sample' + i + '.' + ext] = source + '\n';
  }
  const p = K.makeProject({ files });
  const config = configFor();
  const transform = planTransform(p.dir, config, proposal([]));
  const slice = { id: 'UK-0001', body: { transform, scope: { include: ['src/**'], exclude: [] } } };
  const run = K.startTestRun(p, { command: 'apply' }).run;
  await assert.rejects(transformPatch(p.ctx, { config, base: p.commit, run, slice }), { code: 'UK_BUDGET_EXCEEDED' });
  K.runs.endRun(p.ctx, run.id);
  config.limits.transform_max_changed_files = 30;
  config.commands.test_unit = [process.execPath, 'test/sample.mjs'];
  const { opts } = await approveTransform(p, config, [], 'bob');
  await startApply(p.ctx, opts);
  const patch = await finishApply(p.ctx, opts);
  assert.equal(patch.files.length, 30);
  for (const [ext] of contents) assert.ok(patch.files.some((f) => f.endsWith('.' + ext)));
  const verified = await verifySlice(p.ctx, opts);
  assert.equal(verified.state, 'REVIEW_READY', JSON.stringify(verified));
  for (const kind of ['transform-reproducible', 'diff-budget', 'parse', 'unit', 'api-compatibility', 'no-new-cycles']) {
    assert.equal(verified.results.find((o) => o.kind === kind)?.verdict, 'pass', kind);
  }
});

test('transform budgets respect accepted and organizational caps and leave ordinary slices at their existing cap', () => {
  const config = configFor();
  const requested = { transform_max_changed_files: 30, max_changed_files: 12 };
  const accepted = { ...config, limits: { ...config.limits, ...requested } };
  const fileCap = (limits, body = { transform: {} }) => sliceDiffLimits(limits, body).max_changed_files;
  assert.equal(fileCap(accepted.limits), 30);
  assert.equal(fileCap(accepted.limits, {}), 12);
  assert.equal(fileCap(accepted.limits, { transform: {}, budgets: { max_changed_files: 5 } }), 5);
  assert.equal(fileCap(applyOrgPolicy(accepted, { limits: { max_changed_files: 10 } }).config.limits), 10);
  assert.equal(fileCap(applyOrgPolicy(config, { limits: requested }, { unruledKeys: 'ignore' }).config.limits), 12);
});
