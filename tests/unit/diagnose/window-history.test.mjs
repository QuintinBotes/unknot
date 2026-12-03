import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { diagnose } from '../../../runtime/diagnose/engine.mjs';
import { createCampaign } from '../../../runtime/plan/campaign.mjs';
import { neededApprovals } from '../../../runtime/apply/apply.mjs';
import { hashAuthor } from '../../../runtime/graph/history.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

after(() => K.cleanup());

test('a frequently changed module ranks first and only aggregate contributor counts are exposed', async () => {
  const code = `export function amount(n) {\n${'  n += 1;\n'.repeat(90)}  return n;\n}\n`;
  const p = K.makeProject({ files: { 'src/a.js': code, 'src/b.js': code, 'src/shared.js': 'export const s = 1;\n' } });
  const cfg = K.cfg({ decomposition: { min_shared_commits: 2, max_changeset: 2 }, detectors: { 'module.knowledge-concentration': { min_commits: 4 } } });
  const edits = (file, author) => {
    appendFileSync(join(p.dir, file), '// change\n');
    K.git(p.dir, '-c', `user.email=${author}`, 'commit', '-qm', 'edit', '--', file);
  };
  const map = () => mapRepository(p.ctx, { config: cfg, configDigest: K.canonical.digest(cfg) });
  // Initial commit exceeds max_changeset. The three other authors divide history on shared.js.
  for (let i = 0; i < 4; i++) {
    edits('src/a.js', 'solo@example.test');
    edits('src/shared.js', `shared${i}@example.test`);
  }
  edits('src/b.js', 'solo@example.test');
  await map();
  // Exercise the incremental history cache, which strips author identities from stored diffs.
  edits('src/a.js', 'solo@example.test');
  await map();
  const res = await diagnose(p.ctx, { config: cfg });
  assert.deepEqual(res.errors, []);
  const long = res.findings.filter((f) => f.kind === 'code.long-function');
  assert.deepEqual(long.map((f) => [f.scope[0], f.measurements['module.churn']]), [['src/a.js', 5], ['src/b.js', 1]]);
  assert.ok(long[0].impact > long[1].impact);
  assert.ok(long[0].measurements['module.last_change']);
  const concentrated = res.findings.filter((f) => f.kind === 'module.knowledge-concentration');
  assert.deepEqual(concentrated.map((f) => f.scope), [['src/a.js']]);
  assert.equal(concentrated[0].measurements['contributors.effective'], 1);
  for (const identity of ['solo@example.test', ...Array.from({ length: 4 }, (_, i) => `shared${i}@example.test`)]) {
    for (const json of [JSON.stringify(res.findings), JSON.stringify(p.ctx.store.all('SELECT attrs FROM nodes'))]) {
      assert.ok(!json.includes(identity) && !json.includes(hashAuthor(identity)));
    }
  }
  cfg.detectors['module.knowledge-concentration'].enabled = false;
  await map();
  assert.ok(!p.ctx.store.get("SELECT id FROM nodes WHERE json_extract(attrs, '$.effective_contributors') IS NOT NULL"));
  assert.ok(!(await diagnose(p.ctx, { config: cfg })).findings.some((f) => f.kind === 'module.knowledge-concentration'));
  await mapRepository(p.ctx, { config: cfg, configDigest: 'disabled', history: false });
  const quiet = (await diagnose(p.ctx, { config: cfg })).findings.filter((f) => f.kind === 'code.long-function');
  assert.equal(quiet[0].impact, quiet[1].impact);
  assert.ok(quiet.every((f) => f.measurements['module.churn'] === null));
});

test('a quiet module needs review only when none of its recorded contributors committed anywhere in the window', async () => {
  const p = K.makeProject();
  const config = K.cfg({ decomposition: { min_shared_commits: 2, history_min_commits: 0 } });
  const map = () => mapRepository(p.ctx, { config, configDigest: K.canonical.digest(config) });
  const old = new Date(Date.now() - 450 * 86_400_000).toISOString();
  function historical(file, email) {
    writeFileSync(join(p.dir, file), file.endsWith('.py') ? 'quiet = 1\n' : 'export const quiet = 1;\n');
    K.git(p.dir, 'add', '--', file);
    execFileSync('git', ['-c', 'user.name=Private Author', '-c', `user.email=${email}`, 'commit', '-qm', 'historical change'], {
      cwd: p.dir, env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
    });
  }
  historical('src/quiet.ts', 'away@example.test');
  historical('src/covered.py', 'here@example.test');
  for (const [file, email] of [['README.md', 'here@example.test'], ['src/a.js', 'recent@example.test'], ['src/b.js', 'recent@example.test']]) {
    appendFileSync(join(p.dir, file), '\n');
    K.git(p.dir, '-c', `user.email=${email}`, 'commit', '-qm', 'recent change', '--', file);
  }
  await map();
  const res = await diagnose(p.ctx, { config });
  assert.deepEqual(res.errors, []);
  const findings = res.findings.filter((f) => f.kind === 'module.knowledge-concentration');
  assert.deepEqual(findings.map((f) => f.scope), [['src/quiet.ts']]);
  assert.match(findings[0].title, /no recorded contributor.*last 365 days/i);
  assert.deepEqual(findings[0].measurements, { 'contributors.active': 0, 'contributors.previous': 1, 'history.window_days': 365,
    'module.churn': 0, 'module.last_change': null, 'module.churn_multiplier': 1 });
  const output = JSON.stringify([res, p.ctx.store.all('SELECT attrs FROM nodes'), p.ctx.store.all('SELECT attrs FROM facts')]);
  for (const identity of ['away@example.test', 'here@example.test', 'recent@example.test']) {
    assert.ok(!output.includes(identity) && !output.includes(hashAuthor(identity)));
  }
  assert.ok(!output.includes('Private Author'));
  const draft = { kind: 'code', objective: 'Simplify quiet module', scope: { include: ['src/**/*.ts'] } };
  const { slices: [slice] } = createCampaign(p.ctx, { config, actor: 'model:main', objective: draft.objective, proposal: { slices: [draft] } });
  assert.equal(slice.risk, 'medium');
  assert.deepEqual(slice.approvals, ['affected-owner', 'code-owner']);
  assert.deepEqual(neededApprovals({ body: slice }, config, p.ctx).roles, slice.approvals);
  config.detectors['module.knowledge-concentration'] = { enabled: false };
  await map();
  assert.ok(!p.ctx.store.get("SELECT id FROM nodes WHERE json_extract(attrs, '$.inactive_contributors') IS NOT NULL"));
  assert.ok(!(await diagnose(p.ctx, { config })).findings.some((f) => f.kind === 'module.knowledge-concentration'));
  assert.deepEqual(neededApprovals({ body: slice }, config, p.ctx).roles, slice.approvals);
});

test('of two equally long functions in one file, the one changed in 10 commits ranks above the one changed in 1 (#527)', async () => {
  const body = () => Array.from({ length: 90 }, () => '  n += 1;\n');
  const a = body();
  const b = body();
  let header = '// header\n';
  const source = () => `${header}export function hot(n) {\n${a.join('')}  return n;\n}\n\nexport function cold(n) {\n${b.join('')}  return n;\n}\n`;
  const p = K.makeProject({ files: { 'src/two.js': source(), 'src/x.js': 'export const x = 1;\n', 'src/y.js': 'export const y = 1;\n' } });
  const cfg = K.cfg({ decomposition: { min_shared_commits: 2, max_changeset: 2 } });
  const map = () => mapRepository(p.ctx, { config: cfg, configDigest: K.canonical.digest(cfg) });
  const commit = () => {
    writeFileSync(join(p.dir, 'src/two.js'), source());
    K.git(p.dir, 'commit', '-qam', 'edit');
  };
  const ranked = async () => (await diagnose(p.ctx, { config: cfg })).findings
    .filter((f) => f.kind === 'code.long-function' && f.scope[0] === 'src/two.js')
    .map((f) => [f.title.match(/hot|cold/)[0], f.measurements['module.churn'], f.measurements['function.churn']]);
  // The initial commit exceeds max_changeset and is not counted.
  for (let i = 0; i < 6; i++) {
    a[10 + i] = `  n += ${i + 2};\n`;
    commit();
  }
  b[40] = '  n -= 1;\n';
  commit();
  await map();
  assert.deepEqual(await ranked(), [['hot', 7, 6], ['cold', 7, 1]]);
  // Later commits are read incrementally. 120 lines added above both functions move every earlier range:
  // unmoved, cold's change would now sit inside hot.
  for (let i = 6; i < 10; i++) {
    a[10 + i] = `  n += ${i + 2};\n`;
    if (i === 6) header += '// note\n'.repeat(120);
    commit();
  }
  await map();
  assert.equal(JSON.parse(p.ctx.store.meta('mapped_history')).commits_read, 4);
  assert.deepEqual(await ranked(), [['hot', 11, 10], ['cold', 11, 1]]);
  const windowLines = () => Graph.fromStore(p.ctx.store).node('module:src/two.js').attrs.window_lines;
  const incremental = windowLines();
  const long = (await diagnose(p.ctx, { config: cfg })).findings.filter((f) => f.kind === 'code.long-function' && f.scope[0] === 'src/two.js');
  assert.ok(long[0].impact > long[1].impact);
  assert.ok(long[0].measurements['function.churn_multiplier'] > long[1].measurements['function.churn_multiplier']);
  // A cold map of the same history agrees with the incremental one.
  p.ctx.store.run("DELETE FROM meta WHERE key IN ('history:cache', 'history:commits', 'map:last')");
  assert.equal((await map()).history.commits_read, 12);
  assert.deepEqual(await ranked(), [['hot', 11, 10], ['cold', 11, 1]]);
  assert.equal(incremental.length, 11);
  assert.deepEqual(windowLines(), incremental);
  // Uncommitted lines above both functions: the mapped function lines are the working tree's,
  // the window ranges HEAD's, so function churn is unmeasured for that file until it is committed.
  writeFileSync(join(p.dir, 'src/two.js'), `${'// draft\n'.repeat(40)}${source()}`);
  await map();
  assert.deepEqual((await ranked()).sort(), [['cold', 11, undefined], ['hot', 11, undefined]]);
  K.git(p.dir, 'commit', '-qam', 'draft');
  await map();
  assert.deepEqual(await ranked(), [['hot', 12, 10], ['cold', 12, 1]]);
});

test('a commit whose patch is too large to read leaves function churn unmeasured for the files it changed, cold or incremental (#527)', async () => {
  const body = () => Array.from({ length: 90 }, () => '  n += 1;\n');
  const a = body();
  const b = body();
  let header = '// header\n';
  const source = () => `${header}export function hot(n) {\n${a.join('')}  return n;\n}\n\nexport function cold(n) {\n${b.join('')}  return n;\n}\n`;
  const p = K.makeProject({ files: { 'src/two.js': source(), 'src/x.js': 'export const x = 1;\n', 'src/y.js': 'export const y = 1;\n' } });
  const cfg = K.cfg({ decomposition: { min_shared_commits: 2, max_changeset: 2 } });
  const map = () => mapRepository(p.ctx, { config: cfg, configDigest: K.canonical.digest(cfg) });
  const commit = () => {
    writeFileSync(join(p.dir, 'src/two.js'), source());
    K.git(p.dir, 'add', '-A');
    K.git(p.dir, 'commit', '-qm', 'edit');
  };
  const ranked = async () => (await diagnose(p.ctx, { config: cfg })).findings
    .filter((f) => f.kind === 'code.long-function' && f.scope[0] === 'src/two.js')
    .map((f) => [f.title.match(/hot|cold/)[0], f.measurements['module.churn'], f.measurements['function.churn']]);
  a[10] = '  n += 2;\n';
  commit();
  a[11] = '  n += 3;\n';
  commit();
  b[40] = '  n -= 1;\n';
  commit();
  await map();
  assert.deepEqual(await ranked(), [['hot', 3, 2], ['cold', 3, 1]]);
  // 120 lines above both functions, in one commit with a 900,000-line file of the same extension:
  // its patch is estimated past one read's budget, so its hunks are not read and cannot move the
  // earlier ranges. Read incrementally, the same commit must not count either.
  header += '// note\n'.repeat(120);
  mkdirSync(join(p.dir, 'vendor'));
  writeFileSync(join(p.dir, 'vendor/big.js'), '\n'.repeat(900_000));
  commit();
  a[12] = '  n += 4;\n';
  commit();
  await map();
  assert.equal(JSON.parse(p.ctx.store.meta('mapped_history')).commits_read, 2);
  assert.deepEqual((await ranked()).sort(), [['cold', 5, undefined], ['hot', 5, undefined]]);
  p.ctx.store.run("DELETE FROM meta WHERE key IN ('history:cache', 'history:commits', 'map:last')");
  assert.equal((await map()).history.commits_read, 6);
  assert.deepEqual((await ranked()).sort(), [['cold', 5, undefined], ['hot', 5, undefined]]);
  assert.equal(Graph.fromStore(p.ctx.store).node('module:src/two.js').attrs.window_lines, undefined);
});
