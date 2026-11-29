// Convert old rows on projection, after opening the store. Each transaction
// advances its cursor with the data, so another mapper can resume between chunks.
export function packFactRows(store, cursorKey, prepareRange) {
  if (store.meta(cursorKey) == null) return;
  const db = store.db;
  const first = db.prepare('SELECT min(rowid) AS first FROM (SELECT rowid FROM fact_rows WHERE rowid<=? ORDER BY rowid DESC LIMIT 5000)');
  first.setReadBigInts(true);
  const advance = db.prepare(`INSERT INTO meta(key,value) SELECT ?,CAST(max(rowid) AS TEXT)
    FROM fact_rows WHERE rowid < ? HAVING max(rowid) IS NOT NULL`);
  const pack = prepareRange(db);
  let pending = true;
  while (pending) pending = store.tx(() => {
    const cursor = store.meta(cursorKey);
    if (cursor == null) return false;
    const high = BigInt(cursor);
    const low = first.get(high).first;
    if (low != null) pack(low, high);
    store.run('DELETE FROM meta WHERE key=?', cursorKey);
    return low != null && advance.run(cursorKey, low).changes > 0;
  });
}
