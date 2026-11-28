// Only per-file extractor results use this encoding. Discovery, linker state and
// projection keys share file_index but have their own formats.
import { deflateSync, inflateSync } from 'node:zlib';

const MIN_PACKED_BYTES = 1024;
const MAX_PACKED_BYTES = 16 * 1024 * 1024;
const PREFETCH_FILES = 64;
const PREFETCH_ROW_BYTES = 64 * 1024;

export function encodeExtraction(json) {
  const bytes = Buffer.byteLength(json);
  // Larger results stay readable as JSON without an unbounded inflate allocation.
  if (bytes < MIN_PACKED_BYTES || bytes > MAX_PACKED_BYTES) return json;
  const packed = deflateSync(json, { level: 1 });
  return packed.length < bytes ? packed : json;
}

export function readExtraction(value) {
  const json = typeof value === 'string' ? value : inflateSync(value, { maxOutputLength: MAX_PACKED_BYTES }).toString('utf8');
  return JSON.parse(json);
}

// Amortize SQLite's per-statement snapshot cost while replaying hits in census order.
// The prefetched payloads occupy at most 4 MiB. Larger rows are fetched individually.
export function extractionRows(db) {
  const columns = 'blob, adapter_version, config_digest';
  const single = db.prepare(`SELECT path, ${columns}, facts FROM file_index WHERE adapter=? AND path=?`);
  const batch = db.prepare(`SELECT path, ${columns},
    CASE WHEN length(CAST(facts AS BLOB)) <= ? THEN facts END AS facts
    FROM file_index WHERE adapter=? AND path IN (SELECT value FROM json_each(?))`);
  function* read(adapter, files) {
    if (files.length === 1) {
      yield [files[0], single.get(adapter, files[0].path)];
      return;
    }
    const paths = files.map((f) => f.path);
    const hits = new Map(batch.all(PREFETCH_ROW_BYTES, adapter, JSON.stringify(paths)).map((r) => [r.path, r]));
    for (const f of files) {
      const row = hits.get(f.path);
      yield [f, row?.facts === null ? single.get(adapter, f.path) : row];
    }
  }
  return function* (adapter, files) {
    let pending = [];
    for (const file of files) {
      pending.push(file);
      if (pending.length === PREFETCH_FILES) {
        yield* read(adapter, pending);
        pending = [];
      }
    }
    if (pending.length) yield* read(adapter, pending);
  };
}
