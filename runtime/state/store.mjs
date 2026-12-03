// The local store (spec §23): one SQLite file per project, opened through node:sqlite so
// the plugin has no native dependency to install.
//
// Mutable entities carry `version` and are updated with compare-and-set (optimistic
// concurrency); the events table is append-only, enforced by triggers, and is the source
// of truth the other tables are projections of.

import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { UnknotError } from '../core/errors.mjs';
import { hooksSeen } from './hooks-seen.mjs';
import { registerCachePayloads } from './cache-payloads.mjs';
import { registerLinkRefs } from './link-refs.mjs';
import { registerGraphFields } from './graph-fields.mjs';
import { forgetFactPages, registerFactPages } from './fact-pages.mjs';
import { registerDictionaryKeys } from './dictionary-keys.mjs';
import { EDGES_TABLE, LATEST_SCHEMA_VERSION, PENDING_VACUUM, runMigrations } from './migrations.mjs';

// node:sqlite prints an ExperimentalWarning on load. Hooks and the MCP server share stderr
// with Claude Code, so the one known warning is dropped and every other passes through.
const originalEmitWarning = process.emitWarning;
process.emitWarning = function filtered(warning, ...rest) {
  const text = typeof warning === 'string' ? warning : warning?.message;
  if (typeof text === 'string' && text.includes('SQLite is an experimental feature')) return;
  return originalEmitWarning.call(this, warning, ...rest);
};
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const streaming = new Set();

export const STORE_SCHEMA_VERSION = LATEST_SCHEMA_VERSION;

export const DDL_V1 = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, schema_version TEXT NOT NULL, command TEXT NOT NULL, mode TEXT NOT NULL,
  state TEXT NOT NULL, scope TEXT NOT NULL, commit_sha TEXT, campaign_id TEXT, slice_id TEXT,
  actor TEXT NOT NULL, session_id TEXT, budget TEXT NOT NULL, usage TEXT NOT NULL,
  policy_digest TEXT, config_digest TEXT, started_at TEXT NOT NULL, ended_at TEXT, outcome TEXT,
  parent_run_id TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, schema_version TEXT NOT NULL,
  type TEXT NOT NULL, run_id TEXT, campaign_id TEXT, slice_id TEXT, actor TEXT NOT NULL,
  capability_id TEXT, scope TEXT, budget TEXT, policy_decision TEXT, payload TEXT NOT NULL,
  at TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL, signature TEXT);
CREATE TRIGGER IF NOT EXISTS events_append_only_u BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_append_only_d BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_append_only_i BEFORE INSERT ON events
  WHEN EXISTS (SELECT 1 FROM events WHERE seq = NEW.seq OR id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE INDEX IF NOT EXISTS events_run ON events(run_id);
CREATE INDEX IF NOT EXISTS events_slice ON events(slice_id);
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY, generation INTEGER NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
  predicate TEXT, object TEXT, attrs TEXT, source_type TEXT NOT NULL, source_ref TEXT,
  extractor TEXT NOT NULL, observed_at TEXT NOT NULL, commit_sha TEXT, confidence TEXT NOT NULL,
  scope TEXT, contradicts TEXT, path TEXT, expires_at TEXT);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, path TEXT, attrs TEXT NOT NULL,
  label TEXT NOT NULL, fact_ids TEXT NOT NULL);
${EDGES_TABLE}
CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, schema_version TEXT NOT NULL,
  kind TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL, priority REAL NOT NULL,
  body TEXT NOT NULL, first_seen_commit TEXT, last_seen_commit TEXT, last_run_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY, schema_version TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS slices (
  id TEXT PRIMARY KEY, campaign_id TEXT, schema_version TEXT NOT NULL, state TEXT NOT NULL,
  risk TEXT NOT NULL, body TEXT NOT NULL, slice_digest TEXT NOT NULL, worktree TEXT, branch TEXT,
  baseline_commit TEXT, diff_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS proof_obligations (
  id TEXT PRIMARY KEY, slice_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
  requires_human INTEGER NOT NULL, status TEXT NOT NULL, evidence_id TEXT,
  version INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS po_slice ON proof_obligations(slice_id);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY, obligation_id TEXT, slice_id TEXT, run_id TEXT NOT NULL,
  record TEXT NOT NULL, verdict TEXT NOT NULL, diff_hash TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, slice_id TEXT NOT NULL, stage TEXT NOT NULL, role TEXT NOT NULL,
  approver TEXT NOT NULL, key_fingerprint TEXT NOT NULL, binding TEXT NOT NULL,
  binding_hash TEXT NOT NULL, signature TEXT NOT NULL, expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL, revoked_at TEXT, revoked_reason TEXT);
CREATE INDEX IF NOT EXISTS approvals_slice ON approvals(slice_id);
CREATE TABLE IF NOT EXISTS lanes (
  id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, body TEXT NOT NULL, approver TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL, signature TEXT NOT NULL, expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL, revoked_at TEXT, revoked_reason TEXT);
CREATE INDEX IF NOT EXISTS lanes_campaign ON lanes(campaign_id);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY, body TEXT NOT NULL, approver TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL, signature TEXT NOT NULL, expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL, revoked_at TEXT, revoked_reason TEXT);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, finding_id TEXT, fingerprint TEXT NOT NULL, decision TEXT NOT NULL,
  rationale TEXT NOT NULL, actor TEXT NOT NULL, suppress_until TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS decisions_fp ON decisions(fingerprint);
CREATE TABLE IF NOT EXISTS artifacts (
  digest TEXT PRIMARY KEY, media_type TEXT, size INTEGER NOT NULL, encrypted INTEGER NOT NULL,
  created_at TEXT NOT NULL, run_id TEXT, label TEXT);
CREATE TABLE IF NOT EXISTS policy_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, operation TEXT NOT NULL,
  decision TEXT NOT NULL, reasons TEXT NOT NULL, policy_ids TEXT NOT NULL, risk TEXT,
  at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS file_index (
  path TEXT NOT NULL, adapter TEXT NOT NULL, adapter_version TEXT NOT NULL,
  config_digest TEXT NOT NULL, blob TEXT NOT NULL, facts TEXT NOT NULL,
  PRIMARY KEY (path, adapter));
CREATE TABLE IF NOT EXISTS capabilities (
  id TEXT PRIMARY KEY, run_id TEXT, agent_id TEXT, agent_type TEXT, grant_json TEXT NOT NULL,
  issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT);
CREATE INDEX IF NOT EXISTS capabilities_agent ON capabilities(agent_id);
CREATE TABLE IF NOT EXISTS counters (
  scope TEXT NOT NULL, name TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY (scope, name));
CREATE TABLE IF NOT EXISTS sequences (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, response TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkpoints (
  run_id TEXT NOT NULL, stage TEXT NOT NULL, cursor TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (run_id, stage));
CREATE TABLE IF NOT EXISTS derived (
  generation INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (generation, kind, key));
`;

// Tables whose rows are entities with a `version` column and a JSON `body`.
const VERSIONED = new Set(['runs', 'findings', 'campaigns', 'slices', 'proof_obligations']);

// A read-only open of a WAL database creates the -wal and -shm side files when it can, and fails
// when the directory is not writable. With no -wal file no writer is live, so the main file holds
// every commit and is read as immutable; with one, the live WAL is shared as before.
function openReadOnly(file) {
  if (file === ':memory:' || existsSync(`${file}-wal`)) return new DatabaseSync(file, { readOnly: true });
  const url = pathToFileURL(file);
  url.searchParams.set('immutable', '1');
  try {
    return new DatabaseSync(url, { readOnly: true });
  } catch {
    // shortcut: Node before 22.15 takes no URL and opens as before, side files and all; drop when engines is >=22.15.
    return new DatabaseSync(file, { readOnly: true });
  }
}

export class Store {
  /** @param {string} file absolute path, or ':memory:' */
  constructor(file, { readOnly = false } = {}) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.file = file;
    this.readOnly = readOnly;
    this.db = readOnly ? openReadOnly(file) : new DatabaseSync(file);
    this.depth = 0;
    registerCachePayloads(this.db);
    registerLinkRefs(this.db);
    registerGraphFields(this.db);
    registerFactPages(this.db);
    registerDictionaryKeys(this.db);
    // recursive_triggers makes REPLACE fire the delete trigger too.
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;');
    if (!readOnly) {
      const fresh = file !== ':memory:' && this.get('PRAGMA page_count').page_count === 0;
      if (file !== ':memory:' && !fresh) this.db.exec('PRAGMA journal_mode = WAL;');
      try {
        this.migrate();
        // The page map for incremental vacuum must be configured before WAL
        // initializes an empty database.
        if (fresh) this.db.exec('PRAGMA journal_mode = WAL;');
      } catch (err) {
        this.db.close();
        throw err;
      }
    }
  }

  migrate() {
    // Hooks of another release that ran here lately: a migration they cannot live with waits.
    const olderHooks = this.file === ':memory:' ? [] : hooksSeen(dirname(this.file));
    const done = runMigrations(this.db, { ddl: DDL_V1, olderHooks, compact: this.file !== ':memory:' });
    if (this.meta(PENDING_VACUUM)) this.compact();
    return done;
  }

  /** Reclaim free pages outside the write transaction. A pending upgrade survives a failed attempt. */
  compact() {
    if (this.file === ':memory:' || this.depth > 0) return false;
    const pending = this.meta(PENDING_VACUUM);
    const free = this.get('PRAGMA freelist_count').freelist_count;
    if (!pending && free * 4 <= this.get('PRAGMA page_count').page_count) return false;
    const timeout = this.get('PRAGMA busy_timeout').timeout;
    this.db.exec('PRAGMA busy_timeout=0');
    try {
      if (!pending) this.meta(PENDING_VACUUM, '1');
      const checkpoint = () => this.get('PRAGMA wal_checkpoint(TRUNCATE)').busy === 0;
      if (!checkpoint()) return false;
      if (this.get('PRAGMA auto_vacuum').auto_vacuum !== 2) {
        // One conversion for stores created without a page map. Checkpoint
        // first so the rebuild cannot pile its WAL on top of the upgrade's.
        this.db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM');
      } else {
        const batch = 4096;
        // Limit work per open/map. Each batch can leave at most a batch's
        // relocated pages and their parents in the WAL before checkpointing.
        for (let reclaimed = 0; reclaimed < Math.min(free, 16 * batch); reclaimed += batch) {
          this.db.exec(`PRAGMA incremental_vacuum(${batch})`);
          if (!checkpoint()) return false;
        }
      }
      if (!this.get('PRAGMA freelist_count').freelist_count && checkpoint()) {
        this.run('DELETE FROM meta WHERE key=?', PENDING_VACUUM);
      }
      return free > 0;
    } catch (err) {
      // Read/write contention, interruption or disk pressure can leave this for
      // the next open or map. SQLite rolls back an incomplete VACUUM.
      if ([5, 6, 9, 10, 13].includes(err.errcode & 255)) return false;
      throw err;
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${timeout}`);
    }
  }

  /** Idempotent; a closed store leaves the cache so the next openStore reopens the file. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    for (const [k, s] of open) if (s === this) open.delete(k);
  }

  get(sql, ...params) {
    return this.db.prepare(sql).get(...params) ?? null;
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  run(sql, ...params) {
    try {
      return this.db.prepare(sql).run(...params);
    } catch (err) {
      throw busyError(err, (sql) => this.get(sql));
    }
  }

  // Node 22.13 finalizes a statement nothing references while its rows stream ("statement has
  // been finalized", or a crash), and a generator local can be optimised away, so a module-level
  // Set holds it until the loop ends.
  *iterate(sql, ...params) {
    const statement = this.db.prepare(sql);
    streaming.add(statement);
    try {
      yield* statement.iterate(...params);
    } finally {
      streaming.delete(statement);
    }
  }

  /** Writers reserve the lock up front. A deferred reader shares a snapshot across statements. */
  tx(fn, { deferred = false } = {}) {
    const outer = this.depth === 0;
    const sp = `sp${this.depth}`;
    const begin = deferred ? 'BEGIN' : 'BEGIN IMMEDIATE';
    try {
      this.db.exec(outer ? begin : `SAVEPOINT ${sp}`);
    } catch (err) {
      throw busyError(err, (sql) => this.get(sql));
    }
    this.depth++;
    try {
      const result = fn(this);
      this.db.exec(outer ? 'COMMIT' : `RELEASE ${sp}`);
      return result;
    } catch (err) {
      this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      forgetFactPages(this.db);
      throw err;
    } finally {
      this.depth--;
    }
  }

  /** Stage a synchronous publication and wait for its supervisor before making it visible. */
  async checkedPublication(fn, check) {
    if (this.depth) throw new Error('a checked publication requires its own transaction');
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = fn();
      await check();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      forgetFactPages(this.db);
      throw err;
    } finally {
      this.depth--;
    }
  }

  meta(key, value) {
    if (value === undefined) return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
    this.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', key, String(value));
    return value;
  }

  /** Next id in a named sequence, formatted like `F-0001`. */
  nextId(prefix, width = 4) {
    return this.tx(() => {
      const row = this.get('SELECT value FROM sequences WHERE name = ?', prefix);
      const next = (row?.value ?? 0) + 1;
      this.run('INSERT OR REPLACE INTO sequences(name, value) VALUES (?, ?)', prefix, next);
      return `${prefix}-${String(next).padStart(width, '0')}`;
    });
  }

  /**
   * Compare-and-set update of a versioned entity. Throws UK_STATE_CONFLICT when someone
   * else wrote first, so a stale reader can never overwrite a newer decision.
   */
  update(table, id, expectedVersion, fields) {
    if (!VERSIONED.has(table)) throw new TypeError(`${table} is not a versioned table`);
    const cols = Object.keys(fields);
    // The logical findings view has INSTEAD OF triggers, which report zero changes.
    const packed = table === 'findings' && this.get("SELECT 1 FROM sqlite_schema WHERE name='finding_rows'");
    const assignments = cols.map((c) => `${assertIdent(c)} = ${packed && c === 'body' ? 'unknot_pack_attr(?)' : '?'}`).join(', ');
    const values = cols.map((c) => encode(fields[c]));
    const res = this.run(
      `UPDATE ${packed ? 'finding_rows' : table} SET ${assignments}${cols.length ? ', ' : ''}version = version + 1 WHERE id = ? AND version = ?`,
      ...values,
      id,
      expectedVersion,
    );
    if (res.changes !== 1) {
      const exists = this.get(`SELECT version FROM ${table} WHERE id = ?`, id);
      throw new UnknotError(
        exists ? 'UK_STATE_CONFLICT' : 'UK_NOT_FOUND',
        exists
          ? `${table} ${id} changed since it was read (expected version ${expectedVersion}, found ${exists.version})`
          : `${table} ${id} does not exist`,
        { details: { table, id, expected: expectedVersion, found: exists?.version ?? null } },
      );
    }
    return expectedVersion + 1;
  }

  insert(table, row) {
    const cols = Object.keys(row).map(assertIdent);
    this.run(
      `INSERT INTO ${assertIdent(table)} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      ...cols.map((c) => encode(row[c])),
    );
  }

  /** Increment a budget/usage counter and return the new value. */
  bump(scope, name, by = 1) {
    this.run(
      'INSERT INTO counters(scope, name, value) VALUES (?, ?, ?) ON CONFLICT(scope, name) DO UPDATE SET value = value + excluded.value',
      scope,
      name,
      by,
    );
    return this.get('SELECT value FROM counters WHERE scope = ? AND name = ?', scope, name).value;
  }

  counters(scope) {
    return Object.fromEntries(this.all('SELECT name, value FROM counters WHERE scope = ?', scope).map((r) => [r.name, r.value]));
  }
}

function assertIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new TypeError(`bad identifier ${name}`);
  return name;
}

function encode(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

export function parseJSONColumns(row, cols) {
  if (!row) return row;
  const out = { ...row };
  for (const c of cols) if (typeof out[c] === 'string') out[c] = JSON.parse(out[c]);
  return out;
}

const open = new Map();

/** SQLite's own words say neither which file nor what to do about it (result codes: 8 read-only, 11 corrupt, 14 cannot open, 26 not a database). */
/**
 * Another connection held the write lock past busy_timeout, usually a long map (#484): say so
 * and that a retry will work. UK_TOOL_FAILED keeps the guard hook failing closed for edits.
 */
function busyError(err, read) {
  const code = err?.code === 'ERR_SQLITE_ERROR' ? err.errcode & 0xff : 0;
  if (code !== 5 && code !== 6) return err;
  let holder = '';
  try {
    const run = read('SELECT id, command FROM runs WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1');
    if (run) holder = ` (run ${run.id}, ${run.command})`;
  } catch {
    // The runs table could not be read either: the message still says what to do.
  }
  return new UnknotError('UK_TOOL_FAILED', `the project state is busy: another Unknot command is writing it${holder}. Retry when it finishes; \`unknot status\` shows what is running`, { retryable: true, cause: err });
}

function storeError(err, file) {
  const code = err?.code === 'ERR_SQLITE_ERROR' ? err.errcode & 0xff : 0;
  // Opening for writing migrates under the write lock, so a long map elsewhere is met here.
  if (code === 5 || code === 6) {
    return busyError(err, (sql) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(sql).get();
      } finally {
        db.close();
      }
    });
  }
  if (code === 11 || code === 26) return new UnknotError('UK_INTEGRITY', `${file} is damaged (${err.message}): move it aside and run unknot map, or restore a backup (approvals and decisions are in it)`);
  if (code === 8 || code === 14) return new UnknotError('UK_TOOL_FAILED', `${file} cannot be written (${err.message}): make it and its directory writable for this user`);
  return err;
}

/** One Store per database file per process. */
export function openStore(file, opts) {
  const key = `${file}|${opts?.readOnly ? 'ro' : 'rw'}`;
  let s = open.get(key);
  if (!s) {
    try {
      s = new Store(file, opts);
    } catch (err) {
      throw storeError(err, file);
    }
    open.set(key, s);
  }
  return s;
}

export function closeAllStores() {
  for (const s of open.values()) s.close();
  open.clear();
}
