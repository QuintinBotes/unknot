// Linkers keep one result per source path. Compress nearby paths together to amortize
// SQLite and inflate overhead. A changed map rewrites only pages containing edits.
import { storePathId } from '../state/dictionary-keys.mjs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { pageReader } from '../state/extraction-pages.mjs';
import { linkPageWriter } from '../state/link-pages.mjs';
import { linkPayload, postingPaths, QUALITY_LINK, qualityPayloads, readLinkPayload, readPostingPaths, sharedPostings } from '../state/link-payloads.mjs';

const MAX_FILES = 64;
const MAX_BYTES = 256 * 1024;

export function linkFileCache(store, id, key) {
  const adapter = id + ':link';
  // The cache reader also opens historical stores during store verification.
  const keyed = Number(store.meta('schema_version')) >= 23;
  const index = keyed ? 'file_index_by_path' : 'file_index';
  const pathFilter = keyed ? `path_id=${storePathId}` : 'path=?';
  let pages = null;
  let postingStamp, dictionary, readSingle;
  let lastPage = null;
  const page = pageReader(store.db);
  function* entries(metaKey, stamp) {
    pages = [];
    // Read only pages published with the same linker state. The single SELECT gives
    // this reader a consistent snapshot while another map can publish its own result.
    const sql = `SELECT path, facts FROM file_index WHERE adapter=? AND config_digest=?
      AND EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?)`;
    for (const row of store.iterate(sql, adapter, key, metaKey, stamp)) {
      try {
        const json = inflateRawSync(row.facts);
        const entries = JSON.parse(json);
        pages.push({ id: row.path, paths: entries.map(([path]) => path), bytes: json.length, packed: row.facts });
        yield* entries;
      } catch {
        // A missing or damaged page is a cache miss for every file that it held.
        pages.push({ id: row.path, paths: [], bytes: 0 });
      }
    }
  }
  return {
    read: (metaKey, stamp) => new Map(entries(metaKey, stamp)),
    entries,

    // One row per path (#145 M4), so a result is read alone: `blob` holds how many facts its page projects.
    single: {
      // Rows of another layout (or key) mean the kept results cannot be read by path.
      usable: () => !store.get("SELECT 1 AS x FROM file_index WHERE adapter=? AND (adapter_version NOT IN ('3','4','5','6') OR config_digest<>?) LIMIT 1", adapter, key),
      index(metaKey, stamp) {
        const rows = store.iterate(`SELECT path, blob FROM file_index WHERE adapter=? AND config_digest=?
          AND EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?)`, adapter, key, metaKey, stamp);
        const index = new Map();
        for (const r of rows) index.set(r.path, Number(r.blob));
        return index;
      },
      get(path, metaKey, stamp) {
        // Skipping the already decoded page avoids copying it per file. The
        // row and any new page still come from the same publication snapshot.
        readSingle ??= store.db.prepare(`SELECT f.facts,f.adapter_version,f.extraction_page,p.payload
          FROM ${index} f LEFT JOIN extraction_pages p ON p.id=f.extraction_page AND f.extraction_page IS NOT ?
          WHERE f.adapter=? AND f.config_digest=? AND f.${pathFilter}
            AND EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?)`);
        const row = readSingle.get(lastPage, adapter, key, path, metaKey, stamp);
        if (!row) return undefined;
        if (row.adapter_version === '5' && postingStamp !== stamp) {
          dictionary = readPostingPaths(store, key, metaKey, stamp);
          if (store.meta(metaKey) !== stamp) return undefined;
          postingStamp = stamp;
        }
        const data = readLinkPayload(row, page, dictionary);
        if (row.extraction_page != null && (row.adapter_version === '4' || row.adapter_version === '6')) {
          lastPage = row.extraction_page;
        }
        return data;
      },
      // `stale` (null: every row) is dropped, then `updates` written with `counts`.
      write(updates, counts, stale) {
        if (!stale) store.run('DELETE FROM file_index WHERE adapter=?', adapter);
        else {
          const drop = store.db.prepare(`DELETE FROM ${index} WHERE adapter=? AND ${pathFilter}`);
          for (const p of stale) drop.run(adapter, p);
        }
        const put = store.db.prepare('INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts,extraction_page) VALUES(?,?,?,?,?,?,?)');
        const qualityPage = adapter === QUALITY_LINK ? qualityPayloads(store.db) : null;
        const postingNames = qualityPage ? postingPaths(store, key, !stale) : null;
        const write = ({ path, data, json }, page, slot) => {
          const count = String(counts?.get(path) ?? 0);
          if (page != null) {
            put.run(path, adapter, '6', key, count, slot, page);
            return;
          }
          const packed = (postingNames && sharedPostings(path, data, postingNames)) || linkPayload(path, data, qualityPage, json);
          put.run(path, adapter, packed.version, key, count, packed.facts, packed.page);
        };
        const packed = !qualityPage && linkPageWriter(store.db, write);
        for (const [path, data] of updates) {
          if (packed) packed.add({ path, data, json: JSON.stringify(data) ?? 'null' });
          else write({ path, data });
        }
        if (packed) packed.flush();
        postingNames?.write();
      },
    },

    // The caller publishes the linker's state and these pages in the same transaction.
    write(updates, signatures, replace = false) {
      if (replace) pages = null;
      const changed = pages ? new Map(updates) : updates;
      const drop = store.db.prepare(`DELETE FROM ${index} WHERE adapter=? AND ${pathFilter}`);
      if (!pages) {
        // The linker elected to recompute everything, including on a format or options change.
        store.run('DELETE FROM file_index WHERE adapter=?', adapter);
      } else {
        const added = new Set([...updates].filter(([, v]) => v != null).map(([k]) => k));
        const removed = new Set([...updates].filter(([, v]) => v == null).map(([k]) => k));
        const dirty = pages.filter((page) => {
          let rewrite = !page.packed;
          for (const path of page.paths) {
            if (added.delete(path) || removed.has(path) || !Object.hasOwn(signatures, path)) rewrite = true;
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
        const value = changed.get(path);
        if (value == null) continue; // an update to nothing removes the file's entry
        const json = JSON.stringify([path, value]);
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
