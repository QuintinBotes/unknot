// A single-source node and its fact can share the node's exact serialized attributes.
// The public facts view resolves the reference using the indexed subject. Writes from
// earlier runtimes default to inline attributes and the triggers preserve old evidence.
import { factsView } from './fact-observations.mjs';

const PENDING = 'facts:share-node-attrs';
export const MIN_NODE_ATTR_BYTES = 64;

export function migrateNodeFactAttributes(db) {
  if (db.prepare('PRAGMA table_info(fact_rows)').all().some((c) => c.name === 'node_attrs')) return;
  // REPLACE may displace nodes by either primary key or rowid. Preserve the
  // previous facts even on SQL connections with recursive_triggers disabled.
  const detach = (which) => `UPDATE fact_rows SET attrs=n.attrs,node_attrs=0 FROM nodes AS n
    WHERE (${which}) AND fact_rows.node_attrs=1 AND fact_rows.subject=n.id
      AND fact_rows.id=json_extract(CASE WHEN json_valid(n.fact_ids) THEN n.fact_ids END,'$[0]');`;
  db.exec(`
    ALTER TABLE fact_rows ADD COLUMN node_attrs INTEGER NOT NULL DEFAULT 0;
    DROP VIEW facts;
    ${factsView('CASE WHEN f.node_attrs=1 THEN (SELECT attrs FROM nodes WHERE id=f.subject) ELSE f.attrs END AS attrs')}
    CREATE TRIGGER node_attrs_replace BEFORE INSERT ON nodes BEGIN
      ${detach('n.id=NEW.id OR n.rowid=NEW.rowid')}
    END;
    CREATE TRIGGER node_attrs_update BEFORE UPDATE ON nodes
      WHEN OLD.rowid IS NOT NEW.rowid OR OLD.id IS NOT NEW.id OR OLD.attrs IS NOT NEW.attrs OR OLD.fact_ids IS NOT NEW.fact_ids BEGIN
      ${detach('n.rowid=OLD.rowid OR n.rowid=NEW.rowid OR n.id=NEW.id')}
    END;
    CREATE TRIGGER node_attrs_delete BEFORE DELETE ON nodes BEGIN
      ${detach('n.rowid=OLD.rowid')}
    END;
    INSERT INTO meta(key,value) SELECT '${PENDING}',CAST(max(rowid) AS TEXT)
      FROM fact_rows HAVING max(rowid) IS NOT NULL;
  `);
}

// Only projection converts legacy data. The cursor and each chunk commit together.
export function packNodeFactAttributes(store) {
  if (store.meta(PENDING) == null) return;
  const lowRow = store.db.prepare('SELECT min(rowid) AS low FROM (SELECT rowid FROM fact_rows WHERE rowid<=? ORDER BY rowid DESC LIMIT 5000)');
  lowRow.setReadBigInts(true);
  const advance = store.db.prepare(`INSERT INTO meta(key,value) SELECT ?,CAST(max(rowid) AS TEXT)
    FROM fact_rows WHERE rowid < ? HAVING max(rowid) IS NOT NULL`);
  const pack = store.db.prepare(`UPDATE fact_rows AS f SET attrs=NULL,node_attrs=1 FROM nodes AS n
    WHERE f.rowid BETWEEN ? AND ? AND f.kind='node' AND length(CAST(f.attrs AS BLOB))>=${MIN_NODE_ATTR_BYTES}
      AND n.id=f.subject AND n.fact_ids=json_array(f.id) AND n.attrs=f.attrs`);
  let pending = true;
  while (pending) pending = store.tx(() => {
    const cursor = store.meta(PENDING);
    if (cursor == null) return false;
    const high = BigInt(cursor);
    const low = lowRow.get(high).low;
    if (low != null) pack.run(low, high);
    store.run('DELETE FROM meta WHERE key=?', PENDING);
    return low != null && advance.run(PENDING, low).changes > 0;
  });
}
