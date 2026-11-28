import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Store } from '../../../runtime/state/store.mjs';
import { extractionBatch, extractionRows, readExtraction, storedExtractions } from '../../../runtime/state/extraction-cache.mjs';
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
  store.db.exec("CREATE TRIGGER interrupt_page BEFORE INSERT ON file_index WHEN NEW.path='dir/名-7' BEGIN SELECT RAISE(ABORT,'stop'); END");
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
  assert.equal(hit.repackSlot, '63');
  write(store, [{ ...last, original: hit.repackSlot, page: hit.extraction_page }]);
  assert.equal(pages(store), 0);
  assert.deepEqual([...storedExtractions(store, last.path)], [[last.path, JSON.parse(last.json)]]);
});

test('promotion checks the old payload and a prefetched member can recover when a writer replaces its page', () => {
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
    const sentinel = item(9);
    write(store, [sentinel]);
    const iter = extractionRows(store.db)('test', [sentinel, ...rows]);
    assert.equal(iter.next().value[1].path, sentinel.path);
    write(other, rows.map((_, i) => item(i, 'latest')));
    assert.equal(pages(store), 1);
    const recovered = iter.next().value[1];
    assert.equal(recovered.blob, 'latest');
    assert.deepEqual(readExtraction(recovered.facts), JSON.parse(item(0, 'latest').json));
    iter.return();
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
