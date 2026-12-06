import { storePathId, textMatch } from '../state/dictionary-keys.mjs';
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { factDigestSQL } from '../state/fact-pages.mjs';
import { factId, factSignature, ID_LEN, PROJECTION_VERSION } from './facts.mjs';

// Runs keep six bytes of each ID to locate previous observations in the facts
// primary key. A prefix with multiple matches requires a full comparison;
// current facts always get their complete content-derived IDs.
export const KEYS_STAMP = 'projection:keys';
const DUPLICATES = 'projection:copies';
const ORDER = 'projection:order';
// Pages (#145 M4): each page's prefixes (`PAGE`, one row per page), and which pages existed and
// under what signature at the last projection (`PAGES`): a head row, and the pages in PAGE_CHUNKS
// rows by path, so a map rewrites only the rows of the paths it changed (#145). An older release
// reads one row under RUN_FORMAT, finds none, and matches fact by fact.
const PAGE = 'projection:page';
// A page's row is keyed by its file's path under one adapter per section, so it names the path the
// file's other rows name (store-keys.mjs, #145 M5).
const pageRow = (k) => {
  const c = k.indexOf(':');
  return [k.slice(c + 1), `${PAGE}:${k.slice(0, c)}`];
};
const PAGES = 'projection:pages';
const PAGE_CHUNKS = 256;
const PAGES_FORMAT = 'chunks256:' + PROJECTION_VERSION;
// Runs hold only the facts outside pages; an older release, whose runs held every fact, matches fact by fact.
const RUN_FORMAT = 'pages48:' + PROJECTION_VERSION;
const PREFIX_BYTES = 6;
const prefixOf = (id) => id.slice(0, 2 + PREFIX_BYTES * 2);
const stampOf = (generation, groups, observations, order) => [RUN_FORMAT, generation, groups, observations, order].join(':');
const orderDigest = (hashes) => createHash('sha256').update(hashes.join('')).digest('base64');
const RUN_CAP = 256;
const fnv = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); // mixed: FNV's low bits barely differ between similar paths
  return (h ^ (h >>> 13)) >>> 0;
};
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** The path an id names (`module:a/b.ts`, `function:a/b.ts#f` → `a/b.ts`): its facts are usually on that page. */
export const homeOf = (id) => {
  const c = id.indexOf(':');
  const h = id.indexOf('#', c + 1);
  return id.slice(c + 1, h < 0 ? id.length : h);
};
const anchorOf = (f) => (f.kind === 'node' ? f.id : f.from);
const endsRun = (n, anchor, prev) => n > 0 && (n >= RUN_CAP || (anchor !== prev && (fnv(anchor) & 15) === 0));

// One fact row holds just one digest. Negative counts mark repeated IDs with
// differing digests, which must be compared using all current observations.
function addCopies(duplicates, id, initial, digest, copies) {
  const previous = initial === undefined ? 0 : duplicates.get(id) ?? 1;
  const count = Math.abs(previous) + copies;
  if (count > 1) {
    const mixed = previous < 0 || (initial !== undefined && digest !== initial);
    duplicates.set(id, mixed ? -count : count);
  }
}

// The former cache stored the complete ID and digest in 24 bytes per
// observation. Its generation stamp lets an existing project translate it
// once without re-hashing the tree or losing repeated observations.
export function compactPriorRuns(store) {
  const legacyStamp = () => PROJECTION_VERSION + ':' + store.meta('generation');
  if (store.meta(KEYS_STAMP) !== legacyStamp()) return;
  store.tx(() => {
    if (store.meta(KEYS_STAMP) !== legacyStamp()) return;
    const old = store.all('SELECT path, blob, facts FROM file_index WHERE adapter=? AND config_digest=?', KEYS_STAMP, String(PROJECTION_VERSION));
    let occurrences = 0;
    for (const r of old) {
      const copies = Number(r.blob);
      if (!(r.facts instanceof Uint8Array) || r.facts.length % 24 || !Number.isSafeInteger(copies) || copies < 1) return;
      occurrences += (r.facts.length / 24) * copies;
    }
    const distinct = store.get('SELECT count(*) AS n FROM fact_lookup').n;
    if (occurrences < distinct) return;
    const first = occurrences > distinct ? new Map() : null;
    const duplicates = new Map();
    const set = store.db.prepare(`UPDATE file_index_by_path SET facts=?, config_digest=? WHERE path_id=${storePathId} AND adapter=?`);
    for (const r of old) {
      const buf = Buffer.from(r.facts.buffer, r.facts.byteOffset, r.facts.length);
      const short = Buffer.allocUnsafe(buf.length / 24 * PREFIX_BYTES);
      for (let o = 0; o < buf.length; o += 24) {
        buf.copy(short, o / 24 * PREFIX_BYTES, o, o + PREFIX_BYTES);
        if (!first) continue;
        const id = 'f-' + buf.toString('hex', o, o + 12);
        const sig = buf.toString('base64', o + 12, o + 24);
        const initial = first.get(id);
        addCopies(duplicates, id, initial, sig, Number(r.blob));
        if (initial === undefined) first.set(id, sig);
      }
      set.run(short, RUN_FORMAT, r.path, KEYS_STAMP);
    }
    store.run('DELETE FROM file_index WHERE adapter IN (?,?)', DUPLICATES, ORDER);
    const put = store.db.prepare("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1',?,?,'')");
    for (const [id, n] of duplicates) put.run(id, DUPLICATES, RUN_FORMAT, String(n));
    store.meta(KEYS_STAMP, stampOf(store.meta('generation'), old.length, occurrences, 'legacy'));
  });
}

// Content-defined boundaries keep edits from shifting every following run. Read
// only the run lengths up front. Fetch prefixes only for a run whose count
// changes, including when the run disappears.
function factRuns(store, facts, keyOf) {
  const before = new Map();
  let priorOccurrences = 0;
  for (const r of store.iterate("SELECT path, blob, length(facts) AS bytes FROM file_index WHERE adapter=? AND config_digest=? AND typeof(facts)='blob'", KEYS_STAMP, RUN_FORMAT)) {
    const count = Number(r.blob);
    before.set(r.path, { count, bytes: r.bytes });
    priorOccurrences += count * r.bytes / PREFIX_BYTES;
  }
  const read = store.db.prepare(`SELECT facts FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=? AND config_digest=?`);
  const buffers = new Map();
  const prefixesOf = (hash) => {
    if (!buffers.has(hash)) {
      const bytes = read.get(hash, KEYS_STAMP, RUN_FORMAT)?.facts;
      if (!bytes || bytes.length !== before.get(hash)?.bytes) throw new Error('Incomplete projection run');
      buffers.set(hash, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length));
    }
    return buffers.get(hash);
  };
  const runs = [];
  const copies = new Map();
  const key = (i) => keyOf(facts[i]);
  const close = (start, end) => {
    const h = createHash('sha256').update(JSON.stringify(facts.slice(start, end))).digest('base64');
    runs.push({ start, end, h });
    copies.set(h, (copies.get(h) ?? 0) + 1);
    if (before.get(h)?.bytes === (end - start) * PREFIX_BYTES || buffers.has(h)) return;
    const buf = Buffer.allocUnsafe((end - start) * PREFIX_BYTES);
    for (let i = start; i < end; i++) {
      buf.write(key(i).slice(2, 2 + PREFIX_BYTES * 2), (i - start) * PREFIX_BYTES, 'hex');
    }
    buffers.set(h, buf);
  };
  let start = 0;
  let prev = null;
  for (let i = 0; i < facts.length; i++) {
    const f = facts[i];
    const anchor = anchorOf(f);
    if (endsRun(i - start, anchor, prev)) {
      close(start, i);
      start = i;
    }
    prev = anchor;
  }
  if (facts.length) close(start, facts.length);
  const hashes = runs.map((r) => r.h);
  const order = orderDigest(hashes);
  const priorOrder = store.get("SELECT blob, facts FROM file_index WHERE path='' AND adapter=? AND config_digest=?", ORDER, RUN_FORMAT);
  function oldHashes() {
    if (!(priorOrder?.facts instanceof Uint8Array) || priorOrder.facts.length % 4) return null;
    const bytes = Buffer.from(priorOrder.facts.buffer, priorOrder.facts.byteOffset, priorOrder.facts.length);
    const dictionary = [...before.keys()].sort();
    const old = [];
    for (let i = 0; i < bytes.length; i += 4) {
      const h = dictionary[bytes.readUInt32LE(i)];
      if (!h) return null;
      old.push(h);
    }
    return orderDigest(old) === priorOrder.blob ? old : null;
  }
  const put = store.db.prepare("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1',?,?,?)");
  const drop = store.db.prepare(`DELETE FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=?`);
  function rows(duplicates, full) {
    for (const [h, n] of copies) {
      const old = before.get(h);
      if (!old || n !== old.count || (buffers.has(h) && buffers.get(h).length !== old.bytes)) {
        put.run(h, KEYS_STAMP, RUN_FORMAT, String(n), prefixesOf(h));
      }
    }
    for (const h of before.keys()) if (!copies.has(h)) drop.run(h, KEYS_STAMP);
    store.run('DELETE FROM file_index WHERE adapter=? AND config_digest!=?', KEYS_STAMP, RUN_FORMAT);
    if (full || priorOrder?.blob !== order) {
      const positions = new Map([...copies.keys()].sort().map((h, i) => [h, i]));
      const bytes = Buffer.allocUnsafe(hashes.length * 4);
      for (const [i, h] of hashes.entries()) bytes.writeUInt32LE(positions.get(h), i * 4);
      put.run('', ORDER, RUN_FORMAT, order, bytes);
    }
    if (full) store.run('DELETE FROM file_index WHERE adapter=?', DUPLICATES);
    for (const [id, n] of duplicates) {
      if (Math.abs(n) > 1) put.run(id, DUPLICATES, RUN_FORMAT, String(n), '');
      else drop.run(id, DUPLICATES);
    }
  }
  return { key, runs, copies, before, priorOccurrences, hashes, oldHashes, order, priorOrder: priorOrder?.blob ?? 'legacy', prefixesOf, rows };
}

// Reconcile against the fact table when prior run membership is unavailable
// or an ID or prefix is ambiguous. `all` is every fact with its key, in order.
function matchStore(store, all, recoverCounts) {
  const stored = new Map();
  for (const r of store.iterate(`SELECT id, ${factDigestSQL('f.digest')} AS digest FROM fact_lookup f`)) stored.set(r.id, r.digest);
  const last = new Map();
  const duplicates = new Map();
  for (let i = 0; i < all.length; i++) {
    const key = all[i].key;
    const id = key.slice(0, ID_LEN);
    const prior = last.get(id);
    if (prior !== undefined) addCopies(duplicates, id, all[prior].key.slice(ID_LEN), key.slice(ID_LEN), 1);
    last.set(id, i);
  }
  // Nodes and edges merge every observation. The fact table has one row per
  // ID and a cold projection leaves the last observation in that row.
  const fresh = [];
  const staleIds = [];
  for (const [id, index] of last) {
    if (stored.get(id) !== all[index].key.slice(ID_LEN)) {
      fresh.push(index);
      if (stored.has(id)) staleIds.push(id);
    }
  }
  for (const id of stored.keys()) if (!last.has(id)) staleIds.push(id);
  fresh.sort((a, b) => a - b);
  // A store without a usable run stamp can still contain a node or edge
  // merged from a different number of identical observations.
  const recount = new Set(duplicates.keys());
  for (const r of store.iterate('SELECT path FROM file_index WHERE adapter=?', DUPLICATES)) recount.add(r.path);
  if (recoverCounts) includeMerged(store, recount);
  return { fresh: fresh.map((i) => all[i]), staleIds, recount: [...recount], duplicates };
}

// The first supporting fact identifies the aggregate. Its contributor list
// can be truncated, so replay every multi-observation merge when order is unknown.
function includeMerged(store, recount) {
  for (const row of store.iterate(`SELECT json_extract(fact_ids,'$[0]') AS id FROM nodes WHERE instr(fact_ids, ',') > 0
    UNION ALL SELECT json_extract(fact_ids,'$[0]') FROM edge_rows WHERE instr(fact_ids, ',') > 0`)) {
    recount.add(row.id);
  }
}

// Compare the order of surviving observations. An identical run is one token;
// only changed runs expand into prefixes. IDs whose counts differ already
// have their aggregates replayed by the delta. Ambiguous removed prefixes
// take the full comparison before this check.
function sameSurvivorOrder(runs, removed, added) {
  if (runs.priorOrder === runs.order) return true;
  const old = runs.oldHashes();
  if (!old) return false;
  function* tokens(hashes) {
    for (const h of hashes) {
      if (runs.copies.get(h) === runs.before.get(h)?.count) {
        yield h;
      } else {
        const buf = runs.prefixesOf(h);
        for (let i = 0; i < buf.length; i += PREFIX_BYTES) {
          const prefix = 'f-' + buf.toString('hex', i, i + PREFIX_BYTES);
          if (removed.get(prefix) === added.get(prefix)) yield prefix;
        }
      }
    }
  }
  const previous = tokens(old);
  for (const token of tokens(runs.hashes)) if (previous.next().value !== token) return false;
  return previous.next().done;
}

const addPrefixes = (into, buf, times) => {
  for (let o = 0; o < buf.length; o += PREFIX_BYTES) {
    const prefix = 'f-' + buf.toString('hex', o, o + PREFIX_BYTES);
    into.set(prefix, (into.get(prefix) ?? 0) + times);
  }
};

/**
 * New and stale facts from what changed: the runs outside pages whose content changed, and the
 * pages that are `dirty` (written again, or gone). `added` is every current observation of those,
 * in fact order; an id in a dirty page is replayed even when unchanged, since its order may have.
 */
// The most facts on pages projected again for which a projection works out which are their only copy (`lone`).
const MAX_LONE = 100000;

function delta(store, runs, { removedPages, added, pageIds }) {
  const affected = new Map();
  const entry = (id) => {
    let e = affected.get(id);
    // `stored`: a row with this id is in the fact lookup, with its `digest` and `copies`.
    if (!e) affected.set(id, e = { removed: 0, at: [], sig: null, stored: false, digest: null, copies: null, changed: false });
    return e;
  };
  const removedRest = new Map();
  for (const [h, old] of runs.before) {
    if (runs.copies.get(h) === old.count) continue;
    addPrefixes(removedRest, runs.prefixesOf(h), old.count);
  }
  // Copied only when facts outside pages went too: a release that changes every page removes one entry per fact.
  const removed = removedRest.size ? new Map(removedPages) : removedPages;
  for (const [p, n] of removedRest) removed.set(p, (removed.get(p) ?? 0) + n);
  const addedRest = new Map();
  for (const r of runs.runs) {
    if (runs.copies.get(r.h) === runs.before.get(r.h)?.count) continue;
    for (let i = r.start; i < r.end; i++) {
      const prefix = prefixOf(runs.key(i));
      addedRest.set(prefix, (addedRest.get(prefix) ?? 0) + 1);
    }
  }
  for (const a of added) {
    const e = entry(a.key.slice(0, ID_LEN));
    const sig = a.key.slice(ID_LEN);
    if (e.sig !== null && e.sig !== sig) return null;
    e.sig = sig;
    e.at.push(a);
  }

  const fresh = [];
  const staleIds = [];
  const recount = [];
  const duplicates = new Map();
  // The removed prefixes, then those of the other affected ids, in batches. Each removed prefix is
  // read once; another may be read twice, which reads the same rows again (#622: no set of them all).
  function* batches() {
    let batch = [];
    for (const p of removed.keys()) if (batch.push(p) === 512) { yield batch; batch = []; }
    for (const id of affected.keys()) {
      const p = prefixOf(id);
      if (!removed.has(p) && batch.push(p) === 512) { yield batch; batch = []; }
    }
    if (batch.length) yield batch;
  }
  // A stored row is kept on its id's entry, and only for an affected id (#622).
  const located = new Set();
  for (const wanted of batches()) {
    // A six-byte prefix bounds a range of packed 12-byte IDs in the fact lookup.
    const matches = store.all(`SELECT p.value AS prefix, f.id, ${factDigestSQL('f.digest')} AS digest, d.blob AS copies
      FROM json_each(?) p CROSS JOIN fact_lookup f
      LEFT JOIN store_paths path ON ${textMatch('path.path', 'f.id')}
      LEFT JOIN file_rows d ON d.path=path.id AND d.adapter=(SELECT id FROM store_keys WHERE key=?)
        AND d.config=(SELECT id FROM store_keys WHERE key=?)
      WHERE f.id_key >= unhex(substr(p.value,3)) AND f.id_key < unhex(substr(p.value,3)||'ffffffffffff00')`,
      JSON.stringify(wanted), DUPLICATES, RUN_FORMAT);
    for (const row of matches) {
      if (removed.has(row.prefix)) {
        if (located.has(row.prefix)) return null;
        located.add(row.prefix);
        entry(row.id).removed = removed.get(row.prefix);
        if (removedPages.has(row.prefix)) pageIds.add(row.id);
      }
      const e = affected.get(row.id);
      if (e) Object.assign(e, { stored: true, digest: row.digest, copies: row.copies });
    }
  }
  if (located.size !== removed.size) return null;
  for (const [id, e] of affected) {
    const prev = e.stored ? e : null;
    const old = prev ? Number(prev.copies ?? 1) : 0;
    const kept = old - e.removed;
    // The surviving occurrences came from identical runs, so their signatures
    // are the stored digest unless this ID previously had differing signatures.
    if (kept < 0 || (kept && e.sig !== null && e.sig !== prev.digest)) return null;
    const count = kept + e.at.length;
    const sig = e.sig ?? (kept ? prev.digest : null);
    if (count === old && sig === (prev?.digest ?? null)) continue;
    e.changed = true;
    if (count !== old && (old > 1 || count > 1)) duplicates.set(id, count);
    if (prev && sig !== prev.digest) staleIds.push(id);
    else if (!e.at.length) recount.push(id);
    for (const at of e.at) fresh.push(at);
  }
  fresh.sort((a, b) => a.seq - b.seq);
  for (const id of pageIds) if (!affected.get(id)?.changed) recount.push(id);
  if (!sameSurvivorOrder(runs, removedRest, addedRest)) {
    // A reordered pair of conflicting signatures can also change the fact
    // row itself. The full comparison writes those observations in order.
    if (store.get("SELECT 1 FROM file_index WHERE adapter=? AND CAST(blob AS INTEGER)<0 LIMIT 1", DUPLICATES)) return null;
    const merged = new Set(recount);
    includeMerged(store, merged);
    return { fresh, staleIds, recount: [...merged], duplicates, lone: null };
  }
  // A fact whose one stored copy is on a page projected again: any new copy is on such a page or outside pages, read too.
  // Kept only for a small change: it holds an id per fact of the pages projected again.
  const lone = pageIds.size <= MAX_LONE ? new Set([...pageIds].filter((id) => Number(affected.get(id)?.copies ?? 1) === 1)) : null;
  return { fresh, staleIds, recount, duplicates, lone };
}

const chunkOf = (k) => fnv(k.slice(k.indexOf(':') + 1)) % PAGE_CHUNKS; // a file's pages of every section share one
const packPages = (value) => brotliCompressSync(Buffer.from(JSON.stringify(value)), { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } });

function pageStatements(store) {
  return {
    putPage: store.db.prepare("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1',?,?,?)"),
    dropPage: store.db.prepare(`DELETE FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=?`),
    putAt: store.db.prepare('INSERT OR IGNORE INTO fact_pages(anchor, page) VALUES (?, ?)'),
  };
}

function writePage(path, k, facts, keyOf, { putPage, dropPage, putAt }) {
  if (!facts.length) { dropPage.run(...pageRow(k)); return; }
  const buf = Buffer.allocUnsafe(facts.length * PREFIX_BYTES);
  facts.forEach((f, i) => buf.write(keyOf(f).slice(2, 2 + PREFIX_BYTES * 2), i * PREFIX_BYTES, 'hex'));
  putPage.run(...pageRow(k), RUN_FORMAT, String(facts.length), buf);
  for (const a of new Set(facts.map(anchorOf))) if (homeOf(a) !== path) putAt.run(a, k);
}

/** Write the same incremental cache format as ordinary projection, one cold page at a time. */
export function writeColdRuns(store, { sections, epoch }, add, duplicates, payloads) {
  const cache = pageStatements(store);
  store.run('DELETE FROM file_index WHERE adapter=? OR adapter LIKE ?', PAGE, `${PAGE}:%`);
  store.run('DELETE FROM fact_pages');
  store.db.exec('CREATE TEMP TABLE map_projection_pages(chunk INTEGER,key TEXT,value TEXT,PRIMARY KEY(chunk,key)) WITHOUT ROWID');
  const stage = store.db.prepare('INSERT INTO temp.map_projection_pages VALUES (?,?,?)');
  const keyOf = (f) => factId(f) + factSignature(f);
  const hashes = [];
  const copies = new Map();
  const prefixes = Buffer.alloc(RUN_CAP * PREFIX_BYTES);
  let restHash;
  let runSize = 0;
  let prev;
  let restCount = 0;
  function closeRun() {
    if (!runSize) return;
    const h = restHash.update(']').digest('base64');
    hashes.push(h);
    const count = (copies.get(h) ?? 0) + 1;
    copies.set(h, count);
    cache.putPage.run(h, KEYS_STAMP, RUN_FORMAT, String(count), prefixes.subarray(0, runSize * PREFIX_BYTES));
    runSize = 0;
  }
  store.run('DELETE FROM file_index WHERE adapter IN (?,?)', KEYS_STAMP, DUPLICATES);
  let count = 0;
  let pages = 0;
  for (const s of sections) {
    if (s.pages) for (const path of [...s.pages.keys()].sort(cmp)) {
      const { facts: read, sig } = s.pages.get(path);
      const facts = read();
      const keys = new Map();
      for (const f of facts) {
        const key = keyOf(f);
        add(f, key);
        keys.set(f, key);
      }
      const k = `${s.id}:${path}`;
      writePage(path, k, facts, (f) => keys.get(f), cache);
      payloads.flush();
      payloads.writePage(k, path, facts, (f) => keys.get(f), s.pages.get(path).sources, { cold: true });
      const hash = createHash('sha256').update(JSON.stringify(facts)).digest('base64').slice(0, 12);
      stage.run(chunkOf(k), k, JSON.stringify([sig, facts.length, hash]));
      pages++;
      count += facts.length;
    }
    for (const f of s.rest) {
      const anchor = anchorOf(f);
      if (endsRun(runSize, anchor, prev)) closeRun();
      const key = keyOf(f);
      prefixes.write(key.slice(2, 2 + PREFIX_BYTES * 2), runSize * PREFIX_BYTES, 'hex');
      restHash = runSize ? restHash.update(',') : createHash('sha256').update('[');
      const json = JSON.stringify(f);
      restHash.update(json);
      runSize++;
      add(f, key, json);
      payloads.add(f, key);
      prev = anchor;
      restCount++;
    }
  }
  closeRun();
  payloads.flush();
  count += restCount;
  const order = orderDigest(hashes);
  const positions = new Map([...copies.keys()].sort().map((h, i) => [h, i]));
  const bytes = Buffer.allocUnsafe(hashes.length * 4);
  for (const [i, h] of hashes.entries()) bytes.writeUInt32LE(positions.get(h), i * 4);
  cache.putPage.run('', ORDER, RUN_FORMAT, order, bytes);
  for (const [id, n] of duplicates()) cache.putPage.run(id, DUPLICATES, RUN_FORMAT, String(n), '');
  function stamp(generation) {
    store.meta(KEYS_STAMP, stampOf(generation, copies.size, restCount, order));
    if (!pages) {
      store.run('DELETE FROM file_index WHERE adapter=?', PAGES);
      return;
    }
    const stamps = Object.fromEntries(sections.filter((s) => s.stamp).map((s) => [s.id, s.stamp.now]));
    store.run('DELETE FROM file_index WHERE adapter=? AND config_digest<>?', PAGES, PAGES_FORMAT);
    const put = (path, value) => cache.putPage.run(path, PAGES, PAGES_FORMAT, String(generation), packPages(value));
    put('', { g: String(generation), epoch, stamps, count: count - restCount });
    const read = store.db.prepare('SELECT key,value FROM temp.map_projection_pages WHERE chunk=?');
    for (let c = 0; c < PAGE_CHUNKS; c++) {
      const chunk = {};
      for (const { key, value } of read.iterate(c)) chunk[key] = JSON.parse(value);
      put(String(c), chunk);
    }
  }
  return { count, hashed: count, matched: 'store', pages: { dirty: pages, read: pages }, stamp };
}

/** Read only the metadata chunks reached by the changed pages when their base publication matches. */
function readPages(store, sections, generation, epoch, currentRuns) {
  try {
    const read = store.db.prepare(`SELECT facts FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=? AND config_digest=?`);
    const row = read.get('', PAGES, PAGES_FORMAT);
    if (!row) {
      // The one row an earlier release wrote: its pages are written again in chunks.
      const legacy = read.get('', PAGES, RUN_FORMAT);
      if (!legacy) return null;
      const snap = JSON.parse(brotliDecompressSync(legacy.facts));
      return { ...snap, pages: new Map(Object.entries(snap.pages)), chunks: null };
    }
    const head = JSON.parse(brotliDecompressSync(row.facts));
    const pageSections = sections.filter((s) => s.pages);
    const sparse = currentRuns && head.g === generation && head.epoch === epoch
      && Number.isSafeInteger(head.count) && Object.keys(head.stamps).length === pageSections.length
      && pageSections.every((s) => s.changed && s.stamp?.was && s.stamp.now && head.stamps[s.id] === s.stamp.was);
    const chunks = [];
    const pages = new Map();
    if (sparse) {
      for (const s of pageSections) for (const path of s.changed) {
        const k = `${s.id}:${path}`;
        const c = chunkOf(k);
        const chunk = chunks[c] ??= JSON.parse(brotliDecompressSync(read.get(String(c), PAGES, PAGES_FORMAT).facts));
        if (Object.hasOwn(chunk, k)) pages.set(k, chunk[k]);
      }
    } else {
      for (const chunk of store.iterate("SELECT path, facts FROM file_index WHERE adapter=? AND config_digest=? AND path<>''", PAGES, PAGES_FORMAT)) {
        const value = JSON.parse(brotliDecompressSync(chunk.facts));
        chunks[Number(chunk.path)] = value;
        for (const k in value) pages.set(k, value[k]);
      }
      if (Object.keys(chunks).length !== PAGE_CHUNKS) return null;
    }
    return { ...head, pages, chunks, sparse };
  } catch {
    return null; // matched fact by fact
  }
}

/**
 * What a projection writes, from `input`: an array of facts, or `{ epoch, sections }`. A section is
 * `{ id, pages, rest, stamp }`: `pages` maps a path to `{ facts(), sig, dirty }`, the facts one file
 * contributed (in path order), and `rest` the section's other facts. `changed` optionally lists all
 * paths added, removed or revised since `stamp.was`. Facts are merged in section
 * order, each section's pages before its rest. A page is projected again only when it is `dirty`,
 * its `sig` differs from the last projection's, the `epoch` changed, or its section's `stamp.was`
 * is not the `stamp.now` the last projection saw; any other page is read only when a node or edge
 * it holds evidence for is merged again (`each`).
 */
export function projectionChanges(store, input, generation, stamp) {
  const sections = Array.isArray(input) ? [{ id: '', pages: null, rest: input }] : input.sections;
  const epoch = Array.isArray(input) ? '' : input.epoch;
  let hashed = 0;
  const keys = new WeakMap();
  const keyOf = (f) => {
    let k = keys.get(f);
    if (!k) {
      keys.set(f, (k = factId(f) + factSignature(f)));
      hashed++;
    }
    return k;
  };
  const rest = [];
  const bounds = [];
  for (const s of sections) {
    const start = rest.length;
    for (const f of s.rest) rest.push(f);
    bounds.push([start, rest.length]);
  }
  const runs = factRuns(store, rest, keyOf);
  const currentRuns = generation !== null && stamp === stampOf(generation, runs.before.size, runs.priorOccurrences, runs.priorOrder);
  const snap = readPages(store, sections, generation, epoch, currentRuns);
  const hasPages = sections.some((s) => s.pages?.size);
  const stamped = currentRuns && (snap ? snap.g === generation : !hasPages);
  const sectionOf = new Map(sections.map((s) => [s.id, s]));
  const pageKey = (s, path) => `${s.id}:${path}`;
  const memo = new Map();
  let rebindReads = 0;
  const factsOf = (s, path) => {
    const k = pageKey(s, path);
    if (!memo.has(k)) memo.set(k, s.pages.get(path).facts());
    return memo.get(k);
  };
  // Pages to project again (a page that may have changed and whose content did), and pages the
  // last projection had that are gone.
  const dirty = [];
  const gone = [];
  const seen = snap?.pages ?? new Map();
  const hashes = new Map();
  const hashOf = (s, path) => {
    const k = pageKey(s, path);
    if (!hashes.has(k)) hashes.set(k, createHash('sha256').update(JSON.stringify(factsOf(s, path))).digest('base64').slice(0, 12));
    return hashes.get(k);
  };
  function* pages() {
    for (const s of sections) for (const [path, p] of s.pages ?? []) yield { s, path, p, k: pageKey(s, path) };
  }
  const revised = []; // pages whose snapshot entry needs updating
  let count = rest.length + (snap?.sparse ? snap.count : 0);
  let kept = 0; // pages the last projection also had
  for (const s of sections) {
    if (!s.pages || (!snap?.sparse && !s.pages.size)) continue;
    const stale = !stamped || snap?.epoch !== epoch || (s.stamp && snap.stamps?.[s.id] !== s.stamp.was);
    const candidates = snap?.sparse ? s.changed : s.pages.keys();
    for (const path of candidates) {
      const k = pageKey(s, path);
      const was = seen.get(k);
      if (snap?.sparse) {
        count -= was?.[1] ?? 0;
        if (!s.pages.has(path)) {
          if (was) gone.push(k);
          continue;
        }
      }
      if (was) kept++;
      const p = s.pages.get(path);
      let size = was?.[1] ?? 0;
      if (stale || p.dirty || was?.[0] !== p.sig) {
        const page = { s, path, p, k };
        const changed = !stamped || was?.[2] !== hashOf(s, path);
        if (changed) dirty.push(page);
        if (stamped && snap?.chunks && (changed || was?.[0] !== p.sig)) revised.push(page);
        size = memo.get(k)?.length ?? size;
      }
      count += size;
    }
  }
  if (!snap?.sparse && kept < seen.size) {
    for (const k of seen.keys()) {
      const end = k.indexOf(':');
      if (!sectionOf.get(k.slice(0, end))?.pages?.has(k.slice(end + 1))) gone.push(k);
    }
  }

  let changes = null;
  const readPage = store.db.prepare(`SELECT facts FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=? AND config_digest=?`);
  if (stamped) {
    const removedPages = new Map();
    let complete = true;
    for (const k of [...dirty.map((d) => d.k), ...gone]) {
      const bytes = readPage.get(...pageRow(k), RUN_FORMAT)?.facts;
      if (bytes) addPrefixes(removedPages, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), 1);
      else if (seen.get(k)?.[1]) complete = false;
    }
    if (complete) {
      const added = [];
      const pageIds = new Set();
      let seq = 0;
      const dirtyOf = Map.groupBy(dirty, (d) => d.s);
      const changedRest = new Set();
      for (const r of runs.runs) if (runs.copies.get(r.h) !== runs.before.get(r.h)?.count) for (let i = r.start; i < r.end; i++) changedRest.add(i);
      sections.forEach((s, si) => {
        for (const d of (dirtyOf.get(s) ?? []).sort((a, b) => cmp(a.path, b.path))) {
          for (const f of factsOf(s, d.path)) {
            const key = keyOf(f);
            pageIds.add(key.slice(0, ID_LEN));
            added.push({ f, key, seq: seq++ });
          }
        }
        for (let i = bounds[si][0]; i < bounds[si][1]; i++) if (changedRest.has(i)) added.push({ f: rest[i], key: runs.key(i), seq: seq++ });
      });
      changes = delta(store, runs, { removedPages, added, pageIds });
    }
  }
  const full = !changes;
  if (full) {
    const all = [];
    sections.forEach((s, si) => {
      if (s.pages) for (const path of [...s.pages.keys()].sort(cmp)) {
        for (const f of factsOf(s, path)) all.push({ f, key: keyOf(f) });
      }
      for (let i = bounds[si][0]; i < bounds[si][1]; i++) all.push({ f: rest[i], key: runs.key(i) });
    });
    changes = matchStore(store, all, generation !== null);
    count = all.length;
  }
  const { fresh, staleIds, recount, duplicates, lone } = changes;
  const at = store.db.prepare('SELECT page FROM fact_pages WHERE anchor=?');
  return {
    fresh, staleIds, recount, matched: full ? 'store' : 'runs', full, count,
    /** Whether fact `id` is one copy on a page `each` reads anyway (see delta). */
    lone: (id) => Boolean(lone?.has(id)),
    get hashed() { return hashed; },
    metadataChunks: snap?.chunks ? Object.keys(snap.chunks).length : 0,
    get pages() { return { dirty: dirty.length + gone.length, read: memo.size + rebindReads }; },
    /**
     * Calls `fn(fact, key)` for every fact that can bear on the nodes and edges anchored at
     * `anchors` (a node id, or an edge's source), in merge order: the pages that hold such a fact
     * (the anchor's own path, and those `fact_pages` lists), every dirty page and every fact
     * outside pages. `anchors` null: every fact.
     */
    each(anchors, fn, near = new Set()) {
      const want = new Map(sections.map((s) => [s, new Set()]));
      if (full || anchors === null) {
        for (const s of sections) if (s.pages) for (const path of s.pages.keys()) want.get(s).add(path);
      } else {
        for (const d of dirty) want.get(d.s).add(d.path);
        for (const a of anchors) {
          const home = homeOf(a);
          for (const s of sections) if (s.pages?.has(home)) want.get(s).add(home);
          // `near`: an anchor whose facts to merge are all on pages read anyway (a project's CONTAINS edge to one file, #145).
          for (const r of near.has(a) ? [] : at.all(a)) {
            const c = r.page.indexOf(':');
            const s = sectionOf.get(r.page.slice(0, c));
            const path = r.page.slice(c + 1);
            if (s?.pages?.has(path)) want.get(s).add(path);
          }
        }
      }
      sections.forEach((s, si) => {
        for (const path of [...want.get(s)].sort(cmp)) for (const f of factsOf(s, path)) fn(f, () => keyOf(f));
        for (let i = bounds[si][0]; i < bounds[si][1]; i++) fn(rest[i], () => runs.key(i));
      });
    },
    save(nextGeneration, payloads) {
      runs.rows(duplicates, full);
      const cache = pageStatements(store);
      const { putPage, dropPage } = cache;
      const dropAt = store.db.prepare('DELETE FROM fact_pages WHERE page=?');
      if (full) {
        store.run('DELETE FROM file_index WHERE adapter=? OR adapter LIKE ?', PAGE, `${PAGE}:%`);
        store.run('DELETE FROM fact_pages');
      } else {
        for (const k of gone) { dropPage.run(...pageRow(k)); dropAt.run(k); }
      }
      // Each page's entry; a chunk is written again only when an entry in it changed (all of them after a full match).
      const whole = full || !snap?.chunks;
      const chunks = new Map();
      const chunk = (k) => {
        const c = chunkOf(k);
        return chunks.get(c) ?? chunks.set(c, whole ? {} : snap.chunks[c]).get(c);
      };
      if (whole) for (let c = 0; c < PAGE_CHUNKS; c++) chunks.set(c, {});
      for (const { s, path, p, k } of whole ? pages() : revised) {
        const was = seen.get(k);
        const e = [p.sig, memo.get(k)?.length ?? was[1], hashes.has(k) || full || !was ? hashOf(s, path) : was[2]];
        if (whole || !was || was[0] !== e[0] || was[1] !== e[1] || was[2] !== e[2]) chunk(k)[k] = e;
      }
      if (!whole) for (const k of gone) delete chunk(k)[k];
      for (const { s, path, k } of full ? pages() : dirty) {
        const facts = factsOf(s, path);
        if (!full) dropAt.run(k);
        writePage(path, k, facts, keyOf, cache);
      }
      for (const k of gone) payloads.retire(k);
      payloads.locate(fresh);
      for (const { path, p, k } of full || payloads.rebindAll ? pages() : dirty) {
        const facts = memo.get(k);
        if (!facts) rebindReads++;
        payloads.writePage(k, path, facts ?? p.facts(), keyOf, p.sources);
      }
      payloads.save(fresh);
      if (fresh.length || staleIds.length || dirty.length || gone.length || payloads.rebindAll) payloads.prune();
      const stamps = Object.fromEntries(sections.filter((s) => s.stamp).map((s) => [s.id, s.stamp.now]));
      if (hasPages || snap) {
        // The one-row snapshot of an earlier release would describe pages this projection did not keep.
        store.run('DELETE FROM file_index WHERE adapter=? AND config_digest<>?', PAGES, PAGES_FORMAT);
        const put = (path, value) => putPage.run(path, PAGES, PAGES_FORMAT, String(nextGeneration), packPages(value));
        put('', { g: String(nextGeneration), epoch, stamps, count: count - rest.length });
        for (const [c, value] of chunks) put(String(c), value);
      }
      store.meta(KEYS_STAMP, stampOf(nextGeneration, runs.copies.size, rest.length, runs.order));
    },
  };
}
