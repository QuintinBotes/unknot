// Incremental derived facts (#145): when projection changed only some nodes and edges, the derived
// rows are brought forward from the stored ones and equal, in content and order, what a full
// recompute of the stored graph gives. Here the stored graph is changed by hand in the ways a
// map rarely produces on its own: a member of a component (one the build forbids) becomes test
// code, an end of a declared-only edge does, and a module gains or loses its node-level rows
// (its layer among them).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { rng } from '../../helpers/incremental-link.mjs';
import { computeDerived, DERIVED_EDGE_TYPES, DERIVED_KINDS, layerSpec, readDerived, updateDerived } from '../../../runtime/graph/derived.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

after(() => K.cleanup());

const cls = (ns, name, body, usings = '') => `${usings}namespace ${ns}\n{\n    public class ${name}\n    {\n        ${body}\n    }\n}\n`;
const files = {
  // B references A, while A's file names B's type: a cycle across build units (#72).
  'A/A.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="$(RepoRoot)Other/Other.csproj" /></ItemGroup></Project>\n',
  'A/Ledger.cs': cls('Shop.A', 'Ledger', 'Invoice i;', 'using Shop.B;\n'),
  'A/Mailer.cs': cls('Shop.A', 'Mailer', 'public void Send() { }'),
  'B/B.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../A/A.csproj" /></ItemGroup></Project>\n',
  'B/Invoice.cs': cls('Shop.B', 'Invoice', 'Ledger l;', 'using Shop.A;\n'),
  // A member nothing reads: the edge to Mailer is declared only.
  'B/Notify.cs': cls('Shop.B', 'Notify', '[Dependency]\n        public Mailer Mailer { get; set; }', 'using Shop.A;\n'),
  'web/a.js': "import { b } from './b.js';\nexport const a = () => b();\n",
  'web/b.js': "import { a } from './a.js';\nexport const b = () => a();\n",
  'web/api/c.js': 'export const c = 1;\n',
};

/** Every stored row of the current generation, kind by kind, in the published order. */
function stored(ctx) {
  const graph = Graph.fromStore(ctx.store, { edgeTypes: DERIVED_EDGE_TYPES });
  return Object.fromEntries(DERIVED_KINDS.map((kind) => [kind, readDerived(ctx, kind, { graph })]));
}

test('updated derived facts equal a full recompute of the changed graph, rows in the same order', async () => {
  const p = K.makeProject({ files });
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  const { ctx } = p;
  const scc = stored(ctx).scc.find((r) => r.body.members.includes('module:A/Ledger.cs'));
  assert.equal(scc?.body.impossible_by_build, true, 'the fixture has a component the build forbids');
  assert.ok(stored(ctx).declared_only.some((r) => r.key === 'module:B/Notify.cs>module:A/Mailer.cs'), 'and a declared-only edge');
  assert.deepEqual(computeDerived(Graph.fromStore(ctx.store, { edgeTypes: DERIVED_EDGE_TYPES })), computeDerived(Graph.fromStore(ctx.store)), 'the edges derived facts read are enough');

  // Change node rows by hand, as projection would, and bring the derived facts forward.
  const change = (edits, edges = []) => {
    const generation = Number(ctx.store.meta('generation'));
    const nodes = new Map();
    for (const [id, edit] of Object.entries(edits)) {
      const before = ctx.store.get('SELECT * FROM nodes WHERE id = ?', id);
      const attrs = JSON.parse(before.attrs);
      edit(attrs);
      const after = { ...before, attrs: JSON.stringify(attrs) };
      ctx.store.run('UPDATE nodes SET attrs = ? WHERE id = ?', after.attrs, id);
      nodes.set(id, [before, after]);
    }
    for (const [type, src, dst] of edges) ctx.store.run("INSERT INTO edges(type, src, dst, attrs, label, fact_ids) VALUES (?, ?, ?, '{}', 'observed', '[]')", type, src, dst);
    assert.equal(updateDerived(ctx, { nodes, edges }, generation, generation + 1), true);
    ctx.store.meta('generation', generation + 1);
    const full = computeDerived(Graph.fromStore(ctx.store));
    assert.deepEqual(stored(ctx), Object.fromEntries(DERIVED_KINDS.map((k) => [k, full[k]])));
  };
  change({ 'module:A/Ledger.cs': (a) => { a.is_test = true; } });
  assert.equal(stored(ctx).scc.find((r) => r.key === scc.key).body.finding, false, 'with one non-test member left, the component is no finding');
  change({ 'module:A/Mailer.cs': (a) => { a.is_test = true; } });
  assert.equal(stored(ctx).declared_only.find((r) => r.key === 'module:B/Notify.cs>module:A/Mailer.cs').body.test, true);
  change({ 'module:web/a.js': (a) => { delete a.exports; a.is_test = true; }, 'module:A/Ledger.cs': (a) => { delete a.is_test; } });
  change({ 'module:web/a.js': (a) => { a.exports = [{ name: 'a' }, { name: 'z' }]; delete a.is_test; } });
  // A module leaves its layer and comes back (#245).
  change({ 'module:web/api/c.js': (a) => { a.is_test = true; } });
  assert.equal(stored(ctx).layers.find((r) => r.key === 'module:web/api/c.js'), undefined);
  change({ 'module:web/api/c.js': (a) => { delete a.is_test; } });
  assert.deepEqual(stored(ctx).layers.find((r) => r.key === 'module:web/api/c.js')?.body, { layer: 'presentation', index: 0, source: 'directory' });
  // Owners change with no change to the module's own row.
  change({}, [['OWNED_BY', 'module:web/b.js', 'team:@example/web']]);
  assert.deepEqual(stored(ctx).ownership.find((r) => r.key === 'module:web/b.js')?.body, { owners: ['team:@example/web'] });
});

test('an incomplete projection delta or a different layer configuration requires a full calculation', async () => {
  const p = K.makeProject({ files });
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  const g = Number(p.ctx.store.meta('generation'));
  const pkg = p.ctx.store.get("SELECT * FROM nodes WHERE type = 'package' LIMIT 1");
  for (const delta of [
    { nodes: new Map(), edges: [['IMPORTS', 'module:web/a.js', 'module:web/b.js']] },
    { nodes: new Map(), edges: [['DEPENDS_ON', 'package:x', 'package:y']] },
    { nodes: new Map(), edges: [['CONTAINS', pkg.id, 'module:A/Ledger.cs']] },
    { nodes: new Map([[pkg.id, [pkg, pkg]]]), edges: [] },
  ]) assert.equal(updateDerived(p.ctx, delta, g, g + 1), false, JSON.stringify(delta.edges));
  assert.equal(updateDerived(p.ctx, { nodes: new Map(), edges: [] }, g, g + 1, layerSpec(['web/**', 'A/**'])), false, 'other layers than the stored ones');
});

test('import changes update only affected components and declarations, in cold-reader order', async () => {
  const path = (i) => `web/m${i}.js`;
  const id = (i) => `module:${path(i)}`;
  const p = K.makeProject({ files: {
    ...files,
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [path(i), `export const m${i} = ${i};\n`])),
  } });
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  const { ctx } = p;
  const key = 'module:web/a.js';
  const kept = () => ctx.store.all("SELECT rowid, kind, key, body FROM derived WHERE kind IN ('scc', 'scc_strict') AND key=?", key);
  const untouched = kept();
  assert.equal(untouched.length, 2);
  // Fail if a local change attempts to replace either of the independent cycle's rows.
  ctx.store.run(`CREATE TEMP TRIGGER protect_cycle BEFORE DELETE ON derived
    WHEN old.kind IN ('scc', 'scc_strict') AND old.key = 'module:web/a.js'
    BEGIN SELECT RAISE(FAIL, 'untouched cycle rewritten'); END`);

  const change = (edits, other = [], packages = []) => {
    const generation = Number(ctx.store.meta('generation'));
    const edges = [];
    const nodes = new Map();
    const imports = new Map(edits.map(([a, b, attrs]) => [`${a}>${b}`, ['IMPORTS', id(a), id(b), attrs]]));
    for (const [type, from, to, attrs] of [...imports.values(), ...other]) {
      const current = ctx.store.get('SELECT attrs FROM edges WHERE type=? AND src=? AND dst=?', type, from, to)?.attrs ?? null;
      const value = attrs && JSON.stringify(attrs);
      if (current === value) continue;
      if (current !== null) ctx.store.run('DELETE FROM edges WHERE type=? AND src=? AND dst=?', type, from, to);
      if (value !== null) ctx.store.run("INSERT INTO edges(type, src, dst, attrs, label, fact_ids) VALUES (?, ?, ?, ?, 'observed', '[]')", type, from, to, value);
      edges.push([type, from, to, current, value]);
    }
    for (const [id, edit] of packages) {
      const before = ctx.store.get('SELECT * FROM nodes WHERE id=?', id);
      const attrs = JSON.parse(before.attrs);
      edit(attrs);
      const after = { ...before, attrs: JSON.stringify(attrs) };
      ctx.store.run('UPDATE nodes SET attrs=? WHERE id=?', after.attrs, id);
      nodes.set(id, [before, after]);
    }
    assert.equal(updateDerived(ctx, { nodes, edges }, generation, generation + 1), true);
    ctx.store.meta('generation', generation + 1);
    assert.deepEqual(stored(ctx), computeDerived(Graph.fromStore(ctx.store)), JSON.stringify([...edits, ...other]));
    assert.deepEqual(kept(), untouched);
  };
  const declared = { declared_only: true, unused_member: 'peer', line: 7 };
  change([[0, 1, declared], [1, 2, {}], [2, 3, {}]]);
  change([[3, 0, {}]]); // The new cycle includes two modules untouched by the change.
  assert.equal(stored(ctx).declared_only.find((r) => r.key === `${id(0)}>${id(1)}`).body.component, id(0));
  change([[2, 3, { lazy: true }], [7, 7, {}]]);
  assert.equal(stored(ctx).scc.find((r) => r.key === id(0)).body.finding, false);
  change([[1, 2, null], [3, 1, {}], [0, 1, { ...declared, type_only: true }]]);
  assert.equal(stored(ctx).declared_only.find((r) => r.key === `${id(0)}>${id(1)}`).body.component, null);

  const a = ctx.store.get("SELECT id FROM nodes WHERE type='package' AND path='A/A.csproj'")?.id;
  const b = ctx.store.get("SELECT id FROM nodes WHERE type='package' AND path='B/B.csproj'")?.id;
  assert.ok(a && b);
  change([], [['DEPENDS_ON', a, b, {}]], [[a, (attrs) => { delete attrs.references_unresolved; }]]);
  assert.equal(stored(ctx).scc.find((r) => r.key === 'module:A/Ledger.cs').body.impossible_by_build, undefined);
  change([], [['DEPENDS_ON', a, b, null]]);
  assert.equal(stored(ctx).scc.find((r) => r.key === 'module:A/Ledger.cs').body.impossible_by_build, true);
  change([], [['CONTAINS', b, 'module:B/Invoice.cs', null]]);
  assert.equal(stored(ctx).scc.find((r) => r.key === 'module:A/Ledger.cs').body.impossible_by_build, undefined);

  const random = rng(145);
  const attrs = [null, {}, declared, { type_only: true }, { intra_package: true }, { lazy: true }];
  for (let step = 0; step < 35; step++) {
    const pick = (n) => Math.floor(random() * n);
    change(Array.from({ length: 3 }, () => [pick(10), pick(10), attrs[pick(attrs.length)]]));
  }
});

test('a change to the configured layers rewrites the layers rows on the next map (#245)', async () => {
  const p = K.makeProject({ files });
  const layersOf = () => Object.fromEntries(stored(p.ctx).layers.map((r) => [r.key, `${r.body.layer}:${r.body.index}:${r.body.source}`]));
  const map = (layers) => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan', ...(layers && { detectors: { 'module.layer-bypass': { layers } } }) }), configDigest: JSON.stringify(layers ?? null), history: false });
  const byDirectory = { 'module:web/a.js': 'presentation:0:directory', 'module:web/api/c.js': 'presentation:0:directory', 'module:web/b.js': 'presentation:0:directory' };
  await map();
  assert.deepEqual(layersOf(), byDirectory);
  await map([{ name: 'web', globs: ['web/**'] }, { name: 'core', glob: 'A/**' }]);
  assert.deepEqual(layersOf(), { 'module:A/Ledger.cs': 'core:1:configured', 'module:A/Mailer.cs': 'core:1:configured', 'module:web/a.js': 'web:0:configured', 'module:web/api/c.js': 'web:0:configured', 'module:web/b.js': 'web:0:configured' });
  await map();
  assert.deepEqual(layersOf(), byDirectory);
});

test('storedDerived reads one stored fact by key, as readDerived over the whole graph gives it', async () => {
  const { storedDerived } = await import('../../../runtime/graph/derived.mjs');
  const p = K.makeProject({ files });
  assert.equal(storedDerived(p.ctx, 'public_surface', 'module:web/a.js'), undefined, 'nothing stored before a map');
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  const rows = stored(p.ctx).public_surface;
  assert.ok(rows.length, 'the fixture has a public surface');
  for (const r of rows) assert.deepEqual(storedDerived(p.ctx, 'public_surface', r.key), r.body);
  assert.equal(storedDerived(p.ctx, 'public_surface', 'module:no/such.js'), null);
});
