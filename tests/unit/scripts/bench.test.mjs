import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DENSE_SHAPE, GATES, RELEASE_GATES, SMALL_TIER_GATES, SYNTHETIC_GATES, gate, generateFixture, syntheticGates, touch, writeCsharpIndex } from '../../../scripts/bench.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

const listing = (dir) => {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listing(p).map((x) => `${e.name}/${x}`));
    else out.push(`${e.name}:${statSync(p).size}`);
  }
  return out.sort();
};

test('the multi-language fixture is deterministic and covers five languages with tests', () => {
  const a = mkTmp(join(tmpdir(), 'uk-bench-a-'));
  const b = mkTmp(join(tmpdir(), 'uk-bench-b-'));
  try {
    const pa = generateFixture(a, 1000);
    generateFixture(b, 1000);
    assert.deepEqual(listing(a), listing(b));
    for (const ext of ['ts', 'py', 'cs', 'java', 'go']) assert.ok(pa.some((p) => p.endsWith(`.${ext}`)), ext);
    assert.ok(pa.some((p) => /Tests\.cs$/.test(p)) && pa.some((p) => /Test\.java$/.test(p)) && pa.some((p) => /_test\.go$/.test(p)));
    const cs = pa.find((p) => p.endsWith('.cs') && !p.endsWith('Tests.cs'));
    assert.match(readFileSync(join(a, cs), 'utf8'), /namespace Bench\.Mod\d+\.Sub\d;/);
    for (const p of pa.filter((x) => /\.(cs|java)$/.test(x)).slice(0, 5)) {
      assert.ok(touch(p, readFileSync(join(a, p), 'utf8')).includes('ouched'));
    }
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('the dense fixture has a dozen or more calls per C# file, each resolved by its SCIP index (#622)', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-bench-dense-'));
  try {
    const paths = generateFixture(dir, 300, DENSE_SHAPE);
    const cs = paths.filter((p) => p.endsWith('.cs'));
    const calls = cs.reduce((n, p) => n + (readFileSync(join(dir, p), 'utf8').match(/\.Fn0\(input\)/g)?.length ?? 0), 0);
    assert.ok(calls / cs.length >= 10, `${calls} calls in ${cs.length} files`);
    const methods = () => readFileSync(join(dir, 'index.scip'), 'latin1').split('#Fn0().').length - 1;
    writeCsharpIndex(dir, paths);
    const declared = methods();
    writeCsharpIndex(dir, paths, { references: true });
    assert.equal(methods() - declared, calls);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the bench gate checks the ratios of #88 against their bounds', () => {
  assert.deepEqual(GATES, { unchanged_vs_cold: 0.1, changed_vs_unchanged: 2, store_vs_tree: 3 });
  const run = (cold, unchanged, changed, store, tree) => gate({ cold: { wall_ms: cold }, unchanged: { wall_ms: unchanged }, incremental: { wall_ms: changed }, store_bytes: store, tree_bytes: tree });
  assert.deepEqual(run(100, 10, 20, 30, 10), { ratios: { unchanged_vs_cold: 0.1, changed_vs_unchanged: 2, store_vs_tree: 3 }, over: [] }, 'each bound is inclusive');
  assert.deepEqual(run(100, 11, 23, 31, 10).over, ['unchanged_vs_cold', 'changed_vs_unchanged', 'store_vs_tree']);
  assert.deepEqual(run(100, 5, 11, 1, 10).over, ['changed_vs_unchanged']);
});

test('the synthetic tiers bound the store per mapped file and only report store / tree (#467)', () => {
  assert.deepEqual(SYNTHETIC_GATES, { unchanged_vs_cold: 0.1, changed_vs_unchanged: 2, store_bytes_per_file: 8192 });
  // main at 50k (#145): cold 255.3 s, no change 0.62 s, 10 files 1.17 s, store 340,265,416 bytes, tree 24,481,117 bytes.
  const main = { cold: { wall_ms: 255300 }, unchanged: { wall_ms: 620 }, incremental: { wall_ms: 1170 }, files: 50000, store_bytes: 340265416, tree_bytes: 24481117 };
  assert.deepEqual(gate(main, SYNTHETIC_GATES).over, [], 'main passes although its store is 13.9 times the tree');
  assert.deepEqual(gate({ ...main, store_bytes: main.store_bytes * 2 }, SYNTHETIC_GATES).over, ['store_bytes_per_file']);
  assert.deepEqual(gate(main).over, ['store_vs_tree'], 'the real-repository bound is unchanged');
});

test('the release gate checks only the bounds main meets: no change and changed against cold', () => {
  assert.deepEqual(RELEASE_GATES, { unchanged_vs_cold: 0.1, changed_vs_cold: 0.5 });
  const run = (cold, unchanged, changed) => gate({ cold: { wall_ms: cold }, unchanged: { wall_ms: unchanged }, incremental: { wall_ms: changed }, store_bytes: 50, tree_bytes: 1 }, RELEASE_GATES);
  assert.deepEqual(run(100, 10, 50), { ratios: { unchanged_vs_cold: 0.1, changed_vs_cold: 0.5 }, over: [] }, 'each bound is inclusive; store size is not gated');
  assert.deepEqual(run(100, 2, 51).over, ['changed_vs_cold']);
  assert.deepEqual(run(100, 11, 20).over, ['unchanged_vs_cold']);
});

test('below 50k files the gate bounds a changed re-map against the cold map, not the no-change one (#483)', () => {
  assert.deepEqual(SMALL_TIER_GATES, { unchanged_vs_cold: 0.1, changed_vs_cold: 0.5, store_bytes_per_file: 8192 });
  assert.equal(syntheticGates(10_000), SMALL_TIER_GATES);
  assert.equal(syntheticGates(50_000), SYNTHETIC_GATES);
  // main at 10k (#483): cold 23.2 s, no change 0.264 s, 10 files 0.542 s (2.05x), store about 65 MB.
  const tenK = { cold: { wall_ms: 23200 }, unchanged: { wall_ms: 264 }, incremental: { wall_ms: 542 }, files: 10000, store_bytes: 65e6 };
  assert.deepEqual(gate(tenK, syntheticGates(tenK.files)).over, [], 'the fixed-cost ratio no longer fails the 10k tier');
  assert.deepEqual(gate(tenK, SYNTHETIC_GATES).over, ['changed_vs_unchanged']);
  assert.deepEqual(gate({ ...tenK, incremental: { wall_ms: 11700 } }, syntheticGates(tenK.files)).over, ['changed_vs_cold'], 'a changed re-map over half the cold map still fails');
});
