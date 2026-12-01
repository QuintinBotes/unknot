import { FACT_REBIND } from './fact-pages.mjs';

const STAGING_FILE_THRESHOLD = 1000;
const INCREMENTAL_STAGING_FILE_THRESHOLD = 100_000;
const MAX_RECORD_BATCH_BYTES = 1024 * 1024;

export function usesMapStaging(store, { config, full }, files = Infinity) {
  const enabled = config.map?.staged;
  if (enabled === false) return false;
  if (!full && store.meta('generation')) {
    const threshold = store.meta(FACT_REBIND) ? STAGING_FILE_THRESHOLD : INCREMENTAL_STAGING_FILE_THRESHOLD;
    return files >= threshold;
  }
  return enabled === true || files >= STAGING_FILE_THRESHOLD;
}

// The connection owns these tables, so an interrupted mapper leaves no staging
// rows to reclaim. Paged extraction results live in the regular extraction cache.
export function mapStaging(store, { incremental = false } = {}) {
  const { db } = store;
  const tempStore = db.prepare('PRAGMA temp_store').get().temp_store;
  const cacheSize = db.prepare('PRAGMA main.cache_size').get().cache_size;
  // A rebind sorts the incoming payloads and still has the old lookup to
  // compare. Keep both page caches small while those streams are open.
  const cacheKiB = store.meta(FACT_REBIND) ? 8192 : 32768;
  db.exec(`PRAGMA temp_store=FILE;
    PRAGMA main.cache_size=-${cacheKiB};
    PRAGMA temp.cache_size=-${cacheKiB};
    PRAGMA temp.journal_mode=DELETE;
    CREATE TEMP TABLE map_input(path TEXT, adapter TEXT, facts TEXT NOT NULL, PRIMARY KEY(path, adapter)) WITHOUT ROWID;
    CREATE TEMP TABLE map_records(group_id TEXT, path TEXT, value TEXT NOT NULL, UNIQUE(group_id,path));
    CREATE TEMP TABLE map_seen(group_id TEXT, key TEXT, PRIMARY KEY(group_id,key)) WITHOUT ROWID;
    CREATE TEMP TABLE map_output(seq INTEGER PRIMARY KEY, facts TEXT NOT NULL)`);
  const put = db.prepare('INSERT OR REPLACE INTO temp.map_input VALUES(?,?,?)');
  const get = db.prepare('SELECT facts FROM temp.map_input WHERE path=? AND adapter=?');
  const putRecord = db.prepare('INSERT INTO temp.map_records VALUES(?,?,?) ON CONFLICT(group_id,path) DO UPDATE SET value=excluded.value');
  const getRecord = db.prepare('SELECT value FROM temp.map_records WHERE group_id=? AND path=?');
  const hasRecord = db.prepare('SELECT 1 FROM temp.map_records WHERE group_id=? AND path=?');
  const dropRecords = db.prepare('DELETE FROM temp.map_records WHERE group_id=?');
  const putOutput = db.prepare('INSERT INTO temp.map_output VALUES(?,?)');
  const readOutput = db.prepare('SELECT seq,facts FROM temp.map_output WHERE seq<? ORDER BY seq DESC LIMIT 1');
  const readOutputs = db.prepare('SELECT seq,facts FROM temp.map_output WHERE seq>=? AND seq<? ORDER BY seq');
  const putSeen = db.prepare('INSERT INTO temp.map_seen VALUES(?,?)');
  const hasSeen = db.prepare('SELECT 1 FROM temp.map_seen WHERE group_id=? AND key=?');
  return {
    db,
    store,
    incremental,
    put(path, adapter, json) { put.run(path, adapter, json); },
    get(path, adapter) { return get.get(path, adapter)?.facts; },
    seen(group) {
      const pending = new Set();
      return (key) => {
        if (pending.has(key) || hasSeen.get(group, key)) return false;
        pending.add(key);
        if (pending.size === 256) {
          store.tx(() => { for (const k of pending) putSeen.run(group, k); });
          pending.clear();
        }
        return true;
      };
    },
    output() {
      let size = 0;
      return {
        get length() { return size; },
        append(facts) {
          let next = size;
          store.tx(() => {
            const batch = [];
            let bytes = 0;
            const flush = () => {
              putOutput.run(next, `[${batch.join(',')}]`);
              next += batch.length;
              batch.length = 0;
              bytes = 0;
            };
            for (const f of facts) {
              const json = JSON.stringify(f);
              const length = Buffer.byteLength(json) + 1;
              if (batch.length && bytes + length > MAX_RECORD_BATCH_BYTES) flush();
              batch.push(json);
              bytes += length;
              if (batch.length === 128) flush();
            }
            if (batch.length) flush();
          });
          size = next;
        },
        *range(start, end) {
          if (start >= end) return;
          const previous = readOutput.get(start);
          if (previous) yield* JSON.parse(previous.facts).slice(start - previous.seq, end - previous.seq);
          for (const { seq, facts } of readOutputs.iterate(start, end)) yield* JSON.parse(facts).slice(0, end - seq);
        },
        [Symbol.iterator]() { return this.range(0, size); },
      };
    },
    records(group) {
      const pending = [];
      let bytes = 0;
      const flush = () => {
        if (!pending.length) return;
        store.tx(() => {
          for (const [path, value] of pending) putRecord.run(group, path, value);
        });
        pending.length = 0;
        bytes = 0;
      };
      return {
        set(path, value) {
          const json = JSON.stringify(value);
          const size = Buffer.byteLength(json);
          if (bytes + size > MAX_RECORD_BATCH_BYTES) flush();
          pending.push([path, json]);
          bytes += size;
          if (pending.length === 64 || bytes >= MAX_RECORD_BATCH_BYTES) flush();
        },
        get(path) {
          flush();
          const row = getRecord.get(group, path);
          return row && JSON.parse(row.value);
        },
        has(path) {
          flush();
          return Boolean(hasRecord.get(group, path));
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
        clear() {
          pending.length = 0;
          bytes = 0;
          dropRecords.run(group);
        },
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
        db.exec(`DROP TABLE IF EXISTS temp.map_derived_nodes;
          DROP TABLE IF EXISTS temp.map_rebind_facts;
          DROP TABLE IF EXISTS temp.map_rebind_nodes;
          DROP TABLE IF EXISTS temp.map_rebind_edges;
          DROP TABLE IF EXISTS temp.map_projection_pages;
          DROP TABLE IF EXISTS temp.map_projection;
          DROP TABLE temp.map_input; DROP TABLE temp.map_records; DROP TABLE temp.map_seen; DROP TABLE temp.map_output`);
      }
      db.exec(`PRAGMA temp_store=${tempStore}; PRAGMA main.cache_size=${cacheSize}`);
    },
  };
}
