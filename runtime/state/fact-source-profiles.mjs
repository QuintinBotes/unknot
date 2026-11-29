// Repeated provenance with empty scope and contradiction lists shares a dictionary
// entry. Bound the dictionary even for adapters emitting a different name per file.
import { canonicalJSON } from '../core/canonical.mjs';
import { factsView } from './fact-observations.mjs';
import { packFactRows } from './fact-row-packing.mjs';
import { NODE_ATTRS_SQL } from './node-fact-attributes.mjs';

const MAX_PROFILES = 256;
const MAX_SOURCE_BYTES = 512;
const CURSOR = 'facts:pack-source-profiles';

export function migrateFactSources(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fact_source_profiles'").get()) return;
  db.exec(`
    CREATE TABLE fact_source_profiles(id INTEGER PRIMARY KEY,
      source_type TEXT NOT NULL, extractor TEXT NOT NULL, confidence TEXT NOT NULL,
      UNIQUE(source_type,extractor,confidence));
    CREATE TRIGGER fact_sources_no_edit BEFORE UPDATE ON fact_source_profiles
      BEGIN SELECT RAISE(ABORT,'fact source profiles are immutable'); END;
    CREATE TRIGGER fact_sources_no_delete BEFORE DELETE ON fact_source_profiles
      BEGIN SELECT RAISE(ABORT,'fact source profiles are immutable'); END;
    CREATE TRIGGER fact_sources_no_replace BEFORE INSERT ON fact_source_profiles
      WHEN EXISTS(SELECT 1 FROM fact_source_profiles WHERE id=NEW.id
        OR (source_type=NEW.source_type AND extractor=NEW.extractor AND confidence=NEW.confidence))
      BEGIN SELECT RAISE(ABORT,'fact source profiles are immutable'); END;
    ALTER TABLE fact_rows ADD COLUMN source_profile INTEGER;
    DROP VIEW facts;
    ${factsView(NODE_ATTRS_SQL, true)}
    INSERT INTO meta(key,value) SELECT '${CURSOR}',CAST(max(rowid) AS TEXT)
      FROM fact_rows HAVING max(rowid) IS NOT NULL;
  `);
}

export function packFactSources(store) {
  packFactRows(store, CURSOR, (db) => {
    const match = 'p.source_type=f.source_type AND p.extractor=f.extractor AND p.confidence=f.confidence';
    const eligible = "f.rowid BETWEEN ? AND ? AND f.source_profile IS NULL AND f.scope='[]' AND f.contradicts='[]'";
    const gather = db.prepare(`INSERT INTO fact_source_profiles(source_type,extractor,confidence)
      SELECT f.source_type,f.extractor,f.confidence FROM fact_rows f WHERE ${eligible}
        AND length(CAST(f.source_type || f.extractor || f.confidence AS BLOB))<=${MAX_SOURCE_BYTES}
        AND NOT EXISTS (SELECT 1 FROM fact_source_profiles p WHERE ${match})
      GROUP BY f.source_type,f.extractor,f.confidence HAVING count(*)>1 ORDER BY count(*) DESC
      LIMIT (SELECT max(0,${MAX_PROFILES}-count(*)) FROM fact_source_profiles)`);
    const pack = db.prepare(`UPDATE fact_rows AS f SET source_profile=p.id,source_type='',extractor='',confidence='',scope=NULL,contradicts=NULL
      FROM fact_source_profiles AS p WHERE ${eligible} AND ${match}`);
    return (low, high) => {
      gather.run(low, high);
      pack.run(low, high);
    };
  });
}

// Created under the projection's write lock. Unknown names, explicit scopes and
// contradictions remain representable inline, including after the dictionary fills.
export function factSourceWriter(db) {
  const cache = new Map();
  const get = db.prepare('SELECT id FROM fact_source_profiles WHERE source_type=? AND extractor=? AND confidence=?');
  const put = db.prepare('INSERT INTO fact_source_profiles(source_type,extractor,confidence) VALUES(?,?,?)');
  let room = MAX_PROFILES - db.prepare('SELECT count(*) AS n FROM fact_source_profiles').get().n;
  const empty = (values) => values == null || (Array.isArray(values) && values.length === 0);
  function profile(p) {
    if (!empty(p.scope) || !empty(p.contradicts)) return null;
    const values = [p.source_type, p.extractor, p.confidence];
    if (!values.every((field) => typeof field === 'string') || values.some((field) => field.length > MAX_SOURCE_BYTES)) return null;
    const key = JSON.stringify(values);
    if (cache.has(key)) return cache.get(key);
    let id = get.get(...values)?.id;
    if (id == null && room > 0 && values.reduce((bytes, field) => bytes + Buffer.byteLength(field), 0) <= MAX_SOURCE_BYTES) {
      id = put.run(...values).lastInsertRowid;
      room--;
    }
    const packed = id == null ? null : [id, '', '', '', null, null];
    // Also cache misses when the persistent dictionary fills. A stream of unique
    // names must not turn a bounded on-disk dictionary into an unbounded JS map.
    if (cache.size >= 2 * MAX_PROFILES) cache.clear();
    cache.set(key, packed);
    return packed;
  }
  return (p) => profile(p) ?? [null, p.source_type, p.extractor, p.confidence, canonicalJSON(p.scope ?? []), canonicalJSON(p.contradicts ?? [])];
}
