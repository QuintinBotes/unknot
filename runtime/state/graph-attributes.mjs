// The mapper and ordinary SQLite readers share an immutable dictionary of exact
// attribute strings. Limit both the number and the size of persistent entries.
import { canonicalJSON } from '../core/canonical.mjs';
import { edgeRowsView } from './edge-evidence.mjs';
import { factsView } from './fact-observations.mjs';
import { SOURCE_REF_SQL } from './fact-source-refs.mjs';
import { NODE_ATTRS_SQL } from './node-fact-attributes.mjs';

const INSTALL = 'graph:share-attributes';
const LIMIT = 512;
const MAX_BYTES = 4096;
const MIN_BYTES = 8;
const decoded = (key, inline) => `CASE WHEN ${key} IS NULL THEN ${inline}
  ELSE (SELECT attrs FROM graph_attr_values WHERE id=${key}) END`;

export function scheduleGraphAttributes(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_attr_values'").get()) {
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,'1')").run(INSTALL);
  }
}

export function packGraphAttributes(store) {
  if (!store.meta(INSTALL)) return;
  store.tx(() => {
    if (!store.meta(INSTALL)) return;
    store.db.exec(`
      CREATE TABLE graph_attr_values(id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND ${LIMIT}),
        attrs TEXT NOT NULL UNIQUE CHECK(typeof(attrs)='text' AND length(CAST(attrs AS BLOB)) BETWEEN ${MIN_BYTES} AND ${MAX_BYTES}));
      CREATE TRIGGER graph_attrs_update BEFORE UPDATE ON graph_attr_values BEGIN SELECT RAISE(ABORT,'graph attributes are immutable'); END;
      CREATE TRIGGER graph_attrs_delete BEFORE DELETE ON graph_attr_values BEGIN SELECT RAISE(ABORT,'graph attributes are immutable'); END;
      CREATE TRIGGER graph_attrs_replace BEFORE INSERT ON graph_attr_values
        WHEN EXISTS(SELECT 1 FROM graph_attr_values WHERE id=NEW.id OR attrs=NEW.attrs)
        BEGIN SELECT RAISE(ABORT,'graph attributes are immutable'); END;
      ALTER TABLE fact_rows ADD COLUMN attr_key INTEGER REFERENCES graph_attr_values(id);
      ALTER TABLE edge_records ADD COLUMN attr_key INTEGER REFERENCES graph_attr_values(id);
      INSERT INTO graph_attr_values(attrs) SELECT attrs FROM (
        SELECT attrs FROM fact_rows WHERE node_attrs=0 UNION ALL SELECT attrs FROM edge_records)
        WHERE typeof(attrs)='text' AND length(CAST(attrs AS BLOB)) BETWEEN ${MIN_BYTES} AND ${MAX_BYTES}
        GROUP BY attrs HAVING count(*)>=4
        ORDER BY (count(*)-1)*length(CAST(attrs AS BLOB))-count(*)*2 DESC,attrs LIMIT ${LIMIT};
      UPDATE fact_rows AS f SET attrs=NULL,attr_key=v.id FROM graph_attr_values v WHERE f.attrs=v.attrs AND f.node_attrs=0;
      UPDATE edge_records AS e SET attrs='',attr_key=v.id FROM graph_attr_values v WHERE e.attrs=v.attrs;
      DROP VIEW facts;
      ${factsView(decoded('f.attr_key', NODE_ATTRS_SQL), true, true, SOURCE_REF_SQL)}
      DROP VIEW edge_rows;
      ${edgeRowsView(decoded('attr_key','attrs'))}
      CREATE TRIGGER fact_attrs_inline AFTER UPDATE OF attrs ON fact_rows
        WHEN NEW.attr_key IS NOT NULL AND NEW.attr_key IS OLD.attr_key BEGIN
        UPDATE fact_rows SET attr_key=NULL WHERE rowid=NEW.rowid;
      END;
      CREATE TRIGGER edge_attrs_inline AFTER UPDATE OF attrs ON edge_records
        WHEN NEW.attr_key IS NOT NULL AND NEW.attr_key IS OLD.attr_key BEGIN
        UPDATE edge_records SET attr_key=NULL WHERE src_key=NEW.src_key AND type=NEW.type AND dst_key=NEW.dst_key;
      END;
    `);
    store.run('DELETE FROM meta WHERE key=?', INSTALL);
  });
}

// Sample both streams before writing. Otherwise the first edge types encountered
// can fill every dictionary slot before repeated fact attributes are considered.
export function graphAttributeKeys(db, facts, fresh, edges, nodes) {
  const rows = db.prepare('SELECT id, CAST(attrs AS BLOB) AS bytes FROM graph_attr_values').all();
  const keys = new Map();
  // SQL can preserve legacy TEXT containing NUL or invalid Unicode. Only use an
  // entry for new JS strings when its complete bytes decode without substitution.
  const decoder = new TextDecoder(db.prepare('PRAGMA encoding').get().encoding, { fatal: true, ignoreBOM: true });
  for (const row of rows) {
    try { keys.set(decoder.decode(row.bytes), row.id); } catch { /* retained for its existing SQL rows */ }
  }
  if (rows.length === LIMIT || fresh.length + edges.size < 256) return keys;
  const counts = new Map();
  const sample = (attrs) => {
    const text = canonicalJSON(attrs);
    if (text.length < MIN_BYTES || text.length > MAX_BYTES || keys.has(text)) return;
    const size = Buffer.byteLength(text);
    if (size <= MAX_BYTES) counts.set(text, (counts.get(text) ?? 0) + 1);
  };
  const stride = (n) => Math.max(1, Math.ceil(n / 4096));
  const factStride = stride(fresh.length);
  for (let i = 0; i < fresh.length; i += factStride) {
    const f = facts[fresh[i]];
    if (f.kind !== 'node' || nodes.get(f.id)?.fact_ids.length !== 1) sample(f.attrs ?? {});
  }
  let i = 0;
  const edgeStride = stride(edges.size);
  for (const edge of edges.values()) if (i++ % edgeStride === 0) sample(edge.attrs);
  const ranked = [];
  for (const [attrs, count] of counts) {
    if (count >= 2) ranked.push({ attrs, saving: (count - 1) * Buffer.byteLength(attrs) - count * 2 });
  }
  ranked.sort((a, b) => b.saving - a.saving);
  const used = new Set(rows.map((row) => row.id));
  const put = db.prepare('INSERT INTO graph_attr_values(id,attrs) VALUES(?,?)');
  let id = 1;
  for (const { attrs } of ranked.slice(0, LIMIT - rows.length)) {
    while (used.has(id)) id++;
    put.run(id, attrs);
    keys.set(attrs, id++);
  }
  return keys;
}
