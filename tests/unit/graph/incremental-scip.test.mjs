// A re-map of an unchanged SCIP index works out again only the documents a change reaches (#145):
// random working-tree edits, reverts, deletions and additions to a C# solution indexed by a
// scip-dotnet style index (no access roles, so writes come from the text), with the index written
// again now and then, are compared row by row with a cold map of the same checkout. The tree has an
// interface whose member implementations are read through it, injected members stored from
// constructor parameters, a partial class (one variant defines its member in both parts), container
// registrations the index resolves, a template naming a member, and an index document of no mapped file.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import * as S from '../../helpers/scip.mjs';
import { rng } from '../../helpers/incremental-link.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => K.cleanup());

const config = K.cfg({ mode: 'plan' });
const map = (p) => mapRepository(p.ctx, { config, configDigest: 'd', history: false });
const D = S.ROLE.Definition;
const sym = (type, member = '') => S.sym('Shop', type, member);
const REPO_TYPES = new Set(['IRepo', 'IMid', 'IBase', 'Mailer', 'RepoA', 'RepoB', 'Svc1', 'Svc2', 'Svc3', 'Order', 'Wiring', 'Gen']);

/**
 * A C# file and the document scip-dotnet would write for it, from one spec: `types` of
 * `{ name, iface, partial, bases, fields: [{ name, type, ctor, pub }], methods: [{ name, sig, body }] }`,
 * a body step being `{ read: field, call }` (a field read, then a call on it), `{ make: type, call }` or
 * `{ via: field, member }` (a member read through the field's interface type). `roles` adds access roles.
 */
function render(path, spec) {
  const lines = ['namespace Shop', '{'];
  const occ = [];
  const symbols = [];
  const add = (text) => lines.push(text) - 1;
  const at = (line, token, from = 0) => {
    const c = lines[line].indexOf(token, from);
    return [line, c, c + token.length];
  };
  const ref = (line, type, from = 0) => {
    if (REPO_TYPES.has(type)) occ.push({ range: at(line, type, from), symbol: sym(type) });
  };
  const access = (write) => (spec.roles ? (write ? S.ROLE.WriteAccess : S.ROLE.ReadAccess) : 0);
  for (const t of spec.types ?? []) {
    const head = `    public ${t.partial ? 'partial ' : ''}${t.iface ? 'interface' : 'class'} ${t.name}${t.bases?.length ? ` : ${t.bases.join(', ')}` : ''}`;
    const tl = add(head);
    const typeDef = { range: at(tl, t.name), symbol: sym(t.name), roles: D, enclosing: null };
    occ.push(typeDef);
    for (const b of t.bases ?? []) ref(tl, b, head.indexOf(':'));
    symbols.push({ symbol: sym(t.name), kind: t.iface ? S.KIND.Interface : S.KIND.Class, relationships: (t.bases ?? []).map((b) => ({ symbol: sym(b), implementation: true })) });
    add('    {');
    const fieldType = new Map();
    for (const f of t.fields ?? []) {
      fieldType.set(f.name, f.type);
      const line = add(t.iface ? `        ${f.type} ${f.name} { get; }` : `        ${f.pub ? 'public' : 'private'} ${f.type} ${f.name}${f.pub ? ' { get; set; }' : ';'}`);
      // `typeRel`: the index states the member's type as a relationship, not as an occurrence.
      if (f.typeRel) symbols.push({ symbol: sym(t.name, `${f.name}.`), kind: S.KIND.Property, relationships: [{ symbol: sym(f.type), typeDefinition: true }] });
      else ref(line, f.type);
      occ.push({ range: at(line, ` ${f.name}`).map((x, k) => (k ? x + 1 : x)), symbol: sym(t.name, `${f.name}.`), roles: D, enclosing: [line, 8, line, lines[line].length] });
    }
    for (const f of (t.fields ?? []).filter((x) => x.ctor)) {
      const ctor = sym(t.name, '`.ctor`().');
      const param = `${ctor}(${f.name.replace(/^_/, '')})`;
      const p = f.name.replace(/^_/, '');
      const line = add(`        public ${t.name}(${f.type} ${p}) { ${f.name} = ${p}; }`);
      occ.push({ range: at(line, t.name), symbol: ctor, roles: D, enclosing: [line, 8, line, lines[line].length] });
      ref(line, f.type);
      occ.push({ range: at(line, ` ${p})`).map((x, k) => (k === 1 ? x + 1 : k === 2 ? x - 1 : x)), symbol: param, roles: D });
      occ.push({ range: at(line, `${f.name} =`).map((x, k) => (k === 2 ? x - 2 : x)), symbol: sym(t.name, `${f.name}.`), roles: access(true) });
      occ.push({ range: at(line, ` ${p};`).map((x, k) => (k === 1 ? x + 1 : k === 2 ? x - 1 : x)), symbol: param, roles: access(false) });
      symbols.push({ symbol: param, kind: 37 });
      break;
    }
    for (const m of t.methods ?? []) {
      const parts = (m.body ?? []).map((s) => (s.read ? `${s.read}.${s.call}()` : s.make ? `new ${s.make}().${s.call}()` : `${s.via}.${s.member}`));
      const line = add(m.sig ? `        int ${m.name}();` : `        public int ${m.name}() { return ${parts.length ? parts.join(' + ') : '0'}; }`);
      occ.push({ range: at(line, m.name), symbol: sym(t.name, `${m.name}().`), roles: D, enclosing: [line, 8, line, lines[line].length] });
      let from = lines[line].indexOf('{');
      for (const s of m.body ?? []) {
        if (s.read) {
          occ.push({ range: at(line, s.read, from), symbol: sym(t.name, `${s.read}.`), roles: access(false) });
          occ.push({ range: at(line, s.call, from), symbol: sym(fieldType.get(s.read), `${s.call}().`) });
        } else if (s.make) {
          ref(line, s.make, from);
          occ.push({ range: at(line, s.call, lines[line].indexOf(s.make, from)), symbol: sym(s.make, `${s.call}().`) });
        } else {
          occ.push({ range: at(line, s.via, from), symbol: sym(t.name, `${s.via}.`), roles: access(false) });
          occ.push({ range: at(line, s.member, lines[line].indexOf(s.via, from)), symbol: sym(fieldType.get(s.via), `${s.member}.`) });
        }
        from = lines[line].indexOf(s.read ?? s.make ?? s.via, from) + 1;
      }
    }
    for (const [svc, impl] of t.wiring ?? []) {
      const line = add(`        public void Load(IServiceCollection services) { services.AddScoped<${svc}, ${impl}>(); }`);
      ref(line, svc, lines[line].indexOf('<'));
      ref(line, impl, lines[line].indexOf(','));
    }
    // `lists`: relationships this document states for types other documents define.
    for (const [type, base] of t.lists ?? []) symbols.push({ symbol: sym(type), kind: S.KIND.Class, relationships: [{ symbol: sym(base), implementation: true }] });
    typeDef.enclosing = [tl, 4, add('    }'), 5];
  }
  add('}');
  return { text: `${lines.join('\n')}\n`, doc: S.document({ path, occurrences: occ, symbols }) };
}

const svc = (name, fields, body) => ({ types: [{ name, fields, methods: [{ name: 'Run', body }] }] });
// Every file's variants; null is no file. Variant 0 is the first commit's tree.
const SLOTS = {
  'Shop/IRepo.cs': [{ types: [{ name: 'IRepo', iface: true, fields: [{ name: 'Name', type: 'Mailer' }], methods: [{ name: 'Get', sig: true }] }] },
    { types: [{ name: 'IRepo', iface: true, methods: [{ name: 'Get', sig: true }] }] },
    // Its implementations' Name is read through IBase, two interfaces up.
    { types: [{ name: 'IRepo', iface: true, bases: ['IMid'], methods: [{ name: 'Get', sig: true }] }] }, null],
  'Shop/IMid.cs': [{ types: [{ name: 'IMid', iface: true, bases: ['IBase'] }] }, { types: [{ name: 'IMid', iface: true }] }, null],
  'Shop/IBase.cs': [{ types: [{ name: 'IBase', iface: true, fields: [{ name: 'Name', type: 'Mailer' }] }] }, null],
  'Shop/Mailer.cs': [{ types: [{ name: 'Mailer', methods: [{ name: 'Send' }] }] }, { types: [{ name: 'Mailer', methods: [{ name: 'Send' }, { name: 'Flush' }] }] }, null],
  'Shop/RepoA.cs': [{ types: [{ name: 'RepoA', bases: ['IRepo'], fields: [{ name: 'Name', type: 'Mailer', pub: true }], methods: [{ name: 'Get' }] }] },
    { types: [{ name: 'RepoA', fields: [{ name: 'Name', type: 'Mailer', pub: true }], methods: [{ name: 'Get' }] }] }, null],
  'Shop/RepoB.cs': [{ types: [{ name: 'RepoB', bases: ['IRepo'], fields: [{ name: 'Name', type: 'Mailer', pub: true }], methods: [{ name: 'Get', body: [{ make: 'Mailer', call: 'Send' }] }] }] },
    { roles: true, types: [{ name: 'RepoB', bases: ['IRepo'], fields: [{ name: 'Name', type: 'Mailer', pub: true, typeRel: true }], methods: [{ name: 'Get' }] }] }, null],
  'Shop/Svc1.cs': [svc('Svc1', [{ name: '_repo', type: 'RepoA', ctor: true }], [{ read: '_repo', call: 'Get' }]),
    svc('Svc1', [{ name: '_repo', type: 'RepoA', ctor: true }], []),
    svc('Svc1', [{ name: '_repo', type: 'IRepo', ctor: true }], [{ via: '_repo', member: 'Name' }]), null],
  'Shop/Svc2.cs': [svc('Svc2', [{ name: 'Notifier', type: 'Mailer', pub: true }, { name: '_repo', type: 'RepoB', ctor: true }], [{ make: 'RepoA', call: 'Get' }]),
    svc('Svc2', [{ name: '_repo', type: 'RepoB', ctor: true }], [{ read: '_repo', call: 'Get' }, { make: 'Gen', call: 'Make' }]), null],
  'Shop/Svc3.cs': [svc('Svc3', [{ name: '_repo', type: 'IRepo', ctor: true }], [{ read: '_repo', call: 'Get' }]),
    svc('Svc3', [{ name: '_mail', type: 'Mailer', ctor: true }], [{ make: 'Svc1', call: 'Run' }]),
    svc('Svc3', [{ name: '_base', type: 'IBase', ctor: true }], [{ via: '_base', member: 'Name' }]), null],
  'Shop/Order.cs': [{ types: [{ name: 'Order', partial: true, fields: [{ name: 'Total', type: 'Mailer', pub: true }] }] }, null],
  'Shop/Order.Part.cs': [{ types: [{ name: 'Order', partial: true, methods: [{ name: 'Sum', body: [{ make: 'Mailer', call: 'Send' }] }] }] },
    { types: [{ name: 'Order', partial: true, fields: [{ name: 'Total', type: 'Mailer', pub: true }], methods: [{ name: 'Sum' }] }] }, null],
  'Shop/Wiring.cs': [{ types: [{ name: 'Wiring', wiring: [['IRepo', 'RepoA']] }] }, { types: [{ name: 'Wiring', wiring: [['IRepo', 'RepoB'], ['Svc1', 'Svc1']] }] },
    { types: [{ name: 'Wiring', lists: [['Svc1', 'IRepo']] }] }, null],
};
const TEMPLATE = ['<p>@Model.Notifier</p>\n', '<p>hello</p>\n'];
// A document of no mapped file (generated at build time): its type is referenced, never mapped.
const GENERATED = render('obj/Gen.cs', { types: [{ name: 'Gen', methods: [{ name: 'Make' }] }] }).doc;

function tree(variants) {
  const files = { '.gitignore': 'index.scip\n', 'Views/Home.cshtml': TEMPLATE[variants.template ?? 0] };
  for (const [path, vs] of Object.entries(SLOTS)) {
    const v = vs[variants[path] ?? 0];
    if (v) files[path] = render(path, v).text;
  }
  for (const [path, text] of Object.entries(variants.extra ?? {})) files[path] = text;
  return files;
}
function indexOf(variants) {
  const documents = Object.entries(SLOTS).flatMap(([path, vs]) => {
    const spec = vs[variants[path] ?? 0];
    if (!spec) return [];
    const doc = render(path, spec).doc;
    return path === 'Shop/Svc2.cs' ? [doc, doc] : [doc];
  });
  return { documents: [...documents, GENERATED], tool: { name: 'scip-test', version: `0.0.${variants.indexRevision ?? 1}` } };
}

function dump(ctx) {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, expires_at, digest FROM facts ORDER BY id'),
    derived: all("SELECT kind, key, body FROM derived WHERE kind != '_done' ORDER BY kind, key, body"),
  };
}

test('fresh SCIP documents retain references to declarations that survive edits (#432)', async () => {
  const files = {
    'A.cs': 'namespace Shop;\npublic interface IFoo { void Run(); int Count { get; } }\n',
    'B.cs': 'namespace Shop;\npublic class B { public int Read(IFoo foo) { foo.Run(); return foo.Count; } }\n',
  };
  const run = sym('IFoo', 'Run().');
  const count = sym('IFoo', 'Count.');
  const occurrences = (path, tokens, roles = 0) => {
    const line = files[path].split('\n')[1];
    return tokens.map(([name, symbol]) => {
      const start = line.indexOf(name);
      return { range: [1, start, start + name.length], symbol, roles };
    });
  };
  const tokens = [['IFoo', sym('IFoo')], ['Run', run], ['Count', count]];
  const index = { documents: [
    S.document({ path: 'A.cs', occurrences: occurrences('A.cs', tokens, D) }),
    S.document({ path: 'B.cs', occurrences: occurrences('B.cs', tokens) }),
  ] };
  const edges = (p) => p.ctx.store.all(
    "SELECT type, attrs FROM edges WHERE src = ? AND dst = ? AND type IN ('REFERENCES', 'CALLS') ORDER BY type",
    'module:B.cs', 'module:A.cs',
  ).map(({ type, attrs }) => [type, JSON.parse(attrs).count]);
  const p = K.makeProject({ files });
  S.writeIndex(join(p.dir, 'index.scip'), index);
  await map(p);
  assert.deepEqual(edges(p), [['CALLS', 1], ['REFERENCES', 2]]);

  for (const [source, retained, expected] of [
    [`// comment only\n${files['A.cs']}`, 3, [['CALLS', 1], ['REFERENCES', 2]]],
    [files['A.cs'].replace('void Run(); int Count { get; }', '/* void Run(); int Count { get; } */'), 1, [['REFERENCES', 1]]],
    [`// ${files['A.cs'].trim().replaceAll('\n', '\n// ')}\nnamespace Other;\npublic interface IFoo { void Run(); int Count { get; } }\n`, 0, []],
  ]) {
    writeFileSync(join(p.dir, 'A.cs'), source);
    const result = await map(p);
    assert.equal(result.scip.analysed_again, 1);
    assert.ok(result.notices.some((note) => note.includes(`Kept ${retained} inbound references and calls`)));
    assert.deepEqual(edges(p), expected);
    const quality = (path) => JSON.parse(p.ctx.store.get('SELECT attrs FROM nodes WHERE id = ?', `module:${path}`).attrs).parse_quality;
    assert.equal(quality('A.cs'), 'lexical');
    assert.equal(quality('B.cs'), 'semantic');

    const cold = K.makeProject({ files });
    writeFileSync(join(cold.dir, 'A.cs'), source);
    S.writeIndex(join(cold.dir, 'index.scip'), index);
    await map(cold);
    assert.deepEqual(dump(p.ctx), dump(cold.ctx));
  }
  K.git(p.dir, 'checkout', '--', 'A.cs');
  const result = await map(p);
  assert.ok(!result.notices?.some((note) => note.includes('inbound references and calls')));
  assert.deepEqual(edges(p), [['CALLS', 1], ['REFERENCES', 2]]);
});

/** Writes `files` as the working tree of `dir`, removing the files of `before` it no longer has. */
function writeTree(dir, files, before = {}) {
  for (const path of Object.keys(before)) if (!(path in files)) rmSync(join(dir, path), { force: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
const writeIndex = (dir, variants) => {
  const path = join(dir, 'index.scip');
  S.writeIndex(`${path}.next`, indexOf(variants));
  const later = new Date('2040-01-01T00:00:00Z');
  utimesSync(`${path}.next`, later, later);
  renameSync(`${path}.next`, path);
};

// Seeds, the variants they start from, and steps they take before the random ones.
const SEEDS = [
  [5, {}, [['replace-index'], ['template'], ['template'], ['edit', 'Shop/Svc2.cs', 1], ['revert', 'Shop/Svc2.cs']]],
  // The partial class defines its member in both parts.
  [23, { 'Shop/Order.Part.cs': 1 }, [['edit', 'Shop/Order.Part.cs', 0], ['revert', 'Shop/Order.Part.cs']]],
  // Implementations' Name read through IRepo; a write by `=` whose line moves when the file changes;
  // a file edited twice while set aside; a relationship stated by another file; a file changed and committed without indexing again.
  [41, { 'Shop/Svc1.cs': 2, 'Shop/RepoB.cs': 1, 'Shop/Wiring.cs': 2 }, [['edit', 'Shop/Svc2.cs', 1], ['revert', 'Shop/Svc2.cs'], ['edit', 'Shop/Svc1.cs', 0],
    ['revert', 'Shop/Svc1.cs'], ['edit', 'Shop/Mailer.cs', 1], ['edit', 'Shop/Mailer.cs', 2], ['revert', 'Shop/Mailer.cs'], ['edit', 'Shop/Wiring.cs', 0], ['revert', 'Shop/Wiring.cs'],
    ['commit-edit', 'Shop/Svc2.cs', 1]]],
  // Name read through IBase, two interfaces up.
  [57, { 'Shop/IRepo.cs': 2, 'Shop/Svc3.cs': 2 }, [['edit', 'Shop/IMid.cs', 1], ['revert', 'Shop/IMid.cs'], ['edit', 'Shop/IBase.cs', 1], ['revert', 'Shop/IBase.cs'], ['commit-edit', 'Shop/IMid.cs', 1]]],
];

test('a re-map with an unchanged SCIP index stores what a cold map of the same checkout stores (#145)', async () => {
  let incremental = 0;
  let fallbacks = 0;
  let full = 0;
  for (const [seed, start, script] of SEEDS) {
    const r = rng(seed);
    const pick = (xs) => xs[Math.floor(r() * xs.length)];
    let indexed = { ...start }; // variants the index describes
    let head = { ...start }; // variants committed
    let work = { ...start }; // variants in the working tree
    const p = K.makeProject({ files: tree(head) });
    writeIndex(p.dir, indexed);
    await map(p);
    const steps = [...script, ...Array.from({ length: 18 }, () => null)];
    for (let step = 0; step < steps.length; step++) {
      const before = tree(work);
      let [op, path, variant] = steps[step] ?? [pick(['edit', 'edit', 'edit', 'revert', 'revert', 'delete', 'add', 'regenerate', 'commit-edit', 'template']), pick(Object.keys(SLOTS))];
      const other = () => pick(SLOTS[path].map((v, i) => i).filter((i) => SLOTS[path][i] && i !== (work[path] ?? 0)));
      if (op === 'edit' || op === 'commit-edit') work = { ...work, [path]: variant ?? other() };
      else if (op === 'revert') {
        const changed = Object.keys(SLOTS).filter((q) => (work[q] ?? 0) !== (head[q] ?? 0));
        if (!steps[step]) path = pick(changed.length ? changed : [path]);
        work = { ...work, [path]: head[path] ?? 0 };
      } else if (op === 'delete') work = { ...work, [path]: SLOTS[path].indexOf(null) };
      else if (op === 'add') {
        const extra = { ...(work.extra ?? {}) };
        const name = `Shop/Extra${Math.floor(r() * 2)}.cs`;
        if (extra[name]) delete extra[name];
        else extra[name] = render(name, svc(name.slice(5, -3), [{ name: '_repo', type: 'RepoA', ctor: true }], [{ read: '_repo', call: 'Get' }])).text;
        work = { ...work, extra };
      } else if (op === 'template') work = { ...work, template: 1 - (work.template ?? 0) };
      writeTree(p.dir, tree(work), before);
      if (op === 'replace-index') {
        const index = join(p.dir, 'index.scip');
        const previous = statSync(index);
        indexed = { ...indexed, indexRevision: 2 };
        writeIndex(p.dir, indexed);
        const current = statSync(index);
        assert.deepEqual([current.size, current.mtimeMs], [previous.size, previous.mtimeMs]);
      }
      if (op === 'regenerate' || op === 'commit-edit') {
        // Committed: a commit-edit leaves the index as it was, still newer than every commit, so trusted.
        K.git(p.dir, 'add', '-A');
        K.git(p.dir, 'commit', '-q', '-m', `step ${step}`, '--allow-empty');
        head = { ...work };
        if (op === 'regenerate') {
          indexed = { ...work };
          writeIndex(p.dir, indexed);
        }
      }
      const label = `seed ${seed}, step ${step} (${op} ${path})`;
      const got = await map(p);
      if (op === 'replace-index') assert.equal(got.scip?.indexer, 'scip-test@0.0.2');
      if (seed === 5 && script[step]) {
        if (op === 'template') assert.equal(got.scip?.analysed_again, 1, label);
        if (op === 'edit' || op === 'revert') assert.ok(got.scip?.documents_read < got.scip?.documents, label);
      }
      if (got.scip?.full_analysis) fallbacks++;
      else if (got.scip?.analysed_again === undefined) full++;
      else incremental++;
      // The same checkout, cold: HEAD as committed, the working tree on top, the same index.
      const cold = K.makeProject({ files: tree(head) });
      writeTree(cold.dir, tree(work), tree(head));
      writeIndex(cold.dir, indexed);
      await map(cold);
      const a = dump(p.ctx);
      const b = dump(cold.ctx);
      for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `${label}: ${k} match a cold map`);
    }
  }
  assert.ok(incremental >= 50, `most re-maps analyse only what changed (${incremental})`);
  assert.ok(full >= 4, `an index written again is analysed in full (${full})`);
  assert.ok(fallbacks >= 1, `a document defining a member another one defines falls back on a full analysis (${fallbacks})`);
});

test('a reference to a constructor of an edited file survives a comment-only edit (#432)', async () => {
  const files = {
    'A.cs': 'namespace Shop;\npublic class Foo { public Foo() {} }\n',
    'B.cs': 'namespace Shop;\npublic class B { public object Make() { return new Foo(); } }\n',
  };
  const ctor = sym('Foo', '`.ctor`().');
  const at = (path, name, symbol, roles = 0) => {
    const line = files[path].split('\n')[1];
    const start = path === 'A.cs' ? line.lastIndexOf(name) : line.indexOf(name);
    return { range: [1, start, start + name.length], symbol, roles };
  };
  const index = { documents: [
    S.document({ path: 'A.cs', occurrences: [at('A.cs', 'Foo', ctor, D)] }),
    S.document({ path: 'B.cs', occurrences: [at('B.cs', 'Foo', ctor)] }),
  ] };
  const linked = (p) => p.ctx.store.all("SELECT type FROM edges WHERE src = 'module:B.cs' AND dst = 'module:A.cs'").length;
  const p = K.makeProject({ files });
  S.writeIndex(join(p.dir, 'index.scip'), index);
  await map(p);
  assert.ok(linked(p) > 0);
  writeFileSync(join(p.dir, 'A.cs'), `// comment only\n${files['A.cs']}`);
  const result = await map(p);
  assert.ok(result.notices.some((note) => note.includes('Kept 1 inbound references and calls')), JSON.stringify(result.notices));
  assert.ok(linked(p) > 0, 'the constructor reference is kept');
});
