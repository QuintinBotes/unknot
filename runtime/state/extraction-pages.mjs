// Small per-file extraction results share an immutable compressed page. The original
// cache row still owns its validity metadata and selects one JSON line in that page.
import { inflateRawSync } from 'node:zlib';

export const PAGE_BYTES = 256 * 1024;

export function migrateExtractionPages(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='extraction_pages'").get()) return;
  db.exec(`
    CREATE TABLE extraction_pages(id INTEGER PRIMARY KEY AUTOINCREMENT, payload BLOB NOT NULL);
    ALTER TABLE file_index ADD COLUMN extraction_page INTEGER REFERENCES extraction_pages(id);
    CREATE INDEX extraction_members ON file_index(extraction_page) WHERE extraction_page IS NOT NULL;
    CREATE TRIGGER extraction_page_deleted AFTER DELETE ON file_index WHEN OLD.extraction_page IS NOT NULL BEGIN
      DELETE FROM extraction_pages WHERE id=OLD.extraction_page AND NOT EXISTS
        (SELECT 1 FROM file_index WHERE extraction_page=OLD.extraction_page);
    END;
    CREATE TRIGGER extraction_page_changed AFTER UPDATE OF extraction_page ON file_index
      WHEN OLD.extraction_page IS NOT NULL AND NEW.extraction_page IS NOT OLD.extraction_page BEGIN
      DELETE FROM extraction_pages WHERE id=OLD.extraction_page AND NOT EXISTS
        (SELECT 1 FROM file_index WHERE extraction_page=OLD.extraction_page);
    END;
  `);
}

const decode = (payload) => inflateRawSync(payload, { maxOutputLength: PAGE_BYTES }).toString('utf8').split('\n');
function member(page, slot) {
  const json = page.lines[slot];
  if (typeof json !== 'string') throw new Error('Invalid extraction cache page slot');
  return { json, sparse: page.sparse };
}

// The quality linker can pin a page after extraction retires one of its members.
// Count only extraction owners when deciding whether to repack a sparse page.
export function pageReader(db, onRead = () => {}) {
  const select = db.prepare(`SELECT payload, (SELECT COUNT(*) FROM file_index WHERE extraction_page=? AND adapter<>'quality:link') AS live
    FROM extraction_pages WHERE id=?`);
  // In census order neighbouring files usually read the same page. Keep at most
  // 16 pages (4 MiB of uncompressed JSON). IDs are never reused after publication.
  const pages = new Map();
  return (id, slot, supplied) => {
    let page = pages.get(id);
    if (!page) {
      const row = supplied ?? select.get(id, id);
      if (!row) return undefined;
      const lines = decode(row.payload);
      onRead();
      page = { lines, sparse: row.live * 2 < lines.length };
      if (pages.size === 16) pages.delete(pages.keys().next().value);
      pages.set(id, page);
    }
    return member(page, slot);
  };
}
