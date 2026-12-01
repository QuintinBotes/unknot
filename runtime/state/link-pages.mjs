import { inflateRawSync } from 'node:zlib';
import { packExtractionPage, PAGE_BYTES } from './extraction-pages.mjs';
import { unpackCacheFacts } from './cache-payloads.mjs';

const MAX_FILES = 32;
const MIN_FILES = 8;

// Neighbouring linker records repeat repository paths, symbols and attributes.
export function linkPageWriter(db, write, { migrate = false } = {}) {
  const putPage = db.prepare('INSERT INTO extraction_pages(payload) VALUES(?)');
  let batch = [];
  let bytes = 0;
  const flush = () => {
    if (batch.length >= MIN_FILES) {
      const packed = packExtractionPage(Buffer.from(batch.map(({ json }) => json).join('\n')));
      const oldSize = migrate ? batch.reduce((sum, row) => sum + row.size, 0) : Infinity;
      if (packed.length + batch.length * 5 < oldSize) {
        const page = putPage.run(packed).lastInsertRowid;
        batch.forEach((row, slot) => write(row, page, String(slot)));
        batch = [];
      }
    }
    if (!migrate) for (const row of batch) write(row);
    batch = [];
    bytes = 0;
  };
  return {
    add(row) {
      const size = Buffer.byteLength(row.json);
      if (batch.length === MAX_FILES || bytes + size + Number(batch.length > 0) > PAGE_BYTES) flush();
      if (size > PAGE_BYTES) {
        if (!migrate) write(row);
        return;
      }
      bytes += size + Number(batch.length > 0);
      batch.push(row);
    },
    flush,
  };
}

export function migrateSingleLinkPages(db) {
  const groups = db.prepare(`SELECT DISTINCT f.adapter,f.config FROM file_rows f JOIN store_keys a ON a.id=f.adapter
    WHERE a.key LIKE '%:link' AND a.key<>'quality:link' AND f.adapter_version='3' AND f.extraction_page IS NULL
      AND (f.adapter,f.config)>(?,?) ORDER BY f.adapter,f.config LIMIT 1`);
  const read = db.prepare(`SELECT f.path AS id,p.path AS filename,${unpackCacheFacts('f.facts')} AS facts
    FROM file_rows f JOIN store_paths p ON p.id=f.path
    WHERE f.adapter=? AND f.config=? AND f.path>? AND f.adapter_version='3'
      AND f.extraction_page IS NULL AND typeof(f.facts)='blob' AND length(f.facts)<=?
    ORDER BY f.path LIMIT 32`);
  const put = db.prepare("UPDATE file_rows SET adapter_version='6',facts=?,extraction_page=? WHERE adapter=? AND path=?");
  let adapter = 0, config = 0;
  for (let group; (group = groups.get(adapter, config));) {
    ({ adapter, config } = group);
    const writer = linkPageWriter(db, (row, page, slot) => put.run(slot, page, adapter, row.id), { migrate: true });
    let after = 0;
    for (let batch; (batch = read.all(adapter, config, after, PAGE_BYTES + 65536)).length;) {
      after = batch.at(-1).id;
      for (const { id, filename, facts } of batch) {
        let value;
        // Oversized legacy rows remain readable in their original format.
        try { value = JSON.parse(inflateRawSync(facts, { maxOutputLength: PAGE_BYTES + 65536 })); } catch { continue; }
        if (!Array.isArray(value) || value.length !== 1 || value[0]?.[0] !== filename || value[0].length !== 2) continue;
        writer.add({ id, size: facts.length, json: JSON.stringify(value[0][1]) });
      }
    }
    writer.flush();
  }
}
