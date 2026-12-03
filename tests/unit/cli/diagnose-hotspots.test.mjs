import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { churnHotspots } from '../../../runtime/diagnose/impact.mjs';

after(() => K.cleanup());

test('the knee retains ties and distinguishes unmeasured and flat distributions', () => {
  const profile = (counts, measured = true) => churnHotspots(counts.map((n, i) => ({
    path: String(i), attrs: { window_commits: n },
  })), () => true, { window_measured: measured });
  assert.deepEqual(profile([2, 9, 1, 9, 1, 1]).files.map((f) => f.path), ['1', '3']);
  assert.deepEqual(profile([4, 4]), { measured: true, cutoff: null, files: [] });
  assert.deepEqual(profile([5, 4, 3, 2, 1]).files, []);
  assert.deepEqual(profile([40, 1]).files, [{ path: '0', commits: 40 }]);
  assert.deepEqual(profile([40, 1], false), { measured: false, cutoff: null, files: [] });
});

test('diagnose --hotspots measures scoped source files before applying the display limit', () => {
  const long = `export function amount(n) {\n${'  n += 1;\n'.repeat(90)}  return n;\n}\n`;
  const p = K.makeProject({ files: { 'src/a.js': long, 'src/b.js': long, 'tests/hot.test.js': long }, config:
    'version: 1\nmode: plan\ndecomposition:\n  min_shared_commits: 2\n  max_changeset: 2\n' });
  const cli = (...args) => execFileSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8' });
  for (const file of [...Array(10).fill('src/a.js'), ...Array(12).fill('tests/hot.test.js'), 'src/b.js']) {
    appendFileSync(join(p.dir, file), '// revision\n');
    K.git(p.dir, 'commit', '-qm', 'edit', '--', file);
  }
  cli('map');
  const view = JSON.parse(cli('diagnose', '--hotspots', '--json'));
  const hot = view.hotspots;
  assert.equal(hot.total, 1);
  assert.equal(hot.cutoff, 1);
  assert.deepEqual(hot.files.map(({ path, commits }) => [path, commits]), [['src/a.js', 10]]);
  for (const kind of ['code.long-function', 'module.knowledge-concentration']) {
    const finding = view.findings.find((f) => f.kind === kind && f.scope.includes('src/a.js'));
    assert.ok(hot.files[0].findings.includes(finding.id));
    assert.equal(finding.measurements['module.churn'], 10);
    assert.ok(finding.measurements['module.churn_multiplier'] > 1);
    const explanation = JSON.parse(cli('explain', finding.id, '--json'));
    assert.equal(explanation.impact.value, finding.impact);
    assert.equal(explanation.impact.churn_multiplier, finding.measurements['module.churn_multiplier']);
  }
  assert.match(cli('diagnose', '--hotspots', '--limit', '1'), /10 commits  src\/a\.js  F-/);
  assert.deepEqual(JSON.parse(cli('diagnose', '--hotspots', 'src/b.js', '--json')).hotspots.files, []);
  cli('map', '--no-history');
  assert.equal(JSON.parse(cli('diagnose', '--hotspots', '--json')).hotspots.measured, false);
});

test('diagnose --hotspots lists complexity, its trend and the most changed functions, busiest by commits × complexity (#527)', () => {
  const fBody = [];
  let gTail = '';
  const aSource = () => `export function f(n) {\n  if (n) {\n${fBody.join('')}  }\n  return n;\n}\n\nexport function g(n) {\n  if (n) {\n    n += 1;\n  }\n${gTail}  return n;\n}\n`;
  const quiet = ['d1', 'd2', 'd3', 'd4'].map((d) => `src/${d}.js`);
  const p = K.makeProject({ files: { 'src/a.js': aSource(), 'src/c.js': 'export const c = 0;\n', ...Object.fromEntries(quiet.map((q) => [q, 'export const d = 0;\n'])) },
    config: 'version: 1\nmode: plan\ndecomposition:\n  min_shared_commits: 2\n  max_changeset: 2\n' });
  const cli = (...args) => execFileSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8' });
  const commit = (file) => K.git(p.dir, 'commit', '-qm', 'edit', '--', file);
  gTail = '    n -= 1;\n';
  writeFileSync(join(p.dir, 'src/a.js'), aSource());
  commit('src/a.js');
  for (let i = 0; i < 9; i++) {
    fBody.push(`    n += ${i};\n`);
    writeFileSync(join(p.dir, 'src/a.js'), aSource());
    commit('src/a.js');
  }
  for (let i = 0; i < 12; i++) {
    appendFileSync(join(p.dir, 'src/c.js'), `export const c${i} = ${i};\n`);
    commit('src/c.js');
  }
  for (const q of quiet) {
    appendFileSync(join(p.dir, q), '// revision\n');
    commit(q);
  }
  cli('map');
  const hot = JSON.parse(cli('diagnose', '--hotspots', '--json')).hotspots;
  // c.js changed more often, but a.js has the complexity: 10 × 14 outranks 12 × 0.
  assert.deepEqual(hot.files.map(({ path, commits, complexity, complexity_trend }) => [path, commits, complexity, complexity_trend]),
    [['src/a.js', 10, 14, 10], ['src/c.js', 12, 0, 0]]);
  assert.deepEqual(hot.files[0].top_functions.map(({ name, commits }) => [name, commits]), [['f', 9], ['g', 1]]);
  assert.deepEqual(hot.files[1].top_functions, []);
  assert.match(cli('diagnose', '--hotspots'), /10 commits {2}src\/a\.js .*\[complexity 14 \(\+10 in the window\); most changed: f \(9\), g \(1\)\]/);
});
