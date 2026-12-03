// A re-map reads only the files a change reached (#145 M4): each linker sees the files its `linkInput`
// names, kept between maps, and JavaScript links again from kept results without reading other files.
// Random edits over a repository drawn from every linker's fixtures (Kubernetes, Terraform, pipelines,
// ownership, contracts, migrations, SQL in code, DI registrations, ORM entities, constants, clones) are
// compared, row by row, with a cold map of the tree as it then is by linkers that read every file.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as K from '../../helpers/kernel.mjs';
import { rng } from '../../helpers/incremental-link.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { loadAdapters } from '../../../adapters/registry.mjs';

after(() => K.cleanup());

const config = K.cfg({ mode: 'plan' });
const map = (p) => mapRepository(p.ctx, { config, configDigest: 'd', history: false });
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures');

function dump(ctx) {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id'),
  };
}

const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
// Fixture files at their paths under the fixture directory, and the ownership files where they are read.
const POOL = {
  ...Object.fromEntries(['k8s', 'iac/terraform', 'database/flyway-pg', 'database/golang-migrate', 'database/alembic', 'database/django']
    .flatMap((d) => walk(join(fixtures, d)).map((f) => [relative(fixtures, f), readFileSync(f, 'utf8')]))),
  ...Object.fromEntries(['gha-ci.yml', 'gha-deploy.yml', 'gha-deploy-staging.yml', 'gitlab-ci.yml', 'flags.json', 'nx.json']
    .map((n) => [n.startsWith('gha-') ? `.github/workflows/${n}` : n, readFileSync(join(fixtures, 'delivery', n), 'utf8')])),
  ...Object.fromEntries(['openapi.yaml', 'asyncapi.yaml', 'pact.json', 'schema.graphql'].map((n) => [`api/${n}`, readFileSync(join(fixtures, 'contracts', n), 'utf8')])),
  CODEOWNERS: readFileSync(join(fixtures, 'ownership/CODEOWNERS'), 'utf8'),
  'services/checkout/OWNERS': readFileSync(join(fixtures, 'ownership/OWNERS-checkout'), 'utf8'),
  'services/shared/OWNERS': readFileSync(join(fixtures, 'ownership/OWNERS-shared'), 'utf8'),
  'docs/adr/0001-use-postgres.md': readFileSync(join(fixtures, 'ownership/0001-use-postgres.md'), 'utf8'),
  'docs/adr/0002-use-cockroach.md': readFileSync(join(fixtures, 'ownership/0002-use-cockroach.md'), 'utf8'),
  'catalog-info.yaml': readFileSync(join(fixtures, 'ownership/catalog-info.yaml'), 'utf8'),
};
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const N = 5;
const body = 'let t = 0;\n  for (let k = 0; k < x; k++) { t += k * 2; if (t > 100) { t -= 7; } else { t += 3; } }\n  return t;';
// Code the linkers read across files: constants and their uses, flags, routes, SQL, DI registrations, clones.
const code = {
  js: (r, i) => `import { f${pick(r, [0, 1, 2])} } from './m${pick(r, [0, 1, 2])}.js';\nexport const KEY${i} = '${pick(r, ['checkout.latency', 'orders.created', 'user.signup'])}';\nexport function f${i}(x) {\n  ${r() < 0.5 ? body : `return x + ${i};`}\n}\nconst app = require('express')();\napp.get('/orders${r() < 0.5 ? '' : '/:id'}', f${i});\nif (flags.isEnabled('${pick(r, ['new-checkout', 'dark-mode'])}')) f${i}(1);\n`,
  java: (r, i) => `package shop;\npublic class Repo${i} {\n  public int n(int x) {\n    ${r() < 0.5 ? body.replace(/let /g, 'int ') : 'return x;'}\n  }\n  String q = "${r() < 0.5 ? `SELECT * FROM ${pick(r, ['orders', 'users', 'payments'])} WHERE id = 1` : `SELECT o FROM Order${pick(r, [0, 1, 2])} o WHERE o.name = 'x'`}";\n}\n`,
  py: (r, i) => `from django.db import models\nfrom shop.base import Base\n\n\nclass Order${i}(${r() < 0.7 ? 'Base' : 'object'}):\n    name = models.CharField(max_length=${i + 1})\n`,
  cs: (r, i) => `namespace Shop;\npublic interface IService${i} {}\npublic class Service${i} : IService${i} {}\npublic static class Setup${i} { public static void Add(IServiceCollection services) { services.AddScoped<IService${pick(r, [0, 1, 2])}, Service${pick(r, [0, 1, 2])}>(); } }\n`,
};
const fileOf = (kind, i) => ({ js: `web/m${i}.js`, java: `src/main/java/shop/Repo${i}.java`, py: `shop/order${i}.py`, cs: `svc/Setup${i}.cs` }[kind]);
POOL['package.json'] = JSON.stringify({ name: 'shop', scripts: { start: 'node web/m0.js', worker: 'node ./web/m1.js' } });
POOL['shop/base.py'] = 'from django.db import models\n\n\nclass Base(models.Model):\n    class Meta:\n        abstract = True\n';

function edit(r, files) {
  const n = 1 + Math.floor(r() * 4);
  for (let k = 0; k < n; k++) {
    if (r() < 0.5) {
      const path = pick(r, Object.keys(POOL));
      if (path in files) delete files[path];
      else files[path] = POOL[path];
    } else {
      const kind = pick(r, Object.keys(code));
      const i = Math.floor(r() * N);
      if (r() < 0.2) delete files[fileOf(kind, i)];
      else files[fileOf(kind, i)] = code[kind](r, i);
    }
  }
}

test('a re-map that reads only the files a change reached stores what a cold map stores, for every linker (#145 M4)', async () => {
  // Linkers as they were before #145 M4: each reads every file.
  const everyFile = (await loadAdapters(config)).loaded.map(({ linkInput, ...a }) => a);
  for (const seed of [5, 17]) {
    const r = rng(seed);
    const files = {};
    for (const [path, text] of Object.entries(POOL)) if (r() < 0.5) files[path] = text;
    for (const kind of Object.keys(code)) for (let i = 0; i < N; i++) if (r() < 0.7) files[fileOf(kind, i)] = code[kind](r, i);
    const p = K.makeProject({ files });
    await map(p);
    const on = new Set(Object.keys(files));
    for (let step = 0; step < 8; step++) {
      edit(r, files);
      for (const path of on) if (!(path in files)) rmSync(join(p.dir, path), { force: true });
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(p.dir, path)), { recursive: true });
        writeFileSync(join(p.dir, path), text);
      }
      on.clear();
      for (const path of Object.keys(files)) on.add(path);
      K.git(p.dir, 'add', '-A');
      K.git(p.dir, 'commit', '-q', '-m', `step ${step}`, '--allow-empty');
      const got = await map(p);
      const cold = K.makeProject({ files: { ...files } });
      const want = await mapRepository(cold.ctx, { config, configDigest: 'd', history: false, adapters: everyFile });
      const a = dump(p.ctx);
      const b = dump(cold.ctx);
      for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `seed ${seed} step ${step}: ${k} match a cold map`);
      assert.deepEqual([got.facts, got.nodes, got.edges], [want.facts, want.nodes, want.edges]);
    }
  }
});

test('editing only a literal in one clone side re-lists the other side\'s differences, as a full map does (#524)', async () => {
  // A clone long and similar enough to list its differences. Identifiers and literals do not
  // change fingerprints, so only the stored diffs, read from both files' text, can go stale.
  const fn = (name, limit) => `export function ${name}(items, taxRate) {\n  let subtotal = 0;\n  for (const item of items) {\n    if (item.quantity <= 0) {\n      continue;\n    }\n    const line = item.price * item.quantity;\n    if (item.taxable) {\n      subtotal += line + line * taxRate;\n    } else {\n      subtotal += line;\n    }\n  }\n  if (subtotal > ${limit}) {\n    subtotal = subtotal - 5;\n  }\n  if (subtotal < 0) {\n    subtotal = 0;\n  }\n  // rounded to cents\n  return Math.round(subtotal * 100) / 100;\n}\n`;
  const clonesOf = (ctx) => ctx.store.all("SELECT id AS path, attrs FROM nodes WHERE id LIKE 'module:%' ORDER BY id")
    .map((row) => [row.path, JSON.parse(row.attrs).clones]).filter(([, c]) => c);
  const other = `export function gamma(rows) {\n${Array.from({ length: 12 }, (_, k) => `  rows.push(rows.length * ${k} - rows[${k}]);`).join('\n')}\n  return rows.filter(Boolean).map(String).join(',');\n}\n`;
  const p = K.makeProject({ files: { 'src/a.js': fn('alpha', 10), 'src/b.js': fn('beta', 20), 'src/c.js': other } });
  await map(p);
  assert.ok(clonesOf(p.ctx)[0][1][0].diffs.some((d) => d.a === '10' && d.b === '20'), 'the first map lists the literal difference');
  writeFileSync(join(p.dir, 'src/b.js'), fn('beta', 30));
  K.git(p.dir, 'commit', '-q', '-am', 'literal');
  const got = await map(p);
  assert.deepEqual(got.link.quality, { relinked: 2, modules: 3 }, 'b changed and a, its clone partner, re-linked; c kept');
  const full = K.makeProject({ files: { 'src/a.js': fn('alpha', 10), 'src/b.js': fn('beta', 30), 'src/c.js': other } });
  await mapRepository(full.ctx, { config, configDigest: 'd', history: false, full: true });
  assert.deepEqual(clonesOf(p.ctx), clonesOf(full.ctx));
  assert.ok(clonesOf(p.ctx)[0][1][0].diffs.some((d) => d.a === '10' && d.b === '30'));
});

test('a re-map after a registering C# file changes its usings resolves its registrations as a cold map does (#547)', async () => {
  const widget = (ns) => `namespace ${ns};\npublic class Widget : IWidget\n{\n}\n`;
  const startup = (using) => `using ${using};\nnamespace App;\npublic class Startup\n{\n    void Register(IServiceCollection services) { services.AddScoped<IWidget, Widget>(); }\n}\n`;
  const files = { 'Contracts/IWidget.cs': 'public interface IWidget\n{\n}\n', 'Shop/Widget.cs': widget('Shop'), 'Admin/Widget.cs': widget('Admin'), 'App/Startup.cs': startup('Shop') };
  const p = K.makeProject({ files });
  await map(p);
  const resolved = (ctx) => ctx.store.all("SELECT dst FROM edges WHERE type = 'RESOLVES_TO'").map((r) => r.dst);
  assert.deepEqual(resolved(p.ctx), ['class:Shop/Widget.cs#Widget']);
  // Only the registering file changes: its using imports the other Widget; then that Widget leaves the namespace.
  for (const [path, text, want] of [['App/Startup.cs', startup('Admin'), ['class:Admin/Widget.cs#Widget']], ['Admin/Widget.cs', widget('Other'), []]]) {
    files[path] = text;
    writeFileSync(join(p.dir, path), text);
    K.git(p.dir, 'add', '-A');
    K.git(p.dir, 'commit', '-q', '-m', path);
    await map(p);
    const cold = K.makeProject({ files: { ...files } });
    await map(cold);
    assert.deepEqual(dump(p.ctx), dump(cold.ctx), `after ${path}: a re-map stores what a cold map stores`);
    assert.deepEqual(resolved(p.ctx), want);
  }
});
