import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../../helpers/tmp.mjs';
import { compareParity } from '../../../runtime/verify/parity.mjs';

const fixture = () => JSON.parse(readFileSync(new URL('../../fixtures/runtime/parity.json', import.meta.url)));
const cli = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));

test('offline comparison reports differing paths, suppresses only an exact rule, preserves effect order', () => {
  const file = fixture();
  file.candidate[0].observation.status = 500;
  file.candidate[0].observation.output['/nested/timestamp'] = 'private-value';
  file.baseline[1].observation.effects.push('second');
  file.candidate[1].observation.effects = ['second', 'invoice-issued', 'private-value'];
  const cwd = mkTmp(join(tmpdir(), 'uk-parity-'));
  writeFileSync(join(cwd, 'parity.json'), JSON.stringify(file));
  const result = execFileSync(process.execPath, [cli, 'verify', 'parity', 'parity.json', '--json'], { cwd, encoding: 'utf8' });
  assert.ok(!result.includes('private-value'));
  const r = JSON.parse(result);
  assert.deepEqual(r.cases[0].changed, ['/status', '/output/nested/timestamp', '/output/total']);
  assert.deepEqual(r.cases[1].changed, ['/effects/length', '/effects/0', '/effects/1', '/effects/2']);
  assert.deepEqual(r.ignore_output_paths, ['/timestamp']);
  assert.deepEqual([r.compared, r.expected, r.mismatches], [2, 2, 2]);
  assert.ok(!existsSync(join(cwd, '.unknot')));
  writeFileSync(join(cwd, 'broken.json'), '{"private-value" nope');
  const bad = spawnSync(process.execPath, [cli, 'verify', 'parity', 'broken.json', '--json'], { cwd, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.ok(!bad.stdout.includes('private-value'));
});

test('expected coverage is independent of observation count and serialization order', () => {
  const file = fixture();
  file.candidate[0].observation.output['/total'] = '12.50';
  file.baseline[0].repeats = [structuredClone(file.candidate[0].observation)];
  file.expected.push(...Array.from({ length: 98 }, (_, i) => ({ operation: 'checkout', case_id: 'missing-' + i })));
  file.candidate.pop();
  const r = compareParity(file);
  assert.deepEqual([r.compared, r.expected, r.matches, r.incomplete], [1, 100, 1, 99]);
  assert.deepEqual(r.cases.at(-1).reasons, ['missing_candidate']);
  file.expected.reverse();
  file.baseline.reverse();
  assert.deepEqual(compareParity(file), r);
});

test('repeats distinguish an unstable baseline from duplicate rows, even at the wrong revision', () => {
  const file = fixture();
  file.baseline[0].repeats = [file.candidate[0].observation];
  file.candidate[0].revision = 'wrong';
  file.candidate.push(file.candidate[0]);
  const r = compareParity(file);
  assert.deepEqual(r.cases[0].reasons, ['duplicate_candidate', 'wrong_candidate_revision', 'unstable_baseline']);
  assert.equal(r.cases[1].status, 'match');
  assert.equal(r.matches, 1);
  delete file.baseline[0].observation.effects;
  assert.throws(() => compareParity(file), /effects/);
});
