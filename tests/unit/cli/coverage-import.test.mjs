import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { readCoverage, scopeCoverage } from '../../../adapters/quality/coverage.mjs';

after(() => K.cleanup());
const paths = new Set(['src/a.js', 'src/b.js']);
const xml = '<?xml version="1.0"?><!DOCTYPE coverage SYSTEM "coverage.dtd"><coverage><sources><source>src</source></sources><packages><package><classes><class filename="a.js"><lines><line hits="1" number="1"/><line number="2" hits="0"/></lines></class><class filename="missing.py"/></classes></package></packages></coverage>';
const lcov = 'SF:src/a.js\nDA:1,0\nDA:2,0\nend_of_record\nSF:src/a.js\nDA:1,1\nend_of_record\nSF:missing.py\nend_of_record\n';

test('Cobertura and LCOV resolve the same executed lines and report unmapped files', () => {
  for (const input of [xml, lcov]) {
    const { files, unmatched } = readCoverage(input, { paths, root: '/work' });
    assert.deepEqual(files, [{ path: 'src/a.js', executable: [1, 2], covered: [1] }]);
    assert.equal(unmatched, 1);
  }
  assert.throws(() => readCoverage(xml.replace('</class>', ''), { paths, root: '/work' }), /mismatched/);
  assert.throws(() => readCoverage(lcov.replace('DA:1,0', 'DA:NaN,2'), { paths, root: '/work' }), /invalid/);
});

test('the CLI imports coverage, explains its share and reports stale evidence', () => {
  const p = K.makeProject({ files: { 'src/a.js': `export function work(n) {\n${'  n += 1;\n'.repeat(100)}  return n;\n}\n` } });
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  cli('map');
  const f = cli('diagnose').findings.find((f) => f.scope.includes('src/a.js'));
  assert.ok(f);
  writeFileSync(join(p.dir, 'coverage.info'), lcov);
  const imported = cli('import', 'coverage', 'coverage.info');
  assert.deepEqual([imported.format, imported.mapped, imported.unmatched, imported.commit], ['lcov', 1, 1, p.commit]);
  const result = cli('explain', f.id);
  assert.equal(result.coverage.share, 0.5);
  assert.equal(result.coverage.stale, false);
  assert.match(result['10_uncertainty'].at(-1), /50.0%/);
  assert.equal(cli('import', 'coverage', 'coverage.info').imported_at, imported.imported_at);
  cli('import', 'coverage', 'coverage.info', '--commit', '1'.repeat(40));
  assert.equal(cli('explain', f.id).coverage.stale, true);
  const past = scopeCoverage({ files: [], expires_at: '2025-01-01', imported_at: '2024-12-01', commit: 'abc' }, ['src'], 'abc', '2026-01-01');
  assert.equal(past.share, null);
  assert.equal(past.stale, true);
});
