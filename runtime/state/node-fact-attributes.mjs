// A single-source node and its fact can share the node's exact serialized attributes.
// The public facts view resolves the reference using the indexed subject. Writes from
// earlier runtimes default to inline attributes and the triggers preserve old evidence.
import { factsView } from './fact-observations.mjs';
import { packFactRows } from './fact-row-packing.mjs';

export const NODE_ATTRS_SQL = 'CASE WHEN f.node_attrs=1 THEN (SELECT attrs FROM nodes WHERE id=f.subject) ELSE f.attrs END AS attrs';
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
    ${factsView(NODE_ATTRS_SQL)}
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
  packFactRows(store, PENDING, (db) => {
    const pack = db.prepare(`UPDATE fact_rows AS f SET attrs=NULL,node_attrs=1 FROM nodes AS n
      WHERE f.rowid BETWEEN ? AND ? AND f.kind='node' AND length(CAST(f.attrs AS BLOB))>=${MIN_NODE_ATTR_BYTES}
        AND n.id=f.subject AND n.fact_ids=json_array(f.id) AND n.attrs=f.attrs`);
    return (low, high) => pack.run(low, high);
  });
}
