// The connection owns these tables, so an interrupted mapper leaves no staging
// rows to reclaim. Paged extraction results live in the regular extraction cache.
export function mapStaging(store) {
  const { db } = store;
  const tempStore = db.prepare('PRAGMA temp_store').get().temp_store;
  const cacheSize = db.prepare('PRAGMA main.cache_size').get().cache_size;
  db.exec(`PRAGMA temp_store=FILE;
    PRAGMA main.cache_size=-65536;
    PRAGMA temp.cache_size=-65536;
    PRAGMA temp.journal_mode=MEMORY;
    CREATE TEMP TABLE map_input(path TEXT, adapter TEXT, facts TEXT NOT NULL, PRIMARY KEY(path, adapter)) WITHOUT ROWID;
    CREATE TEMP TABLE map_records(group_id TEXT, path TEXT, value TEXT NOT NULL, UNIQUE(group_id,path))`);
  const put = db.prepare('INSERT OR REPLACE INTO temp.map_input VALUES(?,?,?)');
  const get = db.prepare('SELECT facts FROM temp.map_input WHERE path=? AND adapter=?');
  const putRecord = db.prepare('INSERT INTO temp.map_records VALUES(?,?,?) ON CONFLICT(group_id,path) DO UPDATE SET value=excluded.value');
  const getRecord = db.prepare('SELECT value FROM temp.map_records WHERE group_id=? AND path=?');
  const dropRecords = db.prepare('DELETE FROM temp.map_records WHERE group_id=?');
  return {
    db,
    store,
    put(path, adapter, json) { put.run(path, adapter, json); },
    get(path, adapter) { return get.get(path, adapter)?.facts; },
    records(group) {
      const pending = [];
      const flush = () => {
        if (!pending.length) return;
        store.tx(() => {
          for (const [path, value] of pending) putRecord.run(group, path, value);
        });
        pending.length = 0;
      };
      return {
        set(path, value) {
          pending.push([path, JSON.stringify(value)]);
          if (pending.length === 64) flush();
        },
        get(path) {
          flush();
          const row = getRecord.get(group, path);
          return row && JSON.parse(row.value);
        },
        get size() {
          flush();
          return store.get('SELECT count(*) AS n FROM temp.map_records WHERE group_id=?', group).n;
        },
        *keys() {
          flush();
          for (const { path } of store.iterate('SELECT path FROM temp.map_records WHERE group_id=? ORDER BY rowid', group)) yield path;
        },
        *values() { for (const [, value] of this) yield value; },
        *[Symbol.iterator]() {
          flush();
          for (const { path, value } of store.iterate('SELECT path,value FROM temp.map_records WHERE group_id=? ORDER BY rowid', group)) yield [path, JSON.parse(value)];
        },
        clear() { pending.length = 0; dropRecords.run(group); },
        reader(path, decode = (value) => value) {
          return () => decode(this.get(path), path);
        },
      };
    },
    bytes() {
      return db.prepare('PRAGMA temp.page_count').get().page_count * db.prepare('PRAGMA temp.page_size').get().page_size;
    },
    close() {
      // Discard the temporary database as a unit. Dropping the projection
      // table in the publication transaction can journal its entire contents.
      if (tempStore === 1) {
        db.exec(`PRAGMA temp.journal_mode=DELETE;
          DROP TABLE IF EXISTS temp.map_projection;
          DROP TABLE temp.map_input; DROP TABLE temp.map_records`);
      }
      db.exec(`PRAGMA temp_store=${tempStore}; PRAGMA main.cache_size=${cacheSize}`);
    },
  };
}
