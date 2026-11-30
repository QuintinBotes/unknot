// A source reference often starts with the file path already present in a module
// or symbol ID. Keep the exact suffix, including its original line spelling.
import { factsView } from './fact-observations.mjs';
import { packFactRows } from './fact-row-packing.mjs';
import { NODE_ATTRS_SQL } from './node-fact-attributes.mjs';

const INSTALL = 'facts:install-source-tails';
const CURSOR = 'facts:pack-source-tails';
const MIN_PATH_LENGTH = 8;
const pathSQL = (subject) => {
  const colon = `instr(${subject},':')`;
  return `substr(${subject},${colon}+1,instr(${subject}||'#','#')-${colon}-1)`;
};

export const SOURCE_REF_SQL = `CASE WHEN f.source_tail IS NULL THEN f.source_ref ELSE ${pathSQL('f.subject')}||f.source_tail END`;

export function sourceTail(subject, ref) {
  if (typeof ref !== 'string' || ref.length < MIN_PATH_LENGTH) return null;
  const colon = subject.indexOf(':');
  const hash = subject.indexOf('#');
  if (colon < 0 || (hash >= 0 && hash <= colon)) return null;
  const path = subject.slice(colon + 1, hash < 0 ? undefined : hash);
  if (path.length < MIN_PATH_LENGTH || !ref.startsWith(path) || (ref.length !== path.length && ref[path.length] !== ':')) return null;
  if (subject.includes('\0') || ref.includes('\0')) return null;
  return ref.slice(path.length);
}

export function scheduleSourceRefs(db) {
  if (!db.prepare('PRAGMA table_info(fact_rows)').all().some((c) => c.name === 'source_tail')) {
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,'1')").run(INSTALL);
  }
}

export function packSourceRefs(store) {
  if (store.meta(INSTALL)) store.tx(() => {
    if (!store.meta(INSTALL)) return;
    store.db.exec(`
      ALTER TABLE fact_rows ADD COLUMN source_tail TEXT;
      DROP VIEW facts;
      ${factsView(NODE_ATTRS_SQL, true, true, SOURCE_REF_SQL)}
      CREATE TRIGGER fact_ref_subject AFTER UPDATE OF subject ON fact_rows
        WHEN NEW.subject IS NOT OLD.subject AND OLD.source_tail IS NOT NULL BEGIN
        UPDATE fact_rows SET source_ref=${pathSQL('OLD.subject')}||OLD.source_tail,source_tail=NULL
          WHERE rowid=NEW.rowid AND source_tail IS NOT NULL;
      END;
      CREATE TRIGGER fact_ref_inline AFTER UPDATE OF source_ref ON fact_rows
        WHEN OLD.source_tail IS NOT NULL AND NEW.source_tail IS OLD.source_tail BEGIN
        UPDATE fact_rows SET source_ref=NEW.source_ref,source_tail=NULL WHERE rowid=NEW.rowid;
      END;
      INSERT INTO meta(key,value) SELECT '${CURSOR}',CAST(max(rowid) AS TEXT)
        FROM fact_rows HAVING max(rowid) IS NOT NULL;
    `);
    store.run('DELETE FROM meta WHERE key=?', INSTALL);
  });
  packFactRows(store, CURSOR, (db) => {
    // The final equality checks the complete original text before discarding it.
    const pack = db.prepare(`WITH candidates AS MATERIALIZED (
        SELECT rowid AS n,source_ref,${pathSQL('subject')} AS path FROM fact_rows
        WHERE rowid BETWEEN ? AND ? AND source_tail IS NULL AND typeof(source_ref)='text'
          AND typeof(subject)='text' AND instr(subject,':')>0 AND instr(subject,char(0))=0 AND instr(source_ref,char(0))=0)
      UPDATE fact_rows AS f SET source_ref=NULL,source_tail=substr(c.source_ref,length(c.path)+1)
        FROM candidates c WHERE f.rowid=c.n AND length(c.path)>=${MIN_PATH_LENGTH}
          AND substr(c.source_ref,length(c.path)+1,1) IN ('',':')
          AND c.path||substr(c.source_ref,length(c.path)+1)=c.source_ref`);
    return (low, high) => pack.run(low, high);
  });
}
