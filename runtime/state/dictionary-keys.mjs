// Integer references keep graph/cache rows small. The reverse index holds a
// four-byte hash; an exact text comparison resolves collisions.
const registered = new WeakSet();
export function registerDictionaryKeys(db) {
  if (registered.has(db)) return;
  registered.add(db);
  db.function('unknot_text_key', { deterministic: true }, (text) => {
    if (text === null) return null;
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    return BigInt(hash);
  });
}

export const textKey = (sql) => `unknot_text_key(${sql})`;
export const textMatch = (column, value) => `${textKey(column)}=${textKey(value)} AND ${column}=${value}`;
// Use one anonymous parameter. Node 22.13 cannot bind a repeated numbered one.
export const textBind = (column) => `(${textKey(column)},${column}) =
  (SELECT ${textKey('value')},value FROM (SELECT ? AS value))`;
export const storePathId = `(SELECT id FROM store_paths WHERE ${textBind('path')})`;
export const edgeNameId = `(SELECT n FROM edge_names WHERE ${textBind('name')})`;

// Keep the integer IDs unchanged. Copy in rowid order without a JS allocation
// or a SQLite sort. Existing foreign keys still refer to the same parent IDs.
export function compactDictionaries(db) {
  registerDictionaryKeys(db);
  const alter = db.prepare('PRAGMA legacy_alter_table').get().legacy_alter_table;
  const defer = db.prepare('PRAGMA defer_foreign_keys').get().defer_foreign_keys;
  db.exec('PRAGMA legacy_alter_table=ON; PRAGMA defer_foreign_keys=ON');
  try {
    for (const [table, id, key] of [['edge_names', 'n', 'name'], ['store_paths', 'id', 'path']]) {
      db.exec(`
        CREATE TABLE ${table}_new(${id} INTEGER PRIMARY KEY, ${key} TEXT NOT NULL);
        INSERT INTO ${table}_new SELECT ${id},${key} FROM ${table} ORDER BY ${id};
        DROP TABLE ${table};
        ALTER TABLE ${table}_new RENAME TO ${table};
        CREATE INDEX ${table}_key ON ${table}(${textKey(key)});
        CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table}
          WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${textMatch(key, `NEW.${key}`)})
              OR EXISTS (SELECT 1 FROM ${table} WHERE ${id}=NEW.${id})
          BEGIN SELECT RAISE(ABORT,'dictionary key already exists'); END;
        CREATE TRIGGER ${table}_no_edit BEFORE UPDATE ON ${table}
          WHEN OLD.${id} IS NOT NEW.${id} OR OLD.${key} IS NOT NEW.${key}
          BEGIN SELECT RAISE(ABORT,'dictionary keys are immutable'); END;
      `);
    }
    // DROP TABLE deferred the old parent deletions even though both new
    // parents have the same IDs. Validate the references before clearing them.
    for (const table of ['node_rows', 'fact_lookup']) {
      if (db.prepare(`PRAGMA foreign_key_check(${table})`).get()) {
        throw new Error(`Invalid references after rebuilding ${table} dictionaries`);
      }
    }
  } finally {
    db.exec(`PRAGMA legacy_alter_table=${alter}; PRAGMA defer_foreign_keys=${defer}`);
  }
}
