import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { compatLevel, MIGRATIONS, LATEST_SCHEMA_VERSION, PENDING_VACUUM, runMigrations } from '../../../runtime/state/migrations.mjs';
import { packEdgeEndpoints } from '../../../runtime/state/edge-endpoints.mjs';
import { packFactObjects } from '../../../runtime/state/fact-objects.mjs';
import { packFactSources } from '../../../runtime/state/fact-source-profiles.mjs';
import { NODE_ATTRS_SQL, packNodeFactAttributes } from '../../../runtime/state/node-fact-attributes.mjs';
import { factsView, packInlineObservations } from '../../../runtime/state/fact-observations.mjs';
import { DDL_V1, Store } from '../../../runtime/state/store.mjs';
import { SCHEMA_18, Schema18Store } from '../../helpers/schema-18-store.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { searchText } from '../../../runtime/graph/search.mjs';
import { linkFileCache } from '../../../runtime/graph/link-file-cache.mjs';
import { storedExtractions } from '../../../runtime/state/extraction-cache.mjs';
import { qualityPayloads } from '../../../runtime/state/link-payloads.mjs';
import { PAGE_BYTES } from '../../../runtime/state/extraction-pages.mjs';
import { encodeExtraction } from '../../../runtime/state/extraction-cache.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

const SCHEMA_19 = MIGRATIONS.filter(({ id }) => id <= 19);
class Schema19Store extends Store {
  migrate() {
    return runMigrations(this.db, { ddl: DDL_V1, migrations: SCHEMA_19 });
  }
}

const SCHEMA_20 = MIGRATIONS.filter(({ id }) => id <= 20);
class Schema20Store extends Store {
  migrate() {
    return runMigrations(this.db, { ddl: DDL_V1, migrations: SCHEMA_20 });
  }
}

const SCHEMA_22 = MIGRATIONS.filter(({ id }) => id <= 22);
class Schema22Store extends Store {
  migrate() {
    return runMigrations(this.db, { ddl: DDL_V1, migrations: SCHEMA_22 });
  }
}

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const tmp = () => mkTmp(join(tmpdir(), 'uk-mig-'));
const meta = (db, k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value;

// A store as releases before interned-store-keys (#145 M5) left it: file_index and link_refs as tables.
function revertStoreKeys(db) {
  db.exec(`CREATE TABLE file_index_t (path TEXT NOT NULL, adapter TEXT NOT NULL, adapter_version TEXT NOT NULL,
      config_digest TEXT NOT NULL, blob TEXT NOT NULL, facts TEXT NOT NULL, extraction_page INTEGER REFERENCES extraction_pages(id),
      PRIMARY KEY (path, adapter));
    INSERT INTO file_index_t SELECT * FROM file_index;
    CREATE TABLE link_refs_t (adapter TEXT NOT NULL, from_p TEXT NOT NULL, to_p TEXT NOT NULL, PRIMARY KEY (adapter, from_p, to_p)) WITHOUT ROWID;
    INSERT INTO link_refs_t SELECT a.key, f.path, t.path FROM link_refs r JOIN store_keys a ON a.id=r.adapter
      JOIN store_paths f ON f.id=r.from_p JOIN store_paths t ON t.id=r.to_p;
    DROP VIEW file_index; DROP TABLE file_rows; DROP TABLE link_refs; DROP TABLE store_paths; DROP TABLE store_keys;
    ALTER TABLE file_index_t RENAME TO file_index; ALTER TABLE link_refs_t RENAME TO link_refs;
    CREATE INDEX file_index_adapter ON file_index(adapter);
    CREATE INDEX extraction_members ON file_index(extraction_page) WHERE extraction_page IS NOT NULL;
    CREATE TRIGGER extraction_page_deleted AFTER DELETE ON file_index WHEN OLD.extraction_page IS NOT NULL BEGIN
      DELETE FROM extraction_pages WHERE id=OLD.extraction_page AND NOT EXISTS (SELECT 1 FROM file_index WHERE extraction_page=OLD.extraction_page);
    END;
    CREATE TRIGGER extraction_page_changed AFTER UPDATE OF extraction_page ON file_index
      WHEN OLD.extraction_page IS NOT NULL AND NEW.extraction_page IS NOT OLD.extraction_page BEGIN
      DELETE FROM extraction_pages WHERE id=OLD.extraction_page AND NOT EXISTS (SELECT 1 FROM file_index WHERE extraction_page=OLD.extraction_page);
    END;
    CREATE INDEX link_refs_to ON link_refs(adapter, to_p);`);
  const names = JSON.parse(meta(db, 'migrations')).filter((n) => n !== 'interned-store-keys');
  db.prepare("UPDATE meta SET value=? WHERE key='migrations'").run(JSON.stringify(names));
  db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(String(compatLevel(new Set(names))));
  db.prepare("UPDATE meta SET value='17' WHERE key='schema_applied'").run();
}

function restoreSourceSchema10(db) {
  db.exec('DROP VIEW facts; ALTER TABLE fact_rows DROP COLUMN source_profile; DROP TABLE fact_source_profiles');
  db.exec(factsView(NODE_ATTRS_SQL));
}

function restoreNodeFactSchema9(db) {
  restoreSourceSchema10(db);
  db.exec('DROP VIEW facts; DROP TRIGGER node_attrs_delete; DROP TRIGGER node_attrs_update; DROP TRIGGER node_attrs_replace; ALTER TABLE fact_rows DROP COLUMN node_attrs;');
  db.exec(factsView());
}

function restoreInlineFacts(db) {
  restoreNodeFactSchema9(db);
  db.exec('DROP VIEW facts');
  db.exec('DROP INDEX facts_observation; ALTER TABLE fact_rows DROP COLUMN observation_id; ALTER TABLE fact_rows RENAME TO facts; DROP TABLE fact_observations;');
}

test('a fresh store records the schema version and applied names', () => {
  const dir = tmp();
  const s = new Store(join(dir, 's.db'));
  assert.equal(s.meta('schema_version'), '23', 'paged facts require schema 23');
  assert.equal(s.meta('schema_applied'), String(LATEST_SCHEMA_VERSION));
  assert.deepEqual(JSON.parse(s.meta('migrations')), MIGRATIONS.map((m) => m.name));
  s.close();
  rmSync(dir, { recursive: true });
});

test('adding run ownership leaves earlier active runs and their budgets intact', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  const old = new DatabaseSync(file);
  runMigrations(old, { ddl: DDL_V1, migrations: MIGRATIONS.filter(({ id }) => id <= 20) });
  old.prepare(`INSERT INTO runs (id, schema_version, command, mode, state, scope, actor, budget, usage, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('run-old', '1.0', 'map', 'observe', 'ACTIVE', '[]', 'human:test', '{"max_files_read":5}', '{}', '2026-01-01T00:00:00Z');
  old.prepare('INSERT INTO counters (scope, name, value) VALUES (?, ?, ?)').run('run-old', 'files_read', 4);
  old.close();

  const s = new Store(file);
  const run = s.get('SELECT owner, ended_at, budget FROM runs WHERE id = ?', 'run-old');
  assert.equal(run.owner, null);
  assert.equal(run.ended_at, null);
  assert.deepEqual(JSON.parse(run.budget), { max_files_read: 5 });
  assert.deepEqual(s.counters('run-old'), { files_read: 4 });
  assert.equal(s.meta('schema_version'), '23');
  s.close();
  rmSync(dir, { recursive: true });
});

test('a store from before names were recorded (version 1, no list) is named, not rebuilt', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  const old = new DatabaseSync(file);
  runMigrations(old, { ddl: DDL_V1, migrations: MIGRATIONS.slice(0, 1) });
  old.exec("INSERT INTO sequences(name, value) VALUES ('keep', 7)");
  old.exec("DELETE FROM meta WHERE key = 'migrations'");
  old.close();
  const again = new Store(file);
  assert.equal(again.get("SELECT value FROM sequences WHERE name = 'keep'").value, 7);
  assert.deepEqual(JSON.parse(again.meta('migrations')), MIGRATIONS.map((m) => m.name));
  again.close();
  rmSync(dir, { recursive: true });
});

test('migrations run in order, once, in one transaction that rolls back whole on failure', () => {
  const db = new DatabaseSync(':memory:');
  const ddl = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);';
  const calls = [];
  const list = [
    { id: 1, name: 'one', always: true, up: (d, c) => (calls.push('one'), d.exec(c.ddl)) },
    { id: 2, name: 'two', up: (d) => (calls.push('two'), d.exec('CREATE TABLE t2 (x)')) },
  ];
  assert.deepEqual(runMigrations(db, { ddl, migrations: list }), ['one', 'two']);
  assert.deepEqual(runMigrations(db, { ddl, migrations: list }), []);
  assert.deepEqual(calls, ['one', 'two', 'one'], 'only the always-migration repeats');
  assert.equal(meta(db, 'schema_applied'), '2');

  const boom = (d) => {
    d.exec('CREATE TABLE t3 (x)');
    throw new Error('boom');
  };
  assert.throws(() => runMigrations(db, { ddl, migrations: [...list, { id: 3, name: 'three', up: boom }] }), /boom/);
  assert.equal(meta(db, 'schema_applied'), '2');
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 't3'").get(), undefined, 'the partial migration is rolled back');
  db.close();
});

test('a store newer than the runtime is refused and left untouched', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  new Store(file).close();
  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run();
  raw.close();
  assert.throws(() => new Store(file), (e) => e.code === 'UK_STATE_CONFLICT' && /newer than this runtime/.test(e.message));
  const check = new DatabaseSync(file);
  assert.equal(meta(check, 'schema_version'), '999');
  check.close();
  rmSync(dir, { recursive: true });
});

test('every migration states whether releases without it can still use the store', () => {
  for (const m of MIGRATIONS) assert.equal(typeof m.breaks, 'boolean', m.name);
});

test('additive migrations keep schema_version where older releases accept it; a store raised by 0.2.0 is lowered again', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  // 0.2.0 recorded the highest applied id, which 0.1.15 (it accepts schema_version <= 1) refused.
  const db = new DatabaseSync(file);
  const previous = MIGRATIONS.filter((m) => m.id <= 2);
  runMigrations(db, { ddl: DDL_V1, migrations: previous });
  db.prepare("UPDATE meta SET value = ? WHERE key = 'migrations'").run(JSON.stringify(previous.map((m) => m.name)));
  db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
  runMigrations(db, { ddl: '', migrations: previous });
  assert.equal(meta(db, 'schema_version'), '1', 'facts-digest is additive');
  db.close();
  const s = new Store(file);
  assert.equal(s.meta('schema_version'), '23', 'raised by migrations that change the stored representation');
  assert.ok(s.all('PRAGMA table_info(facts)').some((c) => c.name === 'digest'));
  s.close();
  rmSync(dir, { recursive: true });
});

test('a migration older releases cannot live with waits while their hooks ran recently, then raises schema_version', () => {
  const ddl = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);';
  const migrations = [
    { id: 1, name: 'base', breaks: true, up: (db) => db.exec(ddl) },
    { id: 2, name: 'additive', breaks: false, up: () => {} },
    { id: 3, name: 'reshape', breaks: true, up: () => {} },
  ];
  const db = new DatabaseSync(':memory:');
  runMigrations(db, { ddl, migrations: migrations.slice(0, 2) });
  assert.equal(meta(db, 'schema_version'), '1');
  assert.throws(() => runMigrations(db, { ddl, migrations, olderHooks: [{ version: '0.2.1', schema: 2 }] }), (e) => e.code === 'UK_STATE_CONFLICT' && /Unknot 0\.2\.1 hooks of a running session.*reload plugins or start a new session/.test(e.message));
  assert.equal(meta(db, 'schema_version'), '1', 'nothing changed');
  runMigrations(db, { ddl, migrations, olderHooks: [{ version: '0.3.0', schema: 3 }] });
  assert.equal(meta(db, 'schema_version'), '3');
  assert.equal(meta(db, 'schema_applied'), '3');
});

test('compact-edges rebuilds a store written before it: same rows, same ids, no stored id or src index (#88)', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  new Schema18Store(file).close();
  // The edges table as releases up to 0.4.0 created it, with rows, recorded as migrated to facts-digest.
  const db = new DatabaseSync(file);
  db.exec(`DROP TABLE edges;
    CREATE TABLE edges (id TEXT PRIMARY KEY, type TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, attrs TEXT NOT NULL, label TEXT NOT NULL, fact_ids TEXT NOT NULL);
    CREATE INDEX edges_src ON edges(src, type);
    CREATE INDEX edges_dst ON edges(dst, type);`);
  const rows = [['IMPORTS', 'module:a|b.js', 'module:c.js'], ['CALLS', 'module:a.js', 'module:c.js'], ['IMPORTS', 'module:a.js', 'dependency:x']];
  for (const [type, src, dst] of rows) db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?, ?)').run(`${type}|${src}|${dst}`, type, src, dst, '{"count":1}', 'observed', '["f-1"]');
  db.prepare("UPDATE meta SET value = ? WHERE key = 'migrations'").run(JSON.stringify(['initial-schema', 'facts-digest']));
  db.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
  db.close();

  const s = new Schema18Store(file);
  assert.equal(s.meta('schema_version'), '18');
  assert.ok(JSON.parse(s.meta('migrations')).includes('compact-edges'));
  const want = rows.map(([type, src, dst]) => ({ id: `${type}|${src}|${dst}`, type, src, dst, attrs: '{"count":1}', label: 'observed', fact_ids: '["f-1"]' })).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(s.all('SELECT id, type, src, dst, attrs, label, fact_ids FROM edges ORDER BY id').map((r) => ({ ...r })), want);
  assert.equal(s.all('PRAGMA table_xinfo(edges)').find((c) => c.name === 'id').hidden, 2, 'the id is computed, not stored');
  assert.deepEqual(s.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edges' AND sql IS NOT NULL").map((r) => r.name), ['edges_dst']);
  assert.ok(!s.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'edges_v1'"));
  // An edge is replaced by its key.
  s.run("INSERT OR REPLACE INTO edges(type, src, dst, attrs, label, fact_ids) VALUES ('CALLS', 'module:a.js', 'module:c.js', '{}', 'inferred', '[]')");
  assert.equal(s.get("SELECT label FROM edges WHERE id = 'CALLS|module:a.js|module:c.js'").label, 'inferred');
  assert.equal(s.get('SELECT COUNT(*) AS n FROM edges').n, 3);
  s.close();
  const again = new Schema18Store(file);
  assert.equal(again.get('SELECT COUNT(*) AS n FROM edges').n, 3, 'opening again changes nothing');
  again.close();
  rmSync(dir, { recursive: true });
});

test('drop-unused-fact-indexes removes the facts indexes no query reads, without raising schema_version (#145)', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  const factIndexes = (s) => s.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'fact_rows' AND sql IS NOT NULL ORDER BY name").map((r) => r.name);
  const fresh = new Schema18Store(file);
  assert.deepEqual(factIndexes(fresh), ['facts_object', 'facts_observation'], 'a new store never has them');
  fresh.close();
  // A store an older release opened last: it created them again and left the name out of the list.
  const db = new DatabaseSync(file);
  restoreInlineFacts(db);
  db.exec('CREATE INDEX facts_subject ON facts(subject); CREATE INDEX facts_path ON facts(path); CREATE INDEX facts_generation ON facts(generation);');
  db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
  db.prepare("UPDATE meta SET value = ? WHERE key = 'migrations'").run(JSON.stringify(['initial-schema', 'facts-digest', 'compact-edges']));
  runMigrations(db, { ddl: '', migrations: MIGRATIONS.filter((m) => m.id <= 4) });
  assert.equal(meta(db, 'schema_version'), '3', 'dropping indexes was additive');
  db.close();
  const s = new Schema18Store(file);
  assert.deepEqual(factIndexes(s), ['facts_object', 'facts_observation']);
  assert.ok(JSON.parse(s.meta('migrations')).includes('drop-unused-fact-indexes'));
  s.close();
  rmSync(dir, { recursive: true });
});

test('decision-reason adds the column to a store written before it; old rejections read as other (#147)', async () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  new Schema18Store(file).close();
  // The decisions table as releases up to 0.5 created it, with one rejection, recorded as migrated to drop-unused-fact-indexes.
  const db = new DatabaseSync(file);
  db.exec(`DROP TABLE decisions;
    CREATE TABLE decisions (id TEXT PRIMARY KEY, finding_id TEXT, fingerprint TEXT NOT NULL, decision TEXT NOT NULL,
      rationale TEXT NOT NULL, actor TEXT NOT NULL, suppress_until TEXT, at TEXT NOT NULL);`);
  db.prepare("INSERT INTO decisions VALUES ('D-0001', 'F-0001', 'fp-1', 'reject', 'not for this codebase', 'human:x', NULL, '2026-01-01T00:00:00Z')").run();
  db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
  db.prepare("UPDATE meta SET value = ? WHERE key = 'migrations'").run(JSON.stringify(['initial-schema', 'facts-digest', 'compact-edges', 'drop-unused-fact-indexes']));
  runMigrations(db, { ddl: '', migrations: MIGRATIONS.filter((m) => m.id <= 5) });
  assert.equal(meta(db, 'schema_version'), '3', 'adding decision reasons was additive');
  db.close();

  const s = new Schema18Store(file);
  assert.ok(JSON.parse(s.meta('migrations')).includes('decision-reason'));
  assert.equal(s.get("SELECT reason FROM decisions WHERE id = 'D-0001'").reason, null);
  const { rejectReasons } = await import('../../../runtime/diagnose/engine.mjs');
  assert.equal(rejectReasons({ store: s }).get('fp-1'), 'other');
  // An older release names its columns and leaves the reason empty.
  s.run("INSERT INTO decisions(id, finding_id, fingerprint, decision, rationale, actor, suppress_until, at) VALUES ('D-0002', NULL, 'fp-2', 'reject', 'still not for us', 'human:x', NULL, '2026-01-02T00:00:00Z')");
  assert.equal(rejectReasons({ store: s }).get('fp-2'), 'other');
  s.close();
  rmSync(dir, { recursive: true });
});

test('schema 6 preserves cache rows on open and older runtimes refuse the upgraded store', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  const previous = MIGRATIONS.filter((m) => m.id < 6);
  const old = new Schema18Store(file);
  revertStoreKeys(old.db);
  old.run("UPDATE meta SET value=? WHERE key='migrations'", JSON.stringify(previous.map((m) => m.name)));
  old.run("UPDATE meta SET value='3' WHERE key='schema_version'");
  old.run("UPDATE meta SET value='5' WHERE key='schema_applied'");
  old.run('DROP INDEX file_index_adapter');
  const value = [{ name: '測試🚀'.repeat(180) }];
  const json = JSON.stringify(value);
  const insert = old.db.prepare("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES('sample',?,'1','options','commit',?)");
  for (const [id, payload] of [['one', json], ['two', '[]'], ['three', '[1]'], ['discover:uses', json], ['generic:link', Buffer.from([1, 2])]]) insert.run(id, payload);
  old.close();
  const db = new DatabaseSync(file);
  assert.throws(() => runMigrations(db, { ddl: '', olderHooks: [{ version: 'before-packed-cache', schema: 5 }] }), /reload plugins/);
  assert.equal(meta(db, 'schema_version'), '3');
  assert.equal(db.prepare("SELECT typeof(facts) AS type FROM file_index WHERE adapter='one'").get().type, 'text');
  runMigrations(db, { ddl: '', migrations: MIGRATIONS.filter((m) => m.id <= 6) });
  assert.equal(meta(db, 'schema_version'), '6');
  assert.throws(() => runMigrations(db, { ddl: '', migrations: previous }), /schema 6 is newer/);
  db.close();
  const migrated = new Schema18Store(file);
  const read = (id) => migrated.get("SELECT facts FROM file_index WHERE path='sample' AND adapter=? AND adapter_version='1' AND config_digest='options' AND blob='commit'", id).facts;
  assert.equal(read('one'), json);
  assert.equal(migrated.get("SELECT type FROM sqlite_master WHERE name='file_index'").type, 'view', 'kept by interned keys (schema 18)');
  assert.equal(read('two'), '[]');
  assert.equal(read('three'), '[1]');
  assert.equal(read('discover:uses'), json);
  assert.deepEqual([...read('generic:link')], [1, 2]);
  assert.deepEqual(migrated.migrate(), []);
  assert.equal(read('one'), json);
  migrated.close();
  rmSync(dir, { recursive: true });
});

test('legacy fact provenance survives opening, an interrupted conversion, and resuming with distinct commits at the same time', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  new Schema18Store(file).close();
  const db = new DatabaseSync(file);
  restoreInlineFacts(db);
  const previous = MIGRATIONS.filter((m) => m.id < 7);
  db.prepare("UPDATE meta SET value=? WHERE key='migrations'").run(JSON.stringify(previous.map((m) => m.name)));
  db.exec("UPDATE meta SET value='6' WHERE key IN ('schema_version','schema_applied')");
  const insert = db.prepare("INSERT INTO facts(id,generation,kind,subject,source_type,extractor,observed_at,commit_sha,confidence) VALUES(?,1,'node','module:a','ast','adapter',?,?, 'high')");
  db.exec('BEGIN');
  for (let i = 0; i < 5002; i++) insert.run('F-' + i, '2026-10-01', [null, '', 'abc'][i % 3]);
  db.exec('COMMIT');
  const query = 'SELECT * FROM facts ORDER BY id';
  const original = db.prepare(query).all();
  assert.throws(() => runMigrations(db, { ddl: '', olderHooks: [{ version: 'old', schema: 6 }] }), /reload plugins/);
  db.close();

  const migrated = new Schema18Store(file);
  assert.deepEqual(migrated.all(query), original);
  assert.equal(migrated.get('SELECT count(*) AS n FROM fact_observations').n, 0);
  // Abort the second transaction. The first chunk is durable and every public row stays readable.
  migrated.db.exec("CREATE TRIGGER stop_pack BEFORE UPDATE OF observation_id ON fact_rows WHEN OLD.id='F-0' BEGIN SELECT RAISE(ABORT,'interrupt conversion'); END;");
  assert.throws(() => packInlineObservations(migrated), /interrupt conversion/);
  assert.equal(migrated.get('SELECT count(*) AS n FROM fact_rows WHERE observation_id IS NULL').n, 2);
  assert.deepEqual(migrated.all(query), original);
  migrated.db.exec('DROP TRIGGER stop_pack');
  migrated.close();

  const again = new Schema18Store(file);
  packInlineObservations(again);
  assert.deepEqual(again.all(query), original);
  assert.equal(again.get('SELECT count(*) AS n FROM fact_observations').n, 3);
  assert.equal(again.get('SELECT count(*) AS n FROM fact_rows WHERE observation_id IS NULL').n, 0);
  assert.equal(again.meta('facts:inline-through'), null);
  assert.throws(() => runMigrations(again.db, { ddl: '', migrations: previous }), /schema 18 is newer/);
  again.close();
  rmSync(dir, { recursive: true });
});

test('schema 8 keeps every edge through a failed rebuild and retry, and maintains names when edges move', () => {
  const dir = tmp();
  const file = join(dir, 's.db');
  new Schema18Store(file).close();
  const db = new DatabaseSync(file);
  const earlier = MIGRATIONS.filter((m) => m.id < 8);
  db.prepare("UPDATE meta SET value=? WHERE key='migrations'").run(JSON.stringify(earlier.map((m) => m.name)));
  db.exec("UPDATE meta SET value='7' WHERE key IN ('schema_version','schema_applied'); DELETE FROM meta WHERE key='edges:pack-endpoints'");
  const add = db.prepare("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'CALLS',?,'{}','observed','[]')");
  for (const [src, dst] of [['a|b', '名'], ['名', 'a|b'], ['名', '名'], ['extra', '🪢']]) add.run(src, dst);
  const sql = 'SELECT * FROM edges ORDER BY id,src,dst';
  const original = db.prepare(sql).all();
  assert.throws(() => runMigrations(db, { ddl: '', olderHooks: [{ version: 'earlier', schema: 7 }] }), /reload plugins/);
  db.close();

  const store = new Schema18Store(file);
  assert.deepEqual(store.all(sql), original);
  assert.equal(store.get("SELECT type FROM sqlite_master WHERE name='edges'").type, 'table');
  store.db.exec("CREATE TRIGGER interrupt_edge_pack BEFORE DELETE ON meta WHEN OLD.key='edges:pack-endpoints' BEGIN SELECT RAISE(ABORT,'interrupt edge packing'); END;");
  assert.throws(() => packEdgeEndpoints(store), /interrupt edge packing/);
  assert.deepEqual(store.all(sql), original);
  assert.equal(store.get("SELECT type FROM sqlite_master WHERE name='edge_rows'"), null);
  store.db.exec('DROP TRIGGER interrupt_edge_pack');
  store.close();

  const again = new Schema18Store(file);
  packEdgeEndpoints(again);
  assert.equal(again.get("SELECT type FROM sqlite_master WHERE name='edges'").type, 'view');
  assert.deepEqual(again.all(sql), original);
  const names = () => again.all('SELECT name FROM edge_names ORDER BY name').map((r) => r.name);
  assert.deepEqual(names(), ['a|b', 'extra', '名', '🪢']);
  again.run("UPDATE edges SET src='new',dst='名',label='inferred' WHERE src='extra'");
  assert.deepEqual(names(), ['a|b', 'new', '名']);
  again.run("INSERT OR REPLACE INTO edges(src,type,dst,attrs,label,fact_ids) VALUES('new','CALLS','名','{}','observed','[]')");
  again.run("INSERT OR IGNORE INTO edges(src,type,dst,attrs,label,fact_ids) VALUES('ignored','CALLS','名',NULL,'observed','[]')");
  assert.equal(again.get("SELECT label FROM edges WHERE id='CALLS|new|名'").label, 'observed');
  assert.deepEqual(names(), ['a|b', 'new', '名']);
  again.run("DELETE FROM edges WHERE src!='名'");
  assert.deepEqual(names(), ['a|b', '名']);
  again.run('DELETE FROM edges');
  assert.deepEqual(names(), []);
  assert.throws(() => runMigrations(again.db, { ddl: '', migrations: earlier }), /schema 18 is newer/);
  again.close();
  const reopened = new Schema18Store(file);
  assert.equal(reopened.get('SELECT count(*) AS n FROM edges').n, 0);
  reopened.close();
  rmSync(dir, { recursive: true });
});

test('schema 9 opens a schema 8 extraction cache without rewriting legacy results', () => {
  const file = join(tmp(), 's.db');
  const s = new Schema18Store(file);
  revertStoreKeys(s.db);
  const older = MIGRATIONS.filter((m) => m.id < 9);
  s.db.exec(`DROP TRIGGER extraction_page_deleted; DROP TRIGGER extraction_page_changed;
    DROP INDEX extraction_members; ALTER TABLE file_index DROP COLUMN extraction_page;
    DROP TABLE extraction_pages; UPDATE meta SET value='8' WHERE key IN ('schema_version','schema_applied')`);
  s.meta('migrations', JSON.stringify(older.map((m) => m.name)));
  s.run("INSERT INTO file_index VALUES('p','test','1','config','blob','[1]')");
  assert.throws(() => runMigrations(s.db, { ddl: '', olderHooks: [{ version: 'prior', schema: 8 }] }), /reload plugins/);
  s.close();
  const upgraded = new Schema18Store(file);
  assert.equal(upgraded.meta('schema_version'), '18');
  assert.deepEqual({ ...upgraded.get("SELECT facts,extraction_page FROM file_index WHERE adapter='test'") }, { facts: '[1]', extraction_page: null });
  assert.throws(() => runMigrations(upgraded.db, { ddl: '', migrations: older }), /schema 18 is newer/);
  upgraded.close();
});

test('schema 10 shares eligible legacy attributes in resumable chunks and schema 9 can still write', () => {
  const file = join(tmp(), 's.db');
  const old = new Schema18Store(file);
  const previous = MIGRATIONS.filter((m) => m.id <= 9);
  revertStoreKeys(old.db);
  restoreNodeFactSchema9(old.db);
  old.meta('migrations', JSON.stringify(previous.map((m) => m.name)));
  old.meta('schema_applied', '9');
  const attrs = JSON.stringify({ text: '名'.repeat(100) });
  old.tx(() => {
    const add = old.db.prepare("INSERT INTO fact_rows(id,generation,kind,subject,attrs,source_type,extractor,observed_at,confidence) VALUES(?,1,'node',?,?,'ast','test','then','high')");
    const node = old.db.prepare("INSERT INTO nodes(id,type,attrs,label,fact_ids) VALUES(?,'module',?,'observed',?)");
    for (let i = 0; i < 5003; i++) {
      const id = 'F-' + i;
      add.run(id, 'module:' + i, attrs);
      node.run('module:' + i, i === 2 ? '{}' : attrs, i === 1 ? 'invalid' : JSON.stringify([id]));
    }
  });
  const query = 'SELECT * FROM facts ORDER BY id';
  const original = old.all(query);
  old.close();
  const upgraded = new Schema18Store(file);
  revertStoreKeys(upgraded.db);
  try {
    const shared = () => upgraded.get('SELECT count(*) AS n FROM fact_rows WHERE node_attrs=1').n;
    assert.equal(shared(), 0);
    upgraded.db.exec("CREATE TRIGGER interrupt_share BEFORE UPDATE OF node_attrs ON fact_rows WHEN OLD.id='F-0' BEGIN SELECT RAISE(ABORT,'interrupted sharing'); END");
    assert.throws(() => packNodeFactAttributes(upgraded), /interrupted sharing/);
    assert.equal(shared(), 5000);
    assert.deepEqual(upgraded.all(query), original);
    upgraded.db.exec('DROP TRIGGER interrupt_share');
    packNodeFactAttributes(upgraded);
    assert.equal(shared(), 5001);
    assert.equal(upgraded.meta('facts:share-node-attrs'), null);
    assert.deepEqual(upgraded.all(query), original);
    runMigrations(upgraded.db, { ddl: '', migrations: previous });
    upgraded.run("UPDATE nodes SET attrs='{}' WHERE id='module:0'");
    assert.deepEqual(upgraded.all(query), original);
    upgraded.migrate();
    assert.equal(upgraded.meta('schema_version'), '18');
    assert.equal(upgraded.meta('schema_applied'), String(SCHEMA_18.at(-1).id));
    assert.equal(shared(), 5000);
  } finally {
    upgraded.close();
  }
});

test('legacy source profiles resume conversion and retain explicit scope, contradictions and missing values', () => {
  const file = join(tmp(), 's.db');
  const old = new Schema18Store(file);
  const previous = MIGRATIONS.filter((m) => m.id <= 10);
  revertStoreKeys(old.db);
  restoreSourceSchema10(old.db);
  old.meta('migrations', JSON.stringify(previous.map((m) => m.name)));
  old.meta('schema_applied', '10');
  const insert = old.db.prepare("INSERT INTO fact_rows(id,generation,kind,subject,source_type,extractor,confidence,scope,contradicts,observed_at) VALUES(?,1,'node','module:x','ast','測試','high',?,?,'then')");
  old.tx(() => {
    for (let i = 0; i < 5005; i++) insert.run(String(i), i === 1 ? null : i === 2 ? ' [ ]' : '[]', i === 3 ? '["F"]' : '[]');
  });
  const sql = 'SELECT * FROM facts ORDER BY id';
  const original = old.all(sql);
  old.close();
  const upgraded = new Schema18Store(file);
  revertStoreKeys(upgraded.db);
  try {
    assert.deepEqual(upgraded.all(sql), original);
    const packed = () => upgraded.get('SELECT count(*) AS n FROM fact_rows WHERE source_profile IS NOT NULL').n;
    assert.equal(packed(), 0, 'opening defers conversion');
    upgraded.db.exec("CREATE TRIGGER interrupt_profile BEFORE UPDATE OF source_profile ON fact_rows WHEN OLD.id='0' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    assert.throws(() => packFactSources(upgraded), /interrupted/);
    assert.equal(packed(), 5000);
    assert.deepEqual(upgraded.all(sql), original);
    upgraded.db.exec('DROP TRIGGER interrupt_profile');
    packFactSources(upgraded);
    assert.equal(packed(), 5002);
    assert.equal(upgraded.meta('facts:pack-source-profiles'), null);
    assert.equal(upgraded.get('SELECT count(*) AS n FROM fact_source_profiles').n, 1);
    upgraded.db.exec('PRAGMA recursive_triggers=OFF');
    assert.throws(() => upgraded.run("UPDATE fact_source_profiles SET extractor='new'"), /immutable/);
    assert.throws(() => upgraded.run('DELETE FROM fact_source_profiles'), /immutable/);
    assert.throws(() => upgraded.run('INSERT OR REPLACE INTO fact_source_profiles SELECT id+1,source_type,extractor,confidence FROM fact_source_profiles'), /immutable/);
    runMigrations(upgraded.db, { ddl: '', migrations: previous });
    assert.deepEqual(upgraded.all(sql), original);
    upgraded.run("INSERT OR REPLACE INTO fact_rows(id,generation,kind,subject,source_type,extractor,confidence,observed_at) VALUES('0',2,'node','module:a','config','older release','medium','now')");
    upgraded.migrate();
    const changed = upgraded.get("SELECT extractor,source_type,confidence,scope FROM facts WHERE id='0'");
    assert.deepEqual({ ...changed }, { extractor: 'older release', source_type: 'config', confidence: 'medium', scope: null });
  } finally { upgraded.close(); }
});

test('legacy edge evidence stays readable while target sharing is interrupted and resumed', () => {
  const file = join(tmp(), 's.db');
  const store = new Schema18Store(file);
  revertStoreKeys(store.db);
  try {
    packEdgeEndpoints(store);
    store.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES('source','IMPORTS','target','{}','observed','[]')");
    const add = store.db.prepare("INSERT INTO fact_rows(id,generation,kind,subject,predicate,object,source_type,extractor,confidence,observed_at) VALUES(?,1,'edge','source','IMPORTS',?,'ast','test','high','then')");
    store.tx(() => {
      for (let i = 0; i < 5003; i++) add.run(String(i), i === 1 ? 'missing' : 'target');
    });
    const query = 'SELECT * FROM facts ORDER BY id';
    const original = store.all(query);
    store.db.exec("CREATE TRIGGER stop_pack BEFORE UPDATE ON fact_rows WHEN OLD.id='0' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    assert.throws(() => packFactObjects(store), /interrupted/);
    const count = () => store.get('SELECT count(*) AS n FROM fact_rows WHERE object_key IS NOT NULL').n;
    assert.equal(count(), 5000);
    assert.deepEqual(store.all(query), original);
    store.db.exec('DROP TRIGGER stop_pack');
    packFactObjects(store);
    assert.equal(count(), 5002);
    assert.equal(store.meta('facts:pack-objects'), null);
    assert.deepEqual(store.all(query), original);
    runMigrations(store.db, { ddl: '', migrations: MIGRATIONS.filter((m) => m.id <= 11) });
    add.run('older-runtime', 'inline');
    store.migrate();
    assert.equal(store.get("SELECT object FROM facts WHERE id='older-runtime'").object, 'inline');
    assert.deepEqual(store.all('SELECT * FROM facts WHERE object=? ORDER BY id', 'target'), original.filter((r) => r.object === 'target'));
  } finally { store.close(); }
});

test('schema 18 interns cache paths, adapters, digests and link refs: same rows, older runtimes refused, unused paths dropped (#145 M5)', () => {
  const file = join(tmp(), 's.db');
  const old = new Schema18Store(file);
  revertStoreKeys(old.db);
  const page = old.db.prepare("INSERT INTO extraction_pages(payload) VALUES (x'00')").run().lastInsertRowid;
  const add = old.db.prepare('INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts,extraction_page) VALUES (?,?,?,?,?,?,?)');
  add.run('src/名.ts', 'javascript', '0.1', 'sha256:x', 'git:1', '0', page);
  add.run('src/名.ts', 'census:entry', '1', 'rules', 'git:1', '{"size":3}', null);
  add.run('lib/b.py', 'python', '0.2', 'sha256:x', 'git:2', Buffer.from([1, 2]), null);
  const ref = old.db.prepare('INSERT INTO link_refs(adapter, from_p, to_p) VALUES (?,?,?)');
  for (const r of [['javascript', '', ''], ['javascript', 'src/名.ts', 'lib/b.py'], ['python', 'lib/b.py', 'types:Foo']]) ref.run(...r);
  const before = old.all('SELECT * FROM file_index ORDER BY path, adapter').map((r) => ({ ...r }));
  add.run('generic:src/名.ts', 'projection:page', '1', 'pages48:1', '3', Buffer.from([7]), null);
  old.close();
  const s = new Schema18Store(file);
  assert.equal(s.meta('schema_version'), '18');
  assert.deepEqual(s.all("SELECT * FROM file_index WHERE adapter NOT LIKE 'projection:%' ORDER BY path, adapter").map((r) => ({ ...r })), before);
  // A projection page's row is keyed by its file's path under its section's adapter.
  assert.deepEqual({ ...s.get("SELECT path, blob, facts FROM file_index WHERE adapter='projection:page:generic'") }, { path: 'src/名.ts', blob: '3', facts: new Uint8Array([7]) });
  assert.deepEqual(s.all(`SELECT a.key AS adapter, f.path AS from_p, t.path AS to_p FROM link_refs r JOIN store_keys a ON a.id=r.adapter
    JOIN store_paths f ON f.id=r.from_p JOIN store_paths t ON t.id=r.to_p ORDER BY 1, 2`).map((r) => ({ ...r })),
  [{ adapter: 'javascript', from_p: '', to_p: '' }, { adapter: 'javascript', from_p: 'src/名.ts', to_p: 'lib/b.py' }, { adapter: 'python', from_p: 'lib/b.py', to_p: 'types:Foo' }]);
  assert.throws(() => runMigrations(s.db, { ddl: '', migrations: MIGRATIONS.filter((m) => m.id < 18) }), /schema 18 is newer/);
  // Writes go through the view: a replace keeps one row, an update moves it, deletes free the page and unused paths.
  s.run("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES ('src/名.ts','census:entry','1','rules','git:3','{}')");
  assert.equal(s.get("SELECT blob FROM file_index WHERE path='src/名.ts' AND adapter='census:entry'").blob, 'git:3');
  assert.throws(() => s.run("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES ('src/名.ts','census:entry','1','rules','git:4','{}')"), /UNIQUE/);
  s.run("UPDATE file_index SET config_digest='rules2' WHERE path='src/名.ts' AND adapter='census:entry'");
  assert.equal(s.get("SELECT config_digest FROM file_index WHERE path='src/名.ts' AND adapter='census:entry'").config_digest, 'rules2');
  s.run("DELETE FROM file_index WHERE adapter='javascript'");
  assert.equal(s.get('SELECT count(*) AS n FROM extraction_pages').n, 0);
  s.run("DELETE FROM file_index WHERE path='src/名.ts'");
  assert.ok(s.get("SELECT 1 AS ok FROM store_paths WHERE path='src/名.ts'"), 'a path link_refs names stays');
  s.run('DELETE FROM link_refs');
  s.run("DELETE FROM file_index WHERE path='lib/b.py'");
  assert.equal(s.get("SELECT 1 AS ok FROM store_paths WHERE path='lib/b.py'"), null);
  assert.deepEqual(s.migrate(), []);
  s.close();
});

test('schema 19 migrates every graph, finding and cache row in place', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema18Store(file);
  const a = 'module:src/名.ts';
  const b = 'module:src/target.ts';
  const nodeId = 'f-0123456789abcdef01234567';
  const edgeId = 'f-1234567890abcdef01234567';
  const attrs = '{"body":"測試🚀"}';
  const body = JSON.stringify([{ text: '測試🚀'.repeat(160) }]);
  const sha1 = 'git:' + '12'.repeat(20);
  const sha256 = 'sha256:' + '34'.repeat(32);
  const gitSha256 = 'git:' + 'ab'.repeat(32);
  const oldBinary = Buffer.from([255, 85, 75, 1, 0, 7]);

  const putNode = old.db.prepare("INSERT INTO nodes(id,type,name,path,attrs,label,fact_ids) VALUES(?,'module',?,? ,?,'observed',?)");
  putNode.run(a, '名', 'src/名.ts', attrs, JSON.stringify([nodeId]));
  putNode.run(b, 'target', 'src/target.ts', '{}', ' [ ]');
  putNode.run('module:standalone', 'standalone', null, '{}', '[]');
  old.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'IMPORTS',?,'{}','observed',?)", a, b, JSON.stringify([edgeId]));
  packEdgeEndpoints(old);
  packFactObjects(old);
  const observation = old.db.prepare("INSERT INTO fact_observations(observed_at,commit_sha) VALUES('2026-01-01','one')").run().lastInsertRowid;
  const profile = old.db.prepare("INSERT INTO fact_source_profiles(source_type,extractor,confidence) VALUES('ast','adapter','high')").run().lastInsertRowid;
  old.run(`INSERT INTO fact_rows(id,generation,kind,subject,node_attrs,observation_id,source_profile,source_type,extractor,confidence,observed_at,source_ref,path)
    VALUES(?,1,'node',?,1,?,?,'','','','','src/名.ts:001','src/名.ts')`, nodeId, a, observation, profile);
  const object = old.get('SELECT n FROM edge_names WHERE name=?', b).n;
  old.run(`INSERT INTO fact_rows(id,generation,kind,subject,predicate,object_key,attrs,source_type,extractor,confidence,observed_at,commit_sha,scope,contradicts)
    VALUES(?,2,'edge',?,'IMPORTS',?,'{}','ast','adapter','high','2026-01-01','two',' [ ]','["f-old"]')`, edgeId, a, object);
  old.run(`INSERT INTO fact_rows(id,generation,kind,subject,predicate,object,attrs,source_type,extractor,confidence,observed_at,commit_sha)
    VALUES('f-old',2,'edge',?,'USES','external:missing',?,'ast',?,'high','2026-01-01',NULL)`, a, attrs, '長'.repeat(180));
  old.run("INSERT INTO derived VALUES(2,'layers','module','{\"layer\":\"models\"}')");
  old.run(`INSERT INTO findings(id,fingerprint,schema_version,kind,category,status,priority,body,created_at,updated_at)
    VALUES('F-1','fp-1','1.0','code.test','code','open',7,'{"evidence":["f-old"]}','then','then')`);
  const page = old.db.prepare("INSERT INTO extraction_pages(payload) VALUES(x'1234')").run().lastInsertRowid;
  const cache = old.db.prepare("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts,extraction_page) VALUES(?,'example','1','rules',?,?,?)");
  cache.run('src/名.ts', sha1, body, null);
  cache.run('src/target.ts', sha256, '0', page);
  cache.run('src/git256.ts', gitSha256, oldBinary, null);
  cache.run('src/binary.ts', Buffer.from([0, 8]), Buffer.from([1, 2, 3]), null);
  cache.run('src/odd.ts', 'git:' + 'AB'.repeat(20), '[1]', null);
  const read = (s) => [
    s.all('SELECT * FROM facts ORDER BY id'),
    s.all('SELECT * FROM nodes ORDER BY id'),
    s.all('SELECT * FROM edges ORDER BY id'),
    s.all('SELECT * FROM derived ORDER BY generation,kind,key'),
    s.all('SELECT * FROM findings ORDER BY id'),
    s.all('SELECT * FROM file_index ORDER BY path,adapter'),
    s.all('SELECT * FROM extraction_pages ORDER BY id'),
  ];
  const original = read(old);
  old.close();

  const upgraded = new Schema19Store(file);
  assert.equal(upgraded.meta('schema_version'), '19');
  assert.deepEqual(read(upgraded), original);
  assert.throws(() => runMigrations(upgraded.db, { ddl: '', migrations: SCHEMA_18 }), /schema 19 is newer/);
  assert.deepEqual(upgraded.all('PRAGMA foreign_key_check'), []);
  assert.equal(upgraded.get("SELECT length(id_key) AS n FROM fact_rows WHERE id=?", nodeId).n, 12);
  assert.equal(upgraded.get("SELECT typeof(id_key) AS type FROM fact_rows WHERE id='f-old'").type, 'text');
  assert.equal(upgraded.get('SELECT count(*) AS n FROM fact_observations').n, 3);
  assert.equal(upgraded.get('SELECT count(*) AS n FROM fact_source_profiles').n, 1);
  assert.equal(upgraded.get("SELECT count(*) AS n FROM file_rows WHERE typeof(blob)='blob'").n, 4);
  assert.ok(upgraded.get("SELECT min(length(facts)) AS n FROM file_rows WHERE typeof(facts)='blob' AND length(facts)>10").n < Buffer.byteLength(body));
  upgraded.close();
  const readOnly = new Store(file, { readOnly: true });
  assert.deepEqual(read(readOnly), original);
  readOnly.close();
});

test('opening a schema 18 store reclaims its freelist and shrinks the database file', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema18Store(file);
  old.db.exec("CREATE TABLE obsolete(payload BLOB); INSERT INTO obsolete VALUES(zeroblob(4*1024*1024)); DROP TABLE obsolete");
  old.run("INSERT INTO sequences(name,value) VALUES('keep',42)");
  const free = old.get('PRAGMA freelist_count').freelist_count;
  assert.ok(free > 900);
  old.close();
  const before = statSync(file).size;

  const upgraded = new Store(file);
  t.after(() => upgraded.close());
  assert.equal(upgraded.get('PRAGMA freelist_count').freelist_count, 0);
  assert.equal(upgraded.get('PRAGMA auto_vacuum').auto_vacuum, 2);
  assert.ok(statSync(file).size < before / 2);
  assert.equal(upgraded.get("SELECT value FROM sequences WHERE name='keep'").value, 42);
  assert.deepEqual(upgraded.migrate(), []);
});

test('a reader holding the old WAL snapshot can finish before the vacuum checkpoint retries', (t) => {
  const dir = tmp();
  const file = join(dir, 's.db');
  const old = new Schema18Store(file);
  t.after(() => { old.close(); rmSync(dir, { recursive: true, force: true }); });
  old.db.exec("CREATE TABLE obsolete(payload BLOB); INSERT INTO obsolete VALUES(zeroblob(4*1024*1024)); DROP TABLE obsolete");
  old.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const before = statSync(file).size;
  const upgraded = old.tx(() => {
    assert.equal(old.meta('schema_version'), '18');
    const store = new Store(file);
    t.after(() => store.close());
    assert.equal(store.meta('schema_version'), '23');
    assert.equal(store.meta(PENDING_VACUUM), '1');
    assert.equal(old.meta('schema_version'), '18');
    return store;
  }, { deferred: true });

  assert.deepEqual(upgraded.migrate(), []);
  assert.equal(upgraded.meta(PENDING_VACUUM), null);
  assert.equal(upgraded.get('PRAGMA freelist_count').freelist_count, 0);
  assert.equal(upgraded.get('PRAGMA auto_vacuum').auto_vacuum, 2);
  assert.ok(statSync(file).size < before / 2);
});

test('schema 20 preserves schema 19 graph and findings and the linker publication', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema19Store(file);
  const a = 'module:src/名.ts';
  const b = 'module:src/target.ts';
  const id = 'f-0123456789abffffffffffff';
  const attrs = JSON.stringify({ unicode: '漢字🚀'.repeat(100) });
  old.run("INSERT INTO nodes VALUES(?,'module','名','src/名.ts',?,'observed',?)", a, attrs, JSON.stringify([id]));
  old.run("INSERT INTO nodes VALUES(?,'module','target',NULL,'{}','observed','[]')", b);
  old.run(`INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'IMPORTS',?,'{}','observed','["legacy"]')`, a, b);
  old.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
  old.run(`INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,node_attrs,observation_id,source_inline,path)
    VALUES(unhex(substr(?,3)),1,0,(SELECT n FROM edge_names WHERE name=?),1,1,'["ast","test","high"]','src/名.ts')`, id, a);
  old.run(`INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,predicate,object_key,attrs,observation_id,source_inline,scope,contradicts)
    VALUES('legacy',2,1,(SELECT n FROM edge_names WHERE name=?),'IMPORTS',(SELECT n FROM edge_names WHERE name=?),?,1,
      '["ast","test","high"]',' [ ]',?)`, a, b, attrs, JSON.stringify([id]));
  old.run(`INSERT INTO derived VALUES(2,'layers','module','{"layer":"models"}')`);
  old.run(`INSERT INTO findings(id,fingerprint,schema_version,kind,category,status,priority,body,created_at,updated_at)
    VALUES('F-1','fp-1','1.0','code.test','code','open',7,'{"evidence":["legacy"]}','then','then')`);
  const page = old.db.prepare('INSERT INTO extraction_pages(payload) VALUES(?)').run(deflateRawSync(JSON.stringify([
    { kind: 'node', type: 'module', attrs: { fingerprints: [[123, 1, 2], [456, 2, 3]] } },
  ]))).lastInsertRowid;
  old.run("INSERT INTO file_index VALUES('src/名.ts','quality','1','rules','git:0123456789abcdef0123456789abcdef01234567','0',?)", page);
  const postings = { 123: [2, ['src/名.ts', 'src/target.ts']], 4294967295: [1, ['src/名.ts']] };
  const stale = [707, 707];
  for (const [path, data] of [['src/名.ts', [123, 456]], ['src/target.ts', stale], ['//postings/123', postings]]) {
    old.run("INSERT INTO file_index VALUES(?,'quality:link','3','rules','0',?,NULL)", path, deflateRawSync(JSON.stringify([[path, data]])));
  }
  old.meta('link:quality', 'publication');
  const limited = (s) => s.all('SELECT id FROM facts WHERE id IN (SELECT value FROM json_each(?)) LIMIT 5',
    JSON.stringify(['legacy', id]));
  const provenance = limited(old);
  const read = (s) => ['facts', 'nodes', 'edges', 'derived', 'findings'].map((tab) => s.all(`SELECT * FROM ${tab} ORDER BY ${tab === 'derived' ? 'generation,kind,key' : 'id'}`));
  const before = read(old);
  old.close();

  const upgraded = new Schema20Store(file);
  assert.equal(upgraded.meta('schema_version'), '20');
  assert.deepEqual(read(upgraded), before);
  assert.deepEqual(limited(upgraded), provenance);
  assert.throws(() => runMigrations(upgraded.db, { ddl: '', migrations: SCHEMA_19 }), /schema 20 is newer/);
  assert.deepEqual(upgraded.all('PRAGMA foreign_key_check'), []);
  assert.equal(upgraded.get('SELECT typeof(attrs) AS type FROM node_rows WHERE name=?', '名').type, 'blob');
  assert.equal(upgraded.get("SELECT typeof(attrs) AS type FROM fact_rows WHERE id_key='legacy'").type, 'blob');
  const plan = upgraded.all('EXPLAIN QUERY PLAN SELECT id FROM fact_rows WHERE id_key>=? AND id_key<?',
    Buffer.from('0123456789ab', 'hex'), Buffer.from('0123456789abffffffffffff00', 'hex'));
  assert.ok(plan.some(({ detail }) => /SEARCH.*facts_id_key/.test(detail)));
  const cache = linkFileCache(upgraded, 'quality', 'rules').single;
  const get = (path) => cache.get(path, 'link:quality', 'publication');
  assert.deepEqual(get('src/名.ts'), [123, 456]);
  assert.deepEqual(get('src/target.ts'), stale);
  assert.deepEqual(get('//postings/123'), postings);
  assert.equal(upgraded.get("SELECT extraction_page FROM file_index WHERE adapter='quality:link' AND path='src/名.ts'").extraction_page, Number(page));
  upgraded.run("DELETE FROM file_index WHERE adapter='quality'");
  assert.deepEqual(get('src/名.ts'), [123, 456], 'the link keeps its old hashes after extraction advances');
  upgraded.run("DELETE FROM file_index WHERE adapter='quality:link' AND path='src/名.ts'");
  assert.equal(upgraded.get('SELECT * FROM extraction_pages WHERE id=?', page), null);
  upgraded.close();

  const reader = new Store(file, { readOnly: true });
  assert.deepEqual(read(reader), before);
  reader.close();
});

test('schema 22 preserves schema 20 graph, findings, extraction and linker rows in place', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema20Store(file);
  const path = 'src/long-name/名.cs';
  const node = `module:${path}`;
  const target = 'module:src/other.cs';
  const one = 'f-000000000000f00000000001';
  const two = 'f-000000000000f00000000002';
  const evidence = JSON.stringify([one, two]);
  const attrs = '{"end_line":21,"exported":true,"language":"csharp","lines":18,"start_line":4}';
  old.run("INSERT INTO nodes VALUES(?,'module','名',?,?,'corroborated',?)", node, path, attrs, evidence);
  old.run("INSERT INTO nodes VALUES(?,'module','other','kept elsewhere','{}','custom','[ ]')", target);
  const blobAttrs = Buffer.from('ff554b02' + '99'.repeat(40), 'hex');
  old.run("INSERT INTO nodes VALUES('legacy:binary','module','binary',NULL,?,'custom',?)", blobAttrs, JSON.stringify([one]));
  old.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'IMPORTS',?,?,'observed',?)", node, target, attrs, evidence);
  old.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'custom|edge',?,'{}','custom','[ ]')", target, node);
  old.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
  const addFact = `INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,attrs,observation_id,source_inline,source_tail,digest)
    VALUES(unhex(substr(?,3)),2,0,(SELECT n FROM edge_names WHERE name=?),?,1,'["ast","test","high"]',':4','digest')`;
  old.run(addFact, one, node, attrs);
  old.run(addFact, two, node, ' {"unicode":"漢字🚀"} ');
  old.run(`INSERT INTO derived VALUES(2,'layers','module','{"layer":"models"}')`);
  const body = JSON.stringify({ evidence: [one, two], detail: 'Details 漢字🚀\n'.repeat(100) });
  old.run(`INSERT INTO findings(id,fingerprint,schema_version,kind,category,status,priority,body,created_at,updated_at,version)
    VALUES('F-1','fp-1','1.0','code.test','code','open',7,?,'then','then',3)`, body);
  const extraction = [{ kind: 'node', type: 'module', attrs: { fingerprints: [[32, 1, 2], [123, 2, 3]], detail: 'detail'.repeat(200) } }];
  const page = old.db.prepare('INSERT INTO extraction_pages(payload) VALUES(?)').run(deflateRawSync(JSON.stringify(extraction))).lastInsertRowid;
  old.run("INSERT INTO file_index VALUES(?,'quality','1','rules','git:0123456789abcdef0123456789abcdef01234567','0',?)", path, page);
  old.run("INSERT INTO store_paths(path) VALUES('src/other.cs'),('')");
  old.run("INSERT INTO store_keys(key) VALUES('generic')");
  const ref = `INSERT INTO link_refs(from_p,adapter,to_p) SELECT f.id,a.id,z.id
    FROM store_paths f,store_keys a,store_paths z WHERE f.path=? AND a.key='generic' AND z.path=?`;
  for (const [from, to] of [[path, 'src/other.cs'], ['', ''], ['src/other.cs', path], [path, path]]) old.run(ref, from, to);
  const bucket = { 123: [2, [path, 'src/other.cs']], 2147483648: [1, [path]], 4294967295: [1, ['src/other.cs']] };
  const largeBucket = Object.fromEntries(Array.from({ length: 520 }, (_, i) =>
    [i, [1, [`src/postings/file-${i}.cs`]]]));
  const quality = qualityPayloads(old.db);
  for (const [path, data] of [['//postings/123', bucket], ['//postings/456', largeBucket]]) {
    const params = quality(path, data);
    old.run("INSERT INTO file_index VALUES(?,'quality:link',?,'rules','0',?,NULL)", path, params.version, params.facts);
  }
  old.meta('link:quality', 'publication');
  const linked = new Map(Array.from({ length: 10 }, (_, index) => [
    `src/module-${index}.cs`, { index, references: ['Company.Project.Shared.Type', 'Company.Project.Shared.OtherType'] },
  ]));
  for (const [source, data] of linked) old.run("INSERT INTO file_index VALUES(?,'generic:link','3','rules','1',?,NULL)",
    source, deflateRawSync(JSON.stringify([[source, data]])));
  old.meta('link:generic', 'publication');
  const read = (s) => ['facts', 'nodes', 'edges', 'derived', 'findings'].map((table) =>
    s.all(`SELECT * FROM ${table} ORDER BY ${table === 'derived' ? 'generation,kind,key' : 'id'}`));
  const order = (s) => s.all('SELECT rowid,id FROM fact_rows ORDER BY rowid');
  const refs = (s) => s.all('SELECT * FROM link_refs ORDER BY adapter,from_p,to_p');
  const before = read(old), beforeOrder = order(old), beforeRefs = refs(old);
  const beforeExtraction = [...storedExtractions(old, path)];
  assert.deepEqual(beforeExtraction, [[path, extraction]]);
  old.close();

  const upgraded = new Schema22Store(file);
  assert.equal(upgraded.meta('schema_version'), '22');
  assert.deepEqual(read(upgraded), before);
  const nodeStorage = upgraded.db.prepare(`SELECT n.path,n.label,hex(n.fact_ids) AS evidence FROM node_rows n
    JOIN edge_names k ON k.n=n.name_key WHERE k.name=?`);
  assert.deepEqual({ ...nodeStorage.get(node) }, {
    path: new Uint8Array(), label: Uint8Array.of(2), evidence: `01${(one.slice(2) + two.slice(2)).toUpperCase()}`,
  });
  assert.equal(nodeStorage.get('legacy:binary').evidence, `01${one.slice(2).toUpperCase()}`);
  assert.deepEqual(order(upgraded), beforeOrder);
  assert.deepEqual(refs(upgraded), beforeRefs);
  assert.deepEqual(upgraded.all(`SELECT ids.value AS from_p,r.adapter,r.path AS to_p FROM link_ref_dependents r
    CROSS JOIN json_each(unknot_ref_ids(r.refs)) ids ORDER BY r.adapter,ids.value,r.path`), beforeRefs);
  assert.deepEqual([...storedExtractions(upgraded, path)], beforeExtraction);
  assert.equal(upgraded.get("SELECT adapter_version FROM file_index WHERE adapter='quality:link' AND path='//postings/123'").adapter_version, '5');
  const buckets = linkFileCache(upgraded, 'quality', 'rules').single;
  assert.deepEqual(buckets.get('//postings/123', 'link:quality', 'publication'), bucket);
  assert.deepEqual(buckets.get('//postings/456', 'link:quality', 'publication'), largeBucket);
  assert.equal(upgraded.get("SELECT count(*) AS n FROM file_index WHERE adapter='quality:posting-paths'").n, 2);
  const addedBucket = { 707: [1, ['src/postings/added.cs']] };
  upgraded.tx(() => {
    buckets.write(new Map([['//postings/707', addedBucket]]), null, new Set(['//postings/707']));
    upgraded.meta('link:quality', 'updated');
  });
  assert.deepEqual(buckets.get('//postings/456', 'link:quality', 'updated'), largeBucket);
  assert.deepEqual(buckets.get('//postings/707', 'link:quality', 'updated'), addedBucket);
  const linker = linkFileCache(upgraded, 'generic', 'rules').single;
  assert.deepEqual(linker.index('link:generic', 'publication'), new Map([...linked.keys()].map((path) => [path, 1])));
  for (const [path, data] of linked) assert.deepEqual(linker.get(path, 'link:generic', 'publication'), data);
  assert.equal(upgraded.get("SELECT count(DISTINCT extraction_page) AS n FROM file_index WHERE adapter='generic:link' AND adapter_version='6'").n, 1);
  assert.equal(upgraded.get('SELECT typeof(body) AS encoding FROM finding_rows').encoding, 'blob');
  assert.deepEqual(upgraded.all('PRAGMA foreign_key_check'), []);
  assert.throws(() => runMigrations(upgraded.db, { ddl: '', migrations: SCHEMA_20 }), /schema 22 is newer/);
  assert.deepEqual(upgraded.migrate(), []);
  upgraded.close();

  const reader = new Store(file, { readOnly: true });
  assert.deepEqual(read(reader), before);
  reader.close();
});

test('schema 22 upgrades a generated store within fixed heap and RSS limits', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const before = new Schema20Store(file);
  const count = 165_000;
  const graphAttrs = JSON.stringify({ start_line: 1, end_line: 40, detail: 'symbol detail '.repeat(130) });
  assert.ok(count * Buffer.byteLength(graphAttrs) > 256 * 2 ** 20);
  before.tx(() => {
    before.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
    before.run("INSERT INTO edge_names(name) VALUES('module:src/large.cs')");
    const addFacts = before.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,attrs,observation_id,source_inline,source_tail,digest)
      SELECT printf('legacy-%d',i),2,0,1,?,1,'["ast","test","high"]',':4','digest' FROM n`);
    for (let start = 1; start <= count; start += 4096) addFacts.run(start, Math.min(start + 4095, count), graphAttrs);
    before.run("INSERT INTO store_keys(key) VALUES('generic')");
    before.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO store_paths(id,path) SELECT i,printf('src/file-%d.cs',i) FROM n`);
    before.run("INSERT INTO link_refs SELECT id,1,50000 FROM store_paths WHERE id<50000 AND id % 3<>0");
    before.run("INSERT INTO link_refs SELECT 50000,1,id FROM store_paths WHERE id<50000 AND id % 3=0");
  });
  const expectedRefs = before.get('SELECT count(*) AS n FROM link_refs').n;
  before.close();

  // A subprocess isolates migration from fixture generation. The heap limit
  // applies throughout the synchronous upgrade, and maxRSS includes SQLite
  // and the codecs even when JavaScript cannot sample between statements.
  const metrics = JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', `
    import { DDL_V1, Store } from ${JSON.stringify(new URL('../../../runtime/state/store.mjs', import.meta.url).href)};
    import { MIGRATIONS, runMigrations } from ${JSON.stringify(new URL('../../../runtime/state/migrations.mjs', import.meta.url).href)};
    const start = process.resourceUsage().maxRSS;
    class Schema22Store extends Store {
      migrate() { return runMigrations(this.db, { ddl: DDL_V1, migrations: MIGRATIONS.filter(({id}) => id <= 22) }); }
    }
    const s = new Schema22Store(process.argv[1]);
    const peak = process.resourceUsage().maxRSS;
    const stats = {
      version: s.meta('schema_version'),
      facts: s.get("SELECT count(*) AS n FROM fact_rows WHERE typeof(attrs)='blob'").n,
      refs: s.get('SELECT count(*) AS n FROM link_refs').n,
      reverse: s.get('SELECT count(*) AS n FROM link_ref_dependents r CROSS JOIN json_each(unknot_ref_ids(r.refs))').n,
      growthMiB: (peak - start) / 1024,
    };
    s.close();
    console.log(JSON.stringify(stats));
  `, file], { encoding: 'utf8' }));
  assert.equal(metrics.version, '22');
  assert.equal(metrics.facts, count);
  assert.equal(metrics.refs, expectedRefs);
  assert.equal(metrics.reverse, expectedRefs);
  t.diagnostic(`migration peak RSS grew by ${metrics.growthMiB.toFixed(1)} MiB`);
  assert.ok(metrics.growthMiB < 256, `migration peak RSS grew by ${metrics.growthMiB.toFixed(1)} MiB`);
});

test('schema 23 preserves fact queries and reuses the extraction page on the next projection', async (t) => {
  const { mapRepository } = await import('../../../runtime/graph/builder.mjs');
  const { factId, factSignature, nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema22Store(file);
  const path = 'src/a.cs';
  const K = await import('../../helpers/kernel.mjs');
  const fixture = K.makeProject({ files: { [path]: 'class A {}\n' } });
  t.after(() => K.cleanup());
  const blob = 'git:' + K.git(fixture.dir, 'rev-parse', 'HEAD:' + path);
  const configDigest = K.canonical.digest({ v: '1', options: {} }) + '|source';
  const p = prov({ source_type: 'ast', source_ref: path + ':1', extractor: 'fixture' });
  const extracted = [
    nodeFact('module', path, { path, attrs: { language: 'C#' } }, p),
    edgeFact('IMPORTS', 'module:' + path, 'module:src/b.cs', { name: '名' }, p),
    edgeFact('CALLS', 'module:' + path, 'missing', { count: 2 }, p),
    // An object already interned as a graph name (#429).
    edgeFact('READS', 'module:' + path, 'module:src/b.cs', {}, p),
  ];
  const byKind = 'SELECT kind,predicate,count(*) AS n FROM facts GROUP BY kind,predicate ORDER BY kind,predicate';
  const allFacts = 'SELECT * FROM facts ORDER BY id';
  old.run("INSERT INTO fact_observations VALUES (1,'before','commit')");
  old.run("INSERT INTO edge_names VALUES (1,?),(2,'module:src/b.cs')", 'module:' + path);
  for (const f of extracted) {
    old.run(`INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,predicate,object_key,object,attrs,
      source_inline,source_ref,observation_id,digest) VALUES(unhex(substr(?,3)),1,?,1,?,?,?,?,?,?,1,?)`,
    factId(f), f.kind === 'node' ? 0 : 1, f.kind === 'edge' ? f.type : null, f.type === 'IMPORTS' ? 2 : null,
    ['CALLS', 'READS'].includes(f.type) ? f.to : null, JSON.stringify(f.attrs), JSON.stringify(['ast', 'fixture', 'high']),
    p.source_ref, factSignature(f));
  }
  old.run("INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,'fixture','1',?,?,?)", path, configDigest, blob, JSON.stringify(extracted));
  // Projection run and page stamps are unchanged by schema 23. Copy a
  // published stamp to the schema-22 fixture to exercise the cached rebind.
  const options = { config: K.cfg({ mode: 'plan' }), configDigest: 'rules', history: false };
  const capabilities = { files: ['**/*.cs'] };
  const adapter = { id: 'fixture', version: '1', capabilities, extract: () => extracted };
  await mapRepository(fixture.ctx, { ...options, adapters: [adapter] });
  for (const row of fixture.ctx.store.iterate("SELECT path,adapter,adapter_version,config_digest,blob,facts FROM file_index WHERE adapter LIKE 'projection:%'")) {
    // Node 22 reads an empty blob as a Uint8Array without data, which binds as NULL: copy it.
    old.run('INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES (?,?,?,?,?,?)',
      row.path, row.adapter, row.adapter_version, row.config_digest, row.blob, row.facts instanceof Uint8Array ? Uint8Array.from(row.facts) : row.facts);
  }
  for (const key of ['projection:keys', 'map:last']) old.meta(key, fixture.ctx.store.meta(key));
  old.meta('generation', '1');
  const counts = old.all(byKind);
  const rows = old.all(allFacts);
  old.close();

  const upgraded = new Store(file);
  t.after(() => upgraded.close());
  assert.equal(upgraded.meta('schema_version'), '23');
  assert.equal(upgraded.get("SELECT name FROM sqlite_schema WHERE type='table' AND name='fact_rows'"), null);
  assert.deepEqual(upgraded.all(byKind), counts);
  assert.deepEqual(upgraded.all(allFacts), rows);
  assert.throws(() => runMigrations(upgraded.db, { ddl: DDL_V1, migrations: SCHEMA_22 }), /schema 23 is newer/);

  const run = await mapRepository({ ...fixture.ctx, store: upgraded }, {
    ...options,
    adapters: [{ ...adapter, extract: () => { throw new Error('an upgrade must reuse this extraction'); } }],
  });
  assert.equal(run.cache.extracted, 0);
  assert.equal(run.projection.matched, 'runs');
  assert.equal(run.failure_count, 0);
  assert.deepEqual(upgraded.all(byKind), counts);
  assert.deepEqual(upgraded.all(allFacts), rows);
  assert.deepEqual(upgraded.all(`SELECT DISTINCT b.page FROM fact_block_sources b
    JOIN fact_lookup f ON f.block=b.block`), upgraded.all("SELECT extraction_page AS page FROM file_index WHERE adapter='fixture'"));
  assert.equal(upgraded.get('SELECT count(*) AS n FROM fact_blocks').n, 1);
  assert.deepEqual(upgraded.all('PRAGMA foreign_key_check'), []);
});

test('schema 23 streams row batches and page flushes within fixed heap and RSS limits', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema22Store(file);
  const count = 18_432;
  const detail = 'generated attribute payload '.repeat(350);
  assert.ok(detail.length * count > 160 * 1024 ** 2);
  assert.ok(detail.length * 256 > PAGE_BYTES);
  old.tx(() => {
    old.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
    old.run("INSERT INTO edge_names(name) VALUES('module:src/large.cs')");
    const add = old.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,attrs,observation_id,source_inline,source_tail,digest)
      SELECT printf('legacy-%d',i),2,0,1,json_object('sequence',i,'detail',?),1,'["ast","test","high"]',':4','digest' FROM n`);
    for (let start = 1; start <= count; start += 512) add.run(start, start + 511, detail);
  });
  old.close();
  const before = statSync(file).size;
  const metrics = JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', `
    import { Store } from ${JSON.stringify(new URL('../../../runtime/state/store.mjs', import.meta.url).href)};
    const rss = process.resourceUsage().maxRSS;
    const start = performance.now();
    const store = new Store(process.argv[1]);
    const elapsed_ms = performance.now() - start;
    const growth_mib = (process.resourceUsage().maxRSS - rss) / 1024;
    const byKind = store.all('SELECT kind,predicate,count(*) AS n FROM facts GROUP BY kind,predicate');
    const end = store.get("SELECT json_extract(attrs,'$.sequence') AS n FROM facts_by_key WHERE id_key='legacy-${count}'");
    const countBlocks = store.get('SELECT count(*) AS n,max(uses) AS widest FROM fact_block_refs');
    const free = store.get('PRAGMA freelist_count').freelist_count;
    store.close();
    console.log(JSON.stringify({ elapsed_ms, growth_mib, byKind, end, countBlocks, free }));
  `, file], { encoding: 'utf8' }));
  assert.deepEqual(metrics.byKind, [{ kind: 'node', predicate: null, n: count }]);
  assert.equal(metrics.end.n, count);
  assert.ok(metrics.countBlocks.n > count / 256, 'the byte limit flushes multiple blocks per row batch');
  assert.ok(metrics.countBlocks.widest * detail.length <= PAGE_BYTES);
  assert.equal(metrics.free, 0);
  const mib = (bytes) => (bytes / 1024 ** 2).toFixed(1);
  t.diagnostic(`migration and compaction ${Math.round(metrics.elapsed_ms)} ms, peak RSS growth ${metrics.growth_mib.toFixed(1)} MiB, database ${mib(before)} to ${mib(statSync(file).size)} MiB`);
  assert.ok(metrics.growth_mib < 256, `migration peak RSS grew by ${metrics.growth_mib.toFixed(1)} MiB`);
  assert.ok(statSync(file).size < before / 2);
});

test('the first staged map of a schema 22 store rebinds multiple batches under a fixed heap', async (t) => {
  const K = await import('../../helpers/kernel.mjs');
  const factsURL = new URL('../../../runtime/graph/facts.mjs', import.meta.url).href;
  const { factId, factSignature, nodeFact, prov } = await import(factsURL);
  const { FACT_REBIND } = await import('../../../runtime/state/fact-pages.mjs');
  const count = 1100;
  const perFile = 12;
  const detail = 'generated attribute payload '.repeat(350);
  assert.ok(count * perFile * detail.length > 110 * 2 ** 20);
  const paths = Array.from({ length: count }, (_, i) => `src/file-${i}.cs`);
  const fixture = K.makeProject({ files: Object.fromEntries(paths.map((path) => [path, 'class A {}\n'])) });
  t.after(() => K.cleanup());
  const file = join(fixture.ctx.paths.state, 'legacy.db');
  const old = new Schema22Store(file);
  const blob = 'git:' + K.git(fixture.dir, 'rev-parse', 'HEAD:' + paths[0]);
  const configDigest = K.canonical.digest({ v: '1', options: {} }) + '|source';
  const source = (path) => prov({ source_type: 'ast', source_ref: path + ':1', extractor: 'fixture' });
  const factsOf = (path) => Array.from({ length: perFile }, (_, i) => nodeFact('module', `${path}#${i}`, {
    path, attrs: { detail },
  }, source(path)));
  const survivors = factsOf(paths[0]);
  old.tx(() => {
    old.meta('generation', '2');
    old.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
    const name = old.db.prepare('INSERT INTO edge_names(name) VALUES(?)');
    const put = old.db.prepare(`INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,attrs,observation_id,source_inline,source_ref,digest)
      VALUES(unhex(substr(?,3)),2,0,?,?,1,'["ast","fixture","high"]',?,?)`);
    const cache = old.db.prepare(`INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts)
      VALUES(?,'fixture','1',?,?,?)`);
    for (const path of paths) {
      const facts = factsOf(path);
      cache.run(path, configDigest, blob, encodeExtraction(JSON.stringify(facts)));
      // One obsolete observation per file, plus an observation the map will add.
      for (const f of facts.slice(1)) {
        put.run(factId(f), name.run(f.id).lastInsertRowid, JSON.stringify(f.attrs), f.provenance.source_ref, factSignature(f));
      }
      const obsolete = nodeFact('module', path + '#obsolete', { path }, source(path));
      put.run(factId(obsolete), name.run(obsolete.id).lastInsertRowid, '{}', obsolete.provenance.source_ref, factSignature(obsolete));
    }
  });
  old.close();

  const opts = { config: K.cfg({ mode: 'plan' }), configDigest: 'rules', history: false };
  const moduleURL = (path) => JSON.stringify(new URL('../../../runtime/' + path, import.meta.url).href);
  const project = { root: fixture.ctx.root, paths: fixture.ctx.paths, projectId: fixture.ctx.projectId };
  const metrics = JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=96', '--expose-gc', '--input-type=module', '-e', `
    import { mapRepository } from ${moduleURL('graph/builder.mjs')};
    import { Store } from ${moduleURL('state/store.mjs')};
    const store = new Store(process.argv[1]);
    const peaks = { migration: process.resourceUsage().maxRSS / 1024 };
    const legacyEnd = Number(store.meta(${JSON.stringify(FACT_REBIND)}));
    const ctx = { ...${JSON.stringify(project)}, store };
    const options = { ...${JSON.stringify(opts)}, onPhase: (phase) => {
      peaks[phase] ??= process.resourceUsage().maxRSS / 1024;
    }, adapters: [{
      id: 'fixture', version: '1', capabilities: { files: ['**/*.cs'] },
      extract: () => { throw new Error('an upgrade must reuse this extraction'); },
    }] };
    const mapped = await mapRepository(ctx, options);
    const next = await mapRepository(ctx, options);
    const read = (id) => store.get('SELECT generation,observed_at,commit_sha,length(attrs) AS bytes FROM facts WHERE id=?', id);
    console.log(JSON.stringify({
      legacyEnd, mapped, nextUnchanged: next.unchanged, version: store.meta('schema_version'),
      remaining: store.get('SELECT count(*) AS n FROM fact_blocks WHERE id<=?', legacyEnd).n,
      rebound: store.get('SELECT count(*) AS n FROM fact_block_sources').n,
      marker: store.meta(${JSON.stringify(FACT_REBIND)}),
      facts: store.get('SELECT count(*) AS n FROM fact_lookup').n,
      preserved: read(${JSON.stringify(factId(survivors[1]))}),
      added: read(${JSON.stringify(factId(survivors[0]))}),
      obsolete: read(${JSON.stringify(factId(nodeFact('module', paths[0] + '#obsolete', { path: paths[0] }, source(paths[0]))))}),
      foreignKeys: store.all('PRAGMA foreign_key_check'),
      peakMiB: process.resourceUsage().maxRSS / 1024,
      peaks,
    }));
    store.close();
  `, file], { encoding: 'utf8' }));
  assert.equal(metrics.version, '23');
  assert.ok(metrics.legacyEnd > 2 * count * perFile / 256, 'large attributes make the migration flush several blocks per row batch');
  assert.equal(metrics.mapped.staged, true);
  assert.equal(metrics.mapped.failure_count, 0);
  assert.equal(metrics.mapped.cache.extracted, 0);
  assert.equal(metrics.mapped.generation, 3);
  assert.equal(metrics.facts, count * perFile);
  assert.equal(metrics.rebound, count);
  assert.equal(metrics.remaining, 0);
  assert.equal(metrics.marker, null);
  assert.equal(metrics.nextUnchanged, true);
  assert.equal(metrics.obsolete, null);
  assert.deepEqual(metrics.preserved, { generation: 2, observed_at: 'then', commit_sha: 'revision', bytes: JSON.stringify(survivors[1].attrs).length });
  assert.equal(metrics.added.generation, 3);
  assert.equal(metrics.added.commit_sha, fixture.commit);
  assert.deepEqual(metrics.foreignKeys, []);
  t.diagnostic(`migration and rebind peaked at ${metrics.peakMiB.toFixed(1)} MiB RSS under a 96 MiB V8 heap limit`);
  assert.ok(metrics.peakMiB < 384, JSON.stringify(metrics.peaks));
});

test('an interrupted schema 23 migration rolls back and the schema 22 store migrates on retry', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema22Store(file);
  old.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
  old.run("INSERT INTO edge_names VALUES(1,'module:src/a.cs')");
  old.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<768)
    INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,attrs,observation_id,digest)
    SELECT printf('legacy-%d',i),1,0,1,'{}',1,'digest' FROM seq`);
  const facts = 'SELECT * FROM facts ORDER BY id';
  const before = old.all(facts);
  const v23 = MIGRATIONS.find((m) => m.id === 23);
  assert.throws(() => runMigrations(old.db, { ddl: DDL_V1, migrations: [...SCHEMA_22, {
    ...v23,
    up(db, ctx) {
      v23.up(db, ctx);
      assert.ok(old.get('SELECT count(*) AS n FROM fact_blocks').n >= 3);
      throw new Error('interrupted schema 23 publication');
    },
  }] }), /interrupted schema 23 publication/);
  old.close();

  const reopened = new Schema22Store(file);
  assert.equal(reopened.meta('schema_version'), '22');
  assert.equal(reopened.get("SELECT 1 FROM sqlite_schema WHERE name='fact_lookup'"), null);
  assert.deepEqual(reopened.all(facts), before);
  reopened.close();
  const retried = new Store(file);
  t.after(() => retried.close());
  assert.equal(retried.meta('schema_version'), '23');
  assert.equal(retried.get("SELECT 1 FROM sqlite_schema WHERE name='fact_rows'"), null);
  assert.deepEqual(retried.all(facts), before);
  assert.deepEqual(retried.all('PRAGMA foreign_key_check'), []);
});

test('indexed text evidence is readable from schema 22 before a writer upgrades the store', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 's.db');
  const old = new Schema22Store(file);
  old.run(`INSERT INTO nodes(id,type,name,path,attrs,label,fact_ids) VALUES
    ('module:src/a.cs','module','a.cs','src/a.cs','{}','observed','[]'),
    ('constant:counter.name','constant','counter.name',NULL,'{}','observed','[]')`);
  old.run("INSERT INTO fact_observations VALUES(1,'then','revision')");
  old.run(`INSERT INTO fact_rows(id_key,generation,kind_key,subject_key,predicate,object_key,attrs,source_ref,observation_id)
    VALUES ('legacy-def',1,1,(SELECT n FROM edge_names WHERE name='module:src/a.cs'),'DEFINES',
      (SELECT n FROM edge_names WHERE name='constant:counter.name'),'{"form":"constant","name":"Counter","line":2}','src/a.cs:2',1)`);
  old.close();

  const reader = new Store(file, { readOnly: true });
  t.after(() => reader.close());
  const run = () => searchText(dir, { text: 'counter.name', graph: Graph.fromStore(reader), store: reader, config: {} });
  assert.equal(reader.meta('schema_version'), '22');
  const result = run();
  assert.equal(result.answered_by, 'graph');
  assert.equal(result.definitions[0].path, 'src/a.cs');
  assert.equal(result.definitions[0].line, 2);
});
