// The Python linker links again only the modules a change reaches (#145): the changed modules, the
// modules whose link read them (link_refs), and the modules whose resolution looked where a module
// came or went. Each step is compared, row by row, with a cold map of the tree as it then is, on the
// cases that break a naive reuse: a deleted module, a renamed `__init__` re-export, relative imports
// across packages, a new module that satisfies an unresolved import, `import *`, a namespace package
// that appears, an import cycle, and a base class found through another module's imports.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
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

const write = (dir, path, body) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
};

const N = 40;
const chain = (i) => `from lib.f${(i + 1) % N} import f${(i + 1) % N}\n\n\ndef f${i}(x):\n    return f${(i + 1) % N}(x - 1) if x > ${i} else ${i}\n`;
const tree = {
  'pkg/__init__.py': 'from .impl import thing\n',
  'pkg/impl.py': 'def thing():\n    return 1\n',
  'pkg/q.py': 'from .base import Root as B\n\n\nclass Mid(B):\n    pass\n',
  'pkg/sub/rel.py': 'from ..impl import thing\nfrom .. import impl\n\n\ndef rel():\n    return thing() + impl.thing()\n',
  'app/use.py': 'from pkg import thing\n\n\ndef use():\n    return thing()\n',
  'app/leaf.py': 'from pkg.q import Mid\n\n\nclass Leaf(Mid):\n    def run(self):\n        return self.base()\n',
  'app/star.py': 'from pkg.impl import *\n\n\ndef star():\n    return thing()\n',
  'app/wants.py': 'from later.mod import go\nimport ns.tool\n\n\ndef wants():\n    return go() + ns.tool.make()\n',
  'cyc/a.py': 'from cyc.b import fb\n\n\ndef fa():\n    return fb()\n',
  'cyc/b.py': 'from cyc.a import fa\n\n\ndef fb():\n    return fa()\n',
  ...Object.fromEntries(Array.from({ length: N }, (_, i) => [`lib/f${i}.py`, chain(i)])),
};

test('an incremental Python link stores what a cold map stores, linking again only what a change reaches (#145)', async () => {
  const files = { ...tree };
  const p = K.makeProject({ files });
  const first = await map(p);
  const total = first.link.python.files;
  assert.equal(first.link.python.relinked, total, 'the first map links every module');
  assert.ok(p.ctx.store.get("SELECT COUNT(*) AS n FROM link_refs WHERE adapter = (SELECT id FROM store_keys WHERE key = 'python')").n > 0);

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
    return delta.link.python;
  };
  const del = (path) => (f) => {
    delete f[path];
    rmSync(join(p.dir, path));
  };
  const edges = (src) => p.ctx.store.all("SELECT type, dst FROM edges WHERE src = ? AND type != 'CONTAINS' ORDER BY type, dst", src).map((r) => `${r.type} ${r.dst}`);

  const ten = await step('ten modules edited', (f) => { for (let i = 0; i < 10; i++) f[`lib/f${i * 4}.py`] += `\n\ndef touched${i}():\n    return ${i}\n`; });
  // Each edited module and the one module that calls into it.
  assert.equal(ten.relinked, 20, `ten edits link their callers again, not every module (${JSON.stringify(ten)})`);

  const based = await step('a base class appears behind another module\'s import', (f) => { f['pkg/base.py'] = 'class Root:\n    def base(self):\n        return 1\n'; });
  assert.ok(based.relinked < total, JSON.stringify(based));
  assert.deepEqual(edges('method:app/leaf.py#Leaf.run'), ['CALLS method:pkg/base.py#Root.base']);

  await step('a renamed __init__ re-export', (f) => {
    f['pkg/impl.py'] = 'def thing2():\n    return 1\n';
    f['pkg/__init__.py'] = 'from .impl import thing2\n';
  });
  await step('a deleted module', del('pkg/impl.py'));
  assert.deepEqual(edges('module:pkg/sub/rel.py'), ['IMPORTS module:pkg/__init__.py'], 'rel.py no longer imports impl');

  await step('a relative import target becomes a package', (f) => { f['pkg/impl/__init__.py'] = 'def thing():\n    return 3\n'; });
  assert.deepEqual(edges('function:pkg/sub/rel.py#rel'), ['CALLS function:pkg/impl/__init__.py#thing']);
  assert.ok(edges('module:app/star.py').includes('IMPORTS module:pkg/impl/__init__.py'), 'import * finds the package');

  const satisfied = await step('new modules satisfy unresolved imports, one in a namespace package', (f) => {
    f['later/mod.py'] = 'def go():\n    return 4\n';
    f['ns/tool.py'] = 'def make():\n    return 5\n';
  });
  assert.ok(satisfied.relinked < total, JSON.stringify(satisfied));
  assert.deepEqual(edges('module:app/wants.py'), ['IMPORTS module:later/mod.py', 'IMPORTS module:ns/tool.py']);
  assert.deepEqual(edges('function:app/wants.py#wants'), ['CALLS function:later/mod.py#go', 'CALLS function:ns/tool.py#make']);

  await step('a name in an import cycle is renamed', (f) => { f['cyc/b.py'] = 'from cyc.a import fa\n\n\ndef fb2():\n    return fa()\n'; });
  assert.deepEqual(edges('function:cyc/a.py#fa'), []);

  const rooted = await step('a pyproject moves the source roots and links every module again', (f) => { f['lib/pyproject.toml'] = '[project]\nname = "lib"\n'; });
  assert.equal(rooted.relinked, rooted.files);

  p.ctx.store.run('DELETE FROM link_refs');
  const missing = await step('missing link_refs link every module again', (f) => { f['lib/f1.py'] += '\n\ndef again():\n    return 1\n'; });
  assert.equal(missing.relinked, missing.files);
});

test('framework evidence links again only what a change reaches (#567)', async () => {
  // An ORM model is framework evidence: the kept links of the modules a change does not reach are reused.
  const files = { ...tree, 'shop/models.py': 'from django.db import models\n\n\nclass Order(models.Model):\n    name = models.CharField(max_length=10)\n' };
  const p = K.makeProject({ files });
  const total = (await map(p)).link.python.files;
  for (let i = 0; i < 10; i++) files[`lib/f${i * 4}.py`] += `\n\ndef touched${i}():\n    return ${i}\n`;
  for (const [path, body] of Object.entries(files)) write(p.dir, path, body);
  K.git(p.dir, 'add', '-A');
  K.git(p.dir, 'commit', '-q', '-m', 'ten modules edited');
  const { python } = (await map(p)).link;
  assert.equal(python.relinked, 20, `ten edits link their callers again, not all ${total} modules (${JSON.stringify(python)})`);
  const cold = K.makeProject({ files });
  await map(cold);
  const a = dump(p.ctx);
  const b = dump(cold.ctx);
  for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `${k} match a cold map`);
});

// Every kind of evidence the framework passes and member reach read of every module (#569): ORM models with an
// abstract base, ORM access, URLconfs (two exposing the same view), a client interface with an implementation,
// route groups across modules, and unused-member evidence.
const frameworks = {
  'shop/models.py': 'from django.db import models\n\n\nclass Base(models.Model):\n    class Meta:\n        abstract = True\n\n\nclass Order(Base):\n    name = models.CharField(max_length=10)\n',
  'shop/views.py': "from shop.models import Order\n\n\ndef list_orders(request):\n    return Order.objects.filter(name='x')\n",
  'shop/urls.py': "from django.urls import path\nfrom shop import views\n\nurlpatterns = [path('orders/', views.list_orders)]\n",
  'mirror/urls.py': "from django.urls import path\nfrom shop import views\n\nurlpatterns = [path('orders/', views.list_orders)]\n",
  'client/orders_client.py': 'from typing import Protocol\n\n\n@client("/v1")\nclass OrdersApi(Protocol):\n    @get("orders/{id}")\n    def get(self, id: str) -> dict: ...\n',
  'client/impl.py': 'from client.orders_client import OrdersApi\n\n\nclass Orders(OrdersApi):\n    def get(self, id: str) -> dict:\n        return {}\n',
  'api/routes.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n\n@router.get("/items")\ndef items():\n    return []\n',
  'api/main.py': 'from fastapi import FastAPI\nfrom api.routes import router\n\napp = FastAPI()\napp.include_router(router, prefix="/v2")\n',
  'held/s.py': 'from pkg.q import Mid as Held\n\n\nclass S:\n    def __init__(self, held: Held) -> None:\n        self.held = held\n',
  'held/use.py': 'from held.s import S\n\n\ndef use(x: S):\n    return x.held\n',
  'solo/leaf.py': 'def alone():\n    return 1\n',
};

test('a one-file change decodes only that file: framework and unused-member evidence is read from kept summaries (#569)', async () => {
  const files = { ...tree, ...frameworks };
  const p = K.makeProject({ files });
  await map(p);
  const ids = (sql) => p.ctx.store.all(sql).map((r) => r.id);
  // The fixture exercises each pass: a routed group, a client turned server interface, ORM tables and access.
  assert.deepEqual(ids("SELECT id FROM nodes WHERE type = 'endpoint' ORDER BY id"), ['endpoint:ANY /orders/', 'endpoint:GET /v1/orders/:id', 'endpoint:GET /v2/items']);
  assert.deepEqual(ids("SELECT dst AS id FROM edges WHERE type IN ('QUERIES', 'MUTATES') AND src = 'module:shop/views.py'"), ids("SELECT id FROM nodes WHERE type = 'table'"));
  assert.equal(ids("SELECT id FROM nodes WHERE type = 'table'").length, 1);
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
    return delta;
  };
  const leaf = await step('a module nothing imports gains a function', (f) => { f['solo/leaf.py'] += '\n\ndef more():\n    return 2\n'; });
  assert.equal(leaf.link_reads.python, 1, `only the changed module is decoded (${JSON.stringify(leaf.link_reads)})`);
  assert.equal(leaf.link.python.relinked, 1);
  const body = await step('a body edit keeps what other modules read of a module', (f) => { f['pkg/impl.py'] = 'def thing():\n    return 1 + 1\n'; });
  assert.equal(body.link.python.relinked, 1, 'its importers are not linked again');
  await step('a model gains a field and another model', (f) => { f['shop/models.py'] += '\n\nclass Line(Base):\n    qty = models.IntegerField()\n'; });
  await step('a view is exposed at a second route', (f) => { f['mirror/urls.py'] = f['mirror/urls.py'].replace("[path('orders/', views.list_orders)]", "[path('orders/', views.list_orders), path('all/', views.list_orders)]"); });
  await step('the client implementation goes', (f) => { f['client/impl.py'] = 'def nothing():\n    return 0\n'; });
  await step('the router is mounted at another prefix', (f) => { f['api/main.py'] = f['api/main.py'].replace('/v2', '/v3'); });
  const held = await step('the held member is read nowhere', (f) => { f['held/use.py'] = 'def use(x):\n    return x\n'; });
  assert.ok(held.link.python.relinked < held.link.python.files, JSON.stringify(held.link.python));
  await step('a module is deleted', (f) => {
    delete f['shop/views.py'];
    rmSync(join(p.dir, 'shop/views.py'));
  });
});
