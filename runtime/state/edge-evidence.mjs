// Projection commonly cites one content-derived fact. Keep its 12 bytes on disk
// while the existing edge relations continue to expose the exact provenance JSON.
import { encodeLabel, packLabel, readLabel } from './graph-fields.mjs';

const PENDING = 'edges:pack-evidence';
const columns = 'src_key,type,dst_key,attrs,label';
const oldKey = 'src_key=OLD.src_key AND type=OLD.type AND dst_key=OLD.dst_key';
export const EDGE_FACT_IDS_SQL = `CASE WHEN single_id IS NULL THEN fact_ids ELSE '["f-'||lower(hex(single_id))||'"]' END`;

const typeId = (value) => `(SELECT id FROM edge_types WHERE name=${value})`;

export function edgeRowsView(attrs = 'attrs', compact = false) {
  const label = compact ? readLabel('label') : 'label';
  const encodedLabel = compact ? packLabel('NEW.label') : 'NEW.label';
  const type = compact ? 't.name' : 'type';
  const encodedType = compact ? typeId('NEW.type') : 'NEW.type';
  const match = compact ? oldKey.replace('OLD.type', typeId('OLD.type')) : oldKey;
  const ensure = compact ? `INSERT INTO edge_types(name) SELECT NEW.type WHERE ${encodedType} IS NULL;` : '';
  return `CREATE VIEW edge_rows AS SELECT src_key,${type} AS type,dst_key,${attrs} AS attrs,${label} AS label,
      ${EDGE_FACT_IDS_SQL} AS fact_ids FROM edge_records${compact ? ' JOIN edge_types t ON t.id=edge_records.type' : ''};
      CREATE TRIGGER edge_rows_insert INSTEAD OF INSERT ON edge_rows BEGIN
        ${ensure}
        INSERT INTO edge_records(${columns},fact_ids)
          VALUES(NEW.src_key,${encodedType},NEW.dst_key,NEW.attrs,${encodedLabel},NEW.fact_ids);
      END;
      CREATE TRIGGER edge_rows_update INSTEAD OF UPDATE ON edge_rows BEGIN
        ${ensure}
        UPDATE edge_records SET src_key=NEW.src_key,type=${encodedType},dst_key=NEW.dst_key,
          attrs=NEW.attrs,label=${encodedLabel},fact_ids=NEW.fact_ids,single_id=NULL WHERE ${match};
      END;
      CREATE TRIGGER edge_rows_delete INSTEAD OF DELETE ON edge_rows BEGIN
        DELETE FROM edge_records WHERE ${match};
      END;`;
}

export function compactEdgeFields(db, edgeTriggers) {
  const { sql: edges } = db.prepare("SELECT sql FROM sqlite_schema WHERE name='edges'").get();
  const { legacy_alter_table: legacy } = db.prepare('PRAGMA legacy_alter_table').get();
  try {
    db.exec('PRAGMA legacy_alter_table=ON');
    db.exec(`
      DROP VIEW edges;
      DROP VIEW edge_rows;
      DROP TRIGGER edge_attrs_inline;
      DROP INDEX edge_rows_dst;
      ALTER TABLE edge_records RENAME TO edge_records_v20;
      CREATE TABLE edge_types(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE);
      INSERT INTO edge_types(name) SELECT DISTINCT type FROM edge_records_v20;
      CREATE TRIGGER edge_types_no_edit BEFORE UPDATE ON edge_types
        BEGIN SELECT RAISE(ABORT,'edge types are immutable'); END;
      CREATE TABLE edge_records(
        src_key INTEGER NOT NULL,type INTEGER NOT NULL REFERENCES edge_types(id),dst_key INTEGER NOT NULL,
        attrs TEXT NOT NULL,label TEXT NOT NULL,fact_ids TEXT NOT NULL,single_id BLOB,attr_key INTEGER REFERENCES graph_attr_values(id),
        PRIMARY KEY(src_key,type,dst_key)) WITHOUT ROWID;
      INSERT INTO edge_records SELECT e.src_key,t.id,e.dst_key,e.attrs,${packLabel('e.label')},e.fact_ids,e.single_id,e.attr_key
        FROM edge_records_v20 e JOIN edge_types t ON t.name=e.type;
      DROP TABLE edge_records_v20;
      CREATE INDEX edge_rows_dst ON edge_records(dst_key,type);
      CREATE TRIGGER edge_attrs_inline AFTER UPDATE OF attrs ON edge_records
        WHEN NEW.attr_key IS NOT NULL AND NEW.attr_key IS OLD.attr_key BEGIN
          UPDATE edge_records SET attr_key=NULL WHERE src_key=NEW.src_key AND type=NEW.type AND dst_key=NEW.dst_key;
      END;
      ${edgeRowsView('CASE WHEN attr_key IS NULL THEN attrs ELSE (SELECT attrs FROM graph_attr_values WHERE id=attr_key) END', true)}
      ${edges};
      ${edgeTriggers}
    `);
  } finally {
    db.exec(`PRAGMA legacy_alter_table=${legacy}`);
  }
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

export function edgeEvidenceWriter(db, attributeKeys, table = 'edge_records') {
  const compact = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='edge_types'").get();
  const types = new Map();
  const lookup = compact && db.prepare('SELECT id FROM edge_types WHERE name=?');
  const add = compact && db.prepare('INSERT INTO edge_types(name) VALUES(?)');
  const put = db.prepare(`INSERT OR REPLACE INTO ${table}(${columns},fact_ids,single_id${attributeKeys ? ',attr_key' : ''})
    VALUES(?,?,?,?,?,?,?${attributeKeys ? ',?' : ''})`);
  return (src, dst, edge) => {
    const json = edge.fact_ids;
    const match = json.length === 30 && singleFact.exec(json);
    const key = attributeKeys?.get(edge.attrs);
    let type = edge.type, label = edge.label;
    if (compact) {
      if (!types.has(type)) types.set(type, lookup.get(type)?.id ?? add.run(type).lastInsertRowid);
      type = types.get(type);
      label = encodeLabel(label);
    }
    const row = [src, type, dst, key == null ? edge.attrs : '', label, match ? '' : json, match ? Buffer.from(match[1], 'hex') : null];
    if (attributeKeys) row.push(key ?? null);
    put.run(...row);
  };
}
