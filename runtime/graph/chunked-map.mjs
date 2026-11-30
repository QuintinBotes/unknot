// A path → value map kept between maps in CHUNKS rows by a hash of the path, under a head row
// (#145): a map that changes a few files' entries rewrites only the rows holding them, where one
// row of every file was compressed and written again each time. The head's stamp names what the
// entries are valid for; another stamp, or a missing row, reads as nothing.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const CHUNKS = 256;
const chunkOf = (path) => {
  let h = 2166136261;
  for (let i = 0; i < path.length; i++) h = Math.imul(h ^ path.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); // mixed: FNV's low bits barely differ between similar paths
  return ((h ^ (h >>> 13)) >>> 0) % CHUNKS;
};

/** The entries `adapter` saved under `key` and `stamp`, or null: `{ entries, chunks }`, for `writeChunked`. */
export function readChunked(store, adapter, key, stamp) {
  let head = null;
  const rows = [];
  for (const row of store.iterate('SELECT path, blob, facts FROM file_index WHERE adapter=? AND config_digest=?', adapter, key)) {
    if (row.path === '') head = row.blob;
    else rows[Number(row.path)] = row.facts;
  }
  if (head !== stamp || Object.keys(rows).length !== CHUNKS) return null;
  const entries = new Map();
  const chunks = rows.map((bytes) => {
    const value = JSON.parse(brotliDecompressSync(bytes));
    for (const path in value) entries.set(path, value[path]);
    return value;
  });
  return { stamp, entries, chunks };
}

/**
 * Saves `next` (path → value) under `key` and `stamp`, dropping what `adapter` kept under any other
 * key. With `prior` (readChunked's result under this key), only the chunks whose entries differ are written.
 */
export function writeChunked(store, adapter, key, stamp, next, prior = null, quality = 1) {
  const put = store.db.prepare("INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, ?, '1', ?, ?, ?)");
  store.tx(() => {
    // Another map wrote since `prior` was read: its chunks are not the ones compared with.
    const head = store.get("SELECT blob FROM file_index WHERE path='' AND adapter=? AND config_digest=?", adapter, key);
    const base = prior && head?.blob === prior.stamp ? prior : null;
    const out = new Map();
    if (!base) for (let c = 0; c < CHUNKS; c++) out.set(c, {});
    const chunk = (path) => {
      const c = chunkOf(path);
      return out.get(c) ?? out.set(c, base.chunks[c]).get(c);
    };
    for (const [path, value] of next) {
      const was = base?.entries.get(path);
      if (!base || (was !== value && JSON.stringify(was) !== JSON.stringify(value))) chunk(path)[path] = value;
    }
    if (base) for (const path of base.entries.keys()) if (!next.has(path)) delete chunk(path)[path];
    store.run('DELETE FROM file_index WHERE adapter=? AND config_digest<>?', adapter, key);
    put.run('', adapter, key, stamp, '');
    for (const [c, value] of out) put.run(String(c), adapter, key, '', brotliCompressSync(Buffer.from(JSON.stringify(value)), { params: { [constants.BROTLI_PARAM_QUALITY]: quality } }));
  });
}
