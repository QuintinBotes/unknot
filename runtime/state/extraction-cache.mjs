// Only per-file extractor results use this encoding. Discovery, linker state and
// projection keys share file_index but have their own formats.
import { storePathId, textMatch } from './dictionary-keys.mjs';
import { deflateSync, inflateSync } from 'node:zlib';
import { packExtractionMember, packExtractionPage, PAGE_BYTES, pageReader } from './extraction-pages.mjs';
import { FileFacts } from '../graph/file-facts.mjs';

const MIN_PACKED_BYTES = 256;
const MAX_PACKED_BYTES = 16 * 1024 * 1024;
const PREFETCH_FILES = 64;
const PREFETCH_ROW_BYTES = 64 * 1024;
const hasFacts = (part) => part.json !== '[]' && part.facts?.length !== 0;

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

// Validity metadata of cache hits in census order, batched to amortize SQLite's per-statement
// snapshot cost. A paged row's `facts` is its slot: the page is read only when its facts are
// (lazyExtractions). Unpaged payloads up to 64 KiB are prefetched; larger ones fetched alone.
export function extractionRows(db) {
  const columns = 'blob, adapter_version, config_digest, extraction_page';
  const single = db.prepare(`SELECT path, ${columns}, facts FROM file_index_by_path WHERE adapter=? AND path_id=${storePathId}`);
  const batch = db.prepare(`SELECT path, ${columns},
    CASE WHEN extraction_page IS NOT NULL OR length(CAST(facts AS BLOB)) <= ? THEN facts END AS facts
    FROM file_index_by_path WHERE adapter=? AND path_id IN (SELECT p.id FROM json_each(?) j
      CROSS JOIN store_paths p ON ${textMatch('p.path', 'j.value')})`);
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

/**
 * The facts of each mapped file, decoded only when asked for (#145). `add` records, in adapter
 * order, a part of a file's facts: `{ facts }` in memory, `{ json }`, or `{ row }`, a valid paged
 * cache row whose page is read on demand. `reuse` records a file from the published reference
 * snapshot, with `restore` supplying its row metadata on the first read.
 * `prepare(path, facts)` runs once on a file's facts.
 * `reads` counts what lazy reads decoded; `all` what reading every file (decodeAll) did. A row another writer
 * replaced is read again if its key is unchanged, else reported to `lost`. Members of sparse
 * pages are listed in `repack`.
 */
export function lazyExtractions(db, { prepare = () => {}, lost = () => {}, restore, staged = null } = {}) {
  const member = pageReader(db, () => reads.pages++);
  const retry = db.prepare(`SELECT i.blob,i.adapter_version,i.config_digest,i.extraction_page,i.facts,p.payload,
    (SELECT COUNT(*) FROM file_index WHERE extraction_page=p.id AND adapter<>'quality:link') AS live FROM file_index_by_path i
    LEFT JOIN extraction_pages p ON p.id=i.extraction_page WHERE i.adapter=? AND i.path_id=${storePathId}`);
  const parts = new Map();
  const loaded = new Map();
  const owners = new Map(); // path → adapter of its first module fact
  const repack = [];
  let reads = { files: 0, facts: 0, pages: 0 }, all = { files: 0, facts: 0, pages: 0 };
  function text(path, adapter, row) {
    let hit = member(row.extraction_page, row.facts);
    if (!hit) {
      // A writer may replace a member after the lookup and reclaim its page.
      const { payload, live, ...now } = retry.get(adapter, path) ?? {};
      if (now.blob !== row.blob || now.adapter_version !== row.adapter_version || now.config_digest !== row.config_digest) {
        lost(path, adapter);
        return '[]';
      }
      if (now.extraction_page == null) return extractionJSON(now.facts);
      row = now;
      hit = member(row.extraction_page, row.facts, { payload, live });
    }
    if (hit.sparse && !staged) repack.push({ adapter, path, version: row.adapter_version, config: row.config_digest, blob: row.blob, json: hit.json, original: row.facts, page: row.extraction_page });
    return hit.json;
  }
  const decode = (path, p) => {
    p.facts = JSON.parse(p.json ?? text(path, p.adapter, p.row));
    p.json = p.row = undefined;
    p.decoded = true;
    reads.facts += p.facts.length;
    return p.facts;
  };
  function partsOf(path) {
    const stored = parts.get(path);
    if (!stored || Array.isArray(stored)) return stored ?? [];
    const { file, refs } = stored;
    const restored = Object.keys(refs).filter((adapter) => refs[adapter] !== 0)
      .map((adapter) => ({ adapter, row: restore(file, adapter, refs[adapter]) }));
    parts.set(path, restored);
    return restored;
  }
  const self = {
    reuse(file, refs) { parts.set(file.path, { file, refs }); },
    add(path, adapter, part) {
      if (!parts.has(path)) parts.set(path, []);
      if (!part) return;
      if (staged && part.json !== undefined) {
        if (part.json === '[]') return;
        staged.put(path, adapter, part.json);
        part = { staged: true };
      }
      partsOf(path).push({ adapter, ...part });
    },
    has: (path) => parts.has(path),
    of(path, account) {
      let facts = loaded.get(path);
      if (facts) return facts;
      facts = [];
      const ps = partsOf(path);
      for (const p of ps) {
        const batch = staged ? readPart(path, p, account) : p.facts ?? decode(path, p);
        if (!owners.has(path) && batch.some((f) => f.kind === 'node' && f.type === 'module')) owners.set(path, p.adapter);
        for (const f of batch) facts.push(f);
      }
      if (staged ? ps.length : ps.some((p) => p.decoded)) reads.files++;
      prepare(path, facts);
      if (!staged) loaded.set(path, facts);
      return facts;
    },
    /** Adapter `adapter`'s facts of `path` alone, decoded without the other adapters' (#145 M4). */
    part(path, adapter) {
      const p = partsOf(path).find((x) => x.adapter === adapter);
      if (!p) return [];
      if (staged) {
        const facts = readPart(path, p);
        reads.files++;
        prepare(path, facts);
        return facts;
      }
      if (!p.facts) {
        decode(path, p);
        reads.files++;
        prepare(path, p.facts);
      }
      return p.facts;
    },
    moduleAdapter: (path) => owners.get(path),
    /** The adapters whose result for `path` holds facts. */
    adaptersOf(path) {
      const stored = parts.get(path);
      if (!stored || Array.isArray(stored)) return (stored ?? []).filter(hasFacts).map((p) => p.adapter);
      return Object.keys(stored.refs).filter((adapter) => stored.refs[adapter] !== 0);
    },
    hasPart(path, adapter) {
      const stored = parts.get(path);
      if (!stored || Array.isArray(stored)) return stored?.some((p) => p.adapter === adapter && hasFacts(p)) ?? false;
      return Object.hasOwn(stored.refs, adapter) && stored.refs[adapter] !== 0;
    },
    /** `fn()`'s decodes, counted as `all`. */
    asAll(fn) {
      const lazy = reads;
      reads = all;
      try { return fn(); } finally { all = reads; reads = lazy; }
    },
    /** Decodes `paths` in page order, so each page is inflated once, counted as `all` (a step that read every file). */
    decodeAll(paths) {
      const lazy = reads;
      reads = all;
      const pending = [];
      for (const path of paths) if (!loaded.has(path)) for (const p of partsOf(path)) if (p.row) pending.push([path, p]);
      pending.sort((a, b) => a[1].row.extraction_page - b[1].row.extraction_page);
      for (const [path, p] of pending) decode(path, p);
      for (const path of paths) self.of(path);
      all = reads;
      reads = lazy;
    },
    /** Every file's facts, decoded when read (file-facts.mjs). */
    facts: () => new FileFacts(self, [...parts.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), staged),
    allFileFacts: () => new Map(self.facts()),
    // Facts and pages decoded by lazy reads, and by reading every file (`all`).
    get counts() { return { ...reads, all: { ...all } }; },
    release() {
      if (!staged) return;
      parts.clear();
      owners.clear();
    },
    repack,
  };
  function readPart(path, p, account) {
    const json = p.staged ? staged.get(path, p.adapter) : text(path, p.adapter, p.row);
    const facts = JSON.parse(json);
    account?.(json.length);
    reads.facts += facts.length;
    return facts;
  }
  return self;
}

// Fresh results are staged within an extraction chunk. Promotion of existing rows
// compares their original bytes and metadata so a concurrent edit always wins.
// `placed(path, page, slot)` learns where a result was written. A disk-backed map
// needs page references for every result. An ordinary re-map also keeps its new
// results in pages so later re-maps can reuse even a partial batch by reference.
export function extractionBatch(store, adapter, placed = () => {}, { paged = false, pageNew = false } = {}) {
  const db = store.db;
  const insertPage = db.prepare('INSERT INTO extraction_pages(payload) VALUES(?)');
  const put = db.prepare('INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts,extraction_page) VALUES(?,?,?,?,?,?,?)');
  const promote = db.prepare(`UPDATE file_index_by_path SET facts=?,extraction_page=? WHERE path_id=${storePathId} AND adapter=?`);
  // A write through the file_index view reports no changes: the row is checked first, in the same transaction.
  const unchanged = db.prepare(`SELECT 1 AS ok FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=? AND adapter_version=? AND config_digest=? AND blob=? AND facts=? AND extraction_page IS ?`);
  const discard = db.prepare('DELETE FROM extraction_pages WHERE id=?');
  let pending = [], bytes = 0;
  function write(rows, payload) {
    store.tx(() => {
      const page = payload === null ? null : insertPage.run(payload).lastInsertRowid;
      let written = 0;
      for (const [slot, r] of rows.entries()) {
        if (page === null && r.original !== undefined && typeof r.original !== 'string') continue;
        const value = page === null ? encodeExtraction(r.json) : String(slot);
        let n = 0;
        if (r.original === undefined) n = (put.run(r.path, adapter, r.version, r.config, r.blob, value, page), 1);
        else if ((page !== null || value !== r.original) && unchanged.get(r.path, adapter, r.version, r.config, r.blob, r.original, r.page ?? null)) n = (promote.run(value, page, r.path, adapter), 1);
        if (n) placed(r.path, page === null ? null : Number(page), slot, r);
        written += n;
      }
      if (page !== null && !written) discard.run(page);
    });
  }
  function flush() {
    if (pending.length) {
      const payload = paged || pending.length >= 8 || (pageNew && pending.every((r) => r.original === undefined))
        ? packExtractionPage(Buffer.from(pending.map((r) => r.json).join('\n'))) : null;
      write(pending, payload);
    }
    pending = [];
    bytes = 0;
  }
  return {
    add(row) {
      const size = Buffer.byteLength(row.json);
      if (pending.length === 64 || bytes + size + 1 > PAGE_BYTES) flush();
      if (size > PAGE_BYTES || row.json.includes('\n')) {
        write([row], paged || (pageNew && row.original === undefined) ? packExtractionMember(row.json) : null);
        return;
      }
      bytes += size + (pending.length ? 1 : 0);
      pending.push(row);
    },
    flush,
  };
}
