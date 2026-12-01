import { textBind, textMatch } from './dictionary-keys.mjs';
import { edgeEvidenceWriter } from './edge-evidence.mjs';

// A populated store keeps serving its existing edges until projection first needs to write.
// The rebuild and the switch to the text-facing view commit together.
const PENDING = 'edges:pack-endpoints';
const unused = 'NOT EXISTS (SELECT 1 FROM edge_rows WHERE src_key=edge_names.n) AND NOT EXISTS (SELECT 1 FROM edge_rows WHERE dst_key=edge_names.n)';
export const unusedGraphName = `${unused}
  AND NOT EXISTS (SELECT 1 FROM node_rows WHERE name_key=edge_names.n)
  AND NOT EXISTS (SELECT 1 FROM fact_rows WHERE subject_key=edge_names.n)
  AND NOT EXISTS (SELECT 1 FROM fact_rows WHERE object_key=edge_names.n)`;

export function edgeWriteTriggers(unusedName = unused, compact = false) {
  const match = (name) => compact ? textMatch('name', name) : `name=${name}`;
  const nameKey = (name) => `(SELECT n FROM edge_names WHERE ${match(name)})`;
  const ensureName = (name) => `INSERT INTO edge_names(name) SELECT ${name} WHERE ${nameKey(name)} IS NULL;`;
  const oldKey = `src_key=${nameKey('OLD.src')} AND type=OLD.type AND dst_key=${nameKey('OLD.dst')}`;
  const pruneNames = (row) => `DELETE FROM edge_names WHERE n IN (${nameKey(row + '.src')}, ${nameKey(row + '.dst')}) AND ${unusedName};`;
  return `
      CREATE TRIGGER edges_insert INSTEAD OF INSERT ON edges BEGIN
        SELECT CASE WHEN NEW.id IS NOT NULL THEN RAISE(ABORT,'edge id is generated') END;
        ${ensureName('NEW.src')} ${ensureName('NEW.dst')}
        INSERT INTO edge_rows VALUES(${nameKey('NEW.src')},NEW.type,${nameKey('NEW.dst')},NEW.attrs,NEW.label,NEW.fact_ids);
        ${pruneNames('NEW')}
      END;
      CREATE TRIGGER edges_update INSTEAD OF UPDATE ON edges BEGIN
        SELECT CASE WHEN NEW.id IS NOT OLD.id THEN RAISE(ABORT,'edge id is generated') END;
        ${ensureName('NEW.src')} ${ensureName('NEW.dst')}
        UPDATE edge_rows SET src_key=${nameKey('NEW.src')},type=NEW.type,dst_key=${nameKey('NEW.dst')},
          attrs=NEW.attrs,label=NEW.label,fact_ids=NEW.fact_ids WHERE ${oldKey};
        ${pruneNames('NEW')}
        ${pruneNames('OLD')}
      END;
      CREATE TRIGGER edges_delete INSTEAD OF DELETE ON edges BEGIN
        DELETE FROM edge_rows WHERE ${oldKey};
        ${pruneNames('OLD')}
      END;
  `;
}

export function scheduleEdgePacking(db) {
  if (db.prepare("SELECT type FROM sqlite_master WHERE name='edges'").get().type === 'table') {
    db.exec('CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst, type)');
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,'1')").run(PENDING);
  }
}

export function packEdgeEndpoints(store) {
  if (!store.meta(PENDING)) return;
  store.tx(() => {
    if (!store.meta(PENDING)) return;
    store.db.exec(`
      CREATE TABLE edge_names(n INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE edge_rows(
        src_key INTEGER NOT NULL, type TEXT NOT NULL, dst_key INTEGER NOT NULL,
        attrs TEXT NOT NULL, label TEXT NOT NULL, fact_ids TEXT NOT NULL,
        PRIMARY KEY(src_key,type,dst_key)) WITHOUT ROWID;
      INSERT INTO edge_names(name) SELECT src FROM edges UNION SELECT dst FROM edges;
      INSERT INTO edge_rows SELECT s.n,e.type,d.n,e.attrs,e.label,e.fact_ids FROM edges e
        JOIN edge_names s ON s.name=e.src JOIN edge_names d ON d.name=e.dst;
      CREATE INDEX edge_rows_dst ON edge_rows(dst_key,type);
      DROP TABLE edges;
      CREATE VIEW edges AS SELECT s.name AS src,e.type,d.name AS dst,e.attrs,e.label,e.fact_ids,
        e.type||'|'||s.name||'|'||d.name AS id FROM edge_rows e
        JOIN edge_names s ON s.n=e.src_key JOIN edge_names d ON d.n=e.dst_key;
      ${edgeWriteTriggers()}
    `);
    store.run('DELETE FROM meta WHERE key=?', PENDING);
  });
}

// One projection transaction may visit the same endpoint thousands of times. Resolve
// each name once and prune the endpoints of removed rows after the surviving edges are in place.
export function edgeWriter(db, attributeKeys, unusedName = unused, cacheEntries = Infinity) {
  const known = new Map();
  const removed = new Set();
  const lookup = db.prepare(`SELECT n FROM edge_names WHERE ${textBind('name')}`);
  const insert = db.prepare('INSERT INTO edge_names(name) VALUES(?)');
  const get = db.prepare('SELECT attrs,label,fact_ids FROM edge_rows WHERE src_key=? AND type=? AND dst_key=?');
  const put = edgeEvidenceWriter(db, attributeKeys);
  const drop = db.prepare('DELETE FROM edge_rows WHERE src_key=? AND type=? AND dst_key=?');
  const prune = db.prepare(`DELETE FROM edge_names WHERE n=? AND ${unusedName}`);
  const key = (name, create) => {
    if (!known.has(name)) {
      if (known.size === cacheEntries) known.delete(known.keys().next().value);
      known.set(name, lookup.get(name)?.n);
    }
    let n = known.get(name);
    if (n == null && create) {
      n = insert.run(name).lastInsertRowid;
      known.set(name, n);
    }
    return n;
  };
  return {
    findName(name) { return key(name, false); },
    internName(name) { return key(name, true); },
    forgetName(n) { if (n != null) removed.add(n); },
    get(src, type, dst) {
      const a = key(src, false), b = key(dst, false);
      return a == null || b == null ? undefined : get.get(a, type, b);
    },
    put(e) { put(key(e.src, true), key(e.dst, true), e); },
    delete(src, type, dst) {
      const a = key(src, false), b = key(dst, false);
      drop.run(a, type, b);
      removed.add(a);
      removed.add(b);
    },
    prune() { for (const n of removed) prune.run(n); },
  };
}
