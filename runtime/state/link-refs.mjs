// The forward and reverse indexes both store sorted, delta-coded path IDs.
import { fileIndex } from './store-keys.mjs';

const putGroup = (table) => `INSERT OR REPLACE INTO ${table}(path,adapter,refs) VALUES(?,?,?)`;

function packRefs(ids, prev = 0) {
  const bytes = [];
  for (const id of ids) {
    let delta = id - prev;
    prev = id;
    while (delta >= 128) {
      bytes.push((delta % 128) | 128);
      delta = Math.floor(delta / 128);
    }
    bytes.push(delta);
  }
  return Buffer.from(bytes);
}

function* unpackRefs(bytes) {
  let id = 0;
  let place = 1;
  for (const byte of bytes) {
    id += (byte & 127) * place;
    if (byte < 128) {
      yield id;
      place = 1;
    } else place *= 128;
  }
}

function* parseIds(ids) {
  let start = 0;
  for (let end; (end = ids.indexOf(',', start)) !== -1; start = end + 1) {
    yield Number(ids.slice(start, end));
  }
  yield Number(ids.slice(start));
}

export function registerLinkRefs(db) {
  db.function('unknot_ref_ids', { deterministic: true }, (bytes) => JSON.stringify([...unpackRefs(bytes)]));
  db.function('unknot_pack_refs', { deterministic: true }, (ids) => packRefs(parseIds(ids)));
  db.function('unknot_drop_ref', { deterministic: true }, (bytes, id) =>
    packRefs([...unpackRefs(bytes)].filter((value) => value !== id)));
}

function copyRefGroups(db, source) {
  for (const [table, path, value] of [
    ['link_ref_groups', 'from_p', 'to_p'],
    ['link_ref_dependents', 'to_p', 'from_p'],
  ]) {
    db.exec(`INSERT INTO ${table}(path,adapter,refs)
      SELECT ${path},adapter,unknot_pack_refs(group_concat(${value},',' ORDER BY ${value}))
      FROM ${source} GROUP BY ${path},adapter`);
  }
}

// The old forward and reverse indexes both order the complete key. Encode
// at most one batch in JS even when one path has millions of dependents.
function migrateRefGroups(db) {
  db.exec('CREATE TEMP TABLE migration_ref_parts(seq INTEGER PRIMARY KEY, refs BLOB NOT NULL)');
  const append = db.prepare('INSERT INTO temp.migration_ref_parts(refs) VALUES(?)');
  for (const [table, path, value] of [
    ['link_ref_groups', 'from_p', 'to_p'],
    ['link_ref_dependents', 'to_p', 'from_p'],
  ]) {
    const read = db.prepare(`SELECT ${path} AS path,adapter,${value} AS id FROM link_refs_v20
      WHERE (${path},adapter,${value})>(?,?,?) ORDER BY ${path},adapter,${value} LIMIT 2048`);
    const put = db.prepare(putGroup(table));
    const join = db.prepare(`INSERT INTO ${table}(path,adapter,refs)
      SELECT ?,?,unhex(group_concat(hex(refs),'' ORDER BY seq)) FROM temp.migration_ref_parts`);
    let current, ids = [], previous = 0, split = false;
    const flush = () => {
      if (!current) return;
      const packed = packRefs(ids, previous);
      if (split) {
        if (packed.length) append.run(packed);
        join.run(current.path, current.adapter);
        db.exec('DELETE FROM temp.migration_ref_parts');
      } else {
        put.run(current.path, current.adapter, packed);
      }
      ids = [];
      previous = 0;
      split = false;
    };
    let cursor = { path: Number.MIN_SAFE_INTEGER, adapter: 0, id: 0 };
    for (let rows; (rows = read.all(cursor.path, cursor.adapter, cursor.id)).length;) {
      for (const row of rows) {
        if (row.path !== current?.path || row.adapter !== current.adapter) {
          flush();
          current = row;
        }
        ids.push(row.id);
      }
      cursor = rows.at(-1);
      if (rows.length === 2048) {
        append.run(packRefs(ids, previous));
        previous = cursor.id;
        ids = [];
        split = true;
      }
    }
    flush();
  }
  db.exec('DROP TABLE temp.migration_ref_parts');
}

export function migrateLinkRefs(db) {
  registerLinkRefs(db);
  db.exec(`
    DROP VIEW file_index;
    ALTER TABLE link_refs RENAME TO link_refs_v20;
    CREATE TABLE link_ref_groups(path INTEGER NOT NULL, adapter INTEGER NOT NULL, refs BLOB NOT NULL,
      PRIMARY KEY(adapter,path)) WITHOUT ROWID;
    CREATE INDEX link_ref_groups_path ON link_ref_groups(path);
    CREATE TABLE link_ref_dependents(path INTEGER NOT NULL, adapter INTEGER NOT NULL, refs BLOB NOT NULL,
      PRIMARY KEY(adapter,path)) WITHOUT ROWID;
    CREATE INDEX link_ref_dependents_path ON link_ref_dependents(path);
  `);
  migrateRefGroups(db);
  db.exec(`
    DROP TABLE link_refs_v20;
    CREATE VIEW link_refs AS SELECT g.path AS from_p,g.adapter,r.value AS to_p
      FROM link_ref_groups g JOIN json_each(unknot_ref_ids(g.refs)) r;
    CREATE TRIGGER link_refs_delete INSTEAD OF DELETE ON link_refs BEGIN
      UPDATE link_ref_groups SET refs=unknot_drop_ref(refs,OLD.to_p) WHERE adapter=OLD.adapter AND path=OLD.from_p;
      DELETE FROM link_ref_groups WHERE adapter=OLD.adapter AND path=OLD.from_p AND length(refs)=0;
      UPDATE link_ref_dependents SET refs=unknot_drop_ref(refs,OLD.from_p) WHERE adapter=OLD.adapter AND path=OLD.to_p;
      DELETE FROM link_ref_dependents WHERE adapter=OLD.adapter AND path=OLD.to_p AND length(refs)=0;
    END;
    ${fileIndex(true, true)}
  `);
}

export function writeRefGroups(store, adapter, entries, stale, idOf, removed) {
  const { db } = store;
  const sentinel = idOf('');
  if (!stale) {
    const note = 'SELECT path FROM link_ref_groups WHERE adapter=? UNION SELECT path FROM link_ref_dependents WHERE adapter=?';
    for (const { path } of store.iterate(note, adapter, adapter)) removed.add(path);
    db.prepare('DELETE FROM link_ref_groups WHERE adapter=?').run(adapter);
    db.prepare('DELETE FROM link_ref_dependents WHERE adapter=?').run(adapter);
    db.exec(`CREATE TEMP TABLE link_ref_input(from_p INTEGER, adapter INTEGER, to_p INTEGER,
      PRIMARY KEY(from_p,adapter,to_p)) WITHOUT ROWID`);
    const put = db.prepare('INSERT OR IGNORE INTO temp.link_ref_input VALUES(?,?,?)');
    put.run(sentinel, adapter, sentinel);
    for (const [from, tos] of entries) {
      const source = idOf(from);
      for (const to of tos) put.run(source, adapter, idOf(to));
    }
    copyRefGroups(db, 'temp.link_ref_input');
    db.exec('DROP TABLE temp.link_ref_input');
    return;
  }

  const readForward = db.prepare('SELECT refs FROM link_ref_groups WHERE adapter=? AND path=?');
  const putForward = db.prepare(putGroup('link_ref_groups'));
  const dropForward = db.prepare('DELETE FROM link_ref_groups WHERE adapter=? AND path=?');
  const readReverse = db.prepare('SELECT refs FROM link_ref_dependents WHERE adapter=? AND path=?');
  const putReverse = db.prepare(putGroup('link_ref_dependents'));
  const dropReverse = db.prepare('DELETE FROM link_ref_dependents WHERE adapter=? AND path=?');
  const affected = new Map();
  const dependents = (target) => {
    if (!affected.has(target)) affected.set(target, new Set(unpackRefs(readReverse.get(adapter, target)?.refs ?? [])));
    return affected.get(target);
  };
  const sorted = (ids) => [...ids].sort((a, b) => a - b);
  for (const path of stale) {
    const source = idOf(path, false);
    if (source == null) continue;
    const old = readForward.get(adapter, source);
    if (!old) continue;
    removed.add(source);
    for (const target of unpackRefs(old.refs)) {
      dependents(target).delete(source);
      removed.add(target);
    }
    dropForward.run(adapter, source);
  }
  const write = (source, targets) => {
    if (!targets.length) return;
    const ids = sorted(new Set(targets));
    putForward.run(source, adapter, packRefs(ids));
    for (const target of ids) dependents(target).add(source);
  };
  const marker = [sentinel]; // An empty publication can still be reused.
  for (const [from, tos] of entries) {
    const source = idOf(from);
    const targets = Array.from(tos, (to) => idOf(to));
    if (source === sentinel) marker.push(...targets);
    else write(source, targets);
  }
  write(sentinel, marker);
  for (const [target, sources] of affected) {
    if (sources.size) putReverse.run(target, adapter, packRefs(sorted(sources)));
    else dropReverse.run(adapter, target);
  }
}
