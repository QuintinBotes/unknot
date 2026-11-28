// Only per-file extractor results use this encoding. Discovery, linker state and
// projection keys share file_index but have their own formats.
import { deflateSync, deflateRawSync, inflateSync } from 'node:zlib';
import { PAGE_BYTES, pageReader } from './extraction-pages.mjs';

const MIN_PACKED_BYTES = 256;
const MAX_PACKED_BYTES = 16 * 1024 * 1024;
const PREFETCH_FILES = 64;
const PREFETCH_ROW_BYTES = 64 * 1024;

export function encodeExtraction(json) {
  const bytes = Buffer.byteLength(json);
  // Larger results stay readable as JSON without an unbounded inflate allocation.
  if (bytes < MIN_PACKED_BYTES || bytes > MAX_PACKED_BYTES) return json;
  const packed = deflateSync(json, { level: 5 });
  return packed.length < bytes ? packed : json;
}

export function extractionJSON(value) {
  return typeof value === 'string' ? value : inflateSync(value, { maxOutputLength: MAX_PACKED_BYTES }).toString('utf8');
}

export function readExtraction(value) { return JSON.parse(extractionJSON(value)); }

// Verification also reads projects created by historical runtimes in read-only mode.
export function* storedExtractions(store, path) {
  const grouped = store.get("SELECT 1 FROM sqlite_master WHERE name='extraction_pages'");
  const read = grouped && pageReader(store.db);
  const where = path === undefined ? "(adapter NOT LIKE '%:%' OR adapter='cache:empty')" : "path=? AND adapter NOT LIKE '%:%'";
  const sql = `SELECT path,facts${grouped ? ',extraction_page' : ''} FROM file_index WHERE ${where}`;
  // The cursor pins the read snapshot while a member's immutable page is read.
  for (const row of store.iterate(sql, ...(path === undefined ? [] : [path]))) {
    const value = row.extraction_page == null ? row.facts : read(row.extraction_page, row.facts).json;
    yield [row.path, readExtraction(value)];
  }
}

// Amortize SQLite's per-statement snapshot cost while replaying hits in census order.
// The prefetched payloads occupy at most 4 MiB. Larger rows are fetched individually.
export function extractionRows(db) {
  const columns = 'blob, adapter_version, config_digest, extraction_page';
  const member = pageReader(db);
  const single = db.prepare(`SELECT path, ${columns}, facts FROM file_index WHERE adapter=? AND path=?`);
  const batch = db.prepare(`SELECT path, ${columns},
    CASE WHEN length(CAST(facts AS BLOB)) <= ? THEN facts END AS facts
    FROM file_index WHERE adapter=? AND path IN (SELECT value FROM json_each(?))`);
  function resolve(adapter, row) {
    if (row?.extraction_page == null) return row;
    let hit = member(row.extraction_page, row.facts);
    // A writer may replace a member after the batch lookup and reclaim its page.
    // Retry both the metadata and the page in one statement snapshot in that case.
    if (!hit) {
      const retry = db.prepare(`SELECT i.path,i.blob,i.adapter_version,i.config_digest,i.extraction_page,i.facts,p.payload,
        (SELECT COUNT(*) FROM file_index WHERE extraction_page=p.id) AS live FROM file_index i
        LEFT JOIN extraction_pages p ON p.id=i.extraction_page WHERE i.adapter=? AND i.path=?`).get(adapter, row.path);
      if (!retry) return undefined;
      const { payload, live, ...current } = retry;
      row = current;
      if (row.extraction_page == null) return row;
      hit = member(row.extraction_page, row.facts, { payload, live });
    }
    return { ...row, ...(hit.sparse && { repackSlot: row.facts }), facts: hit.json };
  }
  function* read(adapter, files) {
    if (files.length === 1) {
      yield [files[0], resolve(adapter, single.get(adapter, files[0].path))];
      return;
    }
    const paths = files.map((f) => f.path);
    const hits = new Map(batch.all(PREFETCH_ROW_BYTES, adapter, JSON.stringify(paths)).map((r) => [r.path, r]));
    for (const f of files) {
      const row = hits.get(f.path);
      yield [f, resolve(adapter, row?.facts === null ? single.get(adapter, f.path) : row)];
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

// Fresh results are staged within an extraction chunk. Promotion of existing rows
// compares their original bytes and metadata so a concurrent edit always wins.
export function extractionBatch(store, adapter) {
  const db = store.db;
  const insertPage = db.prepare('INSERT INTO extraction_pages(payload) VALUES(?)');
  const put = db.prepare('INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts,extraction_page) VALUES(?,?,?,?,?,?,?)');
  const promote = db.prepare('UPDATE file_index SET facts=?,extraction_page=? WHERE path=? AND adapter=? AND adapter_version=? AND config_digest=? AND blob=? AND facts=? AND extraction_page IS ?');
  const discard = db.prepare('DELETE FROM extraction_pages WHERE id=?');
  let pending = [], bytes = 0;
  function write(rows, grouped) {
    store.tx(() => {
      const page = grouped ? insertPage.run(deflateRawSync(rows.map((r) => r.json).join('\n'), { level: 1 })).lastInsertRowid : null;
      let written = 0;
      for (const [slot, r] of rows.entries()) {
        if (!grouped && r.original !== undefined && typeof r.original !== 'string') continue;
        const value = grouped ? String(slot) : encodeExtraction(r.json);
        if (r.original === undefined) {
          put.run(r.path, adapter, r.version, r.config, r.blob, value, page);
          written++;
        } else if (grouped || value !== r.original) {
          written += promote.run(value, page, r.path, adapter, r.version, r.config, r.blob, r.original, r.page ?? null).changes;
        }
      }
      if (grouped && !written) discard.run(page);
    });
  }
  function flush() {
    if (pending.length) write(pending, pending.length >= 8);
    pending = [];
    bytes = 0;
  }
  return {
    add(row) {
      const size = Buffer.byteLength(row.json);
      if (pending.length === 64 || bytes + size + 1 > PAGE_BYTES) flush();
      if (size > PAGE_BYTES || row.json.includes('\n')) {
        write([row], false);
        return;
      }
      bytes += size + (pending.length ? 1 : 0);
      pending.push(row);
    },
    flush,
  };
}
