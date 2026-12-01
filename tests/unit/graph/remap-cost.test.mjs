// A re-map costs in proportion to the change, and the store does not grow with each one (#88).
// Assertions are on work done (calls, files scanned, rows and blobs kept), never on time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkTmp } from '../../helpers/tmp.mjs';
import * as K from '../../helpers/kernel.mjs';
import { encodeExtraction, readExtraction } from '../../../runtime/state/extraction-cache.mjs';
import { pageReader } from '../../../runtime/state/extraction-pages.mjs';
import { readHistoryCache, saveHistoryCache } from '../../../runtime/graph/history-cache.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { rng } from '../../helpers/incremental-link.mjs';

after(() => K.cleanup());

const config = K.cfg({ mode: 'plan' });
const map = (p, extra = {}) => mapRepository(p.ctx, { config, configDigest: 'd', history: false, ...extra });
const commit = (p, msg) => { K.git(p.dir, 'add', '-A'); K.git(p.dir, 'commit', '-q', '-m', msg); };

const files = {
  'src/metrics.js': "export const CHECKOUT_LATENCY = 'checkout.latency.ms';\n",
  'src/use.js': "import { CHECKOUT_LATENCY } from './metrics.js';\nexport function record() { return CHECKOUT_LATENCY; }\n",
  'src/a.js': 'export const a = 1;\n',
  'src/b.js': "import { a } from './a.js';\nexport const b = a + 1;\n",
  'src/c.js': "import { b } from './b.js';\nexport const c = b + 1;\n",
};

test('a re-map of an unchanged tree does no linking, discovery or projection work', async () => {
  const p = K.makeProject({ files });
  const seen = { link: 0, discover: 0 };
  const spy = {
    id: 'spy', version: '1', capabilities: { files: ['**/*.js'] },
    extract: (f) => [nodeFact('module', f.path, { path: f.path }, prov({ source_type: 'ast', source_ref: f.path, extractor: 'spy@1', confidence: 'high' }))],
    link: async () => { seen.link++; return []; },
    discover: async () => { seen.discover++; return []; },
  };
  const first = await map(p, { adapters: [spy] });
  assert.deepEqual(seen, { link: 1, discover: 1 });
  const again = await map(p, { adapters: [spy] });
  assert.deepEqual(seen, { link: 1, discover: 1 }, 'nothing re-linked or rediscovered');
  assert.equal(again.unchanged, true);
  assert.equal(again.generation, first.generation);
  assert.deepEqual([again.nodes, again.edges, again.facts, again.status], [first.nodes, first.edges, first.facts, first.status]);
  // Any changed file makes it a full (incremental) map again.
  writeFileSync(join(p.dir, 'src/a.js'), 'export const a = 2;\n');
  commit(p, 'edit');
  const changed = await map(p, { adapters: [spy] });
  assert.equal(changed.unchanged, undefined);
  assert.deepEqual(seen, { link: 2, discover: 2 });
});

test('a reused map reports this run\'s counts and says so in text (#182)', async () => {
  const p = K.makeProject({ files });
  const first = await map(p);
  assert.ok(Object.values(first.adapters).some((a) => a.extracted > 0) && first.discover_files, 'the first map did the work');
  const again = await map(p);
  assert.equal(again.unchanged, true);
  for (const [id, a] of Object.entries(again.adapters)) assert.deepEqual([a.extracted, a.cached], [0, a.files], id);
  for (const [id, l] of Object.entries(again.link ?? {})) assert.equal(l.relinked, 0, id);
  assert.deepEqual([first.projection.hashed > 0, again.projection.hashed], [true, 0], 'nothing was hashed');
  assert.equal(again.discover_files, undefined);
  assert.match(again.generated_at, /^\d{4}-\d\d-\d\dT/);
  // The CLI maps with the project's own config: its second map is the reused one.
  const cli = () => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), 'map', '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } }).stdout.split('\n')[0];
  assert.ok(cli().startsWith('Mapped '));
  const line = cli();
  assert.ok(/^Unchanged since the last map: reused generation \d+ from \d{4}-\d\d-\d\dT[^ ]+ \(/.test(line), line);
});

test('map --full on an unchanged tree rebuilds from scratch instead of reusing (#354)', async () => {
  const p = K.makeProject({ files });
  const first = await map(p);
  const full = await map(p, { full: true });
  assert.equal(full.unchanged, undefined);
  assert.equal(full.full, true);
  assert.equal(full.mode, 'full');
  assert.equal(full.staged, false);
  assert.equal(full.generation, first.generation, 'identical facts keep the generation number: cold equals incremental');
  assert.ok(Object.values(full.adapters).some((a) => a.extracted > 0), 'extracted again');
  assert.deepEqual([full.nodes, full.edges], [first.nodes, first.edges]);
});

test('map reports the current mode and staging after a full rebuild (#397)', () => {
  const p = K.makeProject({ files, config: 'version: 1\nmode: plan\nmap:\n  staged: true\n' });
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), 'map', '--cwd', p.dir, '--no-history', ...args], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const cold = JSON.parse(cli('--json'));
  assert.equal(cold.mode, 'full');
  assert.equal(cold.staged, true);
  assert.match(cli('--full'), /^Mode: full \(staged\)\.$/m);

  const text = cli();
  assert.match(text, /^Mode: reused \(not staged\)\.$/m);
  assert.doesNotMatch(text, /Full rebuild/);
  assert.match(text, /^Cache: [1-9]\d* reused, 0 extracted\.$/m);
  const reused = JSON.parse(cli('--json'));
  assert.equal(reused.mode, 'reused');
  assert.equal(reused.staged, false);
  assert.equal(reused.unchanged, true);
  assert.equal(reused.full, undefined);
  assert.equal(reused.staging_bytes, undefined);

  writeFileSync(join(p.dir, 'src/a.js'), 'export const a = 2;\n');
  assert.match(cli(), /^Mode: incremental \(not staged\)\.$/m);
});

test('a one-file edit rescans one file for constant uses, and the result equals a cold map', async () => {
  const p = K.makeProject({ files });
  const cold = await map(p);
  assert.ok(cold.discover_files.literals.scanned >= 5, 'a cold map scans every source file');
  const uses = (ctx) => ctx.store.all("SELECT id, subject, object, attrs FROM facts WHERE predicate = 'REFERENCES' AND attrs LIKE '%\"via\":\"CHECKOUT_LATENCY\"%' ORDER BY id");
  assert.equal(uses(p.ctx).length, 1);

  writeFileSync(join(p.dir, 'src/c.js'), "import { b } from './b.js';\nexport const c = b + 2;\n");
  commit(p, 'edit c');
  const edited = await map(p);
  assert.deepEqual(edited.discover_files.literals, { scanned: 1, cached: cold.discover_files.literals.scanned - 1 });

  // A new use is seen, a constant newly defined rescans everything (the set of names changed).
  writeFileSync(join(p.dir, 'src/b.js'), "import { CHECKOUT_LATENCY } from './metrics.js';\nexport const b = CHECKOUT_LATENCY;\n");
  commit(p, 'use in b');
  await map(p);
  assert.equal(uses(p.ctx).length, 2);
  const fresh = K.makeProject({ files: { ...files, 'src/b.js': "import { CHECKOUT_LATENCY } from './metrics.js';\nexport const b = CHECKOUT_LATENCY;\n", 'src/c.js': "import { b } from './b.js';\nexport const c = b + 2;\n" } });
  await map(fresh);
  const strip = (rows) => rows.map(({ id, object, attrs }) => ({ id, object, attrs }));
  assert.deepEqual(strip(uses(p.ctx)), strip(uses(fresh.ctx)));
});

test('literal discovery matches cold fact rows and adapter order over random edits', async () => {
  const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
  const definitions = ['src/defs.ts', 'src/other.ts'];
  const users = ['src/one.ts', 'src/two.ts', 'src/three.ts', 'src/four.ts'];
  const variants = {
    def: [null, 'export const METRIC_KEY = "checkout.latency";\n', 'export const METRIC_KEY = "orders.latency";\n',
      'export const QUEUE_KEY = "orders.queue";\n'],
    use: [null, 'export const value = 1;\n', 'export const value = QUEUE_KEY + METRIC_KEY;\n',
      '\nexport const value = METRIC_KEY + QUEUE_KEY;\n'],
  };
  const rows = ({ ctx }) => ctx.store.all(`SELECT id, kind, subject, predicate, object, attrs, source_type,
    source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id`);
  const observations = ({ ctx }) => JSON.parse(K.cas.casGet(ctx, JSON.parse(ctx.store.meta('discover:literals')).ref));
  for (const seed of [85, 145]) {
    const r = rng(seed);
    const files = { [definitions[0]]: variants.def[1], [users[0]]: variants.use[2] };
    const warm = K.makeProject({ files });
    const options = { only: ['literals'], config: K.cfg({ mode: 'plan', adapters: { literals: { max_name_users: 2 } } }) };
    await map(warm, options);
    for (let step = 0; step < 16; step++) {
      const def = r() < 0.35;
      const path = pick(r, def ? definitions : users);
      const value = pick(r, def ? variants.def : variants.use);
      if (files[path] === value || (!files[path] && value === null)) continue;
      if (value === null) {
        delete files[path];
        rmSync(join(warm.dir, path));
      } else {
        files[path] = value;
        writeFileSync(join(warm.dir, path), value);
      }
      if (step % 2) commit(warm, `edit ${step}`);
      const edit = await map(warm, options);
      const fresh = K.makeProject({ files });
      const cold = await map(fresh, options);
      assert.equal(edit.failure_count + cold.failure_count, 0);
      assert.deepEqual(rows(warm), rows(fresh), `seed ${seed}, step ${step}`);
      assert.deepEqual(observations(warm), observations(fresh), `discovery order at seed ${seed}, step ${step}`);
    }
  }
});

test('re-maps replace superseded discovery blobs and leave the write-ahead log empty', async () => {
  const p = K.makeProject({ files });
  const blobs = () => p.ctx.store.get("SELECT COUNT(*) AS n FROM artifacts WHERE label LIKE 'discover.%'").n;
  await map(p);
  const base = blobs();
  assert.ok(base > 0);
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(p.dir, 'src/use.js'), `import { CHECKOUT_LATENCY } from './metrics.js';\n${'\n'.repeat(i + 1)}export function record() { return CHECKOUT_LATENCY; }\n`);
    commit(p, `move ${i}`);
    await map(p);
    assert.equal(blobs(), base, 'one discovery blob per adapter, whatever the number of re-maps');
  }
  assert.equal(p.ctx.store.get('PRAGMA wal_checkpoint(PASSIVE)').log, 0, 'the write-ahead log is folded into the database');
});

/** The stored graph, minus what differs between maps of the same tree (generation, time, commit). */
const dump = (ctx) => ({
  nodes: ctx.store.all('SELECT * FROM nodes ORDER BY id'),
  edges: ctx.store.all('SELECT * FROM edges ORDER BY id'),
  facts: ctx.store.all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id'),
  derived: ctx.store.all("SELECT kind, key, body FROM derived WHERE kind != '_done' ORDER BY kind, key, body"),
});

test('clone fingerprints serve the link and are not stored; a re-map after edits, a rename, a deletion and a moved reference equals a cold map', async () => {
  const fixture = (name) => readFileSync(new URL(`../../fixtures/detectors/clones/${name}`, import.meta.url), 'utf8');
  const start = { ...files, 'src/orders.js': fixture('orders.js'), 'src/invoices.js': fixture('invoices.js') };
  const p = K.makeProject({ files: start });
  await map(p);
  const count = (sql) => p.ctx.store.get(`SELECT COUNT(*) AS n FROM ${sql} LIKE '%"fingerprints"%'`).n;
  const clones = (ctx) => ctx.store.all("SELECT id FROM nodes WHERE attrs LIKE '%\"clones\"%' ORDER BY id").map((r) => r.id);
  assert.deepEqual(clones(p.ctx), ['module:src/invoices.js', 'module:src/orders.js']);
  const readPage = pageReader(p.ctx.store.db);
  const cached = p.ctx.store.all("SELECT facts, extraction_page FROM file_index WHERE adapter='quality'");
  assert.ok(cached.some((r) => {
    const facts = readExtraction(r.extraction_page === null ? r.facts : readPage(r.extraction_page, r.facts).json);
    return facts.some((f) => f.attrs?.fingerprints?.length);
  }), 'the per-file cache keeps them for the next link');
  assert.equal(count('facts WHERE attrs') + count('nodes WHERE attrs'), 0, 'the graph does not');

  const final = { ...start, 'src/invoices.js': `${start['src/invoices.js']}\nexport function extra() { return 1; }\n`, 'src/c.js': "import { a } from './a.js';\nexport const c = a + 1;\n" };
  final['src/orders-renamed.js'] = final['src/orders.js'];
  delete final['src/orders.js'];
  delete final['src/use.js'];
  writeFileSync(join(p.dir, 'src/invoices.js'), final['src/invoices.js']);
  writeFileSync(join(p.dir, 'src/c.js'), final['src/c.js']);
  K.git(p.dir, 'mv', 'src/orders.js', 'src/orders-renamed.js');
  K.git(p.dir, 'rm', '-q', 'src/use.js');
  commit(p, 'edit, rename, delete, move a reference');
  const delta = await map(p);
  assert.ok(delta.cache.extracted > 0 && delta.cache.hits > 0);
  assert.deepEqual(clones(p.ctx), ['module:src/invoices.js', 'module:src/orders-renamed.js']);

  const cold = K.makeProject({ files: final });
  await map(cold);
  const a = dump(p.ctx);
  const b = dump(cold.ctx);
  for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `${k} match a cold map`);
});

test('a new commit reads only that commit from git, and the history equals one read in full', async () => {
  const { casGet, casPut } = await import('../../../runtime/state/cas.mjs');
  const hconfig = K.cfg({ mode: 'plan', decomposition: { min_shared_commits: 1 } });
  const hmap = (p) => mapRepository(p.ctx, { config: hconfig, configDigest: 'd' });
  const p = K.makeProject({ files });
  const change = (n) => {
    for (const f of ['src/a.js', 'src/b.js']) writeFileSync(join(p.dir, f), `${files[f]}// ${n}\n`);
    commit(p, `change ${n}`);
  };
  for (let n = 1; n <= 3; n++) change(n);
  const first = await hmap(p);
  assert.equal(first.history.commits, 4);
  assert.equal(first.history.commits_read, 4);
  // Restore the two legacy JSON artifacts before adding a commit. A project
  // upgrading its mapper can still reuse its history and replace both blobs.
  const legacy = [];
  for (const [key, label] of [['history:cache', 'history'], ['history:commits', 'history.commits']]) {
    const meta = JSON.parse(p.ctx.store.meta(key));
    const json = JSON.stringify(readHistoryCache(p.ctx, meta.ref));
    const ref = casPut(p.ctx, json, { mediaType: 'application/json', label });
    legacy.push(ref);
    p.ctx.store.meta(key, JSON.stringify({ ...meta, ref }));
  }
  p.ctx.store.meta('map:last', '');
  assert.equal((await hmap(p)).history.cached, true);
  change(4);
  const next = await hmap(p);
  assert.equal(next.history.commits, 5);
  assert.equal(next.history.commits_read, 1, 'only the new commit is read');
  assert.ok(next.history.co_change_pairs > 0);
  const ref = JSON.parse(p.ctx.store.meta('history:cache')).ref;
  assert.equal(p.ctx.store.get('SELECT media_type FROM artifacts WHERE digest=?', ref).media_type, 'application/gzip');
  assert.ok(casGet(p.ctx, ref).length < Buffer.byteLength(JSON.stringify(readHistoryCache(p.ctx, ref))));
  for (const old of legacy) assert.equal(p.ctx.store.get('SELECT digest FROM artifacts WHERE digest=?', old), null);
  const incremental = historyOf(p.ctx);

  // Without the per-commit cache every commit is read again: the same history, so the graph does not change.
  for (const k of ['history:commits', 'history:cache', 'map:last']) p.ctx.store.meta(k, '');
  const full = await hmap(p);
  assert.equal(full.history.commits_read, 5);
  assert.deepEqual(historyOf(p.ctx), incremental);
  assert.equal(full.generation, next.generation);
});

test('a fast-forward walks only the new commits and matches a cold map of the same HEAD', async () => {
  const p = K.makeProject({ files });
  const config = K.cfg({ decomposition: { min_shared_commits: 1 } });
  const map = (ctx) => mapRepository(ctx, { config, configDigest: 'history-extension' });
  const edit = (n) => {
    for (const path of ['src/a.js', 'src/b.js']) writeFileSync(join(p.dir, path), `${files[path]}// ${n}\n`);
    commit(p, `edit ${n}`);
  };
  edit(1);
  edit(2);
  await map(p.ctx);
  edit(3);
  edit(4);
  const incremental = await map(p.ctx);
  assert.equal(incremental.history.commits_read, 2);
  assert.equal(incremental.history.commits_walked, 2);
  const dir = mkTmp(join(tmpdir(), 'uk-cold-history-'));
  const store = K.store.openStore(join(dir, 'cold.sqlite'));
  const cold = { ...p.ctx, store, paths: { ...p.ctx.paths, cas: join(dir, 'cas') } };
  try {
    const result = await map(cold);
    assert.equal(result.commit, incremental.commit);
    assert.equal(result.history.commits_walked, 5);
    assert.deepEqual(historyOf(p.ctx), historyOf(cold));
    assert.deepEqual(dump(p.ctx), dump(cold));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed or superseded history publication preserves the last complete cache pair', () => {
  const { ctx } = K.makeProject({ files });
  const snapshot = () => ({ priorFacts: ctx.store.meta('history:cache'), priorCommits: ctx.store.meta('history:commits') });
  const history = (path) => ({ facts: [{ path }], commits: [{ sha: 'c', time: 1, files: [{ path }] }], stats: {} });
  const publish = (prior, key) => saveHistoryCache(ctx, { ...prior, key, history: history(key), version: 2 });
  publish(snapshot(), 'first');
  const first = snapshot();
  ctx.store.db.exec("CREATE TRIGGER stop_history BEFORE INSERT ON meta WHEN NEW.key='history:commits' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(() => publish(first, 'second'), /interrupted/);
  assert.deepEqual(snapshot(), first);
  assert.deepEqual(readHistoryCache(ctx, JSON.parse(first.priorFacts).ref), history('first').facts);
  assert.deepEqual(readHistoryCache(ctx, JSON.parse(first.priorCommits).ref), history('first').commits);
  ctx.store.db.exec('DROP TRIGGER stop_history');
  publish(first, 'second');
  const second = snapshot();
  publish(first, 'stale');
  assert.deepEqual(snapshot(), second);
  assert.deepEqual(readHistoryCache(ctx, JSON.parse(second.priorFacts).ref), history('second').facts);
  assert.deepEqual(readHistoryCache(ctx, JSON.parse(second.priorCommits).ref), history('second').commits);
});

test('dropping one adapter\'s previous blob keeps a blob another adapter still references', async () => {
  const { casDrop, casPut } = await import('../../../runtime/state/cas.mjs');
  const p = K.makeProject({ files });
  const ref = casPut(p.ctx, '[]', { label: 'discover.a' });
  assert.equal(casPut(p.ctx, '[]', { label: 'discover.b' }), ref, 'identical content shares one blob');
  p.ctx.store.meta('discover:b', JSON.stringify({ key: 'k', ref }));
  casDrop(p.ctx, ref, 'discover.a');
  assert.ok(p.ctx.store.get('SELECT 1 AS x FROM artifacts WHERE digest = ?', ref), 'still referenced by discover:b');
  p.ctx.store.meta('discover:b', JSON.stringify({ key: 'k', ref: 'sha256:' + '0'.repeat(64) }));
  casDrop(p.ctx, ref, 'discover.a');
  assert.equal(p.ctx.store.get('SELECT 1 AS x FROM artifacts WHERE digest = ?', ref) ?? null, null, 'dropped once nothing references it');
});

// A shallow clone, mapped, deepened and mapped again, against a full read of the same state (#88).
const hconfig = K.cfg({ mode: 'plan', decomposition: { min_shared_commits: 1 } });
const hmap = (ctx) => mapRepository(ctx, { config: hconfig, configDigest: 'd' });
const historyOf = (ctx) => readHistoryCache(ctx, JSON.parse(ctx.store.meta('history:cache')).ref);
const fullRead = async (ctx) => {
  for (const k of ['history:commits', 'history:cache', 'map:last']) ctx.store.meta(k, '');
  const r = await hmap(ctx);
  return { r, facts: historyOf(ctx) };
};

async function shallowCloneOf(commits) {
  const p = K.makeProject({ files });
  for (let n = 1; n < commits; n++) {
    for (const f of ['src/a.js', 'src/b.js']) writeFileSync(join(p.dir, f), `${files[f]}// ${n}\n`);
    commit(p, `change ${n}`);
  }
  const dir = mkTmp(join(tmpdir(), 'uk-clone-'));
  K.git(dir, 'clone', '-q', '--depth', '2', `file://${p.dir}`, '.');
  return { origin: p, ctx: K.context.openProject(dir, { create: true }), dir };
}

test('a shallow boundary commit is not cached: after --unshallow the history equals a full read', async () => {
  const c = await shallowCloneOf(5);
  const shallow = await hmap(c.ctx);
  assert.match(shallow.history.unmeasured, /shallow/);
  K.git(c.dir, 'fetch', '-q', '--unshallow');
  const deep = await hmap(c.ctx);
  assert.equal(deep.history.unmeasured, undefined);
  const incremental = historyOf(c.ctx);
  const full = await fullRead(c.ctx);
  assert.deepEqual(incremental, full.facts);
  assert.equal(deep.history.co_change_pairs, full.r.history.co_change_pairs);
});

test('with history on, an incremental map through a deepen and a new commit equals a full read', async () => {
  const c = await shallowCloneOf(6);
  await hmap(c.ctx);
  K.git(c.dir, 'fetch', '-q', '--deepen', '1');
  await hmap(c.ctx);
  for (const f of ['src/a.js', 'src/b.js']) writeFileSync(join(c.dir, f), `${files[f]}// new\n`);
  commit({ dir: c.dir }, 'new');
  const next = await hmap(c.ctx);
  const incremental = historyOf(c.ctx);
  const full = await fullRead(c.ctx);
  assert.deepEqual(incremental, full.facts);
  assert.equal(next.history.commits, full.r.history.commits);
  assert.equal(next.history.co_change_pairs, full.r.history.co_change_pairs);
});

test('a ten-file edit decodes only the changed files\' cached facts, looks up and projects only them, and covers as a cold map does (#145)', async () => {
  const tree = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/m${i}.js`, `export function f${i}(x) { if (x) return ${i}; return 0; }\n`]));
  const p = K.makeProject({ files: tree });
  const cold = await map(p);
  assert.deepEqual([cold.facts_read.files, cold.facts_read.pages], [0, 0], 'a cold map extracts, it decodes nothing');
  for (let i = 0; i < 60; i += 6) tree[`src/m${i}.js`] = `export class C${i} { a() {} }\n`;
  for (let i = 0; i < 60; i += 6) writeFileSync(join(p.dir, `src/m${i}.js`), tree[`src/m${i}.js`]);
  commit(p, 'ten files');
  const edit = await map(p);
  assert.equal(edit.adapters.javascript.extracted, 10);
  // Coverage and the linkers read the edited files only; no step reads every file (#145 M4).
  assert.ok(edit.facts_read.files <= 10, JSON.stringify(edit.facts_read));
  assert.equal(edit.facts_read.all.files, 0, JSON.stringify(edit.facts_read));
  // The other 50 files are not looked up in the cache (#145 M4): their census entries are unchanged.
  assert.ok(edit.cache.looked_up > 0 && edit.cache.looked_up <= 10 * Object.keys(edit.adapters).length, JSON.stringify(edit.cache));
  // Projection writes the pages of the edited files (each file's facts, and each linker's share for it) and reads few others.
  assert.equal(edit.projection.matched, 'runs');
  assert.deepEqual(edit.link_inputs, { checked: 10, loaded: 0 });
  assert.ok(edit.projection.metadata_chunks > 0 && edit.projection.metadata_chunks <= 10, JSON.stringify(edit.projection));
  assert.ok(edit.projection.pages.dirty <= 30 && edit.projection.pages.read < 60, JSON.stringify(edit.projection));
  const fresh = await map(K.makeProject({ files: tree }));
  assert.deepEqual([edit.coverage, edit.analysis], [fresh.coverage, fresh.analysis]);
  assert.deepEqual([edit.facts, edit.nodes, edit.edges], [fresh.facts, fresh.nodes, fresh.edges]);
});

test('a map reuses the extraction references of a partial disk-backed batch', async () => {
  const tree = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/partial/p${i}.js`, `export const n${i} = ${i};\n`]));
  const p = K.makeProject({ files: tree });
  const adapter = {
    id: 'test', version: '1', capabilities: { files: ['src/partial/*.js'] },
    extract: (file, text) => [nodeFact('module', file.path, { path: file.path, attrs: { text } },
      prov({ source_type: 'ast', source_ref: `${file.path}:1`, extractor: 'test' }))],
  };
  const options = { config: { ...config, map: { staged: true } }, adapters: [adapter] };
  const cold = await map(p, options);
  assert.equal(cold.staged, true);
  assert.equal(cold.cache.extracted, 7);
  writeFileSync(join(p.dir, 'src/partial/p0.js'), 'export const n0 = 8;\n');
  commit(p, 'edit a member of the batch');
  const edit = await map(p, options);
  assert.equal(edit.cache.looked_up, 1);
  assert.equal(edit.cache.extracted, 1);
  assert.equal(edit.facts_read.all.facts, 0);
  assert.equal(edit.projection.pages.read, 1);
});

test('a changed map reuses and packs legacy extraction JSON while verification can read both representations', async () => {
  const { graphPair } = await import('../../../runtime/verify/checks.mjs');
  const p = K.makeProject({ files: { ...files, 'src/long.js': Array.from({ length: 25 }, (_, i) => `export function café${i}() { return '測試'; }`).join('\n') } });
  await map(p);
  const query = "SELECT facts, extraction_page FROM file_index WHERE adapter='javascript' AND path='src/long.js'";
  const cached = p.ctx.store.get(query);
  assert.ok(cached.extraction_page !== null);
  const expected = JSON.parse(pageReader(p.ctx.store.db)(cached.extraction_page, cached.facts).json);
  const json = JSON.stringify(expected);
  p.ctx.store.run("UPDATE file_index SET facts=?,extraction_page=NULL WHERE adapter='javascript' AND path='src/long.js'", json);
  const pair = () => graphPair(p.ctx, { config, worktree: p.dir, base: K.git(p.dir, 'rev-parse', 'HEAD'), changes: [] });
  const symbols = (graph) => graph.before.nodes('function').map((n) => n.id).sort();
  const before = symbols(await pair());
  assert.ok(before.some((n) => n.includes('src/long.js')));
  writeFileSync(join(p.dir, 'src/a.js'), 'export const a = 3;\n');
  commit(p, 'one edit');
  const mapped = await map(p);
  assert.equal(mapped.adapters.javascript.extracted, 1);
  const again = p.ctx.store.get(query).facts;
  assert.ok(again instanceof Uint8Array && again.length < Buffer.byteLength(json));
  assert.deepEqual(readExtraction(again), expected);
  assert.deepEqual(symbols(await pair()), before);
});

test('cache lookups batch ordinary rows, keep census order and fetch oversized payloads individually', async () => {
  const { extractionRows } = await import('../../../runtime/state/extraction-cache.mjs');
  const { ctx: { store } } = K.makeProject({ files: {} });
  const files = Array.from({ length: 130 }, (_, i) => ({ path: `dir/quoted"名-${130 - i}.ts` }));
  const put = store.db.prepare('INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,?,?,?,?)');
  for (const f of files) put.run(f.path, 'test', '1', 'config', f.path, '[]');
  const [first, big, gone, packed] = files;
  put.run(big.path, 'test', '1', 'config', 'old', '名'.repeat(24000));
  put.run(gone.path, 'test', '1', 'config', 'old', Buffer.alloc(72000));
  put.run(packed.path, 'test', '1', 'config', 'packed', Buffer.from([0, 31, 255]));
  put.run(first.path, 'other', '1', 'config', 'other', 'wrong adapter');

  let batches = 0, singles = 0;
  const rows = extractionRows({ prepare(sql) {
    const s = store.db.prepare(sql);
    return {
      all(...args) { batches++; return s.all(...args); },
      get(...args) { singles++; return s.get(...args); },
    };
  } });
  const iter = rows('test', files);
  assert.equal(iter.next().value[1].blob, first.path);
  // The large values are fetched on demand, including their current validity metadata.
  put.run(big.path, 'test', '2', 'updated', 'new', 'replaced');
  store.run('DELETE FROM file_index WHERE path=? AND adapter=?', gone.path, 'test');
  const remaining = [...iter];
  assert.deepEqual(remaining.map(([f]) => f.path), files.slice(1).map((f) => f.path));
  assert.deepEqual({ ...remaining[0][1] }, { path: big.path, blob: 'new', adapter_version: '2', config_digest: 'updated', extraction_page: null, facts: 'replaced' });
  assert.equal(remaining[1][1], undefined);
  assert.deepEqual([...remaining[2][1].facts], [0, 31, 255]);
  assert.equal(batches, 3);
  assert.equal(singles, 2);
});

test('mid-size extraction results use the same lossless encoding as larger entries and older stores', async () => {
  const { deflateSync } = await import('node:zlib');
  const json = JSON.stringify([{ name: '名'.repeat(120) }]);
  assert.ok(json.length < 256 && Buffer.byteLength(json) > 256);
  const packed = encodeExtraction(json);
  assert.ok(Buffer.isBuffer(packed) && packed.length < Buffer.byteLength(json));
  for (const cached of [json, deflateSync(json, { level: 1 }), packed]) assert.deepEqual(readExtraction(cached), JSON.parse(json));
  assert.equal(encodeExtraction('[]'), '[]');
});

test('an edited file\'s paged cache row is read before it is replaced, so the generic linker reuses the other files (#145)', async () => {
  const tree = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`src/J${i}.java`, `package p;\npublic class J${i} { public int n() { return ${i}; } }\n`]));
  const p = K.makeProject({ files: tree });
  await map(p);
  assert.ok(p.ctx.store.get("SELECT count(*) AS n FROM file_index WHERE adapter='generic' AND extraction_page IS NOT NULL").n >= 20);
  // A new method changes what the file declares: the linker compares it with what the file declared before.
  writeFileSync(join(p.dir, 'src/J3.java'), 'package p;\npublic class J3 { public int n() { return 3; } public int touched() { return 1; } }\n');
  commit(p, 'a method');
  const edit = await map(p);
  assert.ok(edit.link.generic.relinked < 5, JSON.stringify(edit.link));
});

test('an interrupted map does not leave reused files without their facts (#145)', async () => {
  for (const other of [config, K.cfg({ mode: 'plan', adapters: { javascript: { note: 1 } } })]) {
    const p = K.makeProject({ files });
    await map(p);
    // The second map publishes the profiles the fourth one reuses.
    writeFileSync(join(p.dir, 'src/use.js'), `${files['src/use.js']}export const u = 1;\n`);
    commit(p, 'edit');
    await map(p);
    // The interrupted map rewrites cache rows: an edited file's, or every file's under another configuration.
    writeFileSync(join(p.dir, 'src/a.js'), 'export const a = 9;\n');
    const interrupt = (phase) => { if (phase === 'all_facts') throw new Error('stop'); };
    await assert.rejects(map(p, { config: other, onPhase: interrupt }), /stop/);
    K.git(p.dir, 'checkout', '--', 'src/a.js');
    // Files that read src/a.js are linked again, from the facts of files this map does not extract.
    const b = "import { a } from './a.js';\nexport const b = a + 2;\n";
    writeFileSync(join(p.dir, 'src/b.js'), b);
    const after = await map(p);
    assert.deepEqual(after.failures, []);
    const cold = K.makeProject({ files: { ...files, 'src/use.js': `${files['src/use.js']}export const u = 1;\n`, 'src/b.js': b } });
    await map(cold);
    for (const t of ['nodes', 'edges']) {
      const rows = (q) => q.ctx.store.all(`SELECT * FROM ${t} ORDER BY id`).map((r) => ({ ...r }));
      assert.deepEqual(rows(p), rows(cold), t);
    }
  }
});
