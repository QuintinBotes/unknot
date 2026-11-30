// The public facts relation keeps its provenance columns. Rows written before schema 7
// carry the time and commit inline until the next projection converts them.
import { packFactRows } from './fact-row-packing.mjs';

const CURSOR = 'facts:inline-through';

export function factsView(attrs = 'f.attrs', sharedSources = false, sharedObjects = false, sourceRef = 'f.source_ref') {
  const source = (name) => sharedSources ? `coalesce(p.${name}, f.${name}) AS ${name}` : `f.${name}`;
  const list = (name) => sharedSources ? `CASE WHEN f.source_profile IS NULL THEN f.${name} ELSE '[]' END AS ${name}` : `f.${name}`;
  const select = (object, join) => `SELECT f.id, f.generation, f.kind, f.subject, f.predicate, ${object} AS object,
      ${attrs} AS attrs, ${source('source_type')}, ${sourceRef} AS source_ref, ${source('extractor')},
      CASE WHEN f.observation_id IS NULL THEN f.observed_at ELSE
        (SELECT observed_at FROM fact_observations WHERE id=f.observation_id) END AS observed_at,
      CASE WHEN f.observation_id IS NULL THEN f.commit_sha ELSE
        (SELECT commit_sha FROM fact_observations WHERE id=f.observation_id) END AS commit_sha,
      ${source('confidence')}, ${list('scope')}, ${list('contradicts')}, f.path, f.expires_at, f.digest
      FROM fact_rows f${sharedSources ? ' LEFT JOIN fact_source_profiles p ON p.id=f.source_profile' : ''}${join}`;
  const rows = sharedObjects
    ? select('f.object', ' WHERE f.object_key IS NULL') + ' UNION ALL ' +
      select('o.name', ' JOIN edge_names o ON o.n=f.object_key')
    : select('f.object', '');
  return `CREATE VIEW facts AS ${rows};`;
}

export function migrateFactObservations(db) {
  if (db.prepare("SELECT type FROM sqlite_master WHERE name='facts'").get()?.type === 'view') return;
  db.exec(`
    ALTER TABLE facts RENAME TO fact_rows;
    CREATE TABLE fact_observations (
      id INTEGER PRIMARY KEY, observed_at TEXT NOT NULL, commit_sha TEXT,
      UNIQUE(observed_at, commit_sha));
    CREATE UNIQUE INDEX observations_without_commit ON fact_observations(observed_at) WHERE commit_sha IS NULL;
    ALTER TABLE fact_rows ADD COLUMN observation_id INTEGER;
    CREATE INDEX IF NOT EXISTS facts_object ON fact_rows(object);
    CREATE INDEX facts_observation ON fact_rows(observation_id) WHERE observation_id IS NOT NULL;
    ${factsView()}
    INSERT INTO meta(key,value) SELECT 'facts:inline-through', CAST(max(rowid) AS TEXT)
      FROM fact_rows HAVING max(rowid) IS NOT NULL;
  `);
}

// Runs only when a map reaches projection. Each transaction converts up to 5,000 old
// rows and advances the cursor atomically, so a later map can resume an interrupted upgrade.
export function packInlineObservations(store) {
  packFactRows(store, CURSOR, (db) => {
    const gather = db.prepare(`INSERT OR IGNORE INTO fact_observations(observed_at,commit_sha)
      SELECT DISTINCT observed_at,commit_sha FROM fact_rows WHERE rowid BETWEEN ? AND ? AND observation_id IS NULL`);
    const pack = db.prepare(`UPDATE fact_rows SET observation_id=(SELECT id FROM fact_observations o
      WHERE o.observed_at=fact_rows.observed_at AND o.commit_sha IS fact_rows.commit_sha), observed_at='', commit_sha=NULL
      WHERE rowid BETWEEN ? AND ? AND observation_id IS NULL`);
    return (low, high) => {
      gather.run(low, high);
      pack.run(low, high);
    };
  });
}

// Called under the same write transaction as the facts that use the observation.
export function observationId(db, time, commit) {
  db.prepare('INSERT OR IGNORE INTO fact_observations(observed_at,commit_sha) VALUES (?,?)').run(time, commit);
  return db.prepare('SELECT id FROM fact_observations WHERE observed_at=? AND commit_sha IS ?').get(time, commit).id;
}
