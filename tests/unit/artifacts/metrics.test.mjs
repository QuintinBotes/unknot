// architecture --metrics (#520): every metric on hand-built graphs, against hand-computed values.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { architectureMetrics, renderMetricsTable } from '../../../runtime/artifacts/metrics.mjs';
import { edge, imp, mod, node } from '../../fixtures/artifacts/systems.mjs';

test('a 4-module chain: propagation cost 10/16, no cycles, no core', () => {
  const g = Graph.fromFacts([...['a', 'b', 'c', 'd'].map((x) => mod(`${x}.ts`)), imp('a.ts', 'b.ts'), imp('b.ts', 'c.ts'), imp('c.ts', 'd.ts')]);
  const m = architectureMetrics(g);
  // Visibility rows (self included): a 4, b 3, c 2, d 1.
  assert.equal(m.propagation_cost, 0.625);
  assert.equal(m.propagation_method, 'exact');
  assert.deepEqual(m.core, { size: 0, share: 0 });
  assert.equal(m.classes, null);
  assert.deepEqual(m.cycles, { groups: 0, modules: 0, module_share: 0, loc: 0, loc_share: null });
});

// a -> b -> c -> a is the core; c -> d (shared), e -> a (control), f alone (periphery); a test
// importing a and a data file (no language) a imports are left out.
function system() {
  const loc = { a: 10, b: 20, c: 30, d: 40, e: 50, f: 50 };
  const dir = { a: 'p', b: 'p', c: 'p', d: 'q', e: 'q', f: 'r' };
  const path = (x) => `src/${dir[x]}/${x}.ts`;
  const type = (t, x, name, attrs = {}) => [node(t, `${path(x)}#${name}`, { name, path: path(x), attrs }), edge('CONTAINS', `module:${path(x)}`, `${t}:${path(x)}#${name}`)];
  return Graph.fromFacts([
    ...Object.keys(loc).map((x) => mod(path(x), { loc: loc[x] })),
    mod('src/p/a.test.ts', { is_test: true, loc: 999 }), imp('src/p/a.test.ts', path('a')),
    mod('src/p/data.json', { language: undefined, loc: 999 }), imp(path('a'), 'src/p/data.json'),
    ...[['a', 'b'], ['b', 'c'], ['c', 'a'], ['c', 'd'], ['e', 'a']].map(([x, y]) => imp(path(x), path(y))),
    // Package p: an interface, a concrete and an abstract class (A = 2/3); q: one concrete class (A = 0).
    ...type('interface', 'a', 'I'), ...type('class', 'b', 'B'), ...type('class', 'c', 'C', { abstract: true }), ...type('class', 'd', 'D'),
  ]);
}

test('a cyclic system: propagation cost, core/periphery, cycle share, main sequence, modularity', () => {
  const m = architectureMetrics(system());
  assert.equal(m.modules, 6);
  assert.equal(m.imports, 5);
  // Rows: a, b, c reach {a,b,c,d} = 4 each; d 1; e 5; f 1: 19 / 36.
  assert.equal(m.propagation_cost, 0.5278);
  // VFI/VFO: core (a,b,c) 4/4; d 5/1 shared; e 1/5 control; f 1/1 periphery.
  assert.deepEqual(m.core, { size: 3, share: 0.5 });
  assert.deepEqual(m.classes, { core: { size: 3, share: 0.5 }, shared: { size: 1, share: 0.1667 }, control: { size: 1, share: 0.1667 }, periphery: { size: 1, share: 0.1667 } });
  // 60 of 200 lines (the test module's 999 do not count).
  assert.deepEqual(m.cycles, { groups: 1, modules: 3, module_share: 0.5, loc: 60, loc_share: 0.3 });
  // p: Ce {d}, Ca {e}: I = 0.5, A = 2/3, D = 1/6. q: Ce {a}, Ca {c}: I = 0.5, A = 0, D = 0.5. r has no import across packages.
  assert.deepEqual(m.main_sequence, {
    packages: 2, mean_distance: 0.3333,
    by_package: [{ package: 'src/q', abstractness: 0, instability: 0.5, distance: 0.5 }, { package: 'src/p', abstractness: 0.6667, instability: 0.5, distance: 0.1667 }],
  });
  // Undirected, 2m = 10. p: 3 internal edges, degree 8: 6/10 - 0.64 = -0.04; q: 0 - (2/10)^2 = -0.04; r: 0.
  assert.equal(m.modularity.q, -0.08);
  assert.equal(m.modularity.groups, 3);
});

test('above the cost cap, propagation cost is estimated by sampled BFS and the classes are not placed', () => {
  const m = architectureMetrics(system(), { costCap: 0 });
  // 1000 samples over 6 modules: each module is a source 166 or 167 times, so the estimate stays near 19/36.
  assert.ok(Math.abs(m.propagation_cost - 19 / 36) < 0.01, String(m.propagation_cost));
  assert.match(m.propagation_method, /^sampled: forward BFS from 1000 of 6 modules/);
  assert.equal(m.classes, null);
  assert.deepEqual(m.core, { size: 3, share: 0.5 });
});

test('the exact closure is right across 32-bit words', () => {
  // A 70-module chain spans three words: (1 + ... + 70) / 70^2.
  const ids = Array.from({ length: 70 }, (_, i) => `m${String(i).padStart(2, '0')}.ts`);
  const g = Graph.fromFacts([...ids.map((x) => mod(x)), ...ids.slice(1).map((x, i) => imp(ids[i], x))]);
  assert.equal(architectureMetrics(g).propagation_cost, Math.round(((70 * 71) / 2 / 4900) * 10000) / 10000);
});

test('the table has one row per sample', () => {
  const m = architectureMetrics(system());
  const t = renderMetricsTable([{ label: 'HEAD', date: '2026-12-01', metrics: m }]).split('\n');
  assert.equal(t.length, 2);
  assert.match(t[1], /^HEAD\s+2026-12-01\s+6\s+52\.8%\s+3\s+50\.0%\s+50\.0%\s+30\.0%\s+0\.333\s+-0\.080$/);
});
