import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { diagnose } from '../../../runtime/diagnose/engine.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { mapStaging, usesMapStaging } from '../../../runtime/state/map-staging.mjs';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());

const clone = (name) => readFileSync(new URL(`../../fixtures/detectors/clones/${name}.js`, import.meta.url), 'utf8');

async function snapshot(ctx, config) {
  const { store } = ctx;
  const { findings, errors } = await diagnose(ctx, { config });
  assert.deepEqual(errors, []);
  return {
    facts: store.all(`SELECT f.id,f.kind,f.subject,f.predicate,f.object,f.attrs,f.source_type,
      f.source_ref,f.extractor,f.confidence,f.scope,f.contradicts,f.path,f.expires_at,f.digest
      FROM facts f ORDER BY f.id`),
    nodes: store.all('SELECT * FROM nodes ORDER BY id'),
    edges: store.all('SELECT * FROM edges ORDER BY id'),
    // What readers see: the rows `_done` points at (a carried-forward generation or the new one), in key order.
    derived: (() => {
      const generation = Number(store.meta('generation') ?? 0);
      const { rows, ...done } = JSON.parse(store.get("SELECT body FROM derived WHERE kind='_done' AND generation=?", generation)?.body ?? '{}');
      return [...store.all("SELECT kind,key,body FROM derived WHERE generation=? AND kind!='_done' ORDER BY kind,key", rows ?? generation), done];
    })(),
    findings: findings.map(({ id, ...f }) => f).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)),
  };
}

test('staged publication matches the ordinary graph across build units, cycles and deletion', async () => {
  const p = K.makeProject({ files: {
    'A/A.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../B/B.csproj" /></ItemGroup></Project>',
    'B/B.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../A/A.csproj" /></ItemGroup></Project>',
    'A/Orders.cs': 'using Shop.B;\nnamespace Shop.A { public class Orders { public Invoices One; public Legacy Old; } }',
    'B/Invoices.cs': 'using Shop.A;\nnamespace Shop.B { public class Invoices { public Orders One; public const string InvoiceMetric = "invoice.read"; } }',
    'B/Legacy.cs': 'namespace Shop.B { public class Legacy { } }',
    'src/orders.js': clone('orders'),
    'src/invoices.js': clone('invoices'),
    'py/sample.py': 'def sample():\n    return 17\n',
    'py/consumer.py': 'from py.sample import sample\n\ndef consumer():\n    return sample()\n',
  } });
  const ordinary = K.cfg({ mode: 'observe', map: { staged: false } });
  const staged = { ...ordinary, map: { staged: true } };
  const extraStore = K.store.openStore(join(p.ctx.paths.base, 'staged.sqlite'));
  const candidate = { ...p.ctx, store: extraStore, paths: { ...p.ctx.paths, cas: join(p.ctx.paths.base, 'staged-cas') } };
  const map = (ctx, config, full) => mapRepository(ctx, { config, full, configDigest: 'test', history: false });
  const edge = (from, to) => `IMPORTS|module:${from}|module:${to}`;
  try {
    const reference = await map(p.ctx, ordinary, false);
    const result = await map(candidate, staged, false);
    assert.deepEqual(reference.failures, []);
    assert.equal(reference.staging_bytes, undefined);
    assert.deepEqual(result.failures, []);
    assert.ok(result.staging_bytes > 0);
    const initial = await snapshot(candidate, staged);
    assert.deepEqual(initial, await snapshot(p.ctx, ordinary));
    const edges = new Set(initial.edges.map((e) => e.id));
    assert.ok(edges.has(edge('A/Orders.cs', 'B/Invoices.cs')));
    assert.ok(edges.has(edge('B/Invoices.cs', 'A/Orders.cs')));
    assert.ok(edges.has(edge('A/Orders.cs', 'B/Legacy.cs')));
    assert.ok(edges.has(edge('py/consumer.py', 'py/sample.py')));
    assert.ok(initial.findings.some((f) => f.kind === 'module.dependency-cycle'));
    assert.ok(initial.nodes.some((n) => JSON.parse(n.attrs).clones?.length));

    const unchanged = await map(candidate, staged, false);
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.staging_bytes, undefined);
    assert.deepEqual(unchanged.facts_read, { files: 0, facts: 0, pages: 0, all: { files: 0, facts: 0, pages: 0 } });

    writeFileSync(join(p.dir, 'A', 'Orders.cs'),
      'using Shop.B;\nnamespace Shop.A { public class Orders { public Invoices One; public Legacy Old; public string Metric() { return Invoices.InvoiceMetric; } } }');
    const warmOrdinary = await map(p.ctx, ordinary, false);
    const warmStaged = await map(candidate, staged, false);
    for (const warm of [warmOrdinary, warmStaged]) {
      assert.deepEqual(warm.failures, []);
      assert.equal(warm.link.generic.relinked, 1);
      assert.equal(warm.discover_files.literals.scanned, 1);
    }
    const edited = await snapshot(candidate, staged);
    assert.deepEqual(edited, await snapshot(p.ctx, ordinary));
    assert.ok(edited.facts.some((f) => f.predicate === 'REFERENCES' && JSON.parse(f.attrs).via === 'InvoiceMetric'));

    K.git(p.dir, 'rm', 'B/Legacy.cs');
    K.git(p.dir, 'commit', '-qm', 'delete cross-unit target');
    assert.deepEqual((await map(p.ctx, ordinary, true)).failures, []);
    const incremental = await map(candidate, staged, false);
    assert.deepEqual(incremental.failures, []);
    assert.equal(incremental.staging_bytes, undefined);
    assert.equal(incremental.derived, 'updated');
    assert.deepEqual(await snapshot(candidate, staged), await snapshot(p.ctx, ordinary));
    assert.deepEqual((await map(candidate, staged, true)).failures, []);
    const changed = await snapshot(candidate, staged);
    assert.deepEqual(changed, await snapshot(p.ctx, ordinary));
    assert.ok(!changed.nodes.some((n) => n.id === 'module:B/Legacy.cs'));
    assert.ok(!changed.edges.some((e) => e.id === edge('A/Orders.cs', 'B/Legacy.cs')));
  } finally {
    extraStore.close();
  }
});

test('a staged map finds the clones an ordinary one does, and drops hashes past the posting limit (#627)', async () => {
  // 25 copies put every hash of the copied file in more files than MAX_POSTINGS (20): boilerplate, not a clone signal.
  const copies = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`copies/c${String(i).padStart(2, '0')}.js`, clone('unrelated')]));
  const p = K.makeProject({ files: { ...copies, 'src/orders.js': clone('orders'), 'src/invoices.js': clone('invoices') } });
  const ordinary = K.cfg({ mode: 'observe', map: { staged: false } });
  const staged = { ...ordinary, map: { staged: true } };
  const extraStore = K.store.openStore(join(p.ctx.paths.base, 'staged.sqlite'));
  const candidate = { ...p.ctx, store: extraStore, paths: { ...p.ctx.paths, cas: join(p.ctx.paths.base, 'staged-cas') } };
  const clones = (ctx) => ctx.store.all("SELECT id, attrs FROM nodes WHERE type='module' ORDER BY id")
    .map((n) => [n.id, JSON.parse(n.attrs).clones ?? null]).filter(([, c]) => c);
  try {
    assert.deepEqual((await mapRepository(p.ctx, { config: ordinary, configDigest: 'test', history: false })).failures, []);
    const result = await mapRepository(candidate, { config: staged, configDigest: 'test', history: false });
    assert.deepEqual(result.failures, []);
    assert.ok(result.staging_bytes > 0);
    const found = clones(candidate);
    assert.deepEqual(found, clones(p.ctx));
    assert.deepEqual(found.map(([id]) => id), ['module:src/invoices.js', 'module:src/orders.js']);
  } finally {
    extraStore.close();
  }
});

test('default staging applies to large cold or full maps and preserves the explicit override', () => {
  const { ctx: { store } } = K.makeProject();
  assert.equal(usesMapStaging(store, { config: {} }, 999), false);
  assert.equal(usesMapStaging(store, { config: {} }, 1000), true);
  assert.equal(usesMapStaging(store, { config: { map: { staged: false } } }, 1000), false);
  assert.equal(usesMapStaging(store, { config: { map: { staged: true } } }, 1), true);
  store.meta('generation', 1);
  assert.equal(usesMapStaging(store, { config: {} }, 1000), false);
  assert.equal(usesMapStaging(store, { config: {} }, 99_999), false);
  assert.equal(usesMapStaging(store, { config: {} }, 100_000), true);
  assert.equal(usesMapStaging(store, { config: { map: { staged: false } } }, 100_000), false);
  assert.equal(usesMapStaging(store, { config: {}, full: true }, 1000), true);
});

test('staged output bounds batch bytes and reads ranges across batches', (t) => {
  const store = new K.store.Store(':memory:');
  const staging = mapStaging(store);
  t.after(() => { staging.close(); store.close(); });
  const output = staging.output();
  const facts = Array.from({ length: 4 }, (_, i) => ({ i, attrs: { detail: 'é'.repeat(280 * 1024) } }));
  output.append(facts);
  assert.equal(output.length, facts.length);
  assert.deepEqual([...output.range(1, 3)], facts.slice(1, 3));
  const { rows, bytes } = store.get('SELECT count(*) AS rows,max(length(CAST(facts AS BLOB))) AS bytes FROM temp.map_output');
  assert.ok(rows > 1);
  assert.ok(bytes <= 1024 * 1024);
});

test('a rejected staged publication leaves the previous graph readable and cleans up scratch data', async () => {
  const { ctx, dir } = K.makeProject();
  const config = K.cfg({ mode: 'observe', map: { staged: true } });
  const opts = { config, configDigest: 'test', history: false };
  await mapRepository(ctx, opts);
  const reader = K.store.openStore(ctx.store.file, { readOnly: true });
  const generation = reader.meta('generation');
  const nodes = reader.all('SELECT * FROM nodes ORDER BY id');
  writeFileSync(join(dir, 'src', 'c.js'), 'export const c = 3;\n');
  K.git(dir, 'add', 'src/c.js');
  K.git(dir, 'commit', '-qm', 'change staged graph');
  const rejection = new Error('test publication rejection');
  try {
    await assert.rejects(mapRepository(ctx, {
      ...opts,
      full: true,
      async beforePublish() {
        assert.ok(Number(ctx.store.meta('generation')) > Number(generation));
        assert.equal(reader.meta('generation'), generation);
        assert.deepEqual(reader.all('SELECT * FROM nodes ORDER BY id'), nodes);
        throw rejection;
      },
    }), (error) => error === rejection);
    assert.equal(reader.meta('generation'), generation);
    assert.deepEqual(reader.all('SELECT * FROM nodes ORDER BY id'), nodes);
    assert.deepEqual(ctx.store.all("SELECT name FROM sqlite_temp_schema WHERE name LIKE 'map_%'"), []);
    assert.deepEqual((await mapRepository(ctx, { ...opts, full: true })).failures, []);
  } finally {
    reader.close();
  }
});
