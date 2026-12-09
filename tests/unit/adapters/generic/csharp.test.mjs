// C# dependencies at type level: namespaces make types visible, only mentioned types link,
// and a link that merely declares an unused field or property is marked declared_only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../../../../adapters/language/generic/index.mjs';
import { assertFact } from '../../../../runtime/graph/facts.mjs';

function build(sources) {
  const files = new Map();
  const factsByFile = new Map();
  for (const [path, text] of Object.entries(sources)) {
    const entry = { path, size: text.length, language: null, kind: 'source', blob: path };
    files.set(path, entry);
    const facts = adapter.extract(entry, text, { commit: 'test', options: {} });
    facts.forEach(assertFact);
    factsByFile.set(path, facts);
  }
  const linked = adapter.link({ files, factsByFile, options: {}, resolve: null });
  const all = [...[...factsByFile.values()].flat(), ...linked];
  const edges = (type, from) => all.filter((f) => f.kind === 'edge' && f.type === type && (from === undefined || f.from === `module:${from}`));
  const imports = (from) => edges('IMPORTS', from).filter((e) => e.to.startsWith('module:')).map((e) => e.to.slice(7)).sort();
  const edge = (from, to) => edges('IMPORTS', from).find((e) => e.to === `module:${to}`);
  return { all, factsByFile, edges, imports, edge };
}

const cls = (ns, name, body = '', head = '') => `${head}namespace ${ns}\n{\n    public class ${name}\n    {\n${body}\n    }\n}\n`;

test('controller routes use the nearest matching base and keep each action linked to its own route', () => {
  const g = build({
    'Root.cs': `namespace Shop;
[Route("root")]
public abstract class Root : ControllerBase { }
[Route("plain")]
public abstract class Base : Root { }`,
    'Base.cs': `namespace Shop.Api {
    [RouteAttribute("api/[controller]"), ApiController]
    public abstract class Base<T> : Root { }
}
namespace Shop.Other {
    [Route("other")]
    public abstract class Base<T> : Root { }
}`,
    'Controllers.cs': `using Microsoft.AspNetCore.Mvc;
namespace Shop;
public class ItemsController : Api.Base<int> {
    [HttpGet("items")]
    public int Get() { return 1; }
}
[Route("")]
public class EmptyController : Base {
    [HttpGet("items")]
    public int Get() { return 1; }
}`,
  });
  assert.deepEqual(g.edges('EXPOSES').map((e) => [e.from, e.to]).sort(), [
    ['method:Controllers.cs#EmptyController.Get', 'endpoint:GET /items'],
    ['method:Controllers.cs#ItemsController.Get', 'endpoint:GET /api/items/items'],
  ]);
  assert.ok(g.all.every((f) => !f.attrs.controller_routes && !f.attrs.route_controller));
});

test('same-namespace reference links; unreferenced neighbours and fan-out do not', () => {
  const g = build({
    'Orders/Order.cs': cls('Shop.Orders', 'Order'),
    'Orders/Invoice.cs': cls('Shop.Orders', 'Invoice', '        public Order Make() { return new Order(); }'),
    'Orders/Other.cs': cls('Shop.Orders', 'Other'),
    'Orders/Third.cs': cls('Shop.Orders', 'Third'),
  });
  assert.deepEqual(g.imports('Orders/Invoice.cs'), ['Orders/Order.cs']);
  assert.deepEqual(g.imports('Orders/Other.cs'), []);
  assert.equal(g.edge('Orders/Invoice.cs', 'Orders/Order.cs').attrs.via, 'type');
  assert.equal(g.edge('Orders/Invoice.cs', 'Orders/Order.cs').attrs.spec, 'Shop.Orders.Order');
  assert.equal(g.edge('Orders/Invoice.cs', 'Orders/Order.cs').provenance.confidence, 'medium');
});

test('using links only to the types the file mentions, an unused using links nothing', () => {
  const g = build({
    'A/Customer.cs': cls('Shop.Customers', 'Customer'),
    'A/Address.cs': cls('Shop.Customers', 'Address'),
    'B/Report.cs': cls('Shop.Reports', 'Report', '        Customer c;', 'using Shop.Customers;\n'),
    'B/Idle.cs': cls('Shop.Reports', 'Idle', '', 'using Shop.Customers;\n'),
  });
  assert.deepEqual(g.imports('B/Report.cs'), ['A/Customer.cs']);
  assert.deepEqual(g.imports('B/Idle.cs'), []);
  assert.equal(g.all.filter((f) => f.kind === 'edge' && f.type === 'IMPORTS').length, 1);
});

test('a type only resolves in a visible namespace', () => {
  const g = build({
    'A/Customer.cs': cls('Shop.Customers', 'Customer'),
    'B/Report.cs': cls('Shop.Reports', 'Report', '        Customer c;'),
  });
  assert.deepEqual(g.imports('B/Report.cs'), []);
});

test('aliases, using static, qualified names and global using', () => {
  const g = build({
    'A/Customer.cs': cls('Shop.Customers', 'Customer'),
    'A/Helpers.cs': cls('Shop.Util', 'Helpers'),
    'A/Money.cs': cls('Shop.Money', 'Money'),
    'Globals.cs': 'global using Shop.Money;\n',
    'B/Aliased.cs': cls('Other.Place', 'Aliased', '        Person p;', 'using Person = Shop.Customers.Customer;\n'),
    'B/Static.cs': cls('Other.Place', 'Static', '        void F() { }', 'using static Shop.Util.Helpers;\n'),
    'B/Qualified.cs': cls('Other.Place', 'Qualified', '        Shop.Customers.Customer c;'),
    'B/Global.cs': cls('Other.Place', 'Global', '        Money m;'),
    'B/Attr.cs': cls('Other.Place', 'Attr', '        [Marker] void F() { }', 'using Shop.Util;\n'),
    'A/MarkerAttribute.cs': cls('Shop.Util', 'MarkerAttribute'),
  });
  assert.deepEqual(g.imports('B/Aliased.cs'), ['A/Customer.cs']);
  assert.deepEqual(g.imports('B/Static.cs'), ['A/Helpers.cs']);
  assert.deepEqual(g.imports('B/Qualified.cs'), ['A/Customer.cs']);
  assert.deepEqual(g.imports('B/Global.cs'), ['A/Money.cs']);
  assert.deepEqual(g.imports('B/Attr.cs'), ['A/MarkerAttribute.cs']);
});

test('only a name inside attribute brackets may name a class with the Attribute suffix (#591)', () => {
  const g = build({
    'A/src/ITagsMetadata.cs': 'namespace Shop.Http.Metadata;\npublic interface ITagsMetadata { IReadOnlyList<string> Tags { get; } }\n',
    'B/src/TagsAttribute.cs': 'using Shop.Http.Metadata;\nnamespace Shop.Http;\npublic sealed class TagsAttribute : Attribute, ITagsMetadata { public IReadOnlyList<string> Tags { get; } = []; }\n',
    'B/src/Plain.cs': 'namespace Shop.Http;\npublic class Plain { [Obsolete, Tags] public void F() { } }\n',
    'B/src/Args.cs': 'namespace Shop.Http;\npublic class Args { [Tags("x")] public void F() { } }\n',
    'B/src/Assembly.cs': '[assembly: Tags]\nnamespace Shop.Http;\npublic class Assembly { }\n',
    'B/src/Indexer.cs': 'namespace Shop.Http;\npublic class Indexer { int F(int[] Tags) => Tags[0] + this[Tags]; }\n',
  });
  assert.deepEqual(g.imports('A/src/ITagsMetadata.cs'), []);
  assert.deepEqual(g.imports('B/src/Plain.cs'), ['B/src/TagsAttribute.cs']);
  assert.deepEqual(g.imports('B/src/Args.cs'), ['B/src/TagsAttribute.cs']);
  assert.deepEqual(g.imports('B/src/Assembly.cs'), ['B/src/TagsAttribute.cs']);
  assert.deepEqual(g.imports('B/src/Indexer.cs'), []);
  assert.ok(g.all.every((f) => !f.attrs?.attr_refs));
});

test('partial types link to every declaring file and never to self', () => {
  const g = build({
    'P/Basket1.cs': cls('Shop.Cart', 'Basket', '', '').replace('public class', 'public partial class'),
    'P/Basket2.cs': cls('Shop.Cart', 'Basket', '        void F() { }').replace('public class', 'public partial class'),
    'P/User.cs': cls('Shop.Cart', 'User', '        Basket b;'),
  });
  assert.deepEqual(g.imports('P/User.cs'), ['P/Basket1.cs', 'P/Basket2.cs']);
  assert.deepEqual(g.imports('P/Basket1.cs'), []);
});

test('namespace refs from ancestors are visible', () => {
  const g = build({
    'A/Root.cs': cls('Shop', 'Root'),
    'A/Leaf.cs': cls('Shop.Deep.Er', 'Leaf', '        Root r;'),
  });
  assert.deepEqual(g.imports('A/Leaf.cs'), ['A/Root.cs']);
});

test('declared-only: an unused injected property and a constructor-injected field that is only assigned', () => {
  const g = build({
    'S/Mailer.cs': cls('Shop.Svc', 'Mailer'),
    'S/Billing.cs': cls('Shop.Svc', 'Billing'),
    'S/Journal.cs': cls('Shop.Svc', 'Tracker'),
    'S/Shipper.cs': cls('Shop.Svc', 'Shipper'),
    'S/Unused.cs': cls('Shop.Svc', 'Unused', '        [Dependency]\n        public Mailer Mailer { get; set; }\n        private readonly Billing _billing;\n        public Unused(Billing billing) { _billing = billing; }'),
    'S/Used.cs': cls('Shop.Svc', 'Used', '        [Dependency]\n        public Mailer Mailer { get; set; }\n        void Go() { Mailer.Send(); }'),
    'S/Mixed.cs': cls('Shop.Svc', 'Mixed', '        private readonly Tracker _tracker;\n        public Mixed(Tracker tracker) { _tracker = tracker; }\n        void Go() { _tracker.Log(); }\n        void Make() { var s = new Shipper(); }\n        private readonly Shipper _s;'),
  });
  const a = g.edge('S/Unused.cs', 'S/Mailer.cs').attrs;
  assert.equal(a.declared_only, true);
  assert.equal(a.unused_member, 'Mailer');
  const b = g.edge('S/Unused.cs', 'S/Billing.cs').attrs;
  assert.equal(b.declared_only, true);
  assert.equal(b.unused_member, '_billing');
  assert.ok(!g.edge('S/Used.cs', 'S/Mailer.cs').attrs.declared_only);
  assert.ok(!g.edge('S/Mixed.cs', 'S/Journal.cs').attrs.declared_only, 'used member');
  assert.ok(!g.edge('S/Mixed.cs', 'S/Shipper.cs').attrs.declared_only, 'new T');
});

test('declared-only: a use inside an interpolated string counts', () => {
  const g = build({
    'S/Tool.cs': cls('Shop.Svc', 'Tool'),
    'S/Interp.cs': cls('Shop.Svc', 'Interp', '        private readonly Tool _tool;\n        public Interp(Tool tool) { _tool = tool; }\n        string F() { return $"x{_tool.Name}"; }'),
  });
  assert.ok(!g.edge('S/Interp.cs', 'S/Tool.cs').attrs.declared_only);
});

test('declared-only is not claimed for public contract members', () => {
  const g = build({
    'S/Tool.cs': cls('Shop.Svc', 'Tool'),
    'S/Pub.cs': cls('Shop.Svc', 'Pub', '        public Tool Tool { get; set; }'),
    'S/Iface.cs': 'namespace Shop.Svc\n{\n    public interface IHas\n    {\n        Tool Tool { get; set; }\n    }\n}\n',
  });
  assert.ok(!g.edge('S/Pub.cs', 'S/Tool.cs').attrs.declared_only);
  assert.ok(!g.edge('S/Iface.cs', 'S/Tool.cs').attrs.declared_only);
});

test('declared-only is not claimed for parameters, locals and static calls', () => {
  const g = build({
    'S/Tool.cs': cls('Shop.Svc', 'Tool'),
    'S/P.cs': cls('Shop.Svc', 'P', '        void F(Tool t) { }'),
    'S/L.cs': cls('Shop.Svc', 'L', '        void F() { Tool t = null; }'),
    'S/C.cs': cls('Shop.Svc', 'C', '        void F() { Tool.Run(); }'),
  });
  for (const f of ['P', 'L', 'C']) assert.ok(!g.edge(`S/${f}.cs`, 'S/Tool.cs').attrs.declared_only, f);
});

test('Entity Framework: fluent ToTable names the table, owned by the entity file', () => {
  const g = build({
    'D/Order.cs': cls('Shop.Data', 'Order'),
    'D/Line.cs': cls('Shop.Data', 'Line'),
    'D/Ctx.cs': 'namespace Shop.Data\n{\n    public class Ctx : DbContext\n    {\n        public DbSet<Order> Orders { get; set; }\n        protected void OnModelCreating(ModelBuilder modelBuilder)\n        {\n            modelBuilder.Entity<Order>().ToTable("tbl_orders");\n        }\n    }\n}\n',
    'D/LineMap.cs': 'namespace Shop.Data\n{\n    public class LineMap : IEntityTypeConfiguration<Line>\n    {\n        public void Configure(EntityTypeBuilder<Line> builder)\n        {\n            builder.ToTable("order_lines");\n        }\n    }\n}\n',
  });
  const owns = (to) => g.all.filter((f) => f.kind === 'edge' && f.type === 'OWNS_DATA' && f.to === `table:${to}`).map((f) => f.from);
  assert.deepEqual(owns('tbl_orders'), ['module:D/Order.cs']);
  assert.deepEqual(owns('order_lines'), ['module:D/Line.cs']);
  assert.deepEqual(owns('orders'), [], 'explicit mapping replaces the DbSet name guess');
});

test('Entity Framework: relationship inference uses mapped auto-properties and explicit fluent members', () => {
  const { edges } = build({
    'Employee.cs': `using System.Collections.Generic;
using System.ComponentModel.DataAnnotations.Schema;
namespace Models;
[Table("staff")]
public class Employee {
    public Employee Manager { get; set; }
    public int ManagerId { get; set; }
    public Team Team { get; private init; }
    public Team Calculated => Team;
    public Team GetterOnly { get; }
    public Team Computed { get { return Team; } set { } }
    public Team Ignored { get; set; }
    public Team AlsoIgnored { get; set; }
    [NotMapped]
    public Team Preview { get; set; }
    public IgnoredEntity IgnoredTarget { get; set; }
    public List<string> Tags { get; set; }
    public Draft Unmapped { get; set; }
    private Team _configured;
}
public class EmployeeContext : DbContext {
    public DbSet<Models.Employee> Employees { get; set; }
    public DbSet<Models.Team> Teams { get; set; }
    public DbSet<Models.IgnoredEntity> IgnoredEntities { get; set; }
    protected override void OnModelCreating(ModelBuilder builder) {
        builder.Ignore<Models.IgnoredEntity>();
        builder.Entity<Models.Employee>(b => b.Ignore(e => e.Ignored).Ignore(e => e.AlsoIgnored));
        builder.Entity<Models.Employee>().HasOne(e => e._configured).WithMany();
    }
}`,
    'Team.cs': 'namespace Models; public class Team { }',
    'IgnoredEntity.cs': 'namespace Models; public class IgnoredEntity { }',
    'Draft.cs': 'namespace Models; public class Draft { public Team Team { get; set; } }',
    'Service.cs': 'namespace Models; public class Service { public Team Team { get; set; } }',
  });
  const refs = edges('REFERENCES').filter((e) => e.attrs.orm === 'efcore');
  const relationships = refs.filter((e) => e.attrs.relation !== 'table_mapping');
  assert.deepEqual(relationships.map((e) => [e.from, e.to, e.attrs.navigations.map((n) => n.member)]), [
    ['class:Employee.cs#Employee', 'class:Team.cs#Team', ['Team', '_configured']],
  ]);
  assert.deepEqual(refs.filter((e) => e.attrs.relation === 'table_mapping').map((e) => e.to).sort(), ['table:staff', 'table:teams']);
  assert.deepEqual(edges('OWNS_DATA').map((e) => e.to).sort(), ['table:staff', 'table:teams']);
});

test('Entity Framework: Add on a DbSet member is a write, Add on an ordinary collection of the same name is not', () => {
  const ctx = 'namespace Shop.Data\n{\n    public class Ctx : DbContext\n    {\n        public DbSet<Message> Messages { get; set; }\n        public void Post(Message m) { Messages.Add(m); }\n    }\n}\n';
  const g = build({
    'D/Message.cs': cls('Shop.Data', 'Message'),
    'D/Ctx.cs': ctx,
    'S/Poster.cs': cls('Shop.Services', 'Poster', '        public void Post(Ctx db, Message m) { db.Messages.Add(m); }'),
    'S/Collector.cs': cls('Shop.Services', 'Collector', '        public List<string> Messages { get; } = new List<string>();\n        public void Log(string m) { Messages.Add(m); }'),
    'S/Component.cs': cls('Shop.Services', 'Component', '        private MessageComponent Messages { get; set; }\n        public void Send() { this.Messages.Add("x"); }'),
    'S/Inherited.cs': cls('Shop.Services', 'Inherited', '        public void Post(Message m) { Messages.Add(m); }'),
  });
  const writes = (from) => g.edges('MUTATES', from).filter((e) => e.to === 'table:messages');
  // Scenario 2: the DbSet written through a context, and inside the context, is a write as before.
  assert.equal(writes('S/Poster.cs').length, 1);
  assert.equal(writes('S/Poster.cs')[0].provenance.confidence, 'medium');
  assert.equal(writes('D/Ctx.cs').length, 1);
  assert.equal(writes('D/Ctx.cs')[0].provenance.confidence, 'medium');
  // Scenario 1: a member declared here as a List or another type is not a table.
  assert.deepEqual(writes('S/Collector.cs'), []);
  assert.deepEqual(writes('S/Component.cs'), []);
  // Scenario 4: a member with no declaration in the file (inherited) is an inferred, low-confidence write.
  const inherited = writes('S/Inherited.cs');
  assert.equal(inherited.length, 1);
  assert.deepEqual([inherited[0].provenance.source_type, inherited[0].provenance.confidence], ['inference', 'low']);
});

test('Entity Framework: a receiver-qualified Add resolves through the receiver\'s declared type (#191)', () => {
  const g = build({
    'D/Message.cs': cls('Shop.Data', 'Message'),
    'D/Ctx.cs': 'namespace Shop.Data\n{\n    public class Ctx : DbContext\n    {\n        public DbSet<Message> Messages { get; set; }\n    }\n}\n',
    'D/ReadCtx.cs': 'namespace Shop.Data\n{\n    public class ReadCtx : Ctx\n    {\n    }\n}\n',
    'B/BizContext.cs': cls('Shop.Biz', 'BizContext', '        public MessageComponent Messages => Get<MessageComponent>();'),
    'S/Field.cs': cls('Shop.Services', 'Field', '        private readonly Ctx _db;\n        public void Post(Message m) { _db.Messages.Add(m); }'),
    'S/Derived.cs': cls('Shop.Services', 'Derived', '        public void Post(ReadCtx db, Message m) { db.Messages.Add(m); }'),
    'S/Local.cs': cls('Shop.Services', 'Local', '        public void Post(Message m) { Ctx db = Make(); db.Messages.Remove(m); }'),
    'S/Biz.cs': cls('Shop.Services', 'Biz', '        public void Post(BizContext context, Message m) { context.Messages.Add(m); }'),
    'S/Lambda.cs': cls('Shop.Services', 'Lambda', '        public void Post(Message m) { Run(async (context) => context.Messages.Add(m)); }'),
    'S/Arity.cs': cls('Shop.Services', 'Arity', '        public void Post(Message m) { Run(async (context) => context.Messages.Add(client, thread, m)); }'),
  });
  const writes = (from) => g.edges('MUTATES', from).filter((e) => e.to === 'table:messages').map((e) => e.provenance.confidence);
  // Scenario 2: a field, a local or a parameter typed with the context (or a context derived from it) writes the table.
  assert.deepEqual(writes('S/Field.cs'), ['medium']);
  assert.deepEqual(writes('S/Derived.cs'), ['medium']);
  assert.deepEqual(writes('S/Local.cs'), ['medium']);
  // Scenario 1: a receiver whose type declares `Messages` as something else is no table write.
  assert.deepEqual(writes('S/Biz.cs'), []);
  // Scenario 3: a receiver with no type in the file is an inferred, low-confidence write.
  assert.deepEqual(writes('S/Lambda.cs'), ['low']);
  // A set's Add takes one entity: `Add(client, thread, m)` is another type's method.
  assert.deepEqual(writes('S/Arity.cs'), []);
});

test('Entity Framework: a set of T adds a T, so Add(new OtherType ...) on a member of the same name is no table write', () => {
  const svc = (name, body) => cls('Shop.Services', name, `        public void Post(Message m) { ${body}; }`);
  const g = build({
    'D/Message.cs': cls('Shop.Data', 'Message'),
    'D/Urgent.cs': 'namespace Shop.Data\n{\n    public class Urgent : Message\n    {\n    }\n}\n',
    'D/Ctx.cs': 'namespace Shop.Data\n{\n    public class Ctx : DbContext\n    {\n        public DbSet<Message> Messages { get; set; }\n    }\n}\n',
    'S/Doc.cs': svc('Doc', 'document.Messages.Add(new ApiMessage { Name = "x" })'),
    'S/Pair.cs': svc('Pair', 'if (f is { } tags) tags.Messages.Add(new KeyValuePair<string, object?>("a", 1))'),
    'S/Entity.cs': svc('Entity', 'Run(context => context.Messages.Add(new Message { Text = "x" }))'),
    'S/Derived.cs': svc('Derived', 'Run(context => context.Messages.Add(new Urgent()))'),
  });
  const writes = (from) => g.edges('MUTATES', from).filter((e) => e.to === 'table:messages').map((e) => e.provenance.confidence);
  assert.deepEqual(writes('S/Doc.cs'), []);
  assert.deepEqual(writes('S/Pair.cs'), []);
  assert.deepEqual(writes('S/Entity.cs'), ['low']);
  assert.deepEqual(writes('S/Derived.cs'), ['low'], 'an entity derived from the set\'s type is still a write');
});

test('Entity Framework: commas inside generic arguments, initializers and literals are not extra arguments (#212)', () => {
  const svc = (name, call) => cls('Shop.Services', name, `        private readonly Ctx _db;\n        public void Post() { ${call}; }`);
  const g = build({
    'D/Message.cs': cls('Shop.Data', 'Message'),
    'D/Ctx.cs': 'namespace Shop.Data\n{\n    public class Ctx : DbContext\n    {\n        public DbSet<Message> Messages { get; set; }\n    }\n}\n',
    'S/Generic.cs': svc('Generic', '_db.Messages.Add(Make<A, B>())'),
    'S/Nested.cs': svc('Nested', '_db.Messages.Add(Make<Dictionary<A, B>, C>(x, y))'),
    'S/Init.cs': svc('Init', '_db.Messages.Add(new Message { Lines = new List<Line> { a, b }, Tags = new[] { "x", "y" } })'),
    'S/Literals.cs': svc('Literals', '_db.Messages.Add(Make("a, b", \',\', @"c:\\, ""d, e""", $"{f(", ")}, {g[1, 2]}", """raw, "x" """))'),
    'S/Less.cs': svc('Less', '_db.Messages.Add(a < b, c > d)'),
    'S/Three.cs': svc('Three', '_db.Messages.Add(Make<A, B>(), "x, y", c)'),
    'S/Async.cs': svc('Async', '_db.Messages.AddAsync(Make<A, B>(), ct)'),
  });
  const writes = (from) => g.edges('MUTATES', from).filter((e) => e.to === 'table:messages').length;
  // Scenarios 1 and 2: one argument, however many commas it holds.
  assert.equal(writes('S/Generic.cs'), 1);
  assert.equal(writes('S/Nested.cs'), 1);
  assert.equal(writes('S/Init.cs'), 1);
  assert.equal(writes('S/Literals.cs'), 1);
  assert.equal(writes('S/Async.cs'), 1);
  // A comparison has spaces around `<`, so its comma still separates arguments; three real arguments are another method.
  assert.equal(writes('S/Less.cs'), 0);
  assert.equal(writes('S/Three.cs'), 0);
});

test('Entity Framework: adding to a collection navigation of a mapped entity is an inferred write to its table (#212)', () => {
  const g = build({
    'D/Reservation.cs': cls('Shop.Data', 'Reservation', '        public virtual ICollection<Companionship> Companionships { get; set; }\n        public List<string> Notes { get; set; }'),
    'D/Companionship.cs': cls('Shop.Data', 'Companionship'),
    'D/Draft.cs': cls('Shop.Data', 'Draft', '        public List<Companionship> Companionships { get; set; }'),
    'D/Ctx.cs': 'namespace Shop.Data\n{\n    public class Ctx : DbContext\n    {\n        public DbSet<Reservation> Reservations { get; set; }\n        public DbSet<Companionship> Companionships { get; set; }\n    }\n}\n',
    'S/AddRange.cs': cls('Shop.Services', 'AddRange', '        public void Post(Reservation reservation, Companionship[] xs) { reservation.Companionships.AddRange(xs); }'),
    'S/Remove.cs': cls('Shop.Services', 'Remove', '        public void Post(Reservation reservation, Companionship x) { reservation.Companionships.Remove(x); }'),
    'S/Read.cs': cls('Shop.Services', 'Read', '        public void Post(Reservation reservation) { reservation.Companionships.Where(x => x.On); }'),
    'S/Draft.cs': cls('Shop.Services', 'DraftUser', '        public void Post(Draft draft, Companionship x) { draft.Companionships.Add(x); }'),
    'S/Notes.cs': cls('Shop.Services', 'Notes', '        public void Post(Reservation reservation) { reservation.Notes.Add("x"); }'),
  });
  const writes = (from) => g.edges('MUTATES', from).filter((e) => e.to === 'table:companionships');
  for (const f of ['S/AddRange.cs', 'S/Remove.cs']) {
    assert.equal(writes(f).length, 1, f);
    assert.deepEqual([writes(f)[0].provenance.source_type, writes(f)[0].provenance.confidence], ['inference', 'low']);
  }
  // Only adding and removing write; a type no context maps (a DTO) holds a plain list.
  assert.deepEqual(g.edges('QUERIES', 'S/Read.cs'), []);
  assert.deepEqual(writes('S/Draft.cs'), []);
  assert.deepEqual(g.edges('MUTATES', 'S/Notes.cs'), []);
});

test('link-only name sets are not left in persisted module attrs', () => {
  const g = build({ 'A/X.cs': cls('N', 'X'), 'A/Y.cs': cls('N', 'Y', '        X x;') });
  for (const facts of g.factsByFile.values()) {
    const m = facts.find((f) => f.type === 'module');
    assert.equal(m.attrs.refs, undefined);
    assert.equal(m.attrs.decl_only, undefined);
  }
});

// An injected member nobody uses, in the shapes it takes in practice, and the uses that must stay normal.
const unusedForms = {
  attrOwnLine: '        [Dependency]\n        public Tool Tool { get; set; }',
  attrArgs: '        [Dependency(Required = true)]\n        public Tool Tool { get; set; }',
  attrName: '        [Dependency("main")]\n        public Tool Tool { get; set; }',
  twoBrackets: '        [Obsolete]\n        [Dependency]\n        public Tool Tool { get; set; }',
  oneBracket: '        [Obsolete, Dependency(Required = true)]\n        public Tool Tool { get; set; }',
  virtualProp: '        [Dependency]\n        public virtual Tool Tool { get; set; }',
  protectedProp: '        [Inject]\n        protected Tool Tool { get; set; }',
  internalProp: '        [Inject]\n        internal Tool Tool { get; set; }',
  splitBody: '        [Dependency]\n        public Tool Tool\n        {\n            get;\n            set;\n        }',
  splitAccessors: '        [Dependency]\n        public Tool Tool\n        {\n            get;\n            private set;\n        }',
  fieldInject: '        [Inject] private Tool _tool;',
  fieldInjectOwnLine: '        [Inject]\n        private Tool _tool;',
  ctorField: '        private readonly Tool _tool;\n        public Host(Tool tool) { _tool = tool; }',
  ctorThis: '        private readonly Tool _tool;\n        public Host(Tool tool) { this._tool = tool; }',
  ctorGuard: '        private readonly Tool _tool;\n        public Host(Tool tool)\n        {\n            _tool = tool ?? throw new ArgumentNullException(nameof(tool));\n        }',
  ctorSplit: '        private readonly Tool _tool;\n        public Host(\n            Tool tool)\n        {\n            _tool = tool;\n        }',
  nameofType: '        [Dependency]\n        public Tool Tool { get; set; }\n        string N() { return nameof(Tool); }',
  nameofMember: '        private readonly Tool _tool;\n        public Host(Tool tool) { _tool = tool; }\n        string N() { return nameof(_tool); }',
};
const usedForms = {
  call: '        [Dependency]\n        public Tool Tool { get; set; }\n        void Go() { Tool.Run(); }',
  access: '        [Dependency]\n        public Tool Tool { get; set; }\n        int Go() { return Tool.Count; }',
  passedOn: '        [Dependency]\n        public Tool Tool { get; set; }\n        void Go() { Other(Tool); }',
  nullCond: '        [Inject] private Tool _tool;\n        void Go() { _tool?.Run(); }',
  ctorUsed: '        private readonly Tool _tool;\n        public Host(Tool tool) { _tool = tool ?? throw new ArgumentNullException(nameof(tool)); }\n        void Go() { _tool.Run(); }',
  ctorParamUsed: '        private readonly Tool _tool;\n        public Host(Tool tool) { _tool = tool; tool.Init(); }',
  arrow: '        [Dependency]\n        public virtual Tool Tool { get; set; }\n        int Go() => Tool.Count;',
};

test('declared-only: the forms an injected-but-unused member takes', () => {
  const missed = [];
  for (const [name, body] of Object.entries(unusedForms)) {
    const g = build({ 'S/Tool.cs': cls('Shop.Svc', 'Tool'), 'S/Host.cs': cls('Shop.Svc', 'Host', body) });
    const e = g.edge('S/Host.cs', 'S/Tool.cs');
    assert.ok(e, `${name}: edge`);
    if (!e.attrs.declared_only || !e.attrs.unused_member) missed.push(name);
  }
  assert.deepEqual(missed, []);
});

test('declared-only: a member that is used stays a normal edge', () => {
  const wrong = [];
  for (const [name, body] of Object.entries(usedForms)) {
    const g = build({ 'S/Tool.cs': cls('Shop.Svc', 'Tool'), 'S/Host.cs': cls('Shop.Svc', 'Host', body) });
    const e = g.edge('S/Host.cs', 'S/Tool.cs');
    assert.ok(e, `${name}: edge`);
    if (e.attrs.declared_only) wrong.push(name);
  }
  assert.deepEqual(wrong, []);
});

test('declared-only: a using alias of the type does not make an unused member used', () => {
  const g = build({
    'S/Tool.cs': cls('Shop.Svc', 'Tool'),
    'S/Host.cs': cls('Shop.Svc', 'Host', '        [Dependency]\n        public Tool Tool { get; set; }', 'using ToolAlias = Shop.Svc.Tool;\n'),
  });
  assert.equal(g.edge('S/Host.cs', 'S/Tool.cs').attrs.declared_only, true);
});

// A public member can be used from another file, so the marker is decided across the repository.
const hostWith = (member) => cls('Shop.Svc', 'Host', `        [Dependency]\n        ${member}`);

test('declared-only: a public member nobody else touches stays marked, with its visibility', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger'),
    'S/Host.cs': hostWith('public Ledger Ledger { get; set; }'),
    'S/Other.cs': cls('Shop.Svc', 'Other', '        Ledger Log() { return null; }\n        void F() { var x = 1; }'),
  });
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.equal(a.declared_only, true);
  assert.equal(a.member_visibility, 'public');
  assert.equal(a.unused_member, 'Ledger');
});

test('declared-only: a private member is marked private', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger'),
    'S/Host.cs': cls('Shop.Svc', 'Host', '        private readonly Ledger _log;\n        public Host(Ledger log) { _log = log; }'),
  });
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.equal(a.declared_only, true);
  assert.equal(a.member_visibility, 'private');
});

test('declared-only: a public member used from another file is an ordinary edge', () => {
  for (const use of ['void F(Host service) { service.Ledger.Write(); }', 'Host Make() { return new Host { Ledger = null }; }', 'void F(Host h) { h?.Ledger?.Write(); }']) {
    const g = build({
      'S/Ledger.cs': cls('Shop.Svc', 'Ledger'),
      'S/Host.cs': hostWith('public Ledger Ledger { get; set; }'),
      'S/Other.cs': cls('Shop.Svc', 'Other', `        ${use}`),
    });
    assert.ok(!g.edge('S/Host.cs', 'S/Ledger.cs').attrs.declared_only, use);
  }
  // A member whose name is no type is also reached by a bare name (a derived class).
  const g = build({
    'S/Journal.cs': cls('Shop.Svc', 'Tracker'),
    'S/Host.cs': hostWith('public Tracker Journal { get; set; }'),
    'S/Derived.cs': cls('Shop.Svc', 'Derived : Host', '        void F() { Journal.Write(); }'),
  });
  assert.ok(!g.edge('S/Host.cs', 'S/Journal.cs').attrs.declared_only);
});

test('declared-only: a mention of the type alone does not count as use of the member elsewhere', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger', '        public void Write() { }'),
    'S/Host.cs': hostWith('public Ledger Ledger { get; set; }'),
    'S/Other.cs': cls('Shop.Svc', 'Other', '        void F(Ledger log) { log.Write(); }'),
  });
  assert.equal(g.edge('S/Host.cs', 'S/Ledger.cs').attrs.declared_only, true);
});

test('public injected members are recorded for the API check and link-only sets are dropped', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger'),
    'S/Host.cs': hostWith('public Ledger Ledger { get; set; }\n        private readonly Ledger _x;'),
  });
  const m = g.factsByFile.get('S/Host.cs').find((f) => f.type === 'module');
  assert.deepEqual(m.attrs.public_members, ['Ledger']);
  for (const k of ['decl_public', 'words', 'accessed']) assert.equal(m.attrs[k], undefined, k);
});

// Receiver types: a same-named member on another type is not a use of the injected one.
const ledgerFiles = (hostBody, other) => ({
  'S/Ledger.cs': cls('Shop.Svc', 'Ledger', '        public void Write() { }'),
  'S/Host.cs': hostWith(hostBody),
  ...other,
});
const HOST = 'public Ledger Ledgers { get; set; }';

test('typed receivers: same-named members on unrelated types leave the injected member unused', () => {
  const g = build(ledgerFiles(HOST, {
    'S/Context.cs': cls('Shop.Svc', 'Context', '        public int Ledgers { get; set; }'),
    'S/Order.cs': cls('Shop.Svc', 'Order', '        public int Ledgers { get; set; }'),
    'S/Use.cs': cls('Shop.Svc', 'Use', '        private readonly Context _context;\n        int A(Order order) { return order.Ledgers; }\n        int B() { return _context.Ledgers; }\n        int C() { var o = new Order(); return o.Ledgers; }\n        int D(object x) { var o = (Order)x; return o.Ledgers; }\n        int E(object x) { var c = x as Context; return c.Ledgers; }\n        int F(object x) { return x is Order q ? q.Ledgers : 0; }\n        int G(List<Order> xs) { foreach (Order e in xs) { return e.Ledgers; } return 0; }\n        int H() { return this._context.Ledgers; }'),
  }));
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.equal(a.declared_only, true);
  assert.equal(a.use_evidence, undefined);
});

test('typed receivers: a read through the declaring type, a subtype or a base counts as a use', () => {
  const cases = {
    param: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        void F(Host h) { h.Ledgers.Write(); }') },
    field: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        private Host _h;\n        void F() { _h.Ledgers.Write(); }') },
    created: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        void F() { var h = new Host(); h.Ledgers.Write(); }') },
    subtype: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        void F(Child c) { c.Ledgers.Write(); }'), 'S/Child.cs': cls('Shop.Svc', 'Child : Host') },
    base: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        void F(IHost c) { c.Ledgers.Write(); }'), 'S/IHost.cs': cls('Shop.Svc', 'IHost'), 'S/Host.cs': cls('Shop.Svc', 'Host : IHost', `        [Dependency]\n        ${HOST}`) },
    derivedBare: { 'S/Use.cs': cls('Shop.Svc', 'Use : Host', '        void F() { Ledgers.Write(); }') },
    derivedThis: { 'S/Use.cs': cls('Shop.Svc', 'Use : Host', '        void F() { this.Ledgers.Write(); }') },
    initializer: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        Host F() { return new Host { Ledgers = null }; }') },
    staticAccess: { 'S/Use.cs': cls('Shop.Svc', 'Use', '        void F() { Host.Ledgers.Write(); }') },
  };
  for (const [name, files] of Object.entries(cases)) {
    const g = build({ 'S/Ledger.cs': cls('Shop.Svc', 'Ledger'), 'S/Host.cs': hostWith(HOST), ...files });
    const e = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
    assert.ok(!e.declared_only, name);
    assert.equal(e.use_evidence, undefined, name);
  }
});

test('typed receivers: an unresolved receiver is a possible use, labelled name-only', () => {
  for (const use of ['int F() { return Get().Ledgers; }', 'int F(Order o) { return o.Parent.Ledgers; }', 'int F() { var x = Make(); return x.Ledgers; }', 'int F() { return Items.Select(i => i.Ledgers).Count(); }', 'object F() { return Bind("Ledgers"); }']) {
    const g = build(ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', `        ${use}`) }));
    const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
    assert.ok(!a.declared_only, use);
    assert.equal(a.use_evidence, 'name-only', use);
    assert.equal(a.possible_use_of, 'Ledgers', use);
  }
  // A typed use outranks name-only evidence.
  const g = build(ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', '        int F() { return Get().Ledgers; }\n        void G(Host h) { h.Ledgers.Write(); }') }));
  assert.equal(g.edge('S/Host.cs', 'S/Ledger.cs').attrs.use_evidence, undefined);
});

test('typed receivers: a variable name declared with a type and without one stays a possible use', () => {
  const g = build(ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', '        int A(Order x) { return x.Ledgers; }\n        int B() { var x = Make(); return 0; }') }));
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.ok(!a.declared_only);
  assert.equal(a.use_evidence, 'name-only');
});

test('typed receivers: a cycle held only by the unused member keeps that member as its only declared-only edge', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger', '        public Host Owner { get; set; }'),
    'S/Host.cs': hostWith(HOST),
    'S/Order.cs': cls('Shop.Svc', 'Order', '        public int Ledgers { get; set; }'),
    'S/Use.cs': cls('Shop.Svc', 'Use', '        int A(Order o) { return o.Ledgers; }'),
  });
  assert.ok(!g.edge('S/Ledger.cs', 'S/Host.cs').attrs.declared_only);
  assert.equal(g.edge('S/Host.cs', 'S/Ledger.cs').attrs.declared_only, true);
});

test('typed receivers: results are identical across runs and link-only sets are dropped', () => {
  const src = ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', '        int F(Order o) { return o.Ledgers + Get().Ledgers; }\n        void G(Host h) { h.Ledgers.Write(); }') });
  const key = (g) => JSON.stringify(g.all.filter((f) => f.kind === 'edge').map((f) => [f.type, f.from, f.to, f.attrs]));
  assert.equal(key(build(src)), key(build(src)));
  const g = build(src);
  for (const facts of g.factsByFile.values()) {
    const m = facts.find((f) => f.type === 'module');
    for (const k of ['acc', 'calls', 'type_bases', 'public_owners']) assert.equal(m.attrs[k], undefined, k);
  }
});

// Module-level CALLS edges from receiver-resolved member calls.
const callEdge = (g, from, to) => g.edges('CALLS', from).find((e) => e.to === `module:${to}`);

test('calls: typed members, new and static access make CALLS edges to the declaring file', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger', '        public void Write() { }\n        public static Ledger Open() { return null; }'),
    'S/Tracker.cs': cls('Shop.Svc', 'Tracker', '        public int Count { get; set; }'),
    'S/Journal.cs': cls('Shop.Svc', 'Journal', '        private readonly Ledger _ledger;\n        public Journal(Ledger ledger) { _ledger = ledger; }\n        void A() { _ledger.Write(); _ledger.Write(); }\n        void B() { var t = new Tracker(); }\n        void C() { Ledger.Open(); }'),
    'S/Idle.cs': cls('Shop.Svc', 'Idle', '        Ledger _l;'),
  });
  const l = callEdge(g, 'S/Journal.cs', 'S/Ledger.cs');
  assert.equal(l.attrs.via, 'member-call');
  assert.equal(l.attrs.count, 3);
  assert.equal(l.provenance.confidence, 'medium');
  assert.equal(callEdge(g, 'S/Journal.cs', 'S/Tracker.cs').attrs.count, 1);
  assert.equal(callEdge(g, 'S/Idle.cs', 'S/Ledger.cs'), undefined, 'a mention without a member access is no call');
  assert.equal(callEdge(g, 'S/Ledger.cs', 'S/Ledger.cs'), undefined);
});

test('calls: types outside the repository, unresolved receivers and own members make none', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger', '        public void Write() { }\n        void Own() { this.Write(); Write(); }'),
    'S/Journal.cs': cls('Shop.Svc', 'Journal', '        void A(List<int> xs, string s) { xs.Add(1); s.Trim(); Console.WriteLine(Get().Write()); Math.Max(1, 2); }'),
  });
  assert.deepEqual(g.edges('CALLS').filter((e) => e.from.startsWith('module:')).map((e) => `${e.from}>${e.to}`), []);
});

test('calls: a receiver name declared with two types is a low-confidence call', () => {
  const g = build({
    'S/Ledger.cs': cls('Shop.Svc', 'Ledger', '        public void Write() { }'),
    'S/Journal.cs': cls('Shop.Svc', 'Journal', '        void A(Ledger x) { x.Write(); }\n        void B(Order x) { x.Print(); }'),
  });
  assert.equal(callEdge(g, 'S/Journal.cs', 'S/Ledger.cs').provenance.confidence, 'low');
});

// Issue #19: a receiver whose declared type is outside the mapped files is not a use of a mapped type's member.
const FOREIGN = '        private readonly ShopContext ctx;\n        int A(Entity entity) { return entity.Ledgers; }\n        int B() { return ctx.Ledgers; }';

test('foreign-typed receivers: a declared type outside the mapped scope is not a possible use', () => {
  const g = build(ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', FOREIGN) }));
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.equal(a.declared_only, true);
  assert.equal(a.use_evidence, undefined);
});

test('foreign-typed receivers: receivers with no declared type keep the name-only path and are named', () => {
  const g = build(ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', `${FOREIGN}\n        int C() { return Get().Ledgers; }`) }));
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.ok(!a.declared_only);
  assert.equal(a.use_evidence, 'name-only');
  assert.equal(a.possible_use_of, 'Ledgers');
  assert.match(a.possible_receivers, /Use\.cs/);
});

test('foreign-typed receivers: a mapped, unrelated type is a full-confidence finding; the declaring type still counts', () => {
  const g = build(ledgerFiles(HOST, {
    'S/Context.cs': cls('Shop.Svc', 'ShopContext', '        public int Ledgers { get; set; }'),
    'S/Use.cs': cls('Shop.Svc', 'Use', '        private readonly ShopContext ctx;\n        int B() { return ctx.Ledgers; }'),
  }));
  const a = g.edge('S/Host.cs', 'S/Ledger.cs').attrs;
  assert.equal(a.declared_only, true);
  assert.equal(a.use_evidence, undefined);
  const t = build(ledgerFiles(HOST, { 'S/Use.cs': cls('Shop.Svc', 'Use', `${FOREIGN}\n        void F(Host h) { h.Ledgers.Write(); }`) }));
  assert.ok(!t.edge('S/Host.cs', 'S/Ledger.cs').attrs.declared_only);
});
