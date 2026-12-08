import { brotliCompressSync } from 'node:zlib';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogEvidenceAge } from '../../../runtime/artifacts/reports.mjs';
import { project } from '../../../runtime/graph/builder.mjs';
import { FileFacts } from '../../../runtime/graph/file-facts.mjs';
import { edgeFact, factId, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { KEYS_STAMP, projectionChanges } from '../../../runtime/graph/projection-runs.mjs';
import { textBind } from '../../../runtime/state/dictionary-keys.mjs';
import { decodedCache, packExtractionMember, pageReader } from '../../../runtime/state/extraction-pages.mjs';
import { FACT_REBIND } from '../../../runtime/state/fact-pages.mjs';
import { mapStaging } from '../../../runtime/state/map-staging.mjs';
import { Store } from '../../../runtime/state/store.mjs';

const catalog = prov({ source_type: 'catalog', source_ref: 'catalog.json:2', extractor: 'fixture' });
const ast = prov({ source_type: 'ast', source_ref: 'src/code.js:2', extractor: 'fixture' });

test('catalog evidence age restricts indexed candidates without decoding fact pages', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  project({ store }, [
    nodeFact('table', 'public.orders', {}, catalog),
    nodeFact('query', 'list', {}, catalog),
    nodeFact('module', 'src/code.js', {}, catalog),
    nodeFact('table', 'public.from_code', {}, ast),
  ], { observedAt: '2026-01-02T00:00:00Z' });
  assert.match(store.all('EXPLAIN QUERY PLAN SELECT observation_id FROM fact_lookup WHERE source_type=4')
    .map((r) => r.detail).join('\n'), /fact_lookup_catalog/);
  store.db.function('unknot_page_fact', () => { throw new Error('decoded a fact while counting catalog evidence'); });
  const now = Date.parse('2026-01-05T00:00:00Z');
  assert.deepEqual(catalogEvidenceAge({ store }, { now }), {
    facts: 2, newest: '2026-01-02T00:00:00Z', oldest: '2026-01-02T00:00:00Z', age_days: 3,
  });
  assert.equal(catalogEvidenceAge({ store }, { prefixes: ['TABLE:'], now }).facts, 1);
  assert.equal(catalogEvidenceAge({ store }, { prefixes: [], now }).facts, 0);
});

test('full and incremental matching compare digests without decoding payloads', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const first = nodeFact('module', 'one.js', {}, ast);
  const added = edgeFact('IMPORTS', 'module:one.js', 'module:two.js', {}, ast);
  const previous = edgeFact('IMPORTS', 'module:two.js', 'module:one.js', {}, ast);
  project({ store }, [first, previous], { observedAt: 'then' });
  assert.equal(store.get("SELECT count(*) AS n FROM fact_lookup WHERE typeof(digest)='integer'").n, 1);
  store.db.function('unknot_page_fact', () => { throw new Error('decoded a fact while matching digest keys'); });
  const generation = store.meta('generation');
  const stamped = projectionChanges(store, [first, added], generation, store.meta(KEYS_STAMP));
  assert.equal(stamped.matched, 'runs');
  assert.deepEqual(stamped.fresh.map(({ f }) => f), [added]);
  // Without a stamp every fact is merged again (builder projectBulk), and digests are compared in SQL.
  assert.deepEqual(projectionChanges(store, [first, added], generation, null), { bulk: true, known: null });
  store.run('DELETE FROM meta WHERE key=?', KEYS_STAMP);
  assert.equal(project({ store }, [first, added], { observedAt: 'now' }).matched, 'store');
  assert.deepEqual(store.all('SELECT object FROM facts WHERE kind=?', 'edge').map((r) => r.object), ['module:two.js']);
});

test('a dictionary hash collision still resolves exact names and paths', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  // Distinct FNV-1a inputs with the same 32-bit hash.
  const a = 'costarring', b = 'liquid';
  assert.equal(store.get('SELECT unknot_text_key(?) AS hash', a).hash, store.get('SELECT unknot_text_key(?) AS hash', b).hash);
  for (const [table, column, id] of [['edge_names', 'name', 'n'], ['store_paths', 'path', 'id']]) {
    const insert = store.db.prepare(`INSERT INTO ${table}(${column}) VALUES (?)`);
    insert.run(a);
    insert.run(b);
    const lookup = store.db.prepare(`SELECT ${id} AS id FROM ${table} WHERE ${textBind(column)}`);
    assert.notEqual(lookup.get(a).id, lookup.get(b).id);
    assert.throws(() => insert.run(a), /dictionary key already exists/);
  }
  assert.deepEqual(store.all("SELECT name FROM sqlite_schema WHERE name IN ('sqlite_autoindex_edge_names_1','sqlite_autoindex_store_paths_1','sqlite_autoindex_fact_lookup_1')"), []);
});

test('decoded cache evicts by bytes and never retains an oversized extraction member', (t) => {
  const cache = decodedCache(100);
  cache.set(1, 'first', 30);
  cache.set(2, 'second', 30);
  assert.equal(cache.get(1), 'first');
  cache.set(3, 'third', 60);
  assert.equal(cache.get(2), undefined);
  assert.equal(cache.get(1), 'first');
  assert.equal(cache.set(4, 'oversize', 101), 'oversize');
  assert.equal(cache.get(4), undefined);
  cache.set(1, 'oversize replacement', 101);
  assert.equal(cache.get(1), undefined);
  cache.clear();
  assert.equal(cache.get(3), undefined);

  const store = new Store(':memory:');
  t.after(() => store.close());
  const put = store.db.prepare('INSERT INTO extraction_pages(payload) VALUES (?)');
  const large = JSON.stringify('x'.repeat(5 * 1024 ** 2));
  const largePage = put.run(packExtractionMember(large)).lastInsertRowid;
  let decodes = 0;
  const read = pageReader(store.db, () => decodes++, { sparse: false });
  assert.equal(read(largePage, 0).json.length, large.length);
  assert.equal(read(largePage, 0).json.length, large.length);
  assert.equal(decodes, 2);
});

test('staged rebind preserves the winning observation and generation for unchanged duplicate facts', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const first = nodeFact('module', 'src/code.js', {}, ast);
  const last = { ...first, provenance: { ...first.provenance, confidence: 'low' } };
  assert.equal(factId(first), factId(last));
  const input = { epoch: '', sections: [{ id: '', rest: [first, last] }] };
  const original = project({ store }, input, { observedAt: 'then', commit: 'old' });
  const row = store.get('SELECT * FROM facts');
  assert.equal(row.confidence, 'low');
  const boundary = store.get('SELECT max(id) AS id FROM fact_blocks').id;
  store.meta(FACT_REBIND, boundary);
  const staged = mapStaging(store);
  try {
    const rebound = store.tx(() => project({ store }, input, { staged, observedAt: 'now', commit: 'new' }));
    assert.equal(rebound.changed, false);
    assert.equal(rebound.generation, original.generation);
    assert.deepEqual(store.get('SELECT * FROM facts'), row);
    assert.equal(store.meta(FACT_REBIND), null);
    assert.equal(store.get('SELECT count(*) AS n FROM fact_blocks WHERE id<=?', boundary).n, 0);
    assert.equal(project({ store }, input, { observedAt: 'later', commit: 'new' }).matched, 'runs');
  } finally {
    staged.close();
  }
});

test('staged file facts evict large decoded files before reaching the file count limit', () => {
  const paths = ['a.cs', 'b.cs', 'c.cs', 'd.cs'];
  const detail = 'x'.repeat(512 * 1024);
  const source = {
    has: (path) => paths.includes(path),
    of(path, account) {
      const json = JSON.stringify([nodeFact('module', path, { attrs: { detail } }, ast)]);
      account(json.length);
      return JSON.parse(json);
    },
  };
  const files = new FileFacts(source, paths, {});
  const first = files.get(paths[0]);
  assert.equal(files.get(paths[0]), first);
  for (const path of paths.slice(1)) files.get(path);
  const restored = files.get(paths[0]);
  assert.notEqual(restored, first);
  assert.deepEqual(restored, first);
});

test('fact block reads use bounded decoded data and allow querying only one field', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const entries = [['node', null, JSON.stringify({ detail: 'x'.repeat(5 * 1024 ** 2) }), 'a:1', 'fixture', 'high', '[]', '[]']];
  const block = store.run('INSERT INTO fact_blocks(body) VALUES(?)', brotliCompressSync(JSON.stringify([[], entries]))).lastInsertRowid;
  const prepare = store.db.prepare.bind(store.db);
  let blockReads = 0;
  store.db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (sql !== 'SELECT body FROM fact_blocks WHERE id=?') return stmt;
    return { get(id) { blockReads++; return stmt.get(id); } };
  };
  assert.equal(store.get('SELECT unknot_page_fact(?,0,3) AS ref', block).ref, 'a:1');
  assert.equal(store.get('SELECT unknot_page_fact(?,0,0) AS kind', block).kind, 'node');
  assert.equal(blockReads, 2, 'the oversized decoded block cannot remain cached');
});

test('a new extractor version that states the same facts changes no fact, and the facts view shows the new version (#622)', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const facts = (version) => {
    const at = prov({ source_type: 'ast', source_ref: 'src/code.js:2', extractor: `fixture@${version}` });
    return [nodeFact('module', 'src/code.js', {}, at), edgeFact('IMPORTS', 'module:src/code.js', 'module:src/dep.js', {}, at),
      nodeFact('module', 'src/dep.js', {}, catalog)];
  };
  const first = project({ store }, facts('1.0.0'), { observedAt: 'then', commit: 'a' });
  const ids = store.all('SELECT id, extractor FROM facts ORDER BY id');
  assert.deepEqual(ids.map((r) => r.extractor).sort(), ['fixture', 'fixture@1.0.0', 'fixture@1.0.0']);
  assert.equal(factId(facts('1.0.0')[0]), factId(facts('2.0.0-rc.1')[0]));
  const second = project({ store }, facts('1.1.0'), { observedAt: 'now', commit: 'b' });
  assert.equal(second.changed, false);
  assert.equal(second.generation, first.generation);
  assert.deepEqual(store.all('SELECT id, extractor FROM facts ORDER BY id').map((r) => [r.id, r.extractor]),
    ids.map((r) => [r.id, r.extractor.replace('1.0.0', '1.1.0')]));
  assert.deepEqual(store.all('SELECT name, version FROM extractor_versions').map((r) => [r.name, r.version]), [['fixture@', '1.1.0']]);
});
