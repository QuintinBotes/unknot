// Ordered, named store migrations. Each is idempotent, runs inside the open-time transaction,
// and is recorded in `meta`: `migrations` (a JSON array of applied names), `schema_applied`
// (the highest applied id) and `schema_version`, which is what older runtimes check: the id of
// the newest applied migration that older runtimes cannot live with. Every release refuses a
// store whose `schema_version` is above what it knows, so an additive migration (a new column
// or table older code ignores) must not raise it: a running session's hooks are often a
// release behind the CLI, and a store they refuse locks that session out of its shell.
//
// Add a migration by appending to MIGRATIONS with the next id; never edit or reorder one that
// shipped. `up(db, ctx)` gets the raw DatabaseSync and the store's DDL text in `ctx.ddl`.
// `breaks: true` when releases without this migration can no longer read or write the store
// correctly (every migration states it). `always: true` re-runs it on every open (only for
// statements that are cheap and idempotent).

import { scheduleGraphAttributes } from './graph-attributes.mjs';
import { scheduleSourceRefs } from './fact-source-refs.mjs';
import { scheduleFactObjects } from './fact-objects.mjs';
import { migrateFactSources } from './fact-source-profiles.mjs';
import { migrateNodeFactAttributes } from './node-fact-attributes.mjs';
import { scheduleEdgeEvidence } from './edge-evidence.mjs';
import { scheduleEdgePacking } from './edge-endpoints.mjs';
import { compactExtractionPages, migrateExtractionPages } from './extraction-pages.mjs';
import { migrateFactObservations } from './fact-observations.mjs';
import { compactGraphFields, migrateCompactGraph, migrateFactKeysAndAttrs } from './compact-graph.mjs';
import { migrateLinkPayloads, migrateSharedPostings } from './link-payloads.mjs';
import { migrateSingleLinkPages } from './link-pages.mjs';
import { migrateLinkRefs } from './link-refs.mjs';
import { forgetFactPages, migrateExtractorVersions, migrateFactPages } from './fact-pages.mjs';
import { compactFindings } from './finding-payloads.mjs';
import { migrateFileRows, migrateStoreKeys } from './store-keys.mjs';
import { UnknotError } from '../core/errors.mjs';

// Edges keyed by (src, type, dst) in the table itself: the text id is computed, not stored, and the
// key doubles as the src index. The store's DDL and the `compact-edges` migration share it.
export const EDGES_TABLE = `CREATE TABLE IF NOT EXISTS edges (
  src TEXT NOT NULL, type TEXT NOT NULL, dst TEXT NOT NULL,
  attrs TEXT NOT NULL, label TEXT NOT NULL, fact_ids TEXT NOT NULL,
  id TEXT GENERATED ALWAYS AS (type || '|' || src || '|' || dst) VIRTUAL,
  PRIMARY KEY (src, type, dst)) WITHOUT ROWID;`;
export const EDGES_DDL = `${EDGES_TABLE}
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst, type);`;

export const MIGRATIONS = [
  // Everything before the runner existed: the full DDL, every statement `IF NOT EXISTS`.
  // Re-applying it on open is what adds tables and triggers introduced after a store was
  // created, so it stays `always`.
  {
    id: 1,
    name: 'initial-schema',
    breaks: true,
    always: true,
    up: (db, { ddl }) => {
      db.exec(ddl);
      if (db.prepare("SELECT type FROM sqlite_schema WHERE name='nodes'").get()?.type === 'table') {
        db.exec('CREATE INDEX IF NOT EXISTS nodes_type ON nodes(type)');
      }
    },
  },
  // A signature of each fact's content, so a map writes only the facts that changed (builder `project`).
  // Rows from before it have none, so the first map after the upgrade rewrites what differs.
  // Additive: older releases name their columns when they write facts, and leave it empty.
  { id: 2, name: 'facts-digest', breaks: false, up: (db) => { if (!db.prepare('PRAGMA table_info(facts)').all().some((c) => c.name === 'digest')) db.exec('ALTER TABLE facts ADD COLUMN digest TEXT'); } },
  // Compact edges (#88, FR-003): keyed by (src, type, dst) without a stored text id or a src index.
  // The rows are copied, so nothing needs a re-map. Breaks: older releases write the id column,
  // which is now computed.
  {
    id: 3,
    name: 'compact-edges',
    breaks: true,
    up: (db) => {
      if (db.prepare("SELECT type FROM sqlite_schema WHERE name='edges'").get()?.type === 'view') return;
      if (db.prepare('PRAGMA table_xinfo(edges)').all().some((c) => c.name === 'id' && c.hidden === 2)) {
        db.exec('CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst, type)');
        return;
      }
      db.exec('ALTER TABLE edges RENAME TO edges_v1; DROP INDEX IF EXISTS edges_src; DROP INDEX IF EXISTS edges_dst;');
      db.exec(EDGES_DDL);
      db.exec('INSERT OR IGNORE INTO edges(src, type, dst, attrs, label, fact_ids) SELECT src, type, dst, attrs, label, fact_ids FROM edges_v1; DROP TABLE edges_v1;');
    },
  },
  // Indexes of the facts table no query reads (#145): about a tenth of a large store, and work on every fact written.
  // Additive: an older release that creates them again on open loses nothing, and the next open here drops them.
  { id: 4, name: 'drop-unused-fact-indexes', breaks: false, up: (db) => db.exec('DROP INDEX IF EXISTS facts_subject; DROP INDEX IF EXISTS facts_path; DROP INDEX IF EXISTS facts_generation;') },
  // Why a finding was rejected (#147): wrong, not-worth or other. Rows from before it have none and
  // count as other. Additive: older releases name their columns when they write decisions.
  { id: 5, name: 'decision-reason', breaks: false, up: (db) => { if (!db.prepare('PRAGMA table_info(decisions)').all().some((c) => c.name === 'reason')) db.exec('ALTER TABLE decisions ADD COLUMN reason TEXT'); } },
  // Packed extraction results are written by map. Old runtimes would parse those
  // bytes as JSON. Index the per-adapter scans without repacking a project on open.
  // After interned-store-keys file_index is a view, keyed by adapter already.
  { id: 6, name: 'packed-extraction-cache', breaks: true, up: (db) => { if (db.prepare("SELECT type FROM sqlite_master WHERE name='file_index'").get()?.type !== 'view') db.exec('CREATE INDEX IF NOT EXISTS file_index_adapter ON file_index(adapter)'); } },
  { id: 7, name: 'shared-fact-observations', breaks: true, up: migrateFactObservations },
  { id: 8, name: 'compact-edge-endpoints', breaks: true, up: scheduleEdgePacking },
  { id: 9, name: 'grouped-extraction-results', breaks: true, up: migrateExtractionPages },
  { id: 10, name: 'shared-node-fact-attributes', breaks: false, up: migrateNodeFactAttributes },
  { id: 11, name: 'shared-fact-sources', breaks: false, up: migrateFactSources },
  { id: 12, name: 'shared-fact-objects', breaks: false, up: scheduleFactObjects },
  { id: 13, name: 'packed-edge-evidence', breaks: false, up: scheduleEdgeEvidence },
  { id: 14, name: 'relative-fact-source-refs', breaks: false, up: scheduleSourceRefs },
  { id: 15, name: 'shared-graph-attributes', breaks: false, up: scheduleGraphAttributes },
  // What each file's link read of other files (#145): a re-map links again the files a change reaches.
  // Additive: older releases neither read nor write it. Always: a dropped table comes back empty, and an empty table links in full.
  {
    id: 16,
    name: 'link-refs',
    breaks: false,
    always: true,
    up: (db) => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='link_ref_groups'").get()) return;
      db.exec(`CREATE TABLE IF NOT EXISTS link_refs (adapter TEXT NOT NULL, from_p TEXT NOT NULL, to_p TEXT NOT NULL,
        PRIMARY KEY (adapter, from_p, to_p)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS link_refs_to ON link_refs(adapter, to_p);`);
    },
  },
  // The projection pages holding facts about a node they are not named after (#145 M4): a re-map merges
  // a node again from its own page and these. Additive and always, like link-refs: a projection whose
  // stamp an older release replaced rebuilds it.
  {
    id: 17,
    name: 'fact-pages',
    breaks: false,
    always: true,
    up: (db) => db.exec(`CREATE TABLE IF NOT EXISTS fact_pages (anchor TEXT NOT NULL, page TEXT NOT NULL, PRIMARY KEY (anchor, page)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS fact_pages_page ON fact_pages(page);`),
  },
  // Cache rows and link_refs by interned path and key ids (#145 M5); file_index becomes a view.
  // Breaks: older releases write file_index and link_refs as tables.
  { id: 18, name: 'interned-store-keys', breaks: true, up: migrateStoreKeys },
  { id: 19, name: 'compact-graph-and-cache', breaks: true, up: migrateCompactGraph },
  {
    id: 20,
    name: 'packed-fact-keys-and-cache',
    breaks: true,
    up: (db) => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='edge_types'").get()) return;
      migrateFactKeysAndAttrs(db);
      migrateFileRows(db);
      migrateLinkPayloads(db);
    },
  },
  {
    id: 21,
    name: 'run-owner',
    breaks: false,
    up: (db) => {
      if (!db.prepare('PRAGMA table_info(runs)').all().some((c) => c.name === 'owner')) {
        db.exec('ALTER TABLE runs ADD COLUMN owner TEXT');
      }
    },
  },
  {
    id: 22,
    name: 'compact-store-references',
    breaks: true,
    up: (db) => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='edge_types'").get()) return;
      migrateLinkRefs(db);
      compactExtractionPages(db);
      migrateSharedPostings(db);
      migrateSingleLinkPages(db);
      compactFindings(db);
      compactGraphFields(db);
    },
  },
  { id: 23, name: 'paged-facts', breaks: true, up: migrateFactPages },
  // Facts keep their extractor's bare name, and the facts views add the version from `extractor_versions` (#622).
  // Older releases read the views as before; their fact ids differ, so their next map projects every fact again.
  { id: 24, name: 'extractor-versions', breaks: false, up: migrateExtractorVersions },
];

export const PENDING_VACUUM = 'store:pending-vacuum';

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].id;

/** The `schema_version` a store with these migrations applied should carry: see the header. */
export function compatLevel(names, migrations = MIGRATIONS) {
  return Math.max(1, ...migrations.filter((m) => m.breaks && names.has(m.name)).map((m) => m.id));
}

function readMeta(db) {
  const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!has) return { version: 0, applied: [] };
  const get = (k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value;
  let applied = [];
  try {
    applied = JSON.parse(get('migrations') ?? '[]');
  } catch {
    // an unreadable list is rebuilt below
  }
  return { version: Number(get('schema_version') ?? 0), applied };
}

/**
 * Bring `db` to the latest schema; returns the names newly recorded by this call.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ddl: string, migrations?: typeof MIGRATIONS, compact?: boolean}} ctx
 */
export function runMigrations(db, { ddl, migrations = MIGRATIONS, olderHooks = [], compact = false }) {
  const latest = migrations[migrations.length - 1].id;
  const refuse = (version) => {
    throw new UnknotError('UK_STATE_CONFLICT', `store schema ${version} is newer than this runtime supports (${latest}); upgrade Unknot`);
  };
  const before = readMeta(db);
  if (before.version > latest) refuse(before.version);
  if (!before.version && latest >= 23) db.exec('PRAGMA auto_vacuum=INCREMENTAL');
  const useTempFile = migrations.some((m) =>
    (m.name === 'compact-store-references' || m.name === 'paged-facts') && before.version < m.id && !before.applied.includes(m.name))
    && db.prepare('PRAGMA temp_store').get().temp_store === 2;
  if (useTempFile) db.exec('PRAGMA temp_store=FILE');
  const done = [];
  let began = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;
    // Read again under the lock: another process may have migrated since.
    const cur = readMeta(db);
    if (cur.version > latest) refuse(cur.version);
    const names = new Set(cur.applied);
    let changed = false;
    for (const m of migrations) {
      // A store from before names were recorded sits at version 1 with no list: its
      // migrations up to that version are already applied, only the record is missing.
      if (m.id <= cur.version && !names.has(m.name)) names.add(m.name), done.push(m.name);
      if (names.has(m.name) && !m.always) continue;
      // A migration older releases cannot live with waits while a session runs their hooks.
      const behind = m.breaks && !names.has(m.name) ? olderHooks.find((h) => !(h.schema >= m.id)) : null;
      if (behind) {
        throw new UnknotError('UK_STATE_CONFLICT', `this upgrade changes the project's store in a way the Unknot ${behind.version} hooks of a running session cannot read; reload plugins or start a new session there first, then run this again`);
      }
      m.up(db, { ddl });
      if (!names.has(m.name)) {
        names.add(m.name);
        done.push(m.name);
        changed = true;
      }
    }
    const put = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
    put.run('schema_version', String(compatLevel(names, migrations)));
    put.run('schema_applied', String(latest));
    put.run('migrations', JSON.stringify(migrations.filter((m) => names.has(m.name)).map((m) => m.name)));
    if (compact && cur.version > 0 && changed) put.run(PENDING_VACUUM, '1');
    db.exec('COMMIT');
  } catch (err) {
    if (began) db.exec('ROLLBACK');
    forgetFactPages(db);
    throw err;
  } finally {
    if (useTempFile) db.exec('PRAGMA temp_store=MEMORY');
  }
  return done;
}
