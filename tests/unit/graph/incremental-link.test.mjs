// Incremental linking (#88, FR-001) stores exactly the graph a cold map of the same tree stores
// (FR-002): after a body edit, a symbol rename, a change to a widely used type, a member read from
// another file, a registration that starts injecting properties, a manifest change, and a file
// deleted and added. Each step is compared, row by row, with a cold map of the tree as it then is,
// and the generic and quality linkers are shown to have linked again only part of the files when
// nothing global changed.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import generic from '../../../adapters/language/generic/index.mjs';
import quality from '../../../adapters/quality/index.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => K.cleanup());

const config = K.cfg({ mode: 'plan' });
const map = (p) => mapRepository(p.ctx, { config, configDigest: 'd', history: false });

/** The stored graph, minus what legitimately differs between maps (generation, time, commit). */
function dump(ctx) {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id'),
    derived: all("SELECT kind, key, body FROM derived WHERE kind != '_done' ORDER BY kind, key, body"),
  };
}

const cls = (ns, name, body = '', usings = '') => `${usings}namespace ${ns}\n{\n    public class ${name}\n    {\n${body}\n    }\n}\n`;
// Two types with bases: a cached fact keeps its keys sorted, a fresh one does not, and that is no change.
const pair = (body) => `namespace Shop.Svc\n{\n    public class Zeta : Leaf, IDisposable\n    {\n        public void Dispose() { }\n    }\n    public class Alpha : Leaf\n    {\n        public int A() { ${body} }\n    }\n}\n`;
const csproj = (refs = []) => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup>${refs.map((r) => `<ProjectReference Include="${r}" />`).join('')}</ItemGroup></Project>\n`;
// Two files the clone detector pairs, and one it does not.
const clone = (name) => readFileSync(new URL(`../../fixtures/detectors/clones/${name}`, import.meta.url), 'utf8');

const tree = {
  'Core/Core.csproj': csproj(),
  'Core/Order.cs': cls('Shop.Core', 'Order', '        public int Total() { return 1; }'),
  'Core/Mailer.cs': cls('Shop.Core', 'Mailer', '        public void Send() { }'),
  'Core/Tool.cs': cls('Shop.Core', 'Tool', '        public void Run() { }'),
  'Svc/Svc.csproj': csproj(['../Core/Core.csproj']),
  'Svc/Checkout.cs': cls('Shop.Svc', 'Checkout', '        public int Go(Order o) { return o.Total(); }', 'using Shop.Core;\n'),
  'Svc/Notify.cs': cls('Shop.Svc', 'Notify', '        [Dependency]\n        public Mailer Mailer { get; set; }', 'using Shop.Core;\n'),
  'Svc/Billing.cs': cls('Shop.Svc', 'Billing', '        public int Bill(Order o) { var t = new Tool(); t.Run(); return o.Total(); }', 'using Shop.Core;\n'),
  'Svc/Leaf.cs': cls('Shop.Svc', 'Leaf', '        public int N() { return 2; }'),
  'Svc/Report.cs': cls('Shop.Svc', 'Report', '        public Mailer Mail { get; set; }', 'using Shop.Core;\n'),
  'Svc/Wiring.cs': cls('Shop.Svc', 'Wiring', '        void Load(ContainerBuilder b) { b.RegisterType<Report>().AsSelf(); }'),
  'Svc/Pair.cs': pair('return 1;'),
  'web/orders.js': clone('orders.js'),
  'web/invoices.js': clone('invoices.js'),
  'web/unrelated.js': clone('unrelated.js'),
  'java/com/x/Repo.java': 'package com.x;\n\npublic class Repo { public int save() { return 1; } }\n',
  'java/com/x/Service.java': 'package com.x;\n\npublic class Service { private final Repo repo = new Repo(); public int run() { return repo.save(); } }\n',
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'pkg/a/a.go': 'package a\n\nfunc A() int { return 1 }\n',
  'pkg/b/b.go': 'package b\n\nimport "example.com/shop/pkg/a"\n\nfunc B() int { return a.A() }\n',
};

const write = (dir, path, body) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
};

/** Edit `files` (the tree of project `p`), commit, re-map, and compare every stored row with a cold map of the result. */
const stepper = (p, files) => async (name, edit) => {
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
  return delta;
};

test('an incremental map links again only what a change reaches, and stores what a cold map stores', async () => {
  const files = { ...tree };
  const p = K.makeProject({ files });
  const first = await map(p);
  assert.equal(first.link?.generic?.relinked, first.link?.generic?.modules, 'the first map links every file');

  const step = stepper(p, files);
  const del = (path) => (f) => {
    delete f[path];
    rmSync(join(p.dir, path));
  };

  const body = await step('body edit', (f) => { f['Svc/Leaf.cs'] = cls('Shop.Svc', 'Leaf', '        public int N() { return 3; }'); });
  assert.ok(body.link.generic.relinked < body.link.generic.modules, `a body edit links few files again (${JSON.stringify(body.link)})`);
  assert.ok(body.link.quality.relinked < body.link.quality.modules);
  assert.equal(first.projection.hashed, first.facts, 'the first map hashes every fact');

  const twoTypes = await step('a body edit in a file of two types', (f) => { f['Svc/Pair.cs'] = pair('return 2;'); });
  assert.ok(twoTypes.link.generic.relinked < twoTypes.link.generic.modules, `the same types and bases link few files again (${JSON.stringify(twoTypes.link)})`);

  const reach = await step('a member read from another file', (f) => {
    f['Svc/Leaf.cs'] = cls('Shop.Svc', 'Leaf', '        public void N(Notify n) { n.Mailer.Send(); }', 'using Shop.Core;\n');
  });
  assert.ok(reach.link.generic.relinked < reach.link.generic.modules);
  const notify = p.ctx.store.get("SELECT attrs FROM edges WHERE src = 'module:Svc/Notify.cs' AND dst = 'module:Core/Mailer.cs' AND type = 'IMPORTS'");
  assert.ok(notify && !JSON.parse(notify.attrs).declared_only, 'the unchanged Notify.cs was linked again: its member is now read');

  await step('a registration starts injecting properties', (f) => {
    f['Svc/Wiring.cs'] = cls('Shop.Svc', 'Wiring', '        void Load(ContainerBuilder b) { b.RegisterType<Report>().AsSelf().PropertiesAutowired(); }');
  });
  const report = p.ctx.store.get("SELECT attrs FROM edges WHERE src = 'module:Svc/Report.cs' AND dst = 'module:Core/Mailer.cs' AND type = 'IMPORTS'");
  assert.equal(JSON.parse(report.attrs).declared_only, true, 'the unchanged Report.cs was linked again: its property is now injected');

  await step('a widely used type changes', (f) => { f['Core/Order.cs'] = cls('Shop.Core', 'Order', '        public int Total() { return 2; }\n        public int Tax() { return 1; }'); });
  await step('a symbol rename', (f) => {
    f['Core/Tool.cs'] = cls('Shop.Core', 'Gadget', '        public void Run() { }');
    f['Svc/Billing.cs'] = cls('Shop.Svc', 'Billing', '        public int Bill(Order o) { var t = new Gadget(); t.Run(); return o.Total(); }', 'using Shop.Core;\n');
  });
  const clones = () => p.ctx.store.all("SELECT id FROM nodes WHERE attrs LIKE '%\"clones\"%' ORDER BY id").map((r) => r.id);
  assert.deepEqual(clones(), ['module:web/invoices.js', 'module:web/orders.js']);
  await step('a clone is broken', (f) => { f['web/invoices.js'] = 'export const invoices = [];\n'; });
  assert.deepEqual(clones(), [], 'the unchanged orders.js lost its clone');
  await step('a manifest change', (f) => { f['Svc/Svc.csproj'] = csproj(); });
  await step('a file deleted and one added', (f) => {
    del('Svc/Checkout.cs')(f);
    f['Svc/Refund.cs'] = cls('Shop.Svc', 'Refund', '        public int R(Order o) { return o.Total(); }', 'using Shop.Core;\n');
    f['pkg/c/c.go'] = 'package c\n\nimport "example.com/shop/pkg/b"\n\nfunc C() int { return b.B() }\n';
  });
  await step('a Java and a Go edit', (f) => {
    f['java/com/x/Repo.java'] = 'package com.x;\n\npublic class Repo { public int save() { return 2; } public int load() { return 3; } }\n';
    f['pkg/a/a.go'] = 'package a\n\nfunc A() int { return 2 }\n';
  });
});

// Import cycles in three languages, one across build units the build forbids, and owners.
const cyclic = {
  'A/A.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="$(RepoRoot)Other/Other.csproj" /></ItemGroup></Project>\n',
  'A/Ledger.cs': cls('Shop.A', 'Ledger', '        Invoice i;', 'using Shop.B;\n'),
  'B/B.csproj': csproj(['../A/A.csproj']),
  'B/Invoice.cs': cls('Shop.B', 'Invoice', '        Ledger l;', 'using Shop.A;\n'),
  'web/a.js': "import { b } from './b.js';\nexport const a = () => b();\n",
  'web/b.js': "import { c } from './c.js';\nexport const b = () => c();\n",
  'web/c.js': "import { a } from './a.js';\nexport const c = () => a();\n",
  'web/plain.js': 'const local = 1;\nconsole.log(local);\n',
  'app/x.py': 'from app.y import y\n\n\ndef x():\n    return y()\n',
  'app/y.py': 'from app.x import x\n\n\ndef y():\n    return x()\n',
  '.github/CODEOWNERS': 'web/ @example/web\n',
};

test('derived facts are brought forward where the import graph did not change, and match a cold map (#145)', async () => {
  const files = { ...cyclic };
  const p = K.makeProject({ files });
  await map(p);
  const step = stepper(p, files);
  const sccs = () => p.ctx.store.all("SELECT key FROM derived WHERE kind = 'scc' ORDER BY key").map((r) => r.key);
  assert.equal(sccs().length, 3, 'a C#, a JavaScript and a Python cycle');

  assert.equal((await step('a body edit in a cycle member', (f) => { f['web/b.js'] += 'export const extra = 1;\n'; })).derived, 'updated');
  assert.equal((await step('a module gains its first export', (f) => { f['web/plain.js'] += 'export const shown = local;\n'; })).derived, 'updated');
  assert.equal((await step('a Python and a C# body edit', (f) => {
    f['app/y.py'] += '\n\ndef z():\n    return 1\n';
    f['A/Ledger.cs'] = cls('Shop.A', 'Ledger', '        Invoice i;\n        public int N() { return 1; }', 'using Shop.B;\n');
  })).derived, 'updated');
  assert.equal((await step('owners change', (f) => { f['.github/CODEOWNERS'] = 'web/ @example/web\napp/ @example/py\n'; })).derived, 'updated');
  assert.equal((await step('a module loses its exports', (f) => { f['web/plain.js'] = 'const local = 1;\nconsole.log(local);\n'; })).derived, 'updated');
  assert.equal((await step('an import closes a new cycle', (f) => {
    f['web/plain.js'] = "import { a } from './a.js';\nexport const p = () => a();\n";
    f['web/c.js'] = "import { a } from './a.js';\nimport { p } from './plain.js';\nexport const c = () => a() + p();\n";
  })).derived, 'recomputed');
  assert.equal((await step('a cycle is broken', (f) => { f['app/y.py'] = '\n\ndef y():\n    return 1\n'; })).derived, 'recomputed');
  assert.equal(sccs().length, 2);
});

test('a re-map works out the keys of the runs of facts a change reached, and keeps the others (#145)', async () => {
  const files = {};
  for (let i = 0; i < 200; i++) files[`web/m${i}.js`] = `import { f${(i + 1) % 200} } from './m${(i + 1) % 200}.js';\nexport function f${i}(x) { return x > ${i} ? f${(i + 1) % 200}(x - 1) : ${i}; }\n`;
  const p = K.makeProject({ files });
  const first = await map(p);
  assert.equal(first.projection.hashed, first.facts, 'the first map hashes every fact');
  const step = stepper(p, files);
  const edit = await step('a function added', (f) => { f['web/m7.js'] += 'export function g7(y) { return f7(y) + 1; }\n'; });
  assert.equal(edit.projection.matched, 'runs');
  assert.ok(edit.projection.hashed < edit.facts / 4, `a one-file edit hashes few facts (${edit.projection.hashed} of ${edit.facts})`);
  const added = await step('a file added and one deleted', (f) => {
    f['web/new.js'] = "import { f3 } from './m3.js';\nexport const n = () => f3(1);\n";
    delete f['web/m50.js'];
    rmSync(join(p.dir, 'web/m50.js'));
  });
  assert.ok(added.projection.hashed < added.facts / 2, `a file added and one deleted hash the runs around them (${added.projection.hashed} of ${added.facts})`);
  const kept = p.ctx.store.get("SELECT COUNT(*) AS n FROM file_index WHERE adapter = 'projection:keys'").n;
  const cold = K.makeProject({ files });
  await map(cold);
  assert.equal(kept, cold.ctx.store.get("SELECT COUNT(*) AS n FROM file_index WHERE adapter = 'projection:keys'").n, 'runs no longer present are dropped');
});

test('retrying a failed clone link restores matches when an edit takes fingerprints below the boilerplate cutoff', async () => {
  const files = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`copy${i}.js`, clone('orders.js')]));
  const p = K.makeProject({ files });
  let interrupted = false;
  const adapter = { ...quality, link(ctx) {
    if (interrupted) throw new Error('interrupted clone linking');
    return quality.link(ctx);
  } };
  const run = (project) => mapRepository(project.ctx, { config, configDigest: 'd', history: false, adapters: [adapter] });
  const cloneCount = (project) => project.ctx.store.get("SELECT count(*) AS n FROM nodes WHERE json_type(attrs,'$.clones')='array'").n;
  await run(p);
  assert.equal(cloneCount(p), 0);
  files['copy20.js'] = 'export const x = 1;\n';
  writeFileSync(join(p.dir, 'copy20.js'), files['copy20.js']);
  K.git(p.dir, 'commit', '-qam', 'remove one copy');
  interrupted = true;
  assert.equal((await run(p)).failure_count, 1);
  interrupted = false;
  const retry = await run(p);
  assert.equal(retry.cache.extracted, 0, 'extraction already committed the edited bytes');
  const cold = K.makeProject({ files });
  await run(cold);
  assert.equal(cloneCount(cold), 20);
  assert.equal(cloneCount(p), cloneCount(cold));
  assert.deepEqual(dump(p.ctx), dump(cold.ctx));
});

test('editing a renamed type again after a failed link invalidates imports from the last successful map', async () => {
  const files = {
    'Repo.java': 'package com.x;\npublic class Repo { public int value() { return 10; } }\n',
    'Use.java': 'package com.y;\nimport com.x.Repo;\npublic class Use { private Repo service; }\n',
  };
  const p = K.makeProject({ files });
  let interrupted = false;
  const adapter = { ...generic, link(ctx) {
    if (interrupted) throw new Error('interrupted generic linking');
    return generic.link(ctx);
  } };
  const run = (project) => mapRepository(project.ctx, { config, configDigest: 'd', history: false, adapters: [adapter] });
  const target = (project) => project.ctx.store.get("SELECT dst FROM edges WHERE type='IMPORTS' AND src='module:Use.java'").dst;
  const edit = (from, to) => {
    files['Repo.java'] = files['Repo.java'].replace(from, to);
    write(p.dir, 'Repo.java', files['Repo.java']);
    K.git(p.dir, 'commit', '-qam', 'edit declaration');
  };
  await run(p);
  assert.equal(target(p), 'module:Repo.java');
  edit('class Repo', 'class Data');
  interrupted = true;
  assert.equal((await run(p)).failure_count, 1);
  edit('return 10', 'return 11');
  interrupted = false;
  await run(p);
  const cold = K.makeProject({ files });
  await run(cold);
  assert.equal(target(cold), 'dependency:com.x');
  assert.equal(target(p), target(cold));
  assert.deepEqual(dump(p.ctx), dump(cold.ctx));
});

test('Python reuses import bindings across body edits and resolves them again when the layout changes', async () => {
  const files = {
    'consumer.py': 'from provider import fetch\nfrom optional import extra\ndef run():\n    return fetch() + extra()\n',
    'provider.py': 'def fetch():\n    return 1\ndef other():\n    return 2\n',
  };
  const p = K.makeProject({ files });
  const first = await map(p);
  assert.deepEqual(first.link.python, { imports_resolved: 2, modules: 2 });
  const step = stepper(p, files);
  const body = await step('rename a called function', (f) => { f['provider.py'] = f['provider.py'].replace('def fetch', 'def fetch_new'); });
  assert.equal(body.link.python.imports_resolved, 0);
  const edit = await step('rebind an import', (f) => { f['consumer.py'] = f['consumer.py'].replace('import fetch', 'import other as fetch'); });
  assert.equal(edit.link.python.imports_resolved, 1);
  const added = await step('previously external module added', (f) => { f['optional.py'] = 'def extra():\n    return 3\n'; });
  assert.equal(added.link.python.imports_resolved, 3);
  p.ctx.store.run("DELETE FROM file_index WHERE adapter='python:link'");
  const missing = await step('missing cache pages', (f) => { f['provider.py'] += '\n# edit\n'; });
  assert.equal(missing.link.python.imports_resolved, 3);
  const removed = await step('remove all Python modules', (f) => {
    for (const path of Object.keys(f)) { rmSync(join(p.dir, path)); delete f[path]; }
    f['entry.js'] = 'export const version = 1;\n';
  });
  assert.equal(removed.link?.python, undefined);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM file_index WHERE adapter='python:link'").n, 0);
});
