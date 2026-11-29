// The public facts relation keeps its provenance columns. Rows written before schema 7
// carry the time and commit inline until the next projection converts them.
const CURSOR = 'facts:inline-through';

export function factsView(attrs = 'f.attrs') {
  return `CREATE VIEW facts AS SELECT f.id, f.generation, f.kind, f.subject, f.predicate, f.object,
      ${attrs}, f.source_type, f.source_ref, f.extractor,
      CASE WHEN f.observation_id IS NULL THEN f.observed_at ELSE
        (SELECT observed_at FROM fact_observations WHERE id=f.observation_id) END AS observed_at,
      CASE WHEN f.observation_id IS NULL THEN f.commit_sha ELSE
        (SELECT commit_sha FROM fact_observations WHERE id=f.observation_id) END AS commit_sha,
      f.confidence, f.scope, f.contradicts, f.path, f.expires_at, f.digest
      FROM fact_rows f;`;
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
  if (store.meta(CURSOR) == null) return;
  const db = store.db;
  const first = db.prepare('SELECT min(rowid) AS first FROM (SELECT rowid FROM fact_rows WHERE rowid <= ? ORDER BY rowid DESC LIMIT 5000)');
  first.setReadBigInts(true);
  const advance = db.prepare(`INSERT INTO meta(key,value) SELECT ?,CAST(max(rowid) AS TEXT)
    FROM fact_rows WHERE rowid < ? HAVING max(rowid) IS NOT NULL`);
  const gather = db.prepare(`INSERT OR IGNORE INTO fact_observations(observed_at,commit_sha)
    SELECT DISTINCT observed_at,commit_sha FROM fact_rows WHERE rowid BETWEEN ? AND ? AND observation_id IS NULL`);
  const pack = db.prepare(`UPDATE fact_rows SET observation_id=(SELECT id FROM fact_observations o
    WHERE o.observed_at=fact_rows.observed_at AND o.commit_sha IS fact_rows.commit_sha), observed_at='', commit_sha=NULL
    WHERE rowid BETWEEN ? AND ? AND observation_id IS NULL`);
  let pending = true;
  while (pending) pending = store.tx(() => {
    const cursor = store.meta(CURSOR);
    if (cursor == null) return false;
    const high = BigInt(cursor);
    const low = first.get(high).first;
    if (low != null) {
      gather.run(low, high);
      pack.run(low, high);
    }
    store.run('DELETE FROM meta WHERE key=?', CURSOR);
    return low != null && advance.run(CURSOR, low).changes > 0;
  });
}

// Called under the same write transaction as the facts that use the observation.
export function observationId(db, time, commit) {
  db.prepare('INSERT OR IGNORE INTO fact_observations(observed_at,commit_sha) VALUES (?,?)').run(time, commit);
  return db.prepare('SELECT id FROM fact_observations WHERE observed_at=? AND commit_sha IS ?').get(time, commit).id;
}
