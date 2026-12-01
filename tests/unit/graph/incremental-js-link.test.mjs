// The JavaScript linker links again only the files a change reaches (#145): the changed files, the
// files whose link read them (link_refs), and the files whose resolutions probed a directory where a
// file came or went. Each step is compared, row by row, with a cold map of the tree as it then is,
// on the cases that break a naive reuse: a deleted import target, a renamed export, a new file that
// satisfies an unresolved import, re-export chains and a cycle.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { UNUSED_PATH } from '../../../runtime/state/store-keys.mjs';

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

const write = (dir, path, body) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
};

const chain = (i, n) => `import { f${(i + 1) % n} } from './f${(i + 1) % n}.js';\nexport function f${i}(x) { return x > ${i} ? f${(i + 1) % n}(x - 1) : ${i}; }\n`;
const N = 40;
const tree = {
  'web/a.js': "import { b } from './b.js';\nexport function a() { return b(); }\n",
  'web/b.js': 'export function b() { return 1; }\n',
  'web/a.test.js': "import { a } from './a.js';\ntest('a', () => a());\n",
  'web/use.js': "import { deep } from './barrel.js';\nexport function use() { return deep(); }\n",
  'web/barrel.js': "export * from './mid.js';\n",
  'web/mid.js': "export { deep } from './leaf.js';\n",
  'web/leaf.js': 'export function deep() { return 2; }\n',
  'web/wants.js': "import { later } from './later';\nimport { boxed } from './box';\nexport function wants() { return later() + boxed(); }\n",
  'web/ring.js': "import { spun } from './one.js';\nexport function ring() { return spun(); }\n",
  'web/one.js': "export * from './two.js';\n",
  'web/two.js': "export * from './one.js';\n",
  ...Object.fromEntries(Array.from({ length: N }, (_, i) => [`lib/f${i}.js`, chain(i, N)])),
};

test('an incremental JavaScript link stores what a cold map stores, linking again only what a change reaches (#145)', async () => {
  const files = { ...tree };
  const p = K.makeProject({ files });
  const first = await map(p);
  const total = first.link.javascript.files;
  assert.equal(first.link.javascript.relinked, total, 'the first map links every file');
  assert.ok(p.ctx.store.get("SELECT COUNT(*) AS n FROM link_refs WHERE adapter = (SELECT id FROM store_keys WHERE key = 'javascript')").n > 0);

  const step = async (name, edit) => {
    edit(files);
    for (const [path, body] of Object.entries(files)) write(p.dir, path, body);
    K.git(p.dir, 'add', '-A');
    K.git(p.dir, 'commit', '-q', '-m', name);
    const delta = await map(p);
    const cold = K.makeProject({ files });
    await map(cold);
    const a = dump(p.ctx);
    const b = dump(cold.ctx);
    for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `${name}: ${k} match a cold map`);
    return delta.link.javascript;
  };
  const del = (path) => (f) => {
    delete f[path];
    rmSync(join(p.dir, path));
  };
  const edges = (src) => p.ctx.store.all("SELECT type, dst FROM edges WHERE src = ? AND type != 'CONTAINS' ORDER BY type, dst", src).map((r) => `${r.type} ${r.dst}`);

  const ten = await step('ten files edited', (f) => { for (let i = 0; i < 10; i++) f[`lib/f${i * 4}.js`] += `export const touched${i} = ${i};\n`; });
  // Each edited file and the one file that imports it.
  assert.equal(ten.relinked, 20, `ten edits link their importers again, not every file (${JSON.stringify(ten)})`);

  await step('a deleted import target', del('web/b.js'));
  assert.deepEqual(edges('module:web/a.js'), [], 'a.js no longer imports or calls b');

  const renamed = await step('a renamed export at the end of a re-export chain', (f) => { f['web/leaf.js'] = 'export function deeper() { return 2; }\n'; });
  assert.ok(renamed.relinked < total, JSON.stringify(renamed));
  assert.ok(!edges('function:web/use.js#use').length, 'use() no longer calls through the chain');

  await step('a link in the re-export chain moves', (f) => {
    f['web/leaf2.js'] = 'export function deep() { return 3; }\n';
    f['web/mid.js'] = "export { deep } from './leaf2.js';\n";
  });
  assert.deepEqual(edges('function:web/use.js#use'), ['CALLS function:web/leaf2.js#deep']);

  const satisfied = await step('new files satisfy unresolved imports', (f) => {
    f['web/later.ts'] = 'export function later(): number { return 4; }\n';
    f['web/box/index.js'] = 'export function boxed() { return 5; }\n';
  });
  assert.ok(satisfied.relinked < total, JSON.stringify(satisfied));
  assert.deepEqual(edges('module:web/wants.js'), ['IMPORTS module:web/box/index.js', 'IMPORTS module:web/later.ts']);

  await step('a name found through a re-export cycle', (f) => { f['web/two.js'] = "export * from './one.js';\nexport function spun() { return 6; }\n"; });
  assert.deepEqual(edges('function:web/ring.js#ring'), ['CALLS function:web/two.js#spun']);
  await step('the cycle loses the name', (f) => { f['web/two.js'] = "export * from './one.js';\n"; });

  await step('a package gains its first importer', (f) => { f['web/a.js'] = "import lib from 'lib';\n" + f['web/a.js']; });
  await step('it loses its last importer', (f) => { f['web/a.js'] = f['web/a.js'].replace("import lib from 'lib';\n", ''); });
  const refs = "SELECT count(*) AS n FROM link_ref_dependents d JOIN store_paths s ON s.id = d.path WHERE s.path = 'dep:lib'";
  assert.equal(p.ctx.store.get(refs).n, 0, 'no reverse reference outlives its sources (#441)');
  await step('another file imports it', (f) => { f['web/b.js'] = "import lib from 'lib';\n" + f['web/b.js']; });

  const configured = await step('a tsconfig links every file again', (f) => { f['tsconfig.json'] = '{ "compilerOptions": { "baseUrl": "." } }\n'; });
  assert.equal(configured.relinked, configured.files);
  assert.equal(p.ctx.store.get(`SELECT count(*) AS n FROM store_paths WHERE ${UNUSED_PATH}`).n, 0, 'no path or link key outlives the rows naming it');

  p.ctx.store.run('DELETE FROM link_refs');
  const missing = await step('missing link_refs link every file again', (f) => { f['lib/f1.js'] += 'export const again = 1;\n'; });
  assert.equal(missing.relinked, missing.files);
});
