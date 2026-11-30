// Projection commonly cites one content-derived fact. Keep its 12 bytes on disk
// while the existing edge relations continue to expose the exact provenance JSON.
const PENDING = 'edges:pack-evidence';
const columns = 'src_key,type,dst_key,attrs,label';
const oldKey = 'src_key=OLD.src_key AND type=OLD.type AND dst_key=OLD.dst_key';
export const EDGE_FACT_IDS_SQL = `CASE WHEN single_id IS NULL THEN fact_ids ELSE '["f-'||lower(hex(single_id))||'"]' END`;

export function edgeRowsView(attrs = 'attrs') {
  return `CREATE VIEW edge_rows AS SELECT src_key,type,dst_key,${attrs} AS attrs,label,${EDGE_FACT_IDS_SQL} AS fact_ids FROM edge_records;
      CREATE TRIGGER edge_rows_insert INSTEAD OF INSERT ON edge_rows BEGIN
        INSERT INTO edge_records(${columns},fact_ids)
          VALUES(NEW.src_key,NEW.type,NEW.dst_key,NEW.attrs,NEW.label,NEW.fact_ids);
      END;
      CREATE TRIGGER edge_rows_update INSTEAD OF UPDATE ON edge_rows BEGIN
        UPDATE edge_records SET src_key=NEW.src_key,type=NEW.type,dst_key=NEW.dst_key,
          attrs=NEW.attrs,label=NEW.label,fact_ids=NEW.fact_ids,single_id=NULL WHERE ${oldKey};
      END;
      CREATE TRIGGER edge_rows_delete INSTEAD OF DELETE ON edge_rows BEGIN
        DELETE FROM edge_records WHERE ${oldKey};
      END;`;
}

export function scheduleEdgeEvidence(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='edge_records'").get()) {
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,'1')").run(PENDING);
  }
}

export function packEdgeEvidence(store) {
  if (!store.meta(PENDING)) return;
  store.tx(() => {
    if (!store.meta(PENDING)) return;
    // Keep the existing endpoint indexes and B-tree. Existing views and triggers
    // must still name edge_rows when it becomes the writable compatibility view.
    const legacy = store.get('PRAGMA legacy_alter_table').legacy_alter_table;
    try {
      store.db.exec('PRAGMA legacy_alter_table=ON; ALTER TABLE edge_rows RENAME TO edge_records');
    } finally {
      store.db.exec('PRAGMA legacy_alter_table=' + legacy);
    }
    // Only replace text whose complete spelling can be reconstructed.
    store.db.exec(`
      ALTER TABLE edge_records ADD COLUMN single_id BLOB;
      UPDATE edge_records SET single_id=unhex(substr(fact_ids,5,24)),fact_ids=''
        WHERE length(fact_ids)=30 AND fact_ids='["f-'||lower(hex(unhex(substr(fact_ids,5,24))))||'"]';
      ${edgeRowsView()}
    `);
    store.run('DELETE FROM meta WHERE key=?', PENDING);
  });
}

const singleFact = /^\["f-([0-9a-f]{24})"\]$/;

export function edgeEvidenceWriter(db, attributeKeys) {
  const put = db.prepare(`INSERT OR REPLACE INTO edge_records(${columns},fact_ids,single_id${attributeKeys ? ',attr_key' : ''})
    VALUES(?,?,?,?,?,?,?${attributeKeys ? ',?' : ''})`);
  return (src, dst, edge) => {
    const json = edge.fact_ids;
    const match = json.length === 30 && singleFact.exec(json);
    const key = attributeKeys?.get(edge.attrs);
    const row = [src, edge.type, dst, key == null ? edge.attrs : '', edge.label, match ? '' : json, match ? Buffer.from(match[1], 'hex') : null];
    if (attributeKeys) row.push(key ?? null);
    put.run(...row);
  };
}
