import { packCacheFacts, unpackCacheFacts } from './cache-payloads.mjs';

const columns = 'id,fingerprint,schema_version,kind,category,status,priority,body,first_seen_commit,last_seen_commit,last_run_id,created_at,updated_at,version'.split(',');

export function compactFindings(db) {
  db.exec('ALTER TABLE findings RENAME TO finding_rows');
  const boundary = db.prepare(`SELECT max(id) AS id FROM (
    SELECT rowid AS id FROM finding_rows WHERE rowid>? ORDER BY rowid LIMIT 512)`);
  const update = db.prepare(`UPDATE finding_rows SET body=${packCacheFacts('body')} WHERE rowid>? AND rowid<=?`);
  let after = Number.MIN_SAFE_INTEGER;
  for (let end; (end = boundary.get(after).id) !== null; after = end) {
    update.run(after, end);
  }
  db.exec(`
    CREATE VIEW findings AS SELECT ${columns.map((column) => column === 'body' ? `${unpackCacheFacts('body')} AS body` : column)} FROM finding_rows;
    CREATE TRIGGER findings_insert INSTEAD OF INSERT ON findings BEGIN
      INSERT INTO finding_rows(${columns}) VALUES(${columns.map((column) => {
        if (column === 'body') return packCacheFacts('NEW.body');
        if (column === 'version') return 'coalesce(NEW.version,1)';
        return `NEW.${column}`;
      })});
    END;
    CREATE TRIGGER findings_update INSTEAD OF UPDATE ON findings BEGIN
      UPDATE finding_rows SET ${columns.map((column) => `${column}=${column === 'body' ? packCacheFacts('NEW.body') : `NEW.${column}`}`)}
        WHERE id=OLD.id;
    END;
    CREATE TRIGGER findings_delete INSTEAD OF DELETE ON findings BEGIN
      DELETE FROM finding_rows WHERE id=OLD.id;
    END;
  `);
}
