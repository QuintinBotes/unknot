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
    }
  }
});
