// The graph already interns edge endpoints. Evidence can share the target name
// while older writers and observations of missing edges keep their text inline.
import { factsView } from './fact-observations.mjs';
import { packFactRows } from './fact-row-packing.mjs';
import { NODE_ATTRS_SQL } from './node-fact-attributes.mjs';

const INSTALL = 'facts:install-object-keys';
const CURSOR = 'facts:pack-objects';

export function scheduleFactObjects(db) {
  if (!db.prepare('PRAGMA table_info(fact_rows)').all().some((c) => c.name === 'object_key')) {
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,'1')").run(INSTALL);
  }
}

// edge_names first exists when the graph reaches projection. Install the view
// atomically then convert prior facts in resumable chunks.
export function packFactObjects(store) {
  if (store.meta(INSTALL)) store.tx(() => {
    if (!store.meta(INSTALL)) return;
    const detach = (keys) => `UPDATE fact_rows SET object=(SELECT name FROM edge_names WHERE n=object_key),
      object_key=NULL WHERE object_key IN (${keys});`;
    store.db.exec(`
      ALTER TABLE fact_rows ADD COLUMN object_key INTEGER;
      DROP INDEX facts_object;
      CREATE INDEX facts_object ON fact_rows(object) WHERE object IS NOT NULL;
      CREATE INDEX facts_object_key ON fact_rows(object_key) WHERE object_key IS NOT NULL;
      DROP VIEW facts;
      ${factsView(NODE_ATTRS_SQL, true, true)}
      CREATE TRIGGER fact_objects_delete BEFORE DELETE ON edge_names BEGIN
        ${detach('OLD.n')}
      END;
      CREATE TRIGGER fact_objects_update BEFORE UPDATE ON edge_names
        WHEN NEW.n IS NOT OLD.n OR NEW.name IS NOT OLD.name BEGIN
        ${detach('SELECT n FROM edge_names WHERE n IN (OLD.n, NEW.n) OR name=NEW.name')}
      END;
      CREATE TRIGGER fact_objects_replace BEFORE INSERT ON edge_names BEGIN
        ${detach('SELECT n FROM edge_names WHERE n=NEW.n OR name=NEW.name')}
      END;
      INSERT INTO meta(key,value) SELECT '${CURSOR}',CAST(max(rowid) AS TEXT)
        FROM fact_rows HAVING max(rowid) IS NOT NULL;
    `);
    store.run('DELETE FROM meta WHERE key=?', INSTALL);
  });
  packFactRows(store, CURSOR, (db) => {
    const pack = db.prepare(`UPDATE fact_rows AS f SET object_key=o.n,object=NULL FROM edge_names AS o
      WHERE f.rowid BETWEEN ? AND ? AND f.kind='edge' AND f.object=o.name`);
    return (low, high) => pack.run(low, high);
  });
}
