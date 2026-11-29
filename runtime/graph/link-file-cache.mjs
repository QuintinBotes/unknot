// Linkers keep one result per source path. Compress nearby paths together to amortize
// SQLite and inflate overhead. A changed map rewrites only pages containing edits.
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const MAX_FILES = 64;
const MAX_BYTES = 256 * 1024;

export function linkFileCache(store, id, key) {
  const adapter = id + ':link';
  let pages = null;
  return {
    read(metaKey, stamp) {
      const files = new Map();
      pages = [];
      // Read only pages published with the same linker state. The single SELECT gives
      // this reader a consistent snapshot while another map can publish its own result.
      const sql = `SELECT path, facts FROM file_index WHERE adapter=? AND config_digest=?
        AND EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?)`;
      for (const row of store.iterate(sql, adapter, key, metaKey, stamp)) {
        try {
          const json = inflateRawSync(row.facts);
          const entries = new Map(JSON.parse(json));
          for (const [path, data] of entries) files.set(path, data);
          pages.push({ id: row.path, paths: [...entries.keys()], bytes: json.length, packed: row.facts });
        } catch {
          // A missing or damaged page is a cache miss for every file that it held.
          pages.push({ id: row.path, paths: [], bytes: 0 });
        }
      }
      return files;
    },

    // The caller publishes the linker's state and these pages in the same transaction.
    write(updates, signatures) {
      const changed = new Map(updates);
      const drop = store.db.prepare('DELETE FROM file_index WHERE adapter=? AND path=?');
      if (!pages) {
        // The linker elected to recompute everything, including on a format or options change.
        store.run('DELETE FROM file_index WHERE adapter=?', adapter);
      } else {
        const added = new Set(updates.keys());
        const dirty = pages.filter((page) => {
          let rewrite = !page.packed;
          for (const path of page.paths) {
            if (added.delete(path) || !Object.hasOwn(signatures, path)) rewrite = true;
          }
          return rewrite;
        });
        // Additions can fill a partial page without scattering a stream of single-file edits over new rows.
        if (added.size) {
          const spare = pages.find((p) => p.paths.length < MAX_FILES && p.bytes < MAX_BYTES);
          if (spare && !dirty.includes(spare)) dirty.push(spare);
        }
        for (const page of dirty) {
          drop.run(adapter, page.id);
          if (!page.packed) continue;
          // Read the stored values again here. A linker can mutate the copy returned by read().
          for (const [path, data] of JSON.parse(inflateRawSync(page.packed))) {
            if (!updates.has(path) && Object.hasOwn(signatures, path)) changed.set(path, data);
          }
        }
      }
      const put = store.db.prepare("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'2',?,'',?)");
      let rows = [];
      let bytes = 2;
      let first;
      const flush = () => {
        put.run(first, adapter, key, deflateRawSync('[' + rows.join(',') + ']', { level: 1 }));
        rows = [];
        bytes = 2;
      };
      for (const path of [...changed.keys()].sort()) {
        const json = JSON.stringify([path, changed.get(path)]);
        const size = Buffer.byteLength(json) + 1;
        if (rows.length && (rows.length >= MAX_FILES || bytes + size > MAX_BYTES)) flush();
        if (!rows.length) first = path;
        rows.push(json);
        bytes += size;
      }
      if (rows.length) flush();
    },
  };
}
