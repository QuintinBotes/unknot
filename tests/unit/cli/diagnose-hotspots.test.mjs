import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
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
