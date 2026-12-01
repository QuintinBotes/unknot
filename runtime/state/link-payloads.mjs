import { storePathId } from './dictionary-keys.mjs';
import { brotliCompressSync, constants, deflateRawSync, inflateRawSync } from 'node:zlib';
import { unpackTextBytes } from '../core/packed-text.mjs';
import { packCacheFacts, unpackCacheFacts } from './cache-payloads.mjs';
import { pageReader } from './extraction-pages.mjs';

export const QUALITY_LINK = 'quality:link';
export const POSTINGS_PATHS = 'quality:posting-paths';
const PATHS_PER_PAGE = 512;
const POSTINGS_PREFIX = '//postings/';
const POSTINGS_QUALITY = { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } };

const fingerprints = (json) => JSON.parse(json).find((f) =>
  f.kind === 'node' && f.type === 'module' && f.attrs?.fingerprints?.length)?.attrs.fingerprints;

// Keep the exact extraction page used at publication. Comparing the complete
// hash sequence also handles retries where extraction has advanced past link.
function qualityHashPages(db) {
  const page = pageReader(db);
  const source = db.prepare(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='file_index_by_path'").get()
    ? `SELECT extraction_page, facts FROM file_index_by_path WHERE adapter='quality' AND path_id=${storePathId} AND extraction_page IS NOT NULL`
    : `SELECT extraction_page, facts FROM file_index WHERE adapter='quality' AND path=? AND extraction_page IS NOT NULL`);
  return (path, hashes) => {
    if (!Array.isArray(hashes)) return undefined;
    const row = source.get(path);
    if (!row) return undefined;
    try {
      const printed = fingerprints(page(row.extraction_page, row.facts).json);
      if (printed?.length === hashes.length && printed.every(([h], i) => h === hashes[i])) return row;
    } catch { /* an unreadable extraction page cannot stand in for the kept hashes */ }
    return undefined;
  };
}

function packPostings(data, dictionary) {
  const entries = Object.entries(data);
  const paths = new Map();
  // One 32-bit hash followed by its count and the list of path ordinals.
  // Change the JSON representation only for the adapter's bucket format.
  let size = 0;
  for (const [hash, entry] of entries) {
    if (String(Number(hash) >>> 0) !== hash || !Array.isArray(entry) || entry.length !== 2) return null;
    const [count, names] = entry;
    if (!Number.isInteger(count) || count < 0 || count > 255 || !Array.isArray(names) || names.length > 255) return null;
    for (const path of names) {
      if (typeof path !== 'string') return null;
      if (!dictionary && !paths.has(path)) paths.set(path, paths.size);
    }
    size += 6 + names.length * 3;
  }
  if (paths.size >= 2 ** 24) return null;
  const names = dictionary ? null : Buffer.from(JSON.stringify([...paths.keys()]));
  let at = names ? 4 + names.length : 0;
  const bytes = Buffer.allocUnsafe(at + size);
  if (names) {
    bytes.writeUInt32LE(names.length);
    names.copy(bytes, 4);
  }
  for (const [hash, [count, names]] of entries) {
    at = bytes.writeUInt32LE(Number(hash), at);
    bytes[at++] = count;
    bytes[at++] = names.length;
    for (const path of names) {
      const id = dictionary ? dictionary.id(path) : paths.get(path);
      if (id >= 2 ** 24) return null;
      at = bytes.writeUIntLE(id, at, 3);
    }
  }
  return brotliCompressSync(bytes, POSTINGS_QUALITY);
}

function unpackPostings(bytes, dictionary) {
  const body = unpackTextBytes(bytes);
  const namesEnd = dictionary ? 0 : 4 + body.readUInt32LE();
  const names = dictionary ?? JSON.parse(body.toString('utf8', 4, namesEnd));
  const data = {};
  for (let at = namesEnd; at < body.length;) {
    const hash = body.readUInt32LE(at);
    at += 4;
    const count = body[at++];
    const n = body[at++];
    const paths = [];
    for (let i = 0; i < n; i++, at += 3) {
      const path = names[body.readUIntLE(at, 3)];
      if (typeof path !== 'string') throw new Error('Invalid quality posting path');
      paths.push(path);
    }
    data[hash] = [count, paths];
  }
  return data;
}

function compactQualityPayload(path, data, qualityPage) {
  const shared = qualityPage(path, data);
  if (shared) return { version: '4', facts: shared.facts, page: shared.extraction_page };
  if (path.startsWith(POSTINGS_PREFIX) && data && typeof data === 'object' && !Array.isArray(data)) {
    const packed = packPostings(data);
    if (packed) return { version: '4', facts: packed, page: null };
  }
  return undefined;
}

export function linkPayload(path, data, qualityPage, json = JSON.stringify(data) ?? 'null') {
  return qualityPage?.(path, data) ?? {
    version: '3', facts: deflateRawSync(`[[${JSON.stringify(path)},${json}]]`, { level: 1 }), page: null,
  };
}

export function qualityPayloads(db) {
  const shared = qualityHashPages(db);
  return (path, data) => compactQualityPayload(path, data, shared);
}

// Dictionary pages cover consecutive ordinals. Selective publications append
// new names without changing the ordinals kept by unchanged buckets.
export function readPostingPaths(store, config, metaKey, stamp) {
  const sql = `SELECT blob,facts FROM file_index WHERE adapter=? AND config_digest=?
    AND (? IS NULL OR EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?))`;
  const names = [];
  for (const { blob, facts } of store.iterate(sql, POSTINGS_PATHS, config, metaKey ?? null, metaKey ?? null, stamp ?? null)) {
    const page = JSON.parse(unpackTextBytes(facts));
    for (let i = 0; i < page.length; i++) names[Number(blob) + i] = page[i];
  }
  return names;
}

function postingPageWriter(db, config) {
  const put = db.prepare(`INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts)
    VALUES(?,?,'1',?,?,?)`);
  return (start, names) => put.run(JSON.stringify([config, start]), POSTINGS_PATHS, config, String(start),
    brotliCompressSync(JSON.stringify(names), POSTINGS_QUALITY));
}

export function postingPaths(store, config, reset = false) {
  const { db } = store;
  const names = reset ? [] : readPostingPaths(store, config);
  const ids = new Map(names.map((path, id) => [path, id]));
  const before = names.length;
  return {
    id(path) {
      if (!ids.has(path)) {
        ids.set(path, names.length);
        names.push(path);
      }
      return ids.get(path);
    },
    write() {
      if (reset) db.prepare('DELETE FROM file_index WHERE adapter=?').run(POSTINGS_PATHS);
      if (names.length === before) return;
      const put = postingPageWriter(db, config);
      for (let start = before - before % PATHS_PER_PAGE; start < names.length; start += PATHS_PER_PAGE) {
        put(start, names.slice(start, start + PATHS_PER_PAGE));
      }
    },
  };
}

export function sharedPostings(path, data, dictionary) {
  if (!path.startsWith(POSTINGS_PREFIX) || !data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const facts = packPostings(data, dictionary);
  return facts ? { version: '5', facts, page: null } : undefined;
}

export function readLinkPayload(row, page, dictionary) {
  if (row.adapter_version === '3') return JSON.parse(inflateRawSync(row.facts))[0][1];
  if (row.adapter_version === '5') return dictionary && unpackPostings(row.facts, dictionary);
  if (row.adapter_version === '6') return JSON.parse(page(row.extraction_page, row.facts, row).json);
  if (row.extraction_page == null) return unpackPostings(row.facts);
  return fingerprints(page(row.extraction_page, row.facts, row).json).map(([hash]) => hash);
}

function rewritePostingOrdinals(facts, dictionary, maxOutputLength) {
  let body, names, first;
  try {
    body = unpackTextBytes(facts, { maxOutputLength });
    first = 4 + body.readUInt32LE();
    if (first > body.length) return null;
    names = JSON.parse(body.toString('utf8', 4, first));
    if (!Array.isArray(names)) return null;
  } catch {
    return null;
  }

  // The bucket layout stays the same once the local dictionary is removed.
  // Cache the remapping by local ordinal while rewriting its three bytes.
  const ordinals = new Uint32Array(names.length);
  for (let at = first; at < body.length;) {
    if (at + 6 > body.length) return null;
    const end = at + 6 + body[at + 5] * 3;
    if (end > body.length) return null;
    for (at += 6; at < end; at += 3) {
      const index = body.readUIntLE(at, 3);
      if (typeof names[index] !== 'string') return null;
      const ordinal = ordinals[index] || (ordinals[index] = dictionary.id(names[index]) + 1);
      if (ordinal > 2 ** 24) return null;
      body.writeUIntLE(ordinal - 1, at, 3);
    }
  }
  return brotliCompressSync(body.subarray(first), POSTINGS_QUALITY);
}

export function migrateSharedPostings(db) {
  // A configuration's paths can span every bucket. Keep the migration's
  // dictionary in SQLite and export it a page at a time.
  db.exec('CREATE TEMP TABLE migration_posting_paths(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE)');
  const lookup = db.prepare('SELECT id FROM temp.migration_posting_paths WHERE path=?');
  const add = db.prepare('INSERT INTO temp.migration_posting_paths(path) VALUES(?)');
  const names = db.prepare('SELECT id,path FROM temp.migration_posting_paths WHERE id>? ORDER BY id LIMIT ?');
  const dictionary = { id: (path) => (lookup.get(path)?.id ?? add.run(path).lastInsertRowid) - 1 };
  const maxBucket = 4 * 1024 * 1024;
  const rows = db.prepare(`SELECT f.path AS id,${unpackCacheFacts('f.facts')} AS facts
    FROM file_rows f JOIN store_paths p ON p.id=f.path
    WHERE f.adapter=? AND f.config=? AND f.path>? AND f.adapter_version='4'
      AND f.extraction_page IS NULL AND p.path LIKE '//postings/%'
      AND typeof(f.facts)='blob' AND length(f.facts)<=? ORDER BY f.path LIMIT 1`);
  const quality = db.prepare('SELECT id FROM store_keys WHERE key=?').get(QUALITY_LINK)?.id;
  const configs = db.prepare(`SELECT f.config,k.key FROM file_rows f JOIN store_keys k ON k.id=f.config
    WHERE f.adapter=? AND f.config>? AND f.adapter_version='4' AND f.extraction_page IS NULL
    ORDER BY f.config LIMIT 1`);
  const put = db.prepare(`UPDATE file_rows SET adapter_version='5',facts=${packCacheFacts('incoming.facts')}
    FROM (SELECT ? AS facts) incoming WHERE adapter=? AND path=?`);
  let config = 0;
  for (let group; quality != null && (group = configs.get(quality, config));) {
    config = group.config;
    let after = 0;
    for (let row; (row = rows.get(quality, config, after, maxBucket));) {
      after = row.id;
      // Large buckets can remain in their independently readable format.
      const packed = rewritePostingOrdinals(row.facts, dictionary, maxBucket);
      if (packed && packed.length < row.facts.length) put.run(packed, quality, after);
    }
    const write = postingPageWriter(db, group.key);
    let last = 0;
    for (let page; (page = names.all(last, PATHS_PER_PAGE)).length;) {
      write(last, page.map(({ path }) => path));
      last = page.at(-1).id;
    }
    db.exec('DELETE FROM temp.migration_posting_paths');
  }
  db.exec('DROP TABLE temp.migration_posting_paths');
}

// Convert only recognized single-file records. All other file_index clients
// keep their original payload bytes and validity metadata.
export function migrateLinkPayloads(db) {
  const compact = qualityPayloads(db);
  const rows = db.prepare(`SELECT f.rowid,p.path AS filename,f.facts FROM file_rows f
    JOIN store_paths p ON p.id=f.path
    WHERE f.rowid>? AND f.adapter=(SELECT id FROM store_keys WHERE key=?) AND f.adapter_version='3' AND typeof(f.facts)='blob' AND f.extraction_page IS NULL
    ORDER BY f.rowid LIMIT 128`);
  const put = db.prepare(`UPDATE file_rows SET adapter_version=?,facts=${packCacheFacts('incoming.facts')},
    extraction_page=? FROM (SELECT ? AS facts) incoming WHERE rowid=?`);
  let after = 0;
  // Bound memory and avoid streaming a statement across writes on Node 22.13.
  for (let batch; (batch = rows.all(after, QUALITY_LINK)).length;) {
    after = batch.at(-1).rowid;
    for (const row of batch) {
      let single;
      try { single = JSON.parse(inflateRawSync(row.facts)); } catch { continue; }
      if (!Array.isArray(single) || single.length !== 1 || single[0]?.[0] !== row.filename || single[0].length !== 2) continue;
      const packed = compact(row.filename, single[0][1]);
      if (packed) put.run(packed.version, packed.page, packed.facts, row.rowid);
    }
  }
}
