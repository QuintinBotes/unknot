import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { stringifyYAML } from '../../runtime/core/yaml.mjs';
import { after, test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as K from '../helpers/kernel.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { approvalStatus, currentBinding, finishApply, loadSlice, startApply } from '../../runtime/apply/apply.mjs';
import { planTransform, transformPatch } from '../../runtime/apply/transform.mjs';
import { prepareTransformRebase, applyRebasedTransform } from '../../runtime/apply/rebase.mjs';
import { accept } from '../../runtime/cli/commands/approve.mjs';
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

async function approveTransform(p, config, args, approver, allowTransformRebase = false) {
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
  const binding = currentBinding(p.ctx, slice, 'plan', { cfg, commit: p.commit, allowTransformRebase });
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

for (const reusableChange of [true, false]) test('rebase re-verifies a new call site with ' + (reusableChange ? 'scoped' : 'exact-base') + ' change consent', { skip: !hasSandbox }, async () => {
  const p = K.makeProject({ files: { 'rewrite.mjs': "import fs from 'node:fs'; for(const n of fs.readdirSync('src')) {const p='src/'+n;fs.writeFileSync(p,fs.readFileSync(p,'utf8').replaceAll('/* old */','/* new */'));}",
    'src/a.js': 'export const a = 1; /* old */\n', 'package.json': '{"type":"module"}',
    'check.mjs': "import {a} from './src/a.js'; import assert from 'node:assert/strict'; assert.equal(a,1);" } });
  const config = configFor();
  config.commands.test_unit = [process.execPath, 'check.mjs'];
  const signer = reusableChange ? 'pat' : 'lee';
  const { opts } = await approveTransform(p, config, [], signer, true);
  const { cfg, sliceId } = opts;
  await startApply(p.ctx, opts);
  await finishApply(p.ctx, opts);
  assert.equal((await verifySlice(p.ctx, opts)).state, 'REVIEW_READY');
  const source = loadSlice(p.ctx, sliceId);
  const binding = currentBinding(p.ctx, source, 'change', { cfg, commit: p.commit, diffHash: source.diff_hash, allowTransformRebase: reusableChange });
  for (const role of source.body.approvals) K.approvals.recordApproval(p.ctx, { config, slice: source, binding, role, approver: signer, privateKey: K.keys.loadApproverKey(signer, 'transform test passphrase') });
  const status = approvalStatus(p.ctx, source, 'change', { cfg, commit: p.commit, diffHash: source.diff_hash });
  await accept(p.ctx, cfg, source, status, signer);
  K.runs.endRun(p.ctx, opts.run.id);
  writeFileSync(join(p.dir, 'src/more.js'), 'export const b = 2; /* old */\n');
  K.git(p.dir, 'add', 'src/more.js');
  K.git(p.dir, 'commit', '-qm', 'add another call');
  const revision = prepareTransformRebase(p.ctx, { cfg, sliceId, actor });
  assert.notEqual(revision.slice, sliceId);
  const run = K.runs.startRun(p.ctx, { command: 'apply', actor, config, configDigest: cfg.digest, slice_id: revision.slice });
  const rebased = await applyRebasedTransform(p.ctx, { cfg, run, actor, revision });
  assert.equal(rebased.state, reusableChange ? 'ACCEPTED' : 'REVIEW_READY');
  assert.equal(rebased.carried_change_approvals.length > 0, reusableChange);
  const successor = loadSlice(p.ctx, revision.slice);
  assert.match(readFileSync(join(successor.worktree, 'src/more.js'), 'utf8'), /new/);
  assert.notEqual(successor.diff_hash, source.diff_hash);
  assert.equal(loadSlice(p.ctx, sliceId).state, 'ACCEPTED');
  const proof = JSON.parse(readFileSync(join(p.ctx.paths.runs, run.id, 'transform.json')));
  assert.equal(proof.reproducibility.verdict, 'pass');
  assert.equal(proof.reproducibility.baseline, revision.base);
  assert.equal(proof.rebase.source, sliceId);
  assert.ok(proof.rebase.signed_approvals.length);
  assert.deepEqual(prepareTransformRebase(p.ctx, { cfg, sliceId, actor }), revision);
  K.runs.endRun(p.ctx, run.id);
  if (!reusableChange) {
    const nextBinding = currentBinding(p.ctx, successor, 'change', { cfg, commit: revision.base, diffHash: successor.diff_hash, allowTransformRebase: true });
    for (const role of successor.body.approvals) K.approvals.recordApproval(p.ctx, { config, slice: successor, binding: nextBinding, role, approver: signer, privateKey: K.keys.loadApproverKey(signer, 'transform test passphrase') });
    await accept(p.ctx, cfg, successor, approvalStatus(p.ctx, successor, 'change', { cfg, commit: revision.base, diffHash: successor.diff_hash }), signer);
    writeFileSync(join(p.dir, 'README.md'), '# Next commit\n');
    K.git(p.dir, 'commit', '-qam', 'advance the base again');
    const third = prepareTransformRebase(p.ctx, { cfg, sliceId: successor.id, actor });
    const nextRun = K.runs.startRun(p.ctx, { command: 'apply', actor, config, configDigest: cfg.digest, slice_id: third.slice });
    const result = await applyRebasedTransform(p.ctx, { cfg, run: nextRun, actor, revision: third });
    assert.equal(result.state, 'ACCEPTED');
    assert.ok(result.carried_change_approvals.length);
    K.runs.endRun(p.ctx, nextRun.id);
  }
  writeFileSync(join(p.dir, 'rewrite.mjs'), '// different recipe');
  K.git(p.dir, 'commit', '-qam', 'change recipe');
  assert.throws(() => prepareTransformRebase(p.ctx, { cfg, sliceId, actor }), { code: 'UK_APPROVAL_REQUIRED' });
});


test('the CLI rebases an approved, unstarted plan, refusing exact-only or revoked consent', { skip: !hasSandbox }, () => {
  const p = K.makeProject({ files: { 'rewrite.mjs': recipe, 'src/a.js': 'const a = 1; export default 1;\n', 'package.json': '{"type":"module"}',
    'check.mjs': "import result from './src/a.js'; import assert from 'node:assert/strict'; assert.equal(result,1);" } });
  const pass = 'cli transform test passphrase';
  const configText = stringifyYAML({ version: 1, mode: 'assist', commands: { [command]: [process.execPath, 'rewrite.mjs'], test_unit: [process.execPath, 'check.mjs'] },
    protected_paths: [], approvers: { dana: { roles: ['code-owner', 'affected-owner'], public_key: K.keys.generateApproverKey('dana', pass) } } });
  writeFileSync(join(p.ctx.paths.base, 'config.yaml'), configText);
  K.configMod.recordAcceptedConfig(p.ctx, configText, 'human:dana');
  K.git(p.dir, 'add', '.unknot/config.yaml');
  K.git(p.dir, 'commit', '-qm', 'accept repository config');
  const base = K.git(p.dir, 'rev-parse', 'HEAD');
  const cfg = K.configMod.loadConfig(p.ctx);
  const { slices } = createCampaign(p.ctx, { config: cfg.config, actor, objective: 'Rename a local', proposal:
    { slices: [{ objective: 'Rename a local', scope: { include: ['src/**'] }, transform: proposal(['src/a.js']) }] } });
  const slice = loadSlice(p.ctx, slices[0].id);
  const sign = (allowTransformRebase) => {
    const binding = currentBinding(p.ctx, slice, 'plan', { cfg, commit: base, allowTransformRebase });
    for (const role of slice.body.approvals) K.approvals.recordApproval(p.ctx, { config: cfg.config, slice, binding, role, approver: 'dana', privateKey: K.keys.loadApproverKey('dana', pass) });
  };
  sign(false);
  writeFileSync(join(p.dir, 'README.md'), '# New base\n');
  K.git(p.dir, 'commit', '-qam', 'advance main');
  const rebase = () => JSON.parse(execFileSync(join(K.REPO_ROOT, 'bin/unknot'), ['apply', slice.id, 'rebase', '--json'], { cwd: p.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.throws(rebase, (err) => /UK_APPROVAL_REQUIRED/.test(err.stdout + err.stderr));
  sign(true);
  const result = rebase();
  assert.equal(result.state, 'REVIEW_READY');
  assert.equal(result.source, slice.id);
  const created = p.ctx.store.get("SELECT actor FROM events WHERE type='slice.created' AND slice_id=?", result.slice);
  assert.notEqual(created.actor, slice.body.proposed_by);
  assert.equal(loadSlice(p.ctx, result.slice).body.proposed_by, slice.body.proposed_by);
  assert.equal(rebase().slice, result.slice);
  K.approvals.invalidateApprovals(p.ctx, slice, 'test grant revocation');
  assert.throws(rebase, (err) => /UK_APPROVAL_REQUIRED/.test(err.stdout + err.stderr));
});
