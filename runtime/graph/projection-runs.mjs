import { createHash } from 'node:crypto';
import { factId } from './facts.mjs';

// Bump when how facts merge into nodes and edges changes: stored rows are only trusted while
// the fact signatures (which include this) match.
const PROJECTION_VERSION = 1;

/** What a fact row holds beyond what its id (key, source, extractor, attrs) already pins down. */
const sigOf = (f, p) => createHash('sha1').update(JSON.stringify([PROJECTION_VERSION, p.source_type, p.confidence, p.scope ?? [], p.contradicts ?? [], f.type, f.name ?? null, f.path ?? null])).digest('base64').slice(0, 16);
export const ID_LEN = 26; // `f-` and 24 hex digits (facts.mjs factId)

// Runs keep six bytes of each ID to locate previous observations in the facts
// primary key. A prefix with multiple matches requires a full comparison;
// current facts always get their complete content-derived IDs.
export const KEYS_STAMP = 'projection:keys';
const DUPLICATES = 'projection:copies';
const RUN_FORMAT = 'prefix48:' + PROJECTION_VERSION;
const PREFIX_BYTES = 6;
const prefixOf = (id) => id.slice(0, 2 + PREFIX_BYTES * 2);
const stampOf = (generation, groups, observations) => [RUN_FORMAT, generation, groups, observations].join(':');
const RUN_CAP = 256;
const fnv = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); // mixed: FNV's low bits barely differ between similar paths
  return (h ^ (h >>> 13)) >>> 0;
};

// One fact row holds just one digest. Negative counts mark repeated IDs with
// differing digests, which must be compared using all current observations.
function addCopies(first, duplicates, id, digest, copies) {
  const initial = first.get(id);
  const previous = initial === undefined ? 0 : duplicates.get(id) ?? 1;
  if (initial === undefined) first.set(id, digest);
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
    const distinct = store.get('SELECT count(*) AS n FROM fact_rows').n;
    if (occurrences < distinct) return;
    const first = occurrences > distinct ? new Map() : null;
    const duplicates = new Map();
    const set = store.db.prepare('UPDATE file_index SET facts=?, config_digest=? WHERE path=? AND adapter=?');
    for (const r of old) {
      const buf = Buffer.from(r.facts.buffer, r.facts.byteOffset, r.facts.length);
      const short = Buffer.allocUnsafe(buf.length / 24 * PREFIX_BYTES);
      for (let o = 0; o < buf.length; o += 24) {
        buf.copy(short, o / 24 * PREFIX_BYTES, o, o + PREFIX_BYTES);
        if (!first) continue;
        const id = 'f-' + buf.toString('hex', o, o + 12);
        const sig = buf.toString('base64', o + 12, o + 24);
        addCopies(first, duplicates, id, sig, Number(r.blob));
      }
      set.run(short, RUN_FORMAT, r.path, KEYS_STAMP);
    }
    store.run('DELETE FROM file_index WHERE adapter=?', DUPLICATES);
    const put = store.db.prepare("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1',?,?,'')");
    for (const [id, n] of duplicates) put.run(id, DUPLICATES, RUN_FORMAT, String(n));
    store.meta(KEYS_STAMP, stampOf(store.meta('generation'), old.length, occurrences));
  });
}

// Content-defined boundaries keep edits from shifting every following run. Read
// only the run lengths up front. Fetch prefixes only for a run whose count
// changes, including when the run disappears.
function factRuns(store, facts) {
  const before = new Map();
  let priorOccurrences = 0;
  for (const r of store.iterate("SELECT path, blob, length(facts) AS bytes FROM file_index WHERE adapter=? AND config_digest=? AND typeof(facts)='blob'", KEYS_STAMP, RUN_FORMAT)) {
    const count = Number(r.blob);
    before.set(r.path, { count, bytes: r.bytes });
    priorOccurrences += count * r.bytes / PREFIX_BYTES;
  }
  const read = store.db.prepare('SELECT facts FROM file_index WHERE path=? AND adapter=? AND config_digest=?');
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
  const keys = new Array(facts.length);
  const copies = new Map();
  let hashed = 0;
  function key(i) {
    if (!keys[i]) {
      keys[i] = factId(facts[i]) + sigOf(facts[i], facts[i].provenance);
      hashed++;
    }
    return keys[i];
  }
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
    const anchor = f.kind === 'node' ? f.id : f.from;
    if (i > start && (i - start >= RUN_CAP || (anchor !== prev && (fnv(anchor) & 15) === 0))) {
      close(start, i);
      start = i;
    }
    prev = anchor;
  }
  if (facts.length) close(start, facts.length);
  const put = store.db.prepare("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1',?,?,?)");
  const drop = store.db.prepare('DELETE FROM file_index WHERE path=? AND adapter=?');
  function rows(duplicates, full) {
    for (const [h, n] of copies) {
      const old = before.get(h);
      if (!old || n !== old.count || (buffers.has(h) && buffers.get(h).length !== old.bytes)) {
        put.run(h, KEYS_STAMP, RUN_FORMAT, String(n), prefixesOf(h));
      }
    }
    for (const h of before.keys()) if (!copies.has(h)) drop.run(h, KEYS_STAMP);
    store.run('DELETE FROM file_index WHERE adapter=? AND config_digest!=?', KEYS_STAMP, RUN_FORMAT);
    if (full) store.run('DELETE FROM file_index WHERE adapter=?', DUPLICATES);
    for (const [id, n] of duplicates) {
      if (Math.abs(n) > 1) put.run(id, DUPLICATES, RUN_FORMAT, String(n), '');
      else drop.run(id, DUPLICATES);
    }
  }
  return { key, runs, copies, before, priorOccurrences, prefixesOf, get hashed() { return hashed; }, rows };
}

// Reconcile against the fact table when prior run membership is unavailable
// or an ID or prefix is ambiguous.
function matchStore(store, runs, facts, recoverCounts) {
  const stored = new Map();
  for (const r of store.iterate('SELECT id, digest FROM facts')) stored.set(r.id, r.digest);
  const seen = new Map();
  const duplicates = new Map();
  const fresh = [];
  for (let i = 0; i < facts.length; i++) {
    const key = runs.key(i);
    const id = key.slice(0, ID_LEN);
    const sig = key.slice(ID_LEN);
    addCopies(seen, duplicates, id, sig, 1);
    if (stored.get(id) !== sig) fresh.push(i);
  }
  const staleIds = [];
  for (const [id, sig] of stored) {
    if (seen.get(id) !== sig || duplicates.get(id) < 0) staleIds.push(id);
  }
  // Conflicting observations share one fact row. Write them in fact order so
  // a previous digest matching the last observation cannot leave an earlier one in force.
  if ([...duplicates.values()].some((n) => n < 0)) {
    fresh.length = 0;
    for (let i = 0; i < facts.length; i++) {
      const key = runs.key(i);
      const id = key.slice(0, ID_LEN);
      if (duplicates.get(id) < 0 || stored.get(id) !== key.slice(ID_LEN)) fresh.push(i);
    }
  }
  // A store without a usable run stamp can still contain a node or edge
  // merged from a different number of identical observations.
  const recount = new Set(duplicates.keys());
  for (const r of store.iterate('SELECT path FROM file_index WHERE adapter=?', DUPLICATES)) recount.add(r.path);
  if (recoverCounts) {
    // Older stores can lack occurrence metadata. A previously repeated fact
    // can now occur just once with the same ID and digest. Recheck its merge.
    // The public list is capped at 50, so a full list cannot rule out repeats.
    for (const row of store.iterate(`SELECT fact_ids FROM nodes WHERE instr(fact_ids, ',') > 0
      UNION ALL SELECT fact_ids FROM edge_rows WHERE instr(fact_ids, ',') > 0`)) {
      const ids = JSON.parse(row.fact_ids);
      if (ids.length >= 50 || new Set(ids).size !== ids.length) recount.add(ids[0]);
    }
  }
  return { fresh, staleIds, recount: [...recount], duplicates };
}

function runDelta(store, runs) {
  const affected = new Map();
  const entry = (id) => {
    let e = affected.get(id);
    if (!e) affected.set(id, e = { removed: 0, at: [], sig: null });
    return e;
  };
  const removed = new Map();
  for (const [h, old] of runs.before) {
    if (runs.copies.get(h) === old.count) continue;
    const buf = runs.prefixesOf(h);
    for (let o = 0; o < buf.length; o += PREFIX_BYTES) {
      const prefix = 'f-' + buf.toString('hex', o, o + PREFIX_BYTES);
      removed.set(prefix, (removed.get(prefix) ?? 0) + old.count);
    }
  }
  for (const r of runs.runs) {
    if (runs.copies.get(r.h) === runs.before.get(r.h)?.count) continue;
    for (let i = r.start; i < r.end; i++) {
      const key = runs.key(i);
      const e = entry(key.slice(0, ID_LEN));
      const sig = key.slice(ID_LEN);
      if (e.sig !== null && e.sig !== sig) return null;
      e.sig = sig;
      e.at.push(i);
    }
  }

  const fresh = [];
  const staleIds = [];
  const recount = [];
  const duplicates = new Map();
  const prefixes = new Set(removed.keys());
  for (const id of affected.keys()) prefixes.add(prefixOf(id));
  const wanted = [...prefixes];
  const previous = new Map();
  const located = new Set();
  for (let i = 0; i < wanted.length; i += 512) {
    // Fact IDs use lowercase hexadecimal. Each range uses the primary-key index.
    const matches = store.all(`SELECT p.value AS prefix, f.id, f.digest, d.blob AS copies
      FROM json_each(?) p CROSS JOIN facts f
      LEFT JOIN file_index d ON d.path=f.id AND d.adapter=? AND d.config_digest=?
      WHERE f.id >= p.value AND f.id < p.value || 'g'`,
      JSON.stringify(wanted.slice(i, i + 512)), DUPLICATES, RUN_FORMAT);
    for (const row of matches) {
      if (removed.has(row.prefix)) {
        if (located.has(row.prefix)) return null;
        located.add(row.prefix);
        entry(row.id).removed = removed.get(row.prefix);
      }
      previous.set(row.id, row);
    }
  }
  if (located.size !== removed.size) return null;
  for (const [id, e] of affected) {
    const prev = previous.get(id);
    const old = prev ? Number(prev.copies ?? 1) : 0;
    const kept = old - e.removed;
    // The surviving occurrences came from identical runs, so their signatures
    // are the stored digest unless this ID previously had differing signatures.
    if (kept < 0 || (kept && e.sig !== null && e.sig !== prev.digest)) return null;
    const count = kept + e.at.length;
    const sig = e.sig ?? (kept ? prev.digest : null);
    if (count === old && sig === (prev?.digest ?? null)) continue;
    if (count !== old && (old > 1 || count > 1)) duplicates.set(id, count);
    if (prev && sig !== prev.digest) staleIds.push(id);
    else if (!e.at.length) recount.push(id);
    for (const at of e.at) fresh.push(at);
  }
  return { fresh: fresh.sort((a, b) => a - b), staleIds, recount, duplicates };
}

export function projectionChanges(store, facts, generation, stamp) {
  const runs = factRuns(store, facts);
  const stamped = generation !== null && stamp === stampOf(generation, runs.before.size, runs.priorOccurrences);
  const delta = stamped && runDelta(store, runs);
  const { fresh, staleIds, recount, duplicates } = delta || matchStore(store, runs, facts, generation !== null && !stamped);
  return {
    fresh, staleIds, recount, key: runs.key, get hashed() { return runs.hashed; }, matched: delta ? 'runs' : 'store',
    save(nextGeneration) {
      runs.rows(duplicates, !delta);
      store.meta(KEYS_STAMP, stampOf(nextGeneration, runs.copies.size, facts.length));
    },
  };
}
