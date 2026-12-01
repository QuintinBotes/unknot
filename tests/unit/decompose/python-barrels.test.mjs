import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse } from '../../golden/_harness.mjs';
import { buildAffinity } from '../../../runtime/decompose/affinity.mjs';
import detectors from '../../../runtime/diagnose/detectors/module.mjs';
import { collapseBarrels, importWeight } from '../../../runtime/graph/barrels.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

const bin = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));
const entry = 'module:catalog/__init__.py';
const publicModule = 'module:catalog/public.py';
const alpha = 'module:catalog/alpha.py';
const beta = 'module:catalog/beta.py';
const first = 'module:consumers/first.py';
const third = 'module:consumers/third.py';
const fourth = 'module:consumers/fourth.py';
const nonBarrels = {
  'empty_package/__init__.py': '',
  'documented_package/__init__.py': '"""Package documentation."""\n',
  'conditional_package/__init__.py': 'try:\n    from support import A\nexcept ImportError:\n    from math import pi as A\n',
  'mixed_package/__init__.py': 'import support\nfrom support import A\n',
  'invalid_exports_package/__init__.py': 'from support import A\n__all__ = ["missing"]\n',
};
let fixture;
let raw;

before(async () => {
  fixture = await analyse('python-barrels', {
    skipDiagnose: true,
    extra: {
      ...nonBarrels,
      'support.py': 'A = 1\n',
      'consumers/non_barrels.py': [
        'import empty_package',
        'import documented_package',
        'from conditional_package import A as conditional',
        'from mixed_package import A as mixed',
        'from invalid_exports_package import A as invalid',
        'from active import own_definition',
      ].join('\n'),
    },
  });
  raw = Graph.fromStore(fixture.ctx.store);
});
after(() => fixture?.ctx.store.close());

function cli(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args, '--cwd', fixture.dir], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  return stdout;
}

test('Python re-export-only files are marked as barrels and keep original imports', () => {
  assert.equal(raw.node(entry).attrs.barrel, true);
  assert.equal(raw.node(publicModule).attrs.barrel, true);
  assert.equal(raw.node('module:active/__init__.py').attrs.barrel, undefined);
  assert.equal(raw.in(entry, 'IMPORTS').length, 5);
  assert.deepEqual(raw.out(first, 'IMPORTS').map((e) => [e.to, e.attrs.names]), [[entry, ['A']]]);
  assert.deepEqual(raw.out(entry, 'IMPORTS').map((e) => [e.to, e.attrs.barrel_exports]), [
    [alpha, [['*', '*']]],
    [publicModule, [['*', '*']]],
  ]);
  assert.deepEqual(raw.out(publicModule, 'IMPORTS').map((e) => [e.to, e.attrs.barrel_exports]), [[beta, [['B', 'Beta']]]]);
});

test('ordinary Python packages keep their consumers’ import edges', () => {
  const consumer = 'module:consumers/non_barrels.py';
  const packages = ['active/__init__.py', ...Object.keys(nonBarrels)].map((path) => `module:${path}`).sort();
  for (const id of packages) assert.equal(raw.node(id).attrs.barrel, undefined, id);
  const edges = raw.out(consumer, 'IMPORTS');
  assert.deepEqual(edges.map((e) => e.to).sort(), packages);
  assert.deepEqual(collapseBarrels(raw).out(consumer, 'IMPORTS'), edges);
});

test('graph hubs invalidates the old cache and ranks Python suppliers', () => {
  const store = fixture.ctx.store;
  const key = 'graph:hubs:all';
  store.meta(key, JSON.stringify({ version: 2, generation: store.meta('generation'), hubs: { fan_in: [], fan_out: [] } }));
  const hubs = JSON.parse(cli('graph', 'hubs', '--json'));
  assert.equal(hubs.barrels_collapsed, 2);
  assert.deepEqual(hubs.fan_in.slice(0, 2), [{ id: alpha, n: 4 }, { id: beta, n: 4 }]);
  assert.ok([...hubs.fan_in, ...hubs.fan_out].every(({ id }) => !raw.node(id).attrs.barrel));
  assert.match(cli('graph', 'hubs'), /Collapsed 2 re-export barrels\./);
});

test('diagnose finds hubs at the Python suppliers', () => {
  const detector = detectors.find((d) => d.id === 'module.hub-module');
  const findings = detector.detect({ graph: raw, options: { fan_in: 4, fan_out: 1 } });
  assert.deepEqual(findings.map((f) => f.scope), [['catalog/alpha.py'], ['catalog/beta.py']]);
});

test('decomposition weights Python consumer coupling by the supplying modules', () => {
  const graph = collapseBarrels(raw);
  assert.deepEqual(graph.out(first, 'IMPORTS').map((e) => [e.to, importWeight(e)]), [[alpha, 1]]);
  assert.deepEqual(graph.out(third, 'IMPORTS').map((e) => e.to), [beta]);
  assert.deepEqual(graph.out(fourth, 'IMPORTS').map((e) => [e.to, importWeight(e)]).sort(), [[alpha, 0.5], [beta, 0.5]]);

  const affinity = buildAffinity(graph, {
    modules: raw.nodes('module').map((n) => n.id),
    importGraph: raw,
    weights: { structural: 1, data: 0, evolutionary: 0, semantic: 0 },
  });
  assert.deepEqual(affinity.edges.filter((e) => e.b === first).map((e) => [e.a, e.w]), [[alpha, 1]]);
  assert.deepEqual(affinity.edges.filter((e) => e.b === third).map((e) => [e.a, e.w]), [[beta, 1]]);
  assert.deepEqual(affinity.edges.filter((e) => e.b === fourth).map((e) => [e.a, e.w]), [[alpha, 0.5], [beta, 0.5]]);
  assert.ok(affinity.edges.some((e) => e.a === entry && e.b === alpha));
});
