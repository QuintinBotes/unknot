// Interned cache keys (#145 M5). Every per-file cache row repeated its path, adapter name and a
// 71-byte config digest, and every link_refs row its two paths, in the row and again in each index.
// Paths (and link keys) live once in `store_paths`, adapter names and config digests once in
// `store_keys`; the rows hold their integer ids. `file_index` stays the SQL interface: a view whose
// INSTEAD OF triggers write the rows. Writes through a view report no `changes`.
//
// Trigger bodies add names with NOT EXISTS, never OR IGNORE: an outer INSERT OR REPLACE overrides an
// inner conflict policy, and replacing a name would give it a new id under the rows that use it.

import { packBlob, packCacheFacts, registerCachePayloads, unpackBlob, unpackCacheFacts } from './cache-payloads.mjs';
import { textMatch } from './dictionary-keys.mjs';

const id = (table, column, value) => `(SELECT id FROM ${table} WHERE ${column}=${value})`;
const pathMatch = (value, compact) => compact ? textMatch('path', value) : `path=${value}`;
const path = (value, compact) => `(SELECT id FROM store_paths WHERE ${pathMatch(value, compact)})`;
const key = (value) => id('store_keys', 'key', value);
const addPath = (value, compact) => `INSERT INTO store_paths(path) SELECT ${value} WHERE ${path(value, compact)} IS NULL;`;
const addKey = (value) => `INSERT INTO store_keys(key) SELECT ${value} WHERE NOT EXISTS (SELECT 1 FROM store_keys WHERE key=${value});`;
const addNames = (row, compact) => `${addPath(`${row}.path`, compact)} ${addKey(`${row}.adapter`)} ${addKey(`${row}.config_digest`)}`;

// A path no row names any more is dropped; link-state drops link keys the same way.
const unusedLegacyPath = `NOT EXISTS (SELECT 1 FROM file_rows WHERE path=store_paths.id)
  AND NOT EXISTS (SELECT 1 FROM link_refs WHERE from_p=store_paths.id)
  AND NOT EXISTS (SELECT 1 FROM link_refs WHERE to_p=store_paths.id)`;

export const UNUSED_PATH = `NOT EXISTS (SELECT 1 FROM file_rows WHERE path=store_paths.id)
  AND NOT EXISTS (SELECT 1 FROM link_ref_groups WHERE path=store_paths.id)
  AND NOT EXISTS (SELECT 1 FROM link_ref_dependents WHERE path=store_paths.id)`;

const fileRows = (rowid = false) => `
CREATE TABLE file_rows(
  adapter INTEGER NOT NULL, path INTEGER NOT NULL, adapter_version TEXT NOT NULL, config INTEGER NOT NULL,
  blob TEXT NOT NULL, facts TEXT NOT NULL, extraction_page INTEGER REFERENCES extraction_pages(id),
  PRIMARY KEY (adapter, path))${rowid ? '' : ' WITHOUT ROWID'};
CREATE INDEX file_rows_path ON file_rows(path);
CREATE INDEX extraction_members ON file_rows(extraction_page) WHERE extraction_page IS NOT NULL;
CREATE TRIGGER extraction_page_deleted AFTER DELETE ON file_rows WHEN OLD.extraction_page IS NOT NULL BEGIN
  DELETE FROM extraction_pages WHERE id=OLD.extraction_page AND NOT EXISTS
    (SELECT 1 FROM file_rows WHERE extraction_page=OLD.extraction_page);
END;
CREATE TRIGGER extraction_page_changed AFTER UPDATE OF extraction_page ON file_rows
  WHEN OLD.extraction_page IS NOT NULL AND NEW.extraction_page IS NOT OLD.extraction_page BEGIN
  DELETE FROM extraction_pages WHERE id=OLD.extraction_page AND NOT EXISTS
    (SELECT 1 FROM file_rows WHERE extraction_page=OLD.extraction_page);
END;
`;

const SCHEMA = `
CREATE TABLE store_paths(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
CREATE TABLE store_keys(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
${fileRows()}
`;

export const fileIndex = (packed = false, grouped = false, { compact = false, byPath = false } = {}) => {
  const view = byPath ? 'file_index_by_path' : 'file_index';
  return `
CREATE VIEW ${view} AS SELECT p.path AS path, a.key AS adapter, f.adapter_version, c.key AS config_digest,
  ${packed ? unpackBlob('f.blob') : 'f.blob'} AS blob, ${packed ? unpackCacheFacts('f.facts') : 'f.facts'} AS facts, f.extraction_page${byPath ? ', f.path AS path_id' : ''}
  FROM file_rows f JOIN store_keys a ON a.id=f.adapter JOIN store_paths p ON p.id=f.path JOIN store_keys c ON c.id=f.config;
CREATE TRIGGER ${view}_insert INSTEAD OF INSERT ON ${view} BEGIN
  ${addNames('NEW', compact)}
  INSERT INTO file_rows(adapter, path, adapter_version, config, blob, facts, extraction_page)
    VALUES (${key('NEW.adapter')}, ${path('NEW.path', compact)}, NEW.adapter_version, ${key('NEW.config_digest')}, ${packed ? packBlob('NEW.blob') : 'NEW.blob'},
      ${packed ? packCacheFacts('NEW.facts') : 'NEW.facts'}, NEW.extraction_page);
END;
CREATE TRIGGER ${view}_update INSTEAD OF UPDATE ON ${view} BEGIN
  ${addNames('NEW', compact)}
  UPDATE file_rows SET adapter=${key('NEW.adapter')}, path=${path('NEW.path', compact)}, adapter_version=NEW.adapter_version,
    config=${key('NEW.config_digest')}, blob=${packed ? packBlob('NEW.blob') : 'NEW.blob'},
    facts=${packed ? packCacheFacts('NEW.facts') : 'NEW.facts'}, extraction_page=NEW.extraction_page
    WHERE adapter=${key('OLD.adapter')} AND path=${path('OLD.path', compact)};
  DELETE FROM store_paths WHERE ${pathMatch('OLD.path', compact)} AND OLD.path IS NOT NEW.path AND ${grouped ? UNUSED_PATH : unusedLegacyPath};
END;
CREATE TRIGGER ${view}_delete INSTEAD OF DELETE ON ${view} BEGIN
  DELETE FROM file_rows WHERE adapter=${key('OLD.adapter')} AND path=${path('OLD.path', compact)};
  DELETE FROM store_paths WHERE ${pathMatch('OLD.path', compact)} AND ${grouped ? UNUSED_PATH : unusedLegacyPath};
END;
`;
};

/**
 * Migration 18: cache rows and link_refs by interned ids. The rows are copied, so nothing is mapped
 * again; a projection page's row moves to its section's adapter (projection-runs.mjs). Also drops
 * nodes_path, an index no query looks up by. Breaks: older releases write
 * file_index and link_refs as tables.
 */
export function migrateStoreKeys(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='file_rows'").get()) return;
  const pages = db.prepare("SELECT 1 FROM pragma_table_info('file_index') WHERE name='extraction_page'").get();
  db.exec(`
    ALTER TABLE file_index RENAME TO file_index_v1;
    DROP INDEX IF EXISTS file_index_adapter; DROP INDEX IF EXISTS extraction_members;
    DROP TRIGGER IF EXISTS extraction_page_deleted; DROP TRIGGER IF EXISTS extraction_page_changed;
    ALTER TABLE link_refs RENAME TO link_refs_v1; DROP INDEX IF EXISTS link_refs_to;
    ${SCHEMA}
    ${fileIndex()}
    CREATE TABLE link_refs(from_p INTEGER NOT NULL, adapter INTEGER NOT NULL, to_p INTEGER NOT NULL,
      PRIMARY KEY (from_p, adapter, to_p)) WITHOUT ROWID;
    CREATE INDEX link_refs_to ON link_refs(to_p, adapter);
    UPDATE file_index_v1 SET adapter='projection:page:'||substr(path,1,instr(path,':')-1), path=substr(path,instr(path,':')+1)
      WHERE adapter='projection:page' AND instr(path,':')>0;
    INSERT OR IGNORE INTO store_paths(path) SELECT path FROM file_index_v1;
    INSERT OR IGNORE INTO store_keys(key) SELECT adapter FROM file_index_v1 UNION SELECT config_digest FROM file_index_v1;
    INSERT INTO file_rows(adapter, path, adapter_version, config, blob, facts, extraction_page)
      SELECT a.id, p.id, v.adapter_version, c.id, v.blob, v.facts, ${pages ? 'v.extraction_page' : 'NULL'} FROM file_index_v1 v
      JOIN store_keys a ON a.key=v.adapter JOIN store_paths p ON p.path=v.path JOIN store_keys c ON c.key=v.config_digest;
    DROP TABLE file_index_v1;
    INSERT OR IGNORE INTO store_paths(path) SELECT from_p FROM link_refs_v1 UNION SELECT to_p FROM link_refs_v1;
    INSERT OR IGNORE INTO store_keys(key) SELECT DISTINCT adapter FROM link_refs_v1;
    INSERT INTO link_refs(from_p, adapter, to_p) SELECT f.id, a.id, t.id FROM link_refs_v1 r
      JOIN store_paths f ON f.path=r.from_p JOIN store_keys a ON a.key=r.adapter JOIN store_paths t ON t.path=r.to_p;
    DROP TABLE link_refs_v1;
    DROP INDEX IF EXISTS nodes_path;
  `);
}

export function packFileRows(db) {
  registerCachePayloads(db);
  db.exec(`
    DROP VIEW file_index;
    UPDATE file_rows SET blob=${packBlob('blob')}, facts=${packCacheFacts('facts')}
      WHERE (typeof(blob)='text' AND length(blob) IN (44,68,71)) OR typeof(blob)='blob'
        OR (typeof(facts)='text' AND length(CAST(facts AS BLOB))>=256)
        OR (typeof(facts)='blob' AND substr(facts,1,3)=x'ff554b');
    ${fileIndex(true)}
  `);
}

// WITHOUT ROWID index pages spill records above about 1 KiB on a 4 KiB
// database page. Link payloads frequently exceed that, wasting an overflow
// page each. A rowid table keeps up to about 4 KiB local.
export function migrateFileRows(db) {
  db.exec(`
    DROP VIEW file_index;
    DROP INDEX file_rows_path; DROP INDEX extraction_members;
    DROP TRIGGER extraction_page_deleted; DROP TRIGGER extraction_page_changed;
    ALTER TABLE file_rows RENAME TO file_rows_v19;
    ${fileRows(true)}
    INSERT INTO file_rows SELECT * FROM file_rows_v19;
    DROP TABLE file_rows_v19;
    ${fileIndex(true)}
  `);
}
