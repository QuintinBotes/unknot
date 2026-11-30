import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Store } from '../../../runtime/state/store.mjs';
import { extractionBatch, extractionRows, lazyExtractions, storedExtractions } from '../../../runtime/state/extraction-cache.mjs';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());
const item = (i, v = 'old') => ({ path: 'dir/名-' + i, version: '1', config: 'cfg', blob: v, json: JSON.stringify([{ value: v + i + '\n🪢' }]) });
function write(store, items) {
  const batch = extractionBatch(store, 'test');
  for (const x of items) batch.add(x);
  batch.flush();
}
const pages = (s) => s.get('SELECT COUNT(*) AS n FROM extraction_pages').n;

test('fresh extraction pages roll back together, survive replacement and release sparse storage on replay', () => {
  const { ctx: { store } } = K.makeProject();
  const rows = Array.from({ length: 64 }, (_, i) => item(i));
  store.db.exec("CREATE TRIGGER interrupt_page BEFORE INSERT ON file_rows WHEN NEW.path=(SELECT id FROM store_paths WHERE path='dir/名-7') BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(() => write(store, rows), /stop/);
  assert.equal(pages(store), 0);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM file_index WHERE adapter='test'").n, 0);
  store.db.exec('DROP TRIGGER interrupt_page');
  write(store, rows);
  assert.equal(pages(store), 1);
  assert.deepEqual(new Map(storedExtractions(store)), new Map(rows.map((r) => [r.path, JSON.parse(r.json)])));
  const original = store.get('SELECT id FROM extraction_pages').id;
  write(store, [item(0, 'edit')]);
  assert.equal(store.get("SELECT extraction_page FROM file_index WHERE path=? AND adapter='test'", rows[0].path).extraction_page, null);
  for (const r of rows.slice(1, -1)) store.run("DELETE FROM file_index WHERE adapter='test' AND path=?", r.path);
  const last = rows.at(-1);
  const [[, hit]] = [...extractionRows(store.db)('test', [last])];
  assert.equal(hit.extraction_page, original);
  const lazy = lazyExtractions(store.db);
  lazy.add(last.path, 'test', { row: hit });
  assert.deepEqual(lazy.of(last.path), JSON.parse(last.json));
  assert.deepEqual(lazy.counts, { files: 1, facts: 1, pages: 1, all: { files: 0, facts: 0, pages: 0 } });
  const [sparse] = lazy.repack;
  assert.equal(sparse.original, '63');
  write(store, [{ ...last, original: sparse.original, page: sparse.page }]);
  assert.equal(pages(store), 0);
  assert.deepEqual([...storedExtractions(store, last.path)], [[last.path, JSON.parse(last.json)]]);
});

test('promotion checks the old payload and a looked-up member is read again when a writer replaces its page', () => {
  const { ctx: { store } } = K.makeProject();
  const other = new Store(store.file);
  try {
    const rows = Array.from({ length: 8 }, (_, i) => item(i));
    for (const r of rows) write(store, [r]);
    const promoting = extractionBatch(store, 'test');
    for (const r of rows) promoting.add({ ...r, original: r.json });
    write(other, [item(7, 'competing')]);
    promoting.flush();
    assert.equal(pages(store), 1);
    assert.deepEqual([...storedExtractions(store, rows[7].path)][0][1], JSON.parse(item(7, 'competing').json));
    const current = rows.map((r, i) => (i === 7 ? item(7, 'competing') : r));
    const lost = [];
    const lazy = lazyExtractions(store.db, { lost: (path) => lost.push(path) });
    for (const [f, row] of extractionRows(store.db)('test', current)) lazy.add(f.path, 'test', { row });
    // Another writer moves the same entries to a new page (the old one is released), and changes one.
    write(other, current.slice(1).map((r) => ({ ...r, original: String(current.indexOf(r)), page: store.get('SELECT id FROM extraction_pages').id })));
    write(other, [item(0, 'latest')]);
    const all = lazy.allFileFacts();
    assert.deepEqual([...all.keys()], current.map((r) => r.path).sort());
    for (const r of current.slice(1)) assert.deepEqual(all.get(r.path), JSON.parse(r.json));
    assert.deepEqual(all.get(rows[0].path), []);
    assert.deepEqual(lost, [rows[0].path]);
    assert.equal(lazy.counts.all.files, 8);
  } finally { other.close(); }
});

test('verification and a diagnosis baseline can replay the same grouped cache as map', async () => {
  const { graphPair } = await import('../../../runtime/verify/checks.mjs');
  const { baselineFindings } = await import('../../../runtime/diagnose/baseline.mjs');
  const { mapRepository } = await import('../../../runtime/graph/builder.mjs');
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`lib/unit${i}.js`, `export function item${i}() { return ${i}; }\n`]));
  files['src/a.js'] = "import { b } from './b.js';\nexport const a = () => b;\n";
  files['src/b.js'] = "import { a } from './a.js';\nexport const b = () => a;\n";
  const { dir, ctx } = K.makeProject({ files });
  const config = K.cfg({ mode: 'plan' });
  const mapped = await mapRepository(ctx, { config, configDigest: 'd', history: false });
  assert.equal(mapped.failure_count, 0);
  assert.ok(ctx.store.get("SELECT count(*) AS n FROM file_index WHERE adapter='javascript' AND extraction_page IS NOT NULL").n >= 12);
  const commit = K.git(dir, 'rev-parse', 'HEAD');
  const pair = await graphPair(ctx, { config, worktree: dir, base: commit, changes: [] });
  assert.ok(pair.before.nodeMap.has('function:lib/unit10.js#item10'));
  assert.deepEqual([...pair.before.edgeMap], [...pair.after.edgeMap]);
  const base = await baselineFindings(ctx, { ref: 'HEAD', commit, config, configDigest: 'd' });
  assert.ok(base.fingerprints.size > 0);
  assert.equal(base.failures, 0);
});
