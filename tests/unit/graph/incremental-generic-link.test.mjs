// The generic linker links again only the files a change reaches, from its kept summaries (#145 M4):
// random edits to a .NET solution of three projects, with Java and Go beside it, are compared row by
// row with a cold map of the tree as it then is, by linkers that read every file. The edits move a
// type between files, split a partial class across files, implement an interface of another project,
// rename a namespace, add and remove project references and friend assemblies, delete files, change
// Directory.Build.props, read a member from another file, start injecting properties,
// and change cross-file route and HTTP-client evidence.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import { rng } from '../../helpers/incremental-link.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { loadAdapters } from '../../../adapters/registry.mjs';

after(() => K.cleanup());

const config = K.cfg({ mode: 'plan' });
const map = (p, extra) => mapRepository(p.ctx, { config, configDigest: 'd', history: false, ...extra });

function dump(ctx) {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id'),
  };
}

test('a summary edit keeps other chunks and a missing chunk forces a full generic link', async () => {
  const files = Object.fromEntries(Array.from({ length: 140 }, (_, i) => [
    `Types/C${String(i).padStart(3, '0')}.cs`, `namespace Lib; public class C${i} { public int Get() { return ${i}; } }\n`,
  ]));
  const project = K.makeProject({ files });
  const only = ['generic'];
  const chunks = () => new Map(project.ctx.store.all(
    'SELECT path, facts FROM file_index WHERE adapter=? ORDER BY path', 'generic:summaries:link',
  ).map(({ path, facts }) => [path, Buffer.from(facts)]));
  const edit = (path, body) => {
    files[path] = body;
    writeFileSync(join(project.dir, path), body);
  };
  await map(project, { only });
  const before = chunks();
  assert.ok(before.size > 1);
  project.ctx.store.db.exec(`
    CREATE TEMP TABLE summary_writes (path TEXT);
    CREATE TEMP TRIGGER summary_write AFTER INSERT ON main.file_rows
      WHEN NEW.adapter = (SELECT id FROM store_keys WHERE key = 'generic:summaries:link')
      BEGIN INSERT INTO summary_writes SELECT path FROM store_paths WHERE id = NEW.path; END;
  `);
  edit('Types/C001.cs', 'namespace Lib; public class Renamed { }\n');
  const warm = await map(project, { only });
  assert.ok(warm.link.generic.relinked < warm.link.generic.modules);
  const after = chunks();
  assert.deepEqual([...after.keys()], [...before.keys()]);
  const changed = [...after].filter(([path, facts]) => !facts.equals(before.get(path))).map(([path]) => path);
  assert.equal(changed.length, 1);
  assert.deepEqual(project.ctx.store.all('SELECT path FROM summary_writes').map((r) => r.path), changed);
  const cold = K.makeProject({ files });
  await map(cold, { only });
  assert.deepEqual(dump(project.ctx), dump(cold.ctx));

  project.ctx.store.run('DELETE FROM file_index WHERE adapter=? AND path=?', 'generic:summaries:link', before.keys().next().value);
  edit('Types/C139.cs', 'namespace Lib; public class Other { }\n');
  const recovered = await map(project, { only });
  assert.equal(recovered.link.generic.full, 'missing summaries');
  const fresh = K.makeProject({ files });
  await map(fresh, { only });
  assert.deepEqual(dump(project.ctx), dump(fresh.ctx));
});

const csproj = (...refs) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map((r) => `<ProjectReference Include="../${r}/${r}.csproj" />`).join('')}</ItemGroup></Project>\n`;
const ns = (n, body, usings = '') => `${usings}namespace ${n}\n{\n${body}\n}\n`;
const order = '    public class Order\n    {\n        public int Total() { return 1; }\n    }';
const money = '    public class Money\n    {\n        public int Cents() { return 100; }\n    }';
const dbContext = (sets, name = 'ShopContext', more = '') => ns('Shop.Svc', `    public class ${name} : DbContext\n    {\n${sets.map(([e, m]) => `        public DbSet<${e}> ${m} { get; set; }`).join('\n')}${more}\n    }`, 'using Shop.Core;\n');
const line = (attr) => ns('Shop.Core', `${attr ? `    [Table("${attr}")]\n` : ''}    public class Line\n    {\n        public int Id { get; set; }\n    }`);
const rails = (body) => `${body}\n`;
const baseController = (prefix) => ns('Shop.Web', `${prefix ? `    [Route("${prefix}")]\n` : ''}    public abstract class BaseController : ControllerBase { }`);
const itemsController = ns('Shop.Web', `    public class ItemsController : BaseController
    {
        [HttpGet("items")]
        public int Items() { return 1; }
    }`);
const routePrefix = (prefix, register = true) => `var app = builder.Build();
var versions = app.MapGroup("${prefix}").MapGroup("/catalog");
${register ? 'versions.MapCatalog();' : ''}
`;
const routeForwarder = `public static class CatalogRoutes
{
    public static void MapCatalog(this IEndpointRouteBuilder app)
    {
        app.MapGroup("/inventory").MapStock();
    }
}
`;
const routeConsumer = `public static class StockRoutes
{
    public static void MapStock(this IEndpointRouteBuilder app)
    {
        app.MapGet("/stock", () => 1);
    }
}
`;
const httpInterface = (name, verb = 'Get', path = '/remote') => `    public interface ${name}
    {
        [${verb}("${path}")]
        int Fetch();
    }`;
const httpClient = (...args) => ns('Shop.Core', httpInterface(...args), 'using Refit;\n');
const httpServer = (attrs = '') => ns('Shop.Web', `    public class Remote : IRemote
    {
        ${attrs}
        public int Fetch() { return 1; }
    }`, 'using Shop.Core;\n');
const httpConsumer = ns('Shop.Web', `    public class RemoteCaller
    {
        public int Read(IRemote client) { return client.Fetch(); }
    }`, 'using Shop.Core;\n');

// Every file's variants; null is no file. Variant 0 is the first map's tree.
const SLOTS = {
  'Web/BaseController.cs': [baseController(null), baseController('api'), baseController('next')],
  'Web/ItemsController.cs': [null, itemsController],
  'Web/Moved/ItemsController.cs': [null, itemsController],
  'Web/Program.cs': [routePrefix('/v1'), routePrefix('/v2'), routePrefix('/v2', false), null],
  'Web/Routing/CatalogRoutes.cs': [routeForwarder, null],
  'Web/StockRoutes.cs': [routeConsumer, null],
  'Web/Other/StockRoutes.cs': [null, routeConsumer.replace('class StockRoutes', 'class OtherStockRoutes')],
  'Core/IRemote.cs': [null, httpClient('IRemote'), httpClient('IRenamed'), httpClient('IRemote', 'Post', '/remote-v2')],
  'Web/DuplicateRemote.cs': [null, ns('Shop.Other', '    public class IRemote { }')],
  'Web/Remote.cs': [null, httpServer(), httpServer('[HttpGet("/local")]')],
  'Web/RemoteCaller.cs': [null, httpConsumer],
  // EF Core: entities, DbSet members, a fluent table, access through a context and a collection navigation (#145).
  'Core/Line.cs': [null, line('lines'), line(null), line('order_lines')],
  'Core/LineMoved.cs': [null, line('lines')],
  'Svc/ShopContext.cs': [null, dbContext([['Order', 'Orders']]), dbContext([['Order', 'Orders'], ['Line', 'Lines']]), dbContext([['Line', 'Orders']]),
    dbContext([['Order', 'Orders'], ['Line', 'Lines']], 'StoreContext'), dbContext([['Order', 'Orders'], ['Cart', 'Carts']]),
    dbContext([['Order', 'Orders']], 'ShopContext', '\n        public void Seed(Order o) { Orders.Add(o); }')],
  // A second context mapping a member of the same name: the bare `Orders` above no longer names one entity.
  'Svc/OtherContext.cs': [null, ...['', '\n        public DbSet<Foo> Orders { get; set; }'].map((m) => ns('Shop.Svc', `    [Table("foos")]\n    public class Foo\n    {\n    }\n    public class OtherContext : DbContext\n    {${m}\n    }`))],
  'Svc/Config.cs': [null, ...['orders_t', 'orders_v'].map((t) => ns('Shop.Svc', `    public class Config\n    {\n        protected void OnModelCreating(ModelBuilder modelBuilder)\n        {\n            modelBuilder.Entity<Order>().ToTable("${t}");\n        }\n    }`, 'using Shop.Core;\n'))],
  'Svc/Repo.cs': [null, ns('Shop.Svc', '    public class Repo\n    {\n        private readonly ShopContext _db;\n        public void Put(Order o) { _db.Orders.Add(o); }\n        public int N() { return _db.Lines.Count(); }\n    }', 'using Shop.Core;\n'),
    ns('Shop.Svc', '    public class Repo\n    {\n        private readonly ShopContext _db;\n        public int N() { return _db.Orders.Count(); }\n    }', 'using Shop.Core;\n')],
  'Web/Cart.cs': [null, ...['Line', 'Order'].map((e) => ns('Shop.Web', `    public class Cart\n    {\n        public ICollection<${e}> Items { get; set; }\n    }`, 'using Shop.Core;\n'))],
  'Web/Shopper.cs': [null, ns('Shop.Web', '    public class Shopper\n    {\n        public void Buy(Cart c, Line l) { c.Items.Add(l); }\n    }', 'using Shop.Core;\n')],
  // A second type of a registered name: the registration resolves to neither (di).
  'Web/Checkout.cs': [null, ns('Shop.Web', '    public class Checkout\n    {\n    }')],
  // Rails: a model is an entity through a chain of bases declared in other files.
  'app/models/base.rb': [null, rails('class Base < ApplicationRecord\n  self.abstract_class = true\nend'), rails('class Base\nend')],
  'app/models/post.rb': [null, rails('class Post < Base\nend'), rails('class Post < Other\nend')],
  'app/models/user.rb': [null, rails('class User < ApplicationRecord\nend'), rails('class User\nend')],
  'app/models/admin.rb': [null, rails('class Admin < User\n  self.table_name = "admins"\nend'), rails('class Admin < User\nend')],
  'app/controllers/posts_controller.rb': [null, rails('class PostsController\n  def create\n    Post.create(title: 1)\n    Admin.where(x: 1)\n  end\nend')],
  'Core/Core.csproj': [csproj()],
  'Svc/Svc.csproj': [csproj('Core'), csproj()],
  'Web/Web.csproj': [csproj('Svc'), csproj('Svc', 'Core'), csproj(), null],
  'Directory.Build.props': [null, '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>\n', '<Project><PropertyGroup><LangVersion>12</LangVersion></PropertyGroup></Project>\n'],
  'Core/Order.cs': [ns('Shop.Core', order), ns('Shop.Core', `${order}\n${money}`), ns('Shop.Core', '    public partial class Order\n    {\n        public int Total() { return 1; }\n    }'),
    ns('Shop.Orders', order), null],
  'Core/Money.cs': [ns('Shop.Core', money), null, ns('Shop.Core', `    public partial class Order\n    {\n        public int Tax() { return 2; }\n    }\n${money}`)],
  'Core/IStore.cs': [ns('Shop.Core', '    public interface IStore\n    {\n        void Put(Order o);\n    }'), ns('Shop.Core', '    internal interface IStore\n    {\n        void Put(Order o);\n    }'), null],
  'Core/Friends.cs': [null, '[assembly: InternalsVisibleTo("Web")]\n'],
  'Svc/Mailer.cs': [ns('Shop.Svc', '    public class Mailer\n    {\n        public void Send() { }\n    }'), null,
    ns('Shop.Svc', '    public class Mailer\n    {\n        public void Send() { }\n    }', 'using Shop.Extra;\n')],
  'Svc/Checkout.cs': [ns('Shop.Svc', '    public class Checkout\n    {\n        public int Go(Order o) { return o.Total(); }\n    }', 'using Shop.Core;\n'),
    ns('Shop.Svc', '    public class Checkout\n    {\n        public int Go(Money m) { return m.Cents(); }\n    }', 'using Shop.Core;\n'),
    ns('Shop.Svc', '    public class Checkout\n    {\n        [Dependency]\n        public Mailer Mailer { get; set; }\n        public int Go(Order o) { return o.Total(); }\n    }', 'using Shop.Core;\nusing Shop.Orders;\n'),
    ns('Shop.Svc', '    public class Checkout\n    {\n        public Mailer Outbox { get; set; }\n        public int Go(Order o) { return o.Total(); }\n    }', 'using Shop.Core;\n'), null],
  // A member read from another file, through a receiver, or bare from a derived class.
  'Svc/Sub.cs': [null, ns('Shop.Svc', '    public class Sub : Checkout\n    {\n        public void Ping() { Outbox.Send(); }\n    }'), ns('Shop.Svc', '    public class Sub\n    {\n        public void Ping() { Outbox.Send(); }\n    }')],
  'Core/Outbox.cs': [null, ns('Shop.Core', '    public class Outbox\n    {\n    }'), ns('Shop.Extra', '    public class Outbox\n    {\n    }')],
  'Svc/CheckoutTests.cs': [ns('Shop.Svc', '    public class CheckoutTests\n    {\n        public void Runs() { }\n    }'), null],
  'Svc/Reader.cs': [null, ns('Shop.Svc', '    public class Reader\n    {\n        public void Read(Checkout c) { c.Mailer.Send(); }\n    }'), ns('Shop.Svc', '    public class Reader\n    {\n        public void Read(Checkout c) { c.Outbox.Send(); }\n    }')],
  'Svc/Wiring.cs': [ns('Shop.Svc', '    public class Wiring\n    {\n        void Load(ContainerBuilder b) { b.RegisterType<Checkout>().AsSelf(); }\n    }'),
    ns('Shop.Svc', '    public class Wiring\n    {\n        void Load(ContainerBuilder b) { b.RegisterType<Checkout>().AsSelf().PropertiesAutowired(); }\n    }')],
  'Web/Store.cs': [ns('Shop.Web', '    public class Store : IStore\n    {\n        public void Put(Order o) { }\n    }', 'using Shop.Core;\n'),
    ns('Shop.Web', '    public class Store\n    {\n        public void Put(Order o) { }\n    }', 'using Shop.Core;\n'), null],
  // A type nested in an interface is public without saying so; in a class it is not.
  'Core/Api.cs': [null, ns('Shop.Core', '    public interface IApi\n    {\n        class Nested { }\n    }'), ns('Shop.Core', '    public class IApi\n    {\n        class Nested { }\n    }')],
  'Web/Uses.cs': [null, ns('Shop.Web', '    public class Uses\n    {\n        Nested n;\n    }', 'using Shop.Core;\n')],
  'Web/Globals.cs': [null, 'global using Shop.Core;\n'],
  'Web/Page.cs': [ns('Shop.Web', '    public class Page\n    {\n        public int Show(Order o, Checkout c) { return o.Total(); }\n    }', 'using Shop.Svc;\n'),
    ns('Shop.Web', '    public class Page\n    {\n        public int Show(Shop.Orders.Order o) { return o.Total(); }\n    }'), null],
  'java/com/x/Repo.java': ['package com.x;\n\npublic class Repo { public int save() { return 1; } }\n', 'package com.y;\n\npublic class Repo { public int save() { return 2; } }\n', null],
  'java/com/x/Service.java': ['package com.x;\n\npublic class Service { private final Repo repo = new Repo(); public int run() { return repo.save(); } }\n',
    'package com.x;\n\nimport com.y.Repo;\n\npublic class Service extends Base { public int run() { return new Repo().save(); } }\n'],
  'java/com/x/Base.java': [null, 'package com.x;\n\npublic class Base { }\n'],
  // A require found by the tail of a path: a file that comes or goes changes what it finds.
  'lib/util.rb': [null, 'def util\n  1\nend\n'],
  'app/main.rb': ["require 'util'\n\nutil\n"],
  'go.mod': ['module example.com/shop\n\ngo 1.22\n'],
  'pkg/a/a.go': ['package a\n\ntype Reader interface {\n\tRead() int\n}\n', 'package a\n\ntype Reader interface {\n\tRead() int\n\tClose()\n}\n', null,
    'package alpha\n\ntype Reader interface {\n\tRead() int\n}\n'],
  'pkg/a/base.go': ['package a\n\ntype Base struct{}\n\nfunc (Base) Read() int { return 1 }\n', null, 'package alpha\n\ntype Base struct{}\n\nfunc (Base) Read() int { return 1 }\n'],
  'pkg/b/b.go': ['package b\n\nimport "example.com/shop/pkg/a"\n\ntype T struct {\n\ta.Base\n}\n\nvar _ a.Reader = (*T)(nil)\n',
    'package b\n\nimport "example.com/shop/pkg/a"\n\ntype T struct{}\n\nfunc (T) Read() int { return a.Base{}.Read() }\n'],
};

// Each scenario sets some files (one map), then changes others (the next map): the files the first
// set must be linked again for what the second changed, and a re-map that missed that differs from a
// cold map. `set` names variants; `change` names the variants to draw from, one file drawn when `pick`.
const SCENARIOS = [
  { http: true, route: '/api/items', name: 'a base controller route attribute added', set: { 'Web/BaseController.cs': 0, 'Web/ItemsController.cs': 1, 'Web/Moved/ItemsController.cs': 0 }, change: { 'Web/BaseController.cs': [1] } },
  { http: true, route: '/next/items', name: 'a base controller route attribute edited', set: { 'Web/BaseController.cs': 1, 'Web/ItemsController.cs': 1, 'Web/Moved/ItemsController.cs': 0 }, change: { 'Web/BaseController.cs': [2] } },
  { http: true, route: '/items', name: 'a base controller route attribute removed', set: { 'Web/BaseController.cs': 1, 'Web/ItemsController.cs': 1, 'Web/Moved/ItemsController.cs': 0 }, change: { 'Web/BaseController.cs': [0] } },
  { http: true, name: 'a derived controller added', set: { 'Web/BaseController.cs': 1, 'Web/ItemsController.cs': 0, 'Web/Moved/ItemsController.cs': 0 }, change: { 'Web/ItemsController.cs': [1] } },
  { http: true, name: 'a derived controller moved', set: { 'Web/BaseController.cs': 1, 'Web/ItemsController.cs': 1, 'Web/Moved/ItemsController.cs': 0 }, change: { 'Web/ItemsController.cs': [0], 'Web/Moved/ItemsController.cs': [1] } },
  { http: true, name: 'a MapGroup prefix edited through a forwarded parameter', set: { 'Web/Program.cs': 0, 'Web/Routing/CatalogRoutes.cs': 0, 'Web/StockRoutes.cs': 0, 'Web/Other/StockRoutes.cs': 0 }, change: { 'Web/Program.cs': [1] } },
  { http: true, name: 'a MapGroup caller added or removed', set: { 'Web/Routing/CatalogRoutes.cs': 0, 'Web/StockRoutes.cs': 0 }, change: { 'Web/Program.cs': [0, 2, 3] } },
  { http: true, name: 'a second registration function changes cross-directory lookup', set: { 'Web/Program.cs': 0, 'Web/Routing/CatalogRoutes.cs': 0, 'Web/StockRoutes.cs': 0, 'Web/Other/StockRoutes.cs': 0 }, change: { 'Web/Other/StockRoutes.cs': [1] } },
  { http: true, name: 'an HTTP client interface added', set: { 'Core/IRemote.cs': 0, 'Web/Remote.cs': 1, 'Web/RemoteCaller.cs': 1, 'Web/DuplicateRemote.cs': 0 }, change: { 'Core/IRemote.cs': [1] } },
  { http: true, name: 'an HTTP client interface renamed', set: { 'Core/IRemote.cs': 1, 'Web/Remote.cs': 1, 'Web/RemoteCaller.cs': 1, 'Web/DuplicateRemote.cs': 0 }, change: { 'Core/IRemote.cs': [2] } },
  { http: true, name: 'an HTTP client method changes verb and path', set: { 'Core/IRemote.cs': 1, 'Web/Remote.cs': 1, 'Web/DuplicateRemote.cs': 0 }, change: { 'Core/IRemote.cs': [3] } },
  { http: true, name: 'an HTTP client implementer added or removed or gains its own route', set: { 'Core/IRemote.cs': 1, 'Web/DuplicateRemote.cs': 0 }, change: { 'Web/Remote.cs': [0, 1, 2] } },
  { http: true, name: 'an HTTP client name becomes ambiguous', set: { 'Core/IRemote.cs': 1, 'Web/Remote.cs': 1, 'Web/DuplicateRemote.cs': 0 }, change: { 'Web/DuplicateRemote.cs': [1] } },
  { http: true, name: 'an HTTP client consumer added or removed', set: { 'Core/IRemote.cs': 1, 'Web/Remote.cs': 0 }, change: { 'Web/RemoteCaller.cs': [0, 1] } },
  { name: 'a type moved to another file', set: { 'Core/Money.cs': 0, 'Svc/Checkout.cs': 1 }, change: { 'Core/Order.cs': [1], 'Core/Money.cs': [1] } },
  { name: 'a partial class split across files', set: { 'Core/Order.cs': 2, 'Core/Money.cs': 0, 'Svc/Checkout.cs': 0 }, change: { 'Core/Money.cs': [2] } },
  { name: 'an interface of another project implemented', set: { 'Core/IStore.cs': 0, 'Web/Store.cs': 1, 'Web/Web.csproj': 1 }, change: { 'Web/Store.cs': [0] } },
  { name: 'an interface of another project made internal', set: { 'Web/Store.cs': 0, 'Web/Web.csproj': 1, 'Core/Friends.cs': 0 }, change: { 'Core/IStore.cs': [0, 1] } },
  { name: 'a namespace renamed', set: { 'Core/Order.cs': 0, 'Svc/Checkout.cs': 0, 'Web/Page.cs': 0 }, change: { 'Core/Order.cs': [3] } },
  { name: 'a namespace renamed under a qualified name', set: { 'Web/Page.cs': 1, 'Web/Web.csproj': 1 }, change: { 'Core/Order.cs': [0, 3] } },
  { name: 'a project reference added or removed', set: { 'Web/Store.cs': 0, 'Core/IStore.cs': 1 }, change: { 'Web/Web.csproj': [0, 1, 2], 'Svc/Svc.csproj': [0, 1] }, pick: true },
  { name: 'a file deleted', set: {}, change: Object.fromEntries(Object.entries(SLOTS).filter(([p, v]) => v.includes(null) && !p.endsWith('proj')).map(([p, v]) => [p, [v.indexOf(null)]])), pick: true },
  { name: 'Directory.Build.props changed', set: {}, change: { 'Directory.Build.props': [0, 1, 2] } },
  { name: 'a friend assembly added or removed', set: { 'Core/IStore.cs': 1, 'Web/Store.cs': 0, 'Web/Web.csproj': 1 }, change: { 'Core/Friends.cs': [0, 1] } },
  { name: 'a registration starts or stops injecting properties', set: { 'Svc/Checkout.cs': 3, 'Svc/Mailer.cs': 0 }, change: { 'Svc/Wiring.cs': [0, 1] } },
  { name: 'a member read from another file', set: { 'Svc/Checkout.cs': 3, 'Svc/Wiring.cs': 1 }, change: { 'Svc/Reader.cs': [0, 1, 2] } },
  { name: 'the base of a class reading a member bare', set: { 'Svc/Checkout.cs': 3, 'Svc/Wiring.cs': 1, 'Svc/Reader.cs': 0, 'Svc/Sub.cs': 1 }, change: { 'Svc/Sub.cs': [1, 2] } },
  { name: 'a type named like a member', set: { 'Svc/Checkout.cs': 3, 'Svc/Wiring.cs': 1, 'Svc/Reader.cs': 0, 'Svc/Sub.cs': 1, 'Core/Outbox.cs': 0 }, change: { 'Core/Outbox.cs': [1] } },
  { name: 'a type nested in an interface, then in a class', set: { 'Web/Uses.cs': 1, 'Core/Api.cs': 1, 'Web/Web.csproj': 1, 'Core/Friends.cs': 0 }, change: { 'Core/Api.cs': [1, 2] } },
  { name: 'a namespace that comes or goes', set: { 'Svc/Mailer.cs': 2 }, change: { 'Core/Outbox.cs': [0, 2] } },
  { name: 'a Go package renamed', set: { 'pkg/a/a.go': 0, 'pkg/a/base.go': 0, 'pkg/b/b.go': 0 }, change: { 'pkg/a/a.go': [3], 'pkg/a/base.go': [2] } },
  { name: 'a global using added or removed', set: { 'Web/Page.cs': 0 }, change: { 'Web/Globals.cs': [0, 1] } },
  { name: 'the subject of a test by name', set: { 'Svc/CheckoutTests.cs': 0 }, change: { 'Svc/Checkout.cs': [0, 4] } },
  { name: 'a Java type of the same package', set: { 'java/com/x/Service.java': 1 }, change: { 'java/com/x/Base.java': [0, 1], 'java/com/x/Repo.java': [0, 1, 2] }, pick: true },
  { name: 'a required Ruby file comes or goes', set: { 'app/main.rb': 0 }, change: { 'lib/util.rb': [0, 1] } },
  { name: 'Go interfaces and embedded types', set: {}, change: { 'pkg/a/a.go': [0, 1, 2], 'pkg/a/base.go': [0, 1], 'pkg/b/b.go': [0, 1] }, pick: true },
  { orm: true, name: 'an EF entity mapped, unmapped, given another table or deleted', set: { 'Svc/ShopContext.cs': 2, 'Svc/Repo.cs': 1 }, change: { 'Core/Line.cs': [0, 1, 2, 3] } },
  { orm: true, name: 'an EF entity moved to another file', set: { 'Core/Line.cs': 1, 'Core/LineMoved.cs': 0, 'Svc/ShopContext.cs': 2, 'Svc/Repo.cs': 1 }, change: { 'Core/Line.cs': [0], 'Core/LineMoved.cs': [1] } },
  { orm: true, name: 'a DbSet member added, removed or retargeted', set: { 'Core/Line.cs': 1, 'Svc/Repo.cs': 1 }, change: { 'Svc/ShopContext.cs': [0, 1, 2, 3] } },
  { orm: true, name: 'a DbContext renamed', set: { 'Svc/ShopContext.cs': 2, 'Svc/Repo.cs': 1 }, change: { 'Svc/ShopContext.cs': [4] } },
  { orm: true, name: 'a fluent table mapping added or changed', set: { 'Svc/ShopContext.cs': 1, 'Svc/Repo.cs': 1 }, change: { 'Svc/Config.cs': [0, 1, 2] } },
  { orm: true, name: 'an ORM access edited or deleted', set: { 'Svc/ShopContext.cs': 2, 'Core/Line.cs': 1 }, change: { 'Svc/Repo.cs': [0, 1, 2] } },
  { orm: true, name: 'a collection navigation retargeted', set: { 'Svc/ShopContext.cs': 5, 'Web/Shopper.cs': 1, 'Core/Line.cs': 1, 'Web/Cart.cs': 1 }, change: { 'Web/Cart.cs': [0, 1, 2] } },
  // A navigation writes through its owner only while some context maps the owner with a set.
  { orm: true, name: 'a navigation owner mapped by a set or not', set: { 'Svc/ShopContext.cs': 5, 'Web/Shopper.cs': 1, 'Core/Line.cs': 1, 'Web/Cart.cs': 1 }, change: { 'Svc/ShopContext.cs': [1] } },
  { orm: true, name: 'another context maps a member of the same name', set: { 'Svc/ShopContext.cs': 6, 'Svc/OtherContext.cs': 1 }, change: { 'Svc/OtherContext.cs': [1, 2] } },
  { name: 'a registered type declared again elsewhere, or deleted', set: { 'Svc/Wiring.cs': 0, 'Svc/Checkout.cs': 0 }, change: { 'Web/Checkout.cs': [0, 1], 'Svc/Checkout.cs': [0, 4] }, pick: true },
  { name: 'a project reference changed beside EF', set: { 'Svc/ShopContext.cs': 2, 'Svc/Repo.cs': 1, 'Core/Line.cs': 1 }, change: { 'Svc/Svc.csproj': [0, 1], 'Web/Web.csproj': [0, 1, 2] }, pick: true },
  { orm: true, name: 'a Rails model chain', set: { 'app/controllers/posts_controller.rb': 1, 'app/models/user.rb': 1, 'app/models/base.rb': 1, 'app/models/post.rb': 1, 'app/models/admin.rb': 1 },
    change: { 'app/models/base.rb': [0, 1, 2], 'app/models/post.rb': [0, 1, 2], 'app/models/user.rb': [0, 1, 2], 'app/models/admin.rb': [0, 1, 2] }, pick: true },
];

test('a re-map that links again only what a change reaches stores what a cold map stores, for C#, Java and Go (#145 M4)', async () => {
  // Linkers that read every file, as a cold map before #145 M4 did.
  const everyFile = (await loadAdapters(config)).loaded.map(({ linkInput, ...a }) => a);
  let selective = 0;
  let fullWhy;
  const orm = { access: new Set(), inherited: 0, wired: 0, steps: [] };
  for (const seed of [3, 11]) {
    const r = rng(seed);
    const pick = (xs) => xs[Math.floor(r() * xs.length)];
    const files = Object.fromEntries(Object.entries(SLOTS).filter(([, v]) => v[0]).map(([p, v]) => [p, v[0]]));
    const p = K.makeProject({ files });
    await map(p);
    const step = async (label, edits) => {
      for (const [path, i] of edits) {
        const text = SLOTS[path][i];
        if (text) files[path] = text;
        else if (path in files) {
          delete files[path];
          rmSync(join(p.dir, path));
        }
      }
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(p.dir, path)), { recursive: true });
        writeFileSync(join(p.dir, path), text);
      }
      K.git(p.dir, 'add', '-A');
      K.git(p.dir, 'commit', '-q', '-m', label, '--allow-empty');
      const got = await map(p);
      const part = got.link?.generic && got.link.generic.relinked < got.link.generic.modules;
      fullWhy = got.link?.generic?.full;
      if (part) selective++;
      const cold = K.makeProject({ files: { ...files } });
      await map(cold, { adapters: everyFile });
      const a = dump(p.ctx);
      const b = dump(cold.ctx);
      for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `seed ${seed}, ${label}: ${k} match a cold map`);
      for (const e of a.edges) if (e.type === 'MUTATES' || e.type === 'QUERIES') orm.access.add(`${e.type} ${e.src} ${e.dst}`);
      if (a.edges.some((e) => e.type === 'OWNS_DATA' && /^module:app\/models\/(?:admin|post)\.rb$/.test(e.src))) orm.inherited++;
      if (a.edges.some((e) => e.type === 'DEPENDS_ON' && e.src === 'module:Svc/Wiring.cs')) orm.wired++;
      return { part, relinked: got.link?.generic?.relinked, edges: a.edges };
    };
    const order = SCENARIOS.map((s) => [r(), s]).sort((x, y) => x[0] - y[0]).map(([, s]) => s);
    for (const s of order) {
      // Some other file drawn at random first, then the scenario's own.
      const noise = r() < 0.5 ? [[pick(Object.keys(SLOTS)), null]].map(([path]) => [path, Math.floor(r() * SLOTS[path].length)]) : [];
      await step(`${s.name}: set`, [...noise, ...Object.entries(s.set)]);
      const change = Object.entries(s.change);
      // A variant other than the file's current one, when there is one.
      const other = (path, vs) => vs.filter((i) => SLOTS[path][i] !== (files[path] ?? null));
      const { part, relinked, edges } = await step(`${s.name}: change`, (s.pick ? [pick(change)] : change).map(([path, vs]) => [path, pick(other(path, vs).length ? other(path, vs) : vs)]));
      // ORM evidence links only the files a change reaches (#145).
      // A context's new public member is a name no kept summary narrowed its member reads to, which links every file (#353).
      if (s.orm) orm.steps.push(Boolean(part));
      if (s.orm && !part) assert.equal(fullWhy,'unused-member name', `seed ${seed}, ${s.name}: links only part of the files again`);
      if (s.http) assert.ok(part, `seed ${seed}, ${s.name}: links only part of the files again (${fullWhy})`);
      if (s.route) {
        assert.equal(relinked, 2, `seed ${seed}, ${s.name}: links the base and its derived controller`);
        assert.deepEqual(edges.filter((e) => e.type === 'EXPOSES' && e.src === 'method:Web/ItemsController.cs#ItemsController.Items').map((e) => e.dst),
          [`endpoint:GET ${s.route}`], `seed ${seed}, ${s.name}: the derived action exposes the full route`);
      }
    }
  }
  assert.ok(selective >= SCENARIOS.length, `most re-maps link only part of the files again (${selective})`);
  assert.ok(orm.steps.filter(Boolean).length * 4 >= orm.steps.length * 3, `most ORM edits link only part of the files again (${orm.steps})`);
  assert.ok(orm.access.size >= 4 && orm.inherited > 0 && orm.wired > 0, `the fixture makes ORM edges (${[...orm.access].join(', ')}), inherited tables (${orm.inherited}) and container wiring (${orm.wired})`);
});

test('one-file edits reach only affected files in an ASP.NET repo with routes and HTTP clients (#145)', async () => {
  const interfaces = (verb, path) => ns('Shop.Core', `${httpInterface('IRemote', verb, path)}\n${httpInterface('IProxy', 'Get', '/proxy')}`, 'using Refit;\n');
  const fixedRoute = (route) => ns('Shop.Web', `    public class FixedRoutes
    {
        [HttpGet("${route}")]
        public int Fetch() { return 1; }
    }`);
  const tree = {
    ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Web/Other${i}.cs`, ns('Shop.Web', `    public class Other${i} { public int Value() { return ${i}; } }`)])),
    'Web/Web.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web" />\n',
    'Web/BaseController.cs': baseController('api'),
    'Web/ItemsController.cs': itemsController.replace(': BaseController', ': IntermediateController'),
    'Web/IntermediateController.cs': ns('Shop.Web', '    public abstract class IntermediateController : BaseController { }'),
    'Web/OverrideController.cs': ns('Shop.Web', `    [Route("fixed-prefix")]
    public class OverrideController : BaseController
    {
        [HttpGet("health")]
        public int Health() { return 1; }
    }`),
    'Web/BaseReader.cs': ns('Shop.Web', '    public class BaseReader { public bool Check(BaseController c) { return c != null; } }'),
    'Web/Program.cs': routePrefix('/v1'),
    'Web/Routing/CatalogRoutes.cs': routeForwarder,
    'Web/StockRoutes.cs': routeConsumer,
    'Web/Remote.cs': httpServer(),
    'Web/RemoteCaller.cs': httpConsumer,
    'Web/IRemote.cs': interfaces('Get', '/remote'),
    'Web/FixedRoutes.cs': fixedRoute('/v1/catalog/inventory/stock'),
  };
  const p = K.makeProject({ files: tree });
  const cold = await map(p);
  assert.equal(cold.failure_count, 0, JSON.stringify(cold.failures));
  const endpoints = (project) => project.ctx.store.all("SELECT id FROM nodes WHERE type='endpoint' ORDER BY id").map((n) => n.id);
  assert.deepEqual(endpoints(p), ['endpoint:GET /api/items', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /remote', 'endpoint:GET /v1/catalog/inventory/stock']);
  const proxy = (project) => project.ctx.store.get("SELECT id FROM nodes WHERE id='contract:Web/IRemote.cs#IProxy'");
  assert.ok(proxy(p));
  const edit = async (path, body, relinked) => {
    tree[path] = body;
    writeFileSync(join(p.dir, path), body);
    const got = await map(p);
    assert.equal(got.failure_count, 0, JSON.stringify(got.failures));
    assert.deepEqual(got.link.generic, { relinked, modules: cold.link.generic.modules });
    assert.equal(got.facts_read.all.files, 0, JSON.stringify(got.facts_read));
    assert.ok(got.facts_read.files <= relinked + 2, JSON.stringify(got.facts_read));
    const fresh = K.makeProject({ files: tree });
    const freshResult = await map(fresh);
    assert.equal(freshResult.failure_count, 0, JSON.stringify(freshResult.failures));
    assert.deepEqual(dump(p.ctx), dump(fresh.ctx));
    return endpoints(fresh);
  };
  assert.deepEqual(await edit('Web/BaseController.cs', baseController('next'), 2),
    ['endpoint:GET /fixed-prefix/health', 'endpoint:GET /next/items', 'endpoint:GET /remote', 'endpoint:GET /v1/catalog/inventory/stock']);
  // The old fixed route shared its node with the kept grouped route.
  assert.deepEqual(await edit('Web/FixedRoutes.cs', fixedRoute('/fixed'), 1),
    ['endpoint:GET /fixed', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /next/items', 'endpoint:GET /remote', 'endpoint:GET /v1/catalog/inventory/stock']);
  assert.deepEqual(await edit('Web/Program.cs', routePrefix('/v2'), 2),
    ['endpoint:GET /fixed', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /next/items', 'endpoint:GET /remote', 'endpoint:GET /v2/catalog/inventory/stock']);
  assert.deepEqual(await edit('Web/IRemote.cs', interfaces('Post', '/remote-v2'), 2),
    ['endpoint:GET /fixed', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /next/items', 'endpoint:GET /v2/catalog/inventory/stock', 'endpoint:POST /remote-v2']);
  assert.deepEqual(await edit('Web/Remote.cs', httpServer('[HttpGet("/local")]'), 2),
    ['endpoint:GET /fixed', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /local', 'endpoint:GET /next/items', 'endpoint:GET /v2/catalog/inventory/stock']);
  assert.deepEqual(await edit('Web/BaseController.cs', baseController(null), 2),
    ['endpoint:GET /fixed', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /items', 'endpoint:GET /local', 'endpoint:GET /v2/catalog/inventory/stock']);
  assert.deepEqual(await edit('Web/BaseController.cs', baseController('api'), 2),
    ['endpoint:GET /api/items', 'endpoint:GET /fixed', 'endpoint:GET /fixed-prefix/health', 'endpoint:GET /local', 'endpoint:GET /v2/catalog/inventory/stock']);
  assert.ok(proxy(p));
});

test('a ten-file C# edit decodes and links again only the edited files (#145 M4)', async () => {
  const tree = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Svc/C${i}.cs`, ns('Shop.Svc', `    public class C${i}\n    {\n        public int F(C${(i + 1) % 60} c) { return ${i}; }\n    }`)]));
  const p = K.makeProject({ files: tree });
  await map(p);
  for (let i = 0; i < 60; i += 6) tree[`Svc/C${i}.cs`] = tree[`Svc/C${i}.cs`].replace(`return ${i};`, `return ${i + 1};`);
  for (let i = 0; i < 60; i += 6) writeFileSync(join(p.dir, `Svc/C${i}.cs`), tree[`Svc/C${i}.cs`]);
  K.git(p.dir, 'add', '-A');
  K.git(p.dir, 'commit', '-q', '-m', 'ten files');
  const edit = await map(p);
  assert.deepEqual(edit.link.generic, { relinked: 10, modules: 60 });
  assert.equal(edit.facts_read.all.files, 0, JSON.stringify(edit.facts_read));
  assert.ok(edit.facts_read.files <= 10, JSON.stringify(edit.facts_read));
  // The edited files' link-only attributes are dropped as they are projected, though no full link read them.
  assert.deepEqual(p.ctx.store.all("SELECT id FROM nodes WHERE attrs LIKE '%\"words\"%' OR attrs LIKE '%\"refs\"%'"), []);
  const cold = K.makeProject({ files: tree });
  await map(cold);
  assert.deepEqual(dump(p.ctx), dump(cold.ctx));
});
