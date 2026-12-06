// C# dependencies at type level. Extraction records which PascalCase names (and dotted
// chains) a file mentions plus which of them are only the declared type of an unused
// field or property; linking resolves those names through the namespaces visible to the
// file (own and ancestors, `using`, `global using` anywhere, aliases, `using static`).
// A `using` alone never links anything, so nothing fans out to a whole namespace.
// What a file states about its members (declarations, receiver types, reads) is read by the
// language-neutral engine in members.mjs from the C# table in member-syntax.mjs; this file
// keeps what is C# only: namespaces, `using` and the module-level CALLS edges.

import { declaredEdge, memberReach, memberRefs, memberTypes } from './members.mjs';
import { MEMBER_SYNTAX } from './member-syntax.mjs';
import { LANGUAGE_IDS, language } from '../../../runtime/graph/languages.mjs';

const SYNTAX = MEMBER_SYNTAX[LANGUAGE_IDS.CSHARP];

/** Friend assemblies an `[assembly: InternalsVisibleTo("Name, PublicKey=…")]` attribute names. */
export const friendAssemblies = (lx) => [...new Set([...lx.plain.matchAll(/\[\s*assembly\s*:\s*(?:[\w.]+\.)?InternalsVisibleTo(?:Attribute)?\s*\(\s*@?"([^",]+)/g)].map((m) => m[1].trim()))].sort();

/** Names a C# file mentions, minus the types it declares, and the member facts of members.mjs. */
export function csharpRefs(lx, an) {
  return memberRefs(lx, memberTypes(an.types), SYNTAX);
}

/**
 * The simple names a C# file writes in attribute lists (`[Tags]`, `[Tags("x"), Other]`, `[assembly: Tags]`):
 * only there may `Tags` name a class `TagsAttribute`. `pm` maps each `(` to its `)` (structure.mjs).
 */
export function attributeNames(lx, pm) {
  const code = lx.code;
  const out = new Set();
  const name = /\s*(?:global::)?([A-Za-z_][\w.]*)\s*(?:<[\w\s.,<>?]*>\s*)?/y;
  for (const m of code.matchAll(/\[\s*(?:[a-z]+\s*:(?!:))?/g)) {
    let before = m.index - 1;
    while (before >= 0 && /\s/.test(code[before])) before--;
    if (before >= 0 && /[\w)]/.test(code[before])) continue; // an indexer, not an attribute list
    const names = [];
    let at = m.index + m[0].length;
    for (;;) {
      name.lastIndex = at;
      const n = name.exec(code);
      if (!n) break;
      names.push(n[1]);
      at = name.lastIndex;
      if (code[at] === '(' && pm[at] >= 0) {
        at = pm[at] + 1;
        while (/\s/.test(code[at] ?? '')) at++;
      }
      if (code[at] !== ',') break;
      at++;
    }
    if (code[at] === ']') for (const n of names) if (!n.includes('.')) out.add(n);
  }
  return [...out].sort();
}

/**
 * The namespaces C# file attributes `a` (namespaces, imports) make visible: its own namespaces with their
 * ancestors (`ownNs`), what it imports by `using` after the `globals` (`usings`: spec to line), its aliases
 * and its `using static`s.
 */
export function csharpScope(a, globals = []) {
  const ownNs = new Set();
  for (const ns of a.namespaces ?? []) {
    const parts = ns.split('.');
    for (let k = 1; k <= parts.length; k++) ownNs.add(parts.slice(0, k).join('.'));
  }
  const usings = new Map();
  for (const g of globals) usings.set(g, 1);
  const alias = new Map();
  const statics = [];
  for (const imp of a.imports ?? []) {
    if (imp.kind === 'alias') alias.set(imp.alias, imp);
    else if (imp.kind === 'static') statics.push(imp);
    else usings.set(imp.spec, imp.line);
  }
  return { ownNs, usings, alias, statics };
}

/** The declarations of simple `name` in `byName` (name to [{ ns }]) a `scope` sees: in its own namespaces, else in those it imports. */
export function visibleTypes(name, scope, byName, ok = () => true) {
  const all = byName.get(name) ?? [];
  const mine = all.filter((e) => scope.ownNs.has(e.ns) && ok(e));
  return mine.length ? mine : all.filter((e) => scope.usings.has(e.ns) && ok(e));
}

/**
 * What dotted `ref` names in `full` (full name to declarations) from `scope`: its longest leading part that is a
 * full name as written or under a namespace the scope sees, as `{ spec, hits }`; null when none is.
 */
export function qualifiedType(ref, scope, full, ok = () => true) {
  const segs = ref.split('.');
  for (let k = segs.length; k >= 2; k--) {
    const name = segs.slice(0, k).join('.');
    for (const prefix of ['', ...[...scope.ownNs, ...scope.usings.keys()].map((n) => `${n}.`)]) {
      const hits = full.get(`${prefix}${name}`)?.filter((p) => ok(p, name));
      if (hits?.length) return { spec: `${prefix}${name}`, hits };
    }
  }
  return null;
}

/**
 * Link-side resolver for every C# module. `mods` maps path to its module fact; the result
 * answers, per file, which other files it uses at type level. `semantic` (path to what a SCIP index
 * decided, see adapters/semantic/scip) replaces the name matching for the files it covers: whether an
 * injected member is used comes from the index, and the name-matched module calls are dropped.
 * `allowed(from, to, name)` says whether the build lets `from` see `name` declared in `to` (build-graph.mjs).
 * `wiring` (di-ops.mjs propertyWiring) says which classes a container registration injects properties into.
 * The result takes a file and its full module attributes (`mods` may hold only what other files read of it).
 */
export function csharpLinker(mods, sortedMods, semantic = null, allowed = () => true, rec = () => {}, wiring = new Map()) {
  const byName = new Map();
  const full = new Map();
  const known = new Set();
  const namespaces = new Set();
  const globals = new Map(); // global using spec → its first declaration
  const add = (m, k, v) => {
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(v);
  };
  for (const path of sortedMods) {
    const a = mods.get(path).attrs;
    if (language(a.language)?.genericSyntax?.memberLinker !== 'namespace') continue;
    for (const ns of a.namespaces ?? []) {
      if (!namespaces.has(ns)) {
        namespaces.add(ns);
        const parts = ns.split('.');
        for (let k = 1; k <= parts.length; k++) known.add(parts.slice(0, k).join('.'));
      }
      for (const t of a.types ?? []) {
        add(byName, t, { ns, path });
        add(full, `${ns}.${t}`, path);
      }
    }
    for (const imp of a.imports ?? []) if (imp.global && imp.kind === 'using' && !globals.has(imp.spec)) globals.set(imp.spec, imp);
  }

  let reachAll;
  const reach = (path, member, ...rest) => {
    if (!reachAll) {
      const csFiles = [];
      for (const p of sortedMods) {
        const attrs = mods.get(p).attrs;
        if (language(attrs.language)?.genericSyntax?.memberLinker === 'namespace') csFiles.push({ path: p, attrs });
      }
      reachAll = memberReach(csFiles, new Set(byName.keys()), () => true);
    }
    rec('reach');
    rec(`reach:${member}`);
    return reachAll(path, member, ...rest);
  };
  // A type looked up by namespace and name is noted by its name alone: its namespaces are part of that key.
  for (const [m, key] of [[byName, (k) => `types:${k}`], [full, (k) => `types:${k.slice(k.lastIndexOf('.') + 1)}`], [known, (k) => `cs.ns:${k}`]]) {
    const get = m.get?.bind(m);
    const has = m.has.bind(m);
    if (get) m.get = (k) => (rec(key(k)), get(k));
    m.has = (k) => (rec(key(k)), has(k));
  }

  /**
   * The registrations (`path:line`) that inject every wired member of `wired` (member → declaring
   * type), or null when one of them is not injected. A registration names the class by simple
   * name: it counts when that name is declared in one file only, or in the registering file.
   */
  const injectedBy = (path, wired) => {
    const at = new Set();
    for (const [member, owner] of Object.entries(wired)) {
      rec(`di.wired:${owner}`);
      const declared = new Set((byName.get(owner) ?? []).map((e) => e.path));
      const regs = (wiring.get(owner) ?? []).filter((r) => (r.properties === 'autowired' || r.properties.includes(member)) && (declared.size === 1 || r.path === path));
      if (!regs.length) return null;
      for (const r of regs) at.add(r.at);
    }
    return at;
  };

  return (path, a = mods.get(path).attrs) => {
    rec('cs.globals');
    const scope = csharpScope(a, globals.keys());
    const { usings, alias, statics } = scope;
    const externals = (a.imports ?? []).filter((imp) => imp.kind !== 'alias' && imp.kind !== 'static' && !known.has(imp.spec));
    // A global using in another file reaches this one: a test that relies on `global using Moq;` still uses Moq (#125).
    for (const [spec, imp] of globals) if (!known.has(spec)) externals.push({ ...imp, line: 1 }); // the edge is deduplicated: a file's own `using` of it wins
    const declOnly = a.decl_only ?? {};
    const hits = new Map();
    const declPublic = a.decl_public ?? {};
    const declWired = a.decl_wired ?? {};
    const attrNames = new Set(a.attr_refs ?? []);
    const sem = semantic?.get(path) ?? null;
    const hit = (to, spec, line, decl, member, pub = [], by = null) => {
      if (to === path) return;
      let h = hits.get(to);
      if (!h) hits.set(to, (h = { spec, line, decl: true, members: new Set(), pub: new Set(), names: new Set(), by: new Set() }));
      h.names.add(spec.slice(spec.lastIndexOf('.') + 1));
      if (decl) {
        h.members.add(member);
        for (const m of pub) h.pub.add(m);
        for (const r of by ?? []) h.by.add(r);
      } else h.decl = false;
    };
    const ok = (to, spec) => allowed(path, to, spec.slice(spec.lastIndexOf('.') + 1));
    // Only a declaration the namespaces make visible is asked about, so a refusal counts an edge name matching would have drawn.
    const lookup = (name) => visibleTypes(name, scope, byName, (e) => ok(e.path, name));
    for (const ref of a.refs ?? []) {
      if (ref.includes('.')) {
        const q = qualifiedType(ref, scope, full, ok);
        if (q) for (const p of q.hits) hit(p, q.spec, 1, false);
        continue;
      }
      const al = alias.get(ref);
      if (al) {
        for (const p of full.get(al.spec) ?? []) if (ok(p, al.spec)) hit(p, al.spec, al.line, false);
        continue;
      }
      let name = ref;
      let es = lookup(name);
      // `[Tags]` may name `TagsAttribute`; `Tags` anywhere else is a property, a variable or a type `Tags`.
      if (!es.length && attrNames.has(ref)) es = lookup((name = `${ref}Attribute`));
      // A public settable property is an injected member only where a registration injects it.
      const by = es.length && ref in declWired ? injectedBy(path, declWired[ref]) : null;
      const decl = ref in declOnly && (!(ref in declWired) || by !== null);
      for (const e of es) hit(e.path, `${e.ns}.${name}`, usings.get(e.ns) ?? 1, decl, declOnly[ref], declPublic[ref], by);
    }
    for (const s of statics) for (const p of full.get(s.spec) ?? []) if (ok(p, s.spec)) hit(p, s.spec, s.line, false);
    // A member another file reaches is an ordinary use, however the declaring file treats it. A file a
    // SCIP index covers has the index's verdict instead (see withSemantic), never name matching.
    const owners = a.public_owners ?? {};
    const edges = [...hits].map(([to, h]) => {
      const d = declaredEdge(path, h, owners, reach, SYNTAX);
      return { to, line: h.line, attrs: { spec: h.spec, via: 'type', ...(a.is_test && { names: [...h.names].sort() }), ...d.attrs, ...(d.declared && h.by.size && { injected_by: [...h.by].sort().join(', ') }) } };
    });
    // Calls: members reached through a receiver whose type is declared in another repository file.
    const callTo = new Map();
    for (const [t, [n, weak, line]] of Object.entries(a.member_calls ?? {})) {
      const es = lookup(t);
      for (const e of es) {
        if (e.path === path) continue;
        const c = callTo.get(e.path) ?? { count: 0, weak: false, line };
        c.count += n;
        c.weak ||= weak === 1 || es.length > 1;
        c.line = Math.min(c.line, line);
        callTo.set(e.path, c);
      }
    }
    const calls = sem ? [] : [...callTo].map(([to, c]) => ({ to, ...c })).sort((x, y) => (x.to < y.to ? -1 : 1));
    return { edges, externals, calls };
  };
}
