// A re-map projects only the pages a change reached (#145 M4): each file's facts, and each linker's
// share for the file it linked. Random edit sequences over a small repository in several languages
// (imports, calls, a shared table, manifests, deleted and added files) are compared, row by row, with
// a cold map of the tree as it then is: facts, nodes, edges and derived facts.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import { rng } from '../../helpers/incremental-link.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => K.cleanup());

const config = K.cfg({ mode: 'plan' });
const map = (p) => mapRepository(p.ctx, { config, configDigest: 'd', history: false });

function dump(ctx) {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id'),
    derived: all("SELECT kind, key, body FROM derived WHERE kind != '_done' ORDER BY kind, key, body"),
  };
}

const N = 6;
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const js = (r, i) => {
  const j = Math.floor(r() * N);
  const t = pick(r, ['orders', 'users']);
  return `import { f${j} } from './m${j}.js';\nimport db from '../db.js';\nexport function f${i}(x) { db.collection('${t}').find(); return x ? f${j}(x - 1) : ${Math.floor(r() * 3)}; }\n${r() < 0.5 ? `export class C${i} { run() { return f${i}(1); } }\n` : ''}`;
};
const py = (r, i) => {
  const j = Math.floor(r() * N);
  return `from app.p${j} import g${j}\nimport requests\n\n\ndef g${i}(x):\n    return g${j}(x) if x else ${Math.floor(r() * 3)}\n${r() < 0.5 ? `\n\nclass K${i}:\n    def run(self):\n        return g${i}(1)\n` : ''}`;
};
const java = (r, i) => {
  const j = Math.floor(r() * N);
  return `package shop.j;\nimport shop.j.J${j};\npublic class J${i} { private J${j} next; public int n() { return ${Math.floor(r() * 3)}; } }\n`;
};
const kinds = [['web', 'js', js], ['app', 'py', py], ['java', 'java', java]];
const fileOf = (dir, ext, i) => (ext === 'js' ? `${dir}/m${i}.js` : ext === 'py' ? `${dir}/p${i}.py` : `${dir}/J${i}.java`);

function tree(r) {
  const files = {
    'db.js': 'export default { collection: (n) => ({ find: () => n }) };\n',
    'app/__init__.py': '',
    'schema.sql': 'CREATE TABLE orders (id INT PRIMARY KEY);\nCREATE TABLE users (id INT PRIMARY KEY);\n',
    'package.json': JSON.stringify({ name: 'shop', dependencies: { lodash: '1' } }),
    'requirements.txt': 'requests\n',
  };
  for (const [dir, ext, gen] of kinds) for (let i = 0; i < N; i++) if (r() < 0.8) files[fileOf(dir, ext, i)] = gen(r, i);
  return files;
}

function edit(r, files) {
  const n = 1 + Math.floor(r() * 3);
  for (let k = 0; k < n; k++) {
    const [dir, ext, gen] = pick(r, kinds);
    const i = Math.floor(r() * N);
    const path = fileOf(dir, ext, i);
    const roll = r();
    if (roll < 0.6) files[path] = gen(r, i);
    else if (roll < 0.8) delete files[path];
    else if (roll < 0.9) files['schema.sql'] = `CREATE TABLE orders (id INT PRIMARY KEY);\n${r() < 0.5 ? 'CREATE TABLE users (id INT PRIMARY KEY);\n' : ''}`;
    else files['package.json'] = JSON.stringify({ name: 'shop', dependencies: r() < 0.5 ? { lodash: '1' } : { lodash: '2', left: '1' } });
  }
}

test('a re-map that projects only the changed pages stores what a cold map stores (#145 M4)', async () => {
  for (const seed of [3, 11]) {
    const r = rng(seed);
    const files = tree(r);
    const p = K.makeProject({ files });
    await map(p);
    const on = new Set(Object.keys(files));
    for (let step = 0; step < 8; step++) {
      edit(r, files);
      for (const path of on) if (!(path in files)) rmSync(join(p.dir, path), { force: true });
      for (const [path, body] of Object.entries(files)) {
        mkdirSync(dirname(join(p.dir, path)), { recursive: true });
        writeFileSync(join(p.dir, path), body);
      }
      on.clear();
      for (const path of Object.keys(files)) on.add(path);
      K.git(p.dir, 'add', '-A');
      K.git(p.dir, 'commit', '-q', '-m', `step ${step}`, '--allow-empty');
      const got = await map(p);
      assert.equal(got.projection.matched, 'runs', `seed ${seed} step ${step}: projected from the changed pages`);
      const cold = K.makeProject({ files: { ...files } });
      const want = await map(cold);
      const a = dump(p.ctx);
      const b = dump(cold.ctx);
      for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `seed ${seed} step ${step}: ${k} match a cold map`);
      assert.deepEqual([got.facts, got.nodes, got.edges], [want.facts, want.nodes, want.edges]);
      // Coverage, from the per-file entries kept in chunks (#145).
      assert.deepEqual([got.coverage, got.analysis], [want.coverage, want.analysis], `seed ${seed} step ${step}: coverage matches a cold map`);
    }
  }
});

test('the one-row page snapshot of an earlier release is read, and written again in chunks (#145)', async () => {
  const r = rng(7);
  const files = tree(r);
  const p = K.makeProject({ files });
  await map(p);
  const store = p.ctx.store;
  // As an earlier release left it: every page in one row under the run format.
  const { brotliCompressSync, brotliDecompressSync } = await import('node:zlib');
  const rows = store.all("SELECT path, facts FROM file_index WHERE adapter='projection:pages'");
  const head = JSON.parse(brotliDecompressSync(rows.find((x) => x.path === '').facts));
  const pages = Object.assign({}, ...rows.filter((x) => x.path !== '').map((x) => JSON.parse(brotliDecompressSync(x.facts))));
  assert.ok(Object.keys(pages).length > 10);
  store.run("DELETE FROM file_index WHERE adapter='projection:pages'");
  store.run("INSERT INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES ('', 'projection:pages', '1', 'pages48:1', ?, ?)", head.g, brotliCompressSync(JSON.stringify({ ...head, pages })));
  const on = Object.keys(files);
  edit(r, files);
  for (const path of on) if (!(path in files)) rmSync(join(p.dir, path), { force: true });
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(p.dir, path)), { recursive: true });
    writeFileSync(join(p.dir, path), body);
  }
  K.git(p.dir, 'add', '-A');
  K.git(p.dir, 'commit', '-q', '-m', 'edit', '--allow-empty');
  const got = await map(p);
  assert.equal(got.projection.matched, 'runs');
  assert.equal(store.get("SELECT count(*) AS n FROM file_index WHERE adapter='projection:pages' AND config_digest='pages48:1'").n, 0);
  const cold = K.makeProject({ files: { ...files } });
  await map(cold);
  const a = dump(p.ctx);
  const b = dump(cold.ctx);
  for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `${k} match a cold map`);
});

test('an unchanged map vacuums only when more than a quarter of the pages are free', async () => {
  const p = K.makeProject();
  const { store } = p.ctx;
  await map(p);
  const pages = () => store.get('PRAGMA page_count').page_count;
  const free = () => store.get('PRAGMA freelist_count').freelist_count;
  const addFree = (bytes) => store.tx(() => {
    store.run('CREATE TABLE discarded(payload BLOB)');
    store.run('INSERT INTO discarded VALUES(zeroblob(?))', bytes);
    store.run('DROP TABLE discarded');
  });
  const graph = dump(p.ctx);
  addFree(8 * 4096);
  assert.ok(free() > 0 && free() * 4 <= pages());
  assert.equal((await map(p)).unchanged, true);
  assert.ok(free() > 0, 'a small freelist stays available for later writes');

  addFree(1024 * 1024);
  assert.ok(free() * 4 > pages());
  const before = pages();
  assert.equal((await map(p)).unchanged, true);
  assert.equal(free(), 0);
  assert.ok(pages() < before);
  assert.deepEqual(dump(p.ctx), graph);
});
