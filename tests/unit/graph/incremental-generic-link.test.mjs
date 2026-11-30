// The generic linker links again only the files a change reaches, from its kept summaries (#145 M4):
// random edits to a .NET solution of three projects, with Java and Go beside it, are compared row by
// row with a cold map of the tree as it then is, by linkers that read every file. The edits move a
// type between files, split a partial class across files, implement an interface of another project,
// rename a namespace, add and remove project references and friend assemblies, delete files, change
// Directory.Build.props, read a member from another file and start injecting properties.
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

const csproj = (...refs) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map((r) => `<ProjectReference Include="../${r}/${r}.csproj" />`).join('')}</ItemGroup></Project>\n`;
const ns = (n, body, usings = '') => `${usings}namespace ${n}\n{\n${body}\n}\n`;
const order = '    public class Order\n    {\n        public int Total() { return 1; }\n    }';
const money = '    public class Money\n    {\n        public int Cents() { return 100; }\n    }';
// Every file's variants; null is no file. Variant 0 is the first map's tree.
const SLOTS = {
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
];

test('a re-map that links again only what a change reaches stores what a cold map stores, for C#, Java and Go (#145 M4)', async () => {
  // Linkers that read every file, as a cold map before #145 M4 did.
  const everyFile = (await loadAdapters(config)).loaded.map(({ linkInput, ...a }) => a);
  let selective = 0;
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
      if (got.link?.generic && got.link.generic.relinked < got.link.generic.modules) selective++;
      const cold = K.makeProject({ files: { ...files } });
      await map(cold, { adapters: everyFile });
      const a = dump(p.ctx);
      const b = dump(cold.ctx);
      for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `seed ${seed}, ${label}: ${k} match a cold map`);
    };
    const order = SCENARIOS.map((s) => [r(), s]).sort((x, y) => x[0] - y[0]).map(([, s]) => s);
    for (const s of order) {
      // Some other file drawn at random first, then the scenario's own.
      const noise = r() < 0.5 ? [[pick(Object.keys(SLOTS)), null]].map(([path]) => [path, Math.floor(r() * SLOTS[path].length)]) : [];
      await step(`${s.name}: set`, [...noise, ...Object.entries(s.set)]);
      const change = Object.entries(s.change);
      // A variant other than the file's current one, when there is one.
      const other = (path, vs) => vs.filter((i) => SLOTS[path][i] !== (files[path] ?? null));
      await step(`${s.name}: change`, (s.pick ? [pick(change)] : change).map(([path, vs]) => [path, pick(other(path, vs).length ? other(path, vs) : vs)]));
    }
  }
  assert.ok(selective >= SCENARIOS.length, `most re-maps link only part of the files again (${selective})`);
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
