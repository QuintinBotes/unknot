import { fileIndex } from './store-keys.mjs';
import { compactDictionaries, registerDictionaryKeys, storePathId, textBind, textKey } from './dictionary-keys.mjs';
import { bareFact, CONFIDENCE, EDGE_TYPES, factSignature, ID_LEN } from '../graph/facts.mjs';
import { brotliCompressSync, brotliDecompressSync, constants, inflateRawSync } from 'node:zlib';
import { canonicalJSON } from '../core/canonical.mjs';
import { factIdKey, detachFactRows, legacyFactBatch } from './compact-graph.mjs';
import { extractionJSON } from './extraction-cache.mjs';
import { decodedCache, packExtractionMember, PAGE_BYTES, pageReader } from './extraction-pages.mjs';
import { observationId } from './fact-observations.mjs';
import { unpackFact } from '../graph/packed-link-facts.mjs';

export const FACT_REBIND = 'projection:rebind-pages';
export const pagedGraphName = `NOT EXISTS (SELECT 1 FROM edge_rows WHERE src_key=edge_names.n)
  AND NOT EXISTS (SELECT 1 FROM edge_rows WHERE dst_key=edge_names.n)
  AND NOT EXISTS (SELECT 1 FROM node_rows WHERE name_key=edge_names.n)
  AND NOT EXISTS (SELECT 1 FROM fact_lookup WHERE subject_key=edge_names.n)
  AND NOT EXISTS (SELECT 1 FROM fact_lookup WHERE object_key=edge_names.n)`;

const fields = ['kind', 'predicate', 'attrs', 'source_ref', 'extractor', 'confidence', 'scope', 'contradicts'];
// The integer codes are part of schema 23.
const sourceTypes = ['ast', 'lsp', 'trace', 'config', 'catalog', 'human', 'inference', 'vcs'];
export const CATALOG_SOURCE = sourceTypes.indexOf('catalog');
const sourceKey = (type) => sourceTypes.includes(type) ? BigInt(sourceTypes.indexOf(type)) : type;
const sourceSQL = `CASE f.source_type ${sourceTypes.map((type, i) => `WHEN ${i} THEN '${type}'`).join(' ')} ELSE f.source_type END`;
const digestKey = (digest) => typeof digest === 'string' && /^[A-Za-z0-9+/]{16}$/.test(digest)
  ? Buffer.from(digest, 'base64') : digest;
// Ordinary edge signatures repeat across endpoints. Intern these finite
// signatures while keeping custom and node signatures inline.
let ordinaryEdgeDigests;
function digestWriter(db) {
  ordinaryEdgeDigests ??= new Set([...EDGE_TYPES].flatMap((type) =>
    sourceTypes.flatMap((source_type) => [...CONFIDENCE].map((confidence) =>
      factSignature({ type, provenance: { source_type, confidence } })))));
  const put = db.prepare('INSERT INTO fact_digest_keys(digest) VALUES(?)');
  const get = db.prepare('SELECT id FROM fact_digest_keys WHERE digest=?');
  const cached = new Map();
  return (digest) => {
    const key = digestKey(digest);
    if (!ordinaryEdgeDigests.has(digest)) return key;
    if (!cached.has(digest)) {
      const row = get.get(key);
      cached.set(digest, BigInt(row?.id ?? put.run(key).lastInsertRowid));
    }
    return cached.get(digest);
  };
}
export const factDigestSQL = (key) => `unknot_fact_digest(CASE typeof(${key})
  WHEN 'integer' THEN (SELECT digest FROM fact_digest_keys WHERE id=${key}) ELSE ${key} END)`;

const factValue = (f, field) => {
  const p = f.provenance;
  switch (field) {
    case 0: return f.kind;
    case 1: return f.kind === 'edge' ? f.type : null;
    case 2: return canonicalJSON(f.attrs ?? {});
    case 3: return p.source_ref ?? null;
    case 4: return p.extractor ?? null;
    case 5: return p.confidence ?? null;
    case 6: return canonicalJSON(p.scope ?? []);
    case 7: return canonicalJSON(p.contradicts ?? []);
  }
};
const factValues = (f) => fields.map((_, field) => factValue(f, field));
const idSQL = (key) => `CASE typeof(${key}) WHEN 'blob' THEN 'f-'||lower(hex(${key})) ELSE ${key} END`;
const valueSQL = (field) => `unknot_page_fact(f.block, f.slot, ${fields.indexOf(field)}) AS ${field}`;
const compression = { params: { [constants.BROTLI_PARAM_QUALITY]: 3 } };
const pack = (value) => brotliCompressSync(JSON.stringify(value), compression);

const unusedPage = `NOT EXISTS (SELECT 1 FROM file_rows WHERE extraction_page=extraction_pages.id)
  AND NOT EXISTS (SELECT 1 FROM fact_block_sources WHERE page=extraction_pages.id)`;
const discardPage = (page) => `DELETE FROM extraction_pages WHERE id=${page} AND ${unusedPage};`;

function lookupSchema(db) {
  // Count changes only write small records, even for large compressed blocks.
  db.exec(`
    CREATE TABLE fact_digest_keys(id INTEGER PRIMARY KEY, digest BLOB NOT NULL UNIQUE);
    CREATE TABLE fact_blocks(id INTEGER PRIMARY KEY AUTOINCREMENT, body BLOB NOT NULL);
    CREATE TABLE fact_block_refs(id INTEGER PRIMARY KEY REFERENCES fact_blocks(id) ON DELETE CASCADE,
      origin TEXT, uses INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX fact_blocks_origin ON fact_block_refs(${textKey('origin')}) WHERE origin IS NOT NULL;
    ALTER TABLE fact_observations ADD COLUMN uses INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE fact_block_sources(block INTEGER REFERENCES fact_blocks(id) ON DELETE CASCADE,
      page INTEGER REFERENCES extraction_pages(id), PRIMARY KEY(block,page)) WITHOUT ROWID;
    CREATE INDEX fact_block_sources_page ON fact_block_sources(page);
    CREATE TABLE fact_lookup(
      id_key BLOB PRIMARY KEY,
      id TEXT GENERATED ALWAYS AS (${idSQL('id_key')}) VIRTUAL,
      generation INTEGER NOT NULL, observation_id INTEGER NOT NULL,
      subject_key INTEGER NOT NULL REFERENCES edge_names(n), object_key INTEGER REFERENCES edge_names(n),
      expires_at TEXT, block INTEGER NOT NULL, slot INTEGER NOT NULL,
      source_type BLOB, path TEXT, digest BLOB
    ) WITHOUT ROWID;
    CREATE INDEX fact_lookup_catalog ON fact_lookup(source_type) WHERE source_type=${CATALOG_SOURCE};
    CREATE INDEX fact_lookup_subject ON fact_lookup(subject_key);
    CREATE INDEX fact_lookup_object ON fact_lookup(object_key) WHERE object_key IS NOT NULL;
    CREATE INDEX fact_lookup_expiry ON fact_lookup(expires_at) WHERE expires_at IS NOT NULL;
    -- The reference counts keep both reverse lookups O(1). A foreign key
    -- here would scan the entire lookup for every unused block we delete.
    CREATE TRIGGER fact_blocks_in_use BEFORE DELETE ON fact_blocks WHEN (SELECT uses FROM fact_block_refs WHERE id=OLD.id)<>0
      BEGIN SELECT RAISE(ABORT,'fact block is in use'); END;
    CREATE TRIGGER fact_observations_in_use BEFORE DELETE ON fact_observations WHEN OLD.uses<>0
      BEGIN SELECT RAISE(ABORT,'fact observation is in use'); END;
    CREATE TRIGGER fact_lookup_insert AFTER INSERT ON fact_lookup BEGIN
      UPDATE fact_block_refs SET uses=uses+1 WHERE id=NEW.block;
      SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'missing fact block') END;
      UPDATE fact_observations SET uses=uses+1 WHERE id=NEW.observation_id;
      SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'missing fact observation') END;
    END;
    CREATE TRIGGER fact_lookup_update AFTER UPDATE OF block, observation_id ON fact_lookup BEGIN
      UPDATE fact_block_refs SET uses=uses-1 WHERE id=OLD.block AND OLD.block<>NEW.block;
      UPDATE fact_block_refs SET uses=uses+1 WHERE id=NEW.block AND OLD.block<>NEW.block;
      SELECT CASE WHEN OLD.block<>NEW.block AND changes()=0 THEN RAISE(ABORT,'missing fact block') END;
      UPDATE fact_observations SET uses=uses-1 WHERE id=OLD.observation_id AND OLD.observation_id<>NEW.observation_id;
      UPDATE fact_observations SET uses=uses+1 WHERE id=NEW.observation_id AND OLD.observation_id<>NEW.observation_id;
      SELECT CASE WHEN OLD.observation_id<>NEW.observation_id AND changes()=0 THEN RAISE(ABORT,'missing fact observation') END;
    END;
    CREATE TRIGGER fact_lookup_delete AFTER DELETE ON fact_lookup BEGIN
      UPDATE fact_block_refs SET uses=uses-1 WHERE id=OLD.block;
      UPDATE fact_observations SET uses=uses-1 WHERE id=OLD.observation_id;
    END;
    DROP TRIGGER extraction_page_deleted;
    DROP TRIGGER extraction_page_changed;
    CREATE TRIGGER extraction_page_deleted AFTER DELETE ON file_rows WHEN OLD.extraction_page IS NOT NULL BEGIN
      ${discardPage('OLD.extraction_page')}
    END;
    CREATE TRIGGER extraction_page_changed AFTER UPDATE OF extraction_page ON file_rows
      WHEN OLD.extraction_page IS NOT NULL AND NEW.extraction_page IS NOT OLD.extraction_page BEGIN
      ${discardPage('OLD.extraction_page')}
    END;
    CREATE TRIGGER fact_source_deleted AFTER DELETE ON fact_block_sources BEGIN
      ${discardPage('OLD.page')}
    END;
  `);
}

function factViews(db) {
  // A fact keeps its extractor as `name@`; the view shows the version that name was last mapped with (#622),
  // also for a fact a page still reads from an older version's source page, or stored before store 24.
  db.exec(`
    CREATE TABLE IF NOT EXISTS extractor_versions(name TEXT PRIMARY KEY, version TEXT NOT NULL) WITHOUT ROWID;
    CREATE VIEW facts_by_key AS
      SELECT f.id_key, f.subject_key, f.object_key, f.id, f.generation, ${valueSQL('kind')}, s.name AS subject, ${valueSQL('predicate')},
        o.name AS object, ${valueSQL('attrs')}, ${sourceSQL} AS source_type, ${valueSQL('source_ref')},
        (SELECT coalesce((SELECT v.name || v.version FROM extractor_versions v WHERE substr(x.e, 1, length(v.name))=v.name), x.e)
          FROM (SELECT unknot_page_fact(f.block, f.slot, ${fields.indexOf('extractor')}) AS e) x) AS extractor,
        (SELECT observed_at FROM fact_observations WHERE id=f.observation_id) AS observed_at,
        (SELECT commit_sha FROM fact_observations WHERE id=f.observation_id) AS commit_sha,
        ${valueSQL('confidence')}, ${valueSQL('scope')}, ${valueSQL('contradicts')},
        f.path, f.expires_at, ${factDigestSQL('f.digest')} AS digest
      FROM fact_lookup f JOIN edge_names s ON s.n=f.subject_key LEFT JOIN edge_names o ON o.n=f.object_key;
    CREATE VIEW facts AS SELECT id,generation,kind,subject,predicate,object,attrs,source_type,source_ref,extractor,
      observed_at,commit_sha,confidence,scope,contradicts,path,expires_at,digest FROM facts_by_key;
  `);
}

const readers = new WeakMap();

// The connection can hold a snapshot while other maps publish. Immutable page and
// block IDs let its decoder reuse recent data without crossing those snapshots.
export function registerFactPages(db) {
  if (readers.has(db)) return;
  const blocks = decodedCache(16 * 1024 ** 2);
  const sources = decodedCache(40 * 1024 ** 2);
  let readPage;
  let readBlock;
  const decodeSource = ([page, slot, path, extractor, layout]) => {
    const key = extractor ? JSON.stringify([page, slot, path, extractor, layout]) : `${page}:${slot}`;
    const cached = sources.get(key);
    if (cached) return cached;
    readPage ??= pageReader(db, undefined, { sparse: false });
    const { json } = readPage(page, slot);
    const data = JSON.parse(json);
    let facts;
    if (!extractor) facts = data;
    else if (layout === 'facts' || layout === 'f') facts = data[layout].map((e) => unpackFact(e, path, extractor));
    // JavaScript and Python keep named groups in the order of the packed linker output.
    else facts = Object.entries(data).flatMap(([group, entries]) => group === 'deps' ? []
      : entries.map((e) => unpackFact(group === 'renders' ? e[1] : e, path, extractor)));
    // Include the objects and the strings restored from the packed representation.
    const bytes = 128 + key.length * 2 + 6 * json.length + facts.length * (256 + 8 * ((path?.length ?? 0) + (extractor?.length ?? 0)));
    return sources.set(key, facts, bytes);
  };
  const reader = { decodeSource, clear() { blocks.clear(); sources.clear(); readPage?.clear(); } };
  readers.set(db, reader);
  db.function('unknot_fact_key', { deterministic: true }, factIdKey);
  db.function('unknot_fact_digest', { deterministic: true }, (digest) =>
    digest instanceof Uint8Array ? Buffer.from(digest.buffer, digest.byteOffset, digest.byteLength).toString('base64') : digest);
  db.function('unknot_page_fact', (block, slot, field) => {
    let value = blocks.get(block);
    if (!value) {
      readBlock ??= db.prepare('SELECT body FROM fact_blocks WHERE id=?');
      const bytes = brotliDecompressSync(readBlock.get(block).body);
      const decoded = JSON.parse(bytes);
      const [refs, entries] = decoded;
      value = blocks.set(block, decoded, 128 + 4 * bytes.length + 96 * (refs.length + entries.length));
    }
    const [refs, entries] = value;
    const entry = entries[slot];
    if (entry.length === fields.length) return entry[field] ?? null;
    const [source, ordinal, patch] = entry;
    const f = decodeSource(refs[source])[ordinal];
    const change = patch?.find(([key]) => key === field);
    if (!change) return factValue(f, field);
    const [, v] = change;
    if (field !== 2 || !Array.isArray(v)) return v;
    const attrs = { ...f.attrs, ...v[1] };
    for (const key of v[0]) delete attrs[key];
    return canonicalJSON(attrs);
  });
}

/** Store 24: the facts views read each extractor's version from `extractor_versions` (#622). */
export function migrateExtractorVersions(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fact_lookup'").get()) return;
  db.exec('DROP VIEW IF EXISTS facts; DROP VIEW IF EXISTS facts_by_key');
  factViews(db);
}

/** Notes the version each bare extractor name was mapped with. */
export function saveExtractorVersions(store, versions) {
  if (!versions.size) return;
  const put = store.db.prepare(`INSERT INTO extractor_versions(name,version) VALUES(?,?)
    ON CONFLICT(name) DO UPDATE SET version=excluded.version WHERE version IS NOT excluded.version`);
  store.tx(() => { for (const [name, version] of versions) put.run(name, version); });
}

export function forgetFactPages(db) { readers.get(db)?.clear(); }

export function migrateFactPages(db) {
  registerFactPages(db);
  registerDictionaryKeys(db);
  lookupSchema(db);
  const legacy = legacyFactBatch(db);
  const saveDigest = digestWriter(db);
  const boundary = db.prepare('SELECT max(rowid) AS last FROM (SELECT rowid FROM fact_rows WHERE rowid>? ORDER BY rowid LIMIT 256)');
  const block = db.prepare('INSERT INTO fact_blocks(body) VALUES(?)');
  const refs = db.prepare('INSERT INTO fact_block_refs(id) VALUES(?)');
  const put = db.prepare('INSERT INTO fact_lookup(id_key,generation,observation_id,subject_key,object_key,expires_at,block,slot,source_type,path,digest) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  // Look up before inserting: stores from the schema-20 compaction forbid inserting an existing name (#429).
  const findName = db.prepare('SELECT n FROM edge_names WHERE name=?');
  const addName = db.prepare('INSERT INTO edge_names(name) VALUES(?) RETURNING n');
  const name = { get: (value) => findName.get(value) ?? addName.get(value) };
  let first = Number.MIN_SAFE_INTEGER;
  for (let last; (last = boundary.get(first).last) !== null; first = last) {
    // A row-count bound alone still permits a large batch of attribute strings.
    let rows = [], entries = [], bytes = 0;
    const flush = () => {
      if (!rows.length) return;
      const id = block.run(brotliCompressSync(`[[],[${entries.join(',')}]]`, compression)).lastInsertRowid;
      refs.run(id);
      for (const [slot, r] of rows.entries()) {
        put.run(r.id_key, r.generation, r.observation_id, r.subject_key,
          r.object_key ?? (r.object == null ? null : name.get(r.object).n), r.expires_at, id, slot,
          sourceKey(r.source_type), r.path, saveDigest(r.digest));
      }
      rows = [];
      entries = [];
      bytes = 0;
    };
    for (const r of legacy.iterate(first, last)) {
      const row = JSON.stringify(fields.map((f) => r[f]));
      const size = Buffer.byteLength(row) + 1;
      if (bytes + size > PAGE_BYTES) flush();
      entries.push(row);
      const { id_key, generation, observation_id, subject_key, object_key, object, expires_at, source_type, path, digest } = r;
      rows.push({ id_key, generation, observation_id, subject_key, object_key, object, expires_at, source_type, path, digest });
      bytes += size;
    }
    flush();
  }
  detachFactRows(db, pagedGraphName);
  factViews(db);
  compactDictionaries(db);
  db.exec(`DROP VIEW file_index; ${fileIndex(true, true, { compact: true })} ${fileIndex(true, true, { compact: true, byPath: true })}`);
  db.exec(`
    DELETE FROM meta WHERE key='map:last';
    INSERT INTO meta(key,value) SELECT '${FACT_REBIND}', max(id) FROM fact_blocks HAVING count(*)>0;
  `);
}

function sourceReader(db, decodeSource) {
  const read = db.prepare(`SELECT facts, extraction_page, adapter_version FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=?`);
  const promote = db.prepare(`UPDATE file_index_by_path SET facts=?, extraction_page=?, adapter_version=? WHERE path_id=${storePathId} AND adapter=?`);
  const insert = db.prepare('INSERT INTO extraction_pages(payload) VALUES(?)');
  return (path, { adapter, extractor, layout }) => {
    const row = read.get(path, adapter);
    if (!row) return null;
    let { extraction_page: page, facts: slot, adapter_version: version } = row;
    if (page == null) {
      if (extractor && version !== '3') return null;
      let json;
      try {
        json = extractor ? JSON.stringify(JSON.parse(inflateRawSync(slot))[0][1]) : extractionJSON(slot);
      } catch { return null; }
      page = insert.run(packExtractionMember(json)).lastInsertRowid;
      slot = '0';
      version = extractor ? '6' : version;
      promote.run(slot, page, version, path, adapter);
    }
    if (extractor && version !== '6') return null;
    const ref = extractor ? [page, Number(slot), path, extractor, layout ?? null] : [page, Number(slot)];
    const facts = decodeSource(ref);
    return { ref, facts };
  };
}

const factAnchor = (f) => f.kind === 'node' ? f.id : f.from;
const candidateKey = (f) => JSON.stringify([f.kind, f.type, f.provenance.extractor, f.provenance.source_ref]);

/** Write immutable references and the few projected values that differ from their source. */
export function factPageWriter(store, { generation, observedAt, commit, stagedRebind = false }) {
  const { db } = store;
  const saveDigest = digestWriter(db);
  const readSource = sourceReader(db, readers.get(db).decodeSource);
  const addBlock = db.prepare('INSERT INTO fact_blocks(body) VALUES(?)');
  const addRefs = db.prepare('INSERT INTO fact_block_refs(id,origin) VALUES(?,?)');
  const pin = db.prepare('INSERT OR IGNORE INTO fact_block_sources VALUES(?,?)');
  const previous = db.prepare(`SELECT id FROM fact_block_refs WHERE origin IS NOT NULL AND ${textBind('origin')}`);
  const retire = db.prepare('UPDATE fact_block_refs SET origin=NULL WHERE id=?');
  const replace = db.prepare('UPDATE fact_lookup SET block=?,slot=? WHERE id_key=? AND block=? AND digest=?');
  const rebind = db.prepare('UPDATE fact_lookup SET block=?,slot=? WHERE id_key=? AND digest=? AND block<=? AND path IS NULL');
  if (stagedRebind) db.exec(`CREATE TEMP TABLE map_rebind_facts(
    id_key BLOB PRIMARY KEY, generation INTEGER, observation_id INTEGER, subject_key INTEGER,
    object_key INTEGER, expires_at TEXT, block INTEGER, slot INTEGER, source_type BLOB, digest BLOB,
    path TEXT) WITHOUT ROWID`);
  const columns = 'id_key,generation,observation_id,subject_key,object_key,expires_at,block,slot,source_type,digest';
  const onConflict = `ON CONFLICT(id_key) DO UPDATE SET generation=excluded.generation,
      observation_id=excluded.observation_id,subject_key=excluded.subject_key,object_key=excluded.object_key,
      expires_at=excluded.expires_at,block=excluded.block,slot=excluded.slot,path=NULL,
      source_type=excluded.source_type,digest=excluded.digest`;
  const upsert = db.prepare(`INSERT INTO ${stagedRebind ? 'temp.map_rebind_facts' : 'fact_lookup'}
    (${columns}) VALUES(?,?,?,?,?,?,?,?,?,?) ${onConflict}`);
  const nameKey = db.prepare(`SELECT n FROM edge_names WHERE ${textBind('name')}`);
  const insertName = db.prepare('INSERT INTO edge_names(name) VALUES(?)');
  const names = new Map();
  const name = (id) => {
    if (!names.has(id)) {
      if (names.size >= 8192) names.delete(names.keys().next().value);
      names.set(id, nameKey.get(id)?.n ?? insertName.run(id).lastInsertRowid);
    }
    return names.get(id);
  };
  const legacyEnd = Number(store.meta(FACT_REBIND));
  const rebindAll = legacyEnd > 0;
  let observation;
  const put = (f, key, block, slot) => {
    observation ??= observationId(db, observedAt, commit ?? null);
    upsert.run(factIdKey(key.slice(0, ID_LEN)), generation, observation, name(factAnchor(f)),
      f.kind === 'edge' ? name(f.to) : null, f.attrs?.expires_at ?? null, block, slot, sourceKey(f.provenance.source_type), saveDigest(key.slice(ID_LEN)));
  };
  const close = (origin, refs, entries) => {
    const id = addBlock.run(pack([refs, entries])).lastInsertRowid;
    addRefs.run(id, origin);
    for (const [page] of refs) pin.run(id, page);
    return id;
  };
  const pending = new Map();
  const wanted = new Set();
  function writePage(origin, path, facts, keyOf, sources, { cold = false, keep = false } = {}) {
    const old = previous.get(origin)?.id;
    if (keep && old !== undefined && facts.length) {
      // The page's facts are the ones its block holds, in its order (writeColdRuns `dirty`).
      for (const [slot, f] of facts.entries()) put(f, keyOf(f), old, slot);
      return;
    }
    if (old !== undefined) retire.run(old);
    if (!facts.length) return;
    const refs = [], candidates = [], entries = [];
    let exact, near;
    for (const source of sources?.() ?? []) {
      const data = readSource(path, source);
      if (!data) continue;
      refs.push(data.ref);
      // The page holds bare facts: compare them with the sources' facts as the store keeps them.
      candidates.push(data.facts.map(bareFact));
    }
    function indexSources() {
      exact = new Map();
      near = new Map();
      for (const [source, batch] of candidates.entries()) for (const [ordinal, f] of batch.entries()) {
        const position = [source, ordinal];
        exact.set(JSON.stringify(f), position);
        const key = candidateKey(f);
        const matches = near.get(key);
        if (matches) matches.push([position, f]);
        else near.set(key, [[position, f]]);
      }
    }
    const keys = facts.map(keyOf);
    const sourceSlots = new Map();
    const used = [];
    let source = 0, index = 0;
    for (const f of facts) {
      while (source < candidates.length && index >= candidates[source].length) { source++; index = 0; }
      const json = JSON.stringify(f);
      let position;
      if (candidates[source]?.[index] && JSON.stringify(candidates[source][index]) === json) position = [source, index];
      else if (candidates.length) {
        if (!exact) indexSources();
        position = exact.get(json);
      }
      index++;
      let ref = position;
      let patch;
      if (!ref) {
        const candidate = near?.get(candidateKey(f));
        const match = candidate?.find(([, v]) => factAnchor(v) === factAnchor(f) && v.to === f.to)
          ?? (candidate?.length === 1 ? candidate[0] : null);
        const values = factValues(f);
        if (match) {
          const prior = factValues(match[1]);
          patch = values.flatMap((v, i) => v === prior[i] ? [] : [[i, v]]);
          // A transformed attribute object is usually a subset of the input.
          // Keep the changed keys and removals, so retained values stay on the extraction page.
          const before = match[1].attrs ?? {};
          const after = f.attrs ?? {};
          if (patch.some(([i]) => i === 2) && [before, after].every((attrs) => typeof attrs === 'object' && !Array.isArray(attrs))) {
            const removed = Object.keys(before).filter((k) => !Object.hasOwn(after, k));
            const changed = Object.fromEntries(Object.entries(after).filter(([k, v]) => canonicalJSON(v) !== canonicalJSON(before[k])));
            const edit = [removed, changed];
            if (JSON.stringify(edit).length < values[2].length) patch = patch.map(([i, v]) => [i, i === 2 ? edit : v]);
          }
          ref = match[0];
        } else {
          entries.push(values);
          continue;
        }
      }
      const [sourceIndex, ordinal] = ref;
      if (!sourceSlots.has(sourceIndex)) {
        sourceSlots.set(sourceIndex, used.length);
        used.push(refs[sourceIndex]);
      }
      entries.push(patch?.length ? [sourceSlots.get(sourceIndex), ordinal, patch] : [sourceSlots.get(sourceIndex), ordinal]);
    }
    const block = close(origin, used, entries);
    for (const [slot, f] of facts.entries()) {
      const key = keys[slot];
      if (cold) put(f, key, block, slot);
      else {
        const id = factIdKey(key.slice(0, ID_LEN));
        const digest = saveDigest(key.slice(ID_LEN));
        if (rebindAll) rebind.run(block, slot, id, digest, legacyEnd);
        else if (old !== undefined) replace.run(block, slot, id, old, digest);
        if (wanted.has(f)) pending.set(f, [block, slot]);
      }
    }
  }
  let rest = [], bytes = 0;
  function flush() {
    if (!rest.length) return;
    const block = close(null, [], rest.map(({ values }) => values));
    for (const [slot, { f, key }] of rest.entries()) put(f, key, block, slot);
    rest = [];
    bytes = 0;
  }
  const add = (f, key) => {
    const values = factValues(f);
    const size = Buffer.byteLength(JSON.stringify(values));
    if (bytes + size > PAGE_BYTES) flush();
    rest.push({ f, key, values });
    bytes += size;
  };
  return {
    rebindAll, writePage, add, flush,
    publishRebind() {
      const removed = store.run(`DELETE FROM fact_lookup WHERE NOT EXISTS
        (SELECT 1 FROM temp.map_rebind_facts AS next WHERE next.id_key=fact_lookup.id_key)`).changes;
      // Only the last observation of an ID belongs in the lookup. Compare the
      // final digest before relocating its payload or recording a new observation.
      store.run(`UPDATE fact_lookup AS old SET block=next.block,slot=next.slot
        FROM temp.map_rebind_facts AS next WHERE old.id_key=next.id_key
          AND old.digest IS next.digest AND old.block IS NOT next.block AND old.path IS NULL`);
      const changed = store.run(`INSERT INTO fact_lookup (${columns})
        SELECT ${columns.split(',').map((column) => `next.${column}`).join(',')}
        FROM temp.map_rebind_facts next LEFT JOIN fact_lookup old ON old.id_key=next.id_key
        WHERE old.id_key IS NULL OR old.digest IS NOT next.digest
        ${onConflict}`).changes;
      return Boolean(removed || changed);
    },
    locate(fresh) { for (const { f } of fresh) wanted.add(f); },
    retire(origin) { const result = previous.get(origin); if (result) retire.run(result.id); },
    save(fresh) {
      for (const { f, key } of fresh) {
        const location = pending.get(f);
        if (location) { flush(); put(f, key, ...location); }
        else add(f, key);
      }
      flush();
    },
    prune() {
      store.run('DELETE FROM fact_blocks WHERE id IN (SELECT id FROM fact_block_refs WHERE uses=0)');
      store.run('DELETE FROM fact_observations WHERE uses=0');
      if (!rebindAll) return;
      if (store.get('SELECT 1 FROM fact_blocks WHERE id<=? LIMIT 1', legacyEnd)) {
        db.exec(`CREATE TEMP TABLE map_legacy_fact_slots(
          block INTEGER, slot INTEGER, id_key BLOB NOT NULL, PRIMARY KEY(block,slot)) WITHOUT ROWID`);
        store.run('INSERT INTO temp.map_legacy_fact_slots SELECT block,slot,id_key FROM fact_lookup WHERE block<=?', legacyEnd);
        const live = db.prepare('SELECT id_key,slot FROM temp.map_legacy_fact_slots WHERE block=? ORDER BY slot');
        const update = db.prepare('UPDATE fact_lookup SET block=?,slot=? WHERE id_key=?');
        for (const { id, body, uses } of store.iterate('SELECT b.id,b.body,r.uses FROM fact_blocks b JOIN fact_block_refs r ON r.id=b.id WHERE b.id<=? ORDER BY b.id', legacyEnd)) {
          const [, entries] = JSON.parse(brotliDecompressSync(body));
          if (uses === entries.length) continue;
          const locations = live.all(id);
          const fresh = close(null, [], locations.map(({ slot }) => entries[slot]));
          for (const [slot, { id_key }] of locations.entries()) update.run(fresh, slot, id_key);
        }
        db.exec('DROP TABLE temp.map_legacy_fact_slots; DELETE FROM fact_blocks WHERE id IN (SELECT id FROM fact_block_refs WHERE uses=0)');
      }
      store.meta('store:pending-vacuum', '1');
      store.run('DELETE FROM meta WHERE key=?', FACT_REBIND);
    },
  };
}
