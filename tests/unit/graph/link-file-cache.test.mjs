import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { linkFileCache } from '../../../runtime/graph/link-file-cache.mjs';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());

test('edits, new paths and damaged linker pages preserve unaffected results', () => {
  const { ctx: { store } } = K.makeProject({ files: {} });
  const key = 'config';
  const cache = () => linkFileCache(store, 'example', key);
  const stamp = 'link:example';
  store.meta(stamp, 'initial');
  const kept = new Map(Array.from({ length: 200 }, (_, i) => {
    const path = 'file' + String(i).padStart(3, '0');
    return [path, { dep: i }];
  }));
  const sigs = Object.fromEntries(kept);
  const write = (c, files) => store.tx(() => c.write(files, sigs));
  // A full rebuild replaces rows in the older per-file encoding.
  store.run("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES('legacy','example:link','1','old','','[]')");
  write(cache(), kept);
  const pages = () => store.all("SELECT path, facts FROM file_index WHERE adapter='example:link' ORDER BY path");
  assert.deepEqual(pages().map((p) => p.path), ['file000', 'file064', 'file128', 'file192']);
  const stable = pages()[2];
  const c = cache();
  const decoded = c.read(stamp, 'initial');
  assert.deepEqual(decoded, kept);
  // A linker may modify the decoded copy. Rewriting its neighbour must preserve the saved result.
  decoded.get('file002').dep = 'mutated';
  const changes = new Map([['file003', { dep: 88 }], ['file200', { dep: 200 }]]);
  for (const [path, data] of changes) { kept.set(path, data); sigs[path] = data; }
  kept.delete('file064');
  delete sigs.file064;
  store.db.exec("CREATE TRIGGER interrupt_pages BEFORE INSERT ON file_rows WHEN NEW.adapter=(SELECT id FROM store_keys WHERE key='example:link') BEGIN SELECT RAISE(ABORT,'interrupt page write'); END;");
  const originalPages = pages();
  assert.throws(() => write(c, changes), /interrupt page write/);
  assert.deepEqual(pages(), originalPages);
  assert.equal(cache().read(stamp, 'initial').get('file003').dep, 3);
  store.db.exec(`DROP TRIGGER interrupt_pages; CREATE TABLE rewritten(path INTEGER);
    CREATE TRIGGER note_page AFTER INSERT ON file_rows BEGIN INSERT INTO rewritten VALUES (NEW.path); END;`);
  write(c, changes);
  assert.ok(store.get('SELECT count(*) AS n FROM rewritten').n > 0);
  assert.equal(store.get('SELECT count(*) AS n FROM rewritten WHERE path=(SELECT id FROM store_paths WHERE path=?)', stable.path).n, 0, 'an unchanged page is not written again');
  assert.ok(pages().some((p) => p.path === stable.path));
  assert.deepEqual(cache().read(stamp, 'initial'), kept);
  assert.equal(cache().read(stamp, 'superseded').size, 0);

  store.run("UPDATE file_index SET facts=x'00' WHERE adapter='example:link' AND path=?", stable.path);
  const damaged = cache();
  const readable = damaged.read(stamp, 'initial');
  assert.equal(readable.size, kept.size - 64);
  write(damaged, new Map([...kept].filter(([path]) => !readable.has(path))));
  assert.deepEqual(cache().read(stamp, 'initial'), kept);
});

test('a single large file can exceed the page target and still survives a later edit', () => {
  const { ctx: { store } } = K.makeProject({ files: {} });
  const cache = () => linkFileCache(store, 'example', 'config');
  store.meta('link:example', 'saved');
  const large = 'x'.repeat(300_000);
  const files = new Map([['a', large], ['b', large], ['c', 'small']]);
  const sigs = Object.fromEntries(files);
  store.tx(() => cache().write(files, sigs));
  assert.equal(store.get("SELECT count(*) AS n FROM file_index WHERE adapter='example:link'").n, 3);
  const c = cache();
  assert.deepEqual(c.read('link:example', 'saved'), files);
  store.tx(() => c.write(new Map([['c', 'changed']]), sigs));
  assert.deepEqual(cache().read('link:example', 'saved'), files.set('c', 'changed'));
});
