import { brotliCompressSync, constants, deflateRawSync, inflateRawSync } from 'node:zlib';
import { unpackTextBytes } from '../core/packed-text.mjs';
import { packCacheFacts } from './cache-payloads.mjs';
import { pageReader } from './extraction-pages.mjs';

export const QUALITY_LINK = 'quality:link';
const POSTINGS_PREFIX = '//postings/';
const POSTINGS_QUALITY = { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } };

const fingerprints = (json) => JSON.parse(json).find((f) =>
  f.kind === 'node' && f.type === 'module' && f.attrs?.fingerprints?.length)?.attrs.fingerprints;

// Keep the exact extraction page used at publication. Comparing the complete
// hash sequence also handles retries where extraction has advanced past link.
function qualityHashPages(db) {
  const page = pageReader(db);
  const source = db.prepare(`SELECT extraction_page, facts FROM file_index
    WHERE adapter='quality' AND path=? AND extraction_page IS NOT NULL`);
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

function packPostings(data) {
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
      if (!paths.has(path)) paths.set(path, paths.size);
    }
    size += 6 + names.length * 3;
  }
  if (paths.size >= 2 ** 24) return null;
  const names = Buffer.from(JSON.stringify([...paths.keys()]));
  const bytes = Buffer.allocUnsafe(4 + names.length + size);
  bytes.writeUInt32LE(names.length);
  names.copy(bytes, 4);
  let at = 4 + names.length;
  for (const [hash, [count, names]] of entries) {
    at = bytes.writeUInt32LE(Number(hash), at);
    bytes[at++] = count;
    bytes[at++] = names.length;
    for (const path of names) at = bytes.writeUIntLE(paths.get(path), at, 3);
  }
  return brotliCompressSync(bytes, POSTINGS_QUALITY);
}

function unpackPostings(bytes) {
  const body = unpackTextBytes(bytes);
  const namesEnd = 4 + body.readUInt32LE();
  const names = JSON.parse(body.toString('utf8', 4, namesEnd));
  const data = {};
  for (let at = namesEnd; at < body.length;) {
    const hash = body.readUInt32LE(at);
    at += 4;
    const count = body[at++];
    const n = body[at++];
    const paths = [];
    for (let i = 0; i < n; i++, at += 3) paths.push(names[body.readUIntLE(at, 3)]);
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

export function linkPayload(path, data, qualityPage) {
  return qualityPage?.(path, data) ?? {
    version: '3', facts: deflateRawSync(JSON.stringify([[path, data]]), { level: 1 }), page: null,
  };
}

export function qualityPayloads(db) {
  const shared = qualityHashPages(db);
  return (path, data) => compactQualityPayload(path, data, shared);
}

export function readLinkPayload(row, page) {
  if (row.adapter_version === '3') return JSON.parse(inflateRawSync(row.facts))[0][1];
  if (row.extraction_page == null) return unpackPostings(row.facts);
  return fingerprints(page(row.extraction_page, row.facts, row).json).map(([hash]) => hash);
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
