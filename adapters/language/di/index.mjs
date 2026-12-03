// Dependency-injection adapter: container registrations as graph facts. `extract` reads
// one file's registrations (adapters/language/di-ops.mjs, one table-driven rule) into a
// link-only module attribute; `link` resolves the service and implementation names to the
// class/interface nodes the language adapters emitted and states what the container
// decides: the service type RESOLVES_TO its implementation, and the registering module
// DEPENDS_ON the module holding that implementation (runtime wiring, so a registered
// implementation nothing imports is not dead code). In a C# file a name resolves first through the
// namespaces the file sees (its own, its `using`s and aliases, a qualifier such as `Admin.Foo`), as the
// C# linker resolves type names (generic/csharp.mjs). Otherwise by simple name: a type declared in the
// registering file wins, else the name must match exactly one type in the repository. No match, or
// several, means unresolved and no edge for that side.
// Where a SCIP index covers the registering file, the type the index names on the registration's
// line wins over the name (so `Ns.B.Foo` is not confused with `Ns.A.Foo`); the name path is the fallback.

import { assertFact, edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { codeLanguageIds, globsFor, language, languageForPath } from '../../../runtime/graph/languages.mjs';
import { MAX_TEXT } from '../contract-scan.mjs';
import { diCandidates, qualifiedTypeName, simpleTypeName } from '../di-ops.mjs';
import { csharpScope, qualifiedType, visibleTypes } from '../generic/csharp.mjs';

const ID = 'di';
const VERSION = '0.1.3';
const EXTRACTOR = `${ID}@${VERSION}`;
const MAX_FACTS = 5000;

const P = (path, line, confidence) => prov({ source_type: 'inference', source_ref: `${path}:${line || 1}`, extractor: EXTRACTOR, confidence });

function capFacts(facts) {
  if (facts.length <= MAX_FACTS) return facts;
  const out = facts.slice(0, MAX_FACTS);
  const i = out.findIndex((f) => f.kind === 'node');
  if (i !== -1) out[i] = { ...out[i], attrs: { ...out[i].attrs, truncated: true } };
  return out;
}

const registers = (f) => f.kind === 'node' && f.type === 'module' && f.provenance?.extractor === EXTRACTOR && Boolean(f.attrs?.di_candidates);

// Bump when what a file's entry in the kept type index holds changes.
const STATE = 2;
// The files changed since a kept index this version can build on; null: every file is read.
const keptSince = (inc) => (inc?.changed && inc.previous?.v === STATE ? inc.changed : null);

/** One file's class/interface nodes, in fact order, as [simple name, id, declaring path, C# namespace if any]. */
function typesOf(path, facts) {
  const out = [];
  for (const f of facts) {
    if (f.kind !== 'node' || (f.type !== 'class' && f.type !== 'interface')) continue;
    const simple = simpleTypeName(String(f.name ?? '').split('#').pop());
    const ns = f.attrs?.cs_namespace;
    if (simple && /^[A-Za-z_$][\w$]*$/.test(simple)) out.push([simple, f.id, f.path ?? path, ...(ns ? [ns] : [])]);
  }
  return out;
}

/**
 * Class/interface nodes by simple name, repository-wide and per declaring file. A file's entry is kept
 * between maps (#145): a re-map reads only the files changed since (`linkInput.changed`) and those registering.
 */
function typeIndex(factsByFile, inc) {
  const kept = keptSince(inc) && inc.previous.types;
  const types = kept ? { ...kept } : {};
  if (kept) for (const p of inc.changed) delete types[p];
  // No linker adds or drops a class or interface node, so a file's entry changes only with the file.
  for (const [p, facts] of factsByFile) {
    const e = typesOf(p, facts);
    if (e.length) types[p] = e;
    else delete types[p];
  }
  const byName = new Map();
  const byFile = new Map();
  // C# types by namespace, shaped as the C# linker reads them: simple name to [{ ns }], full name to declarations.
  const byNs = new Map();
  const full = new Map();
  const add = (map, key, entry) => {
    const list = map.get(key) ?? [];
    if (!list.some((e) => e.id === entry.id)) list.push(entry);
    map.set(key, list);
  };
  for (const path of Object.keys(types).sort()) {
    for (const [simple, id, at, ns] of types[path]) {
      const entry = { id, path: at };
      add(byName, simple, entry);
      if (ns) {
        add(byNs, simple, { ...entry, ns });
        add(full, `${ns}.${simple}`, entry);
      }
      if (!byFile.has(at)) byFile.set(at, new Map());
      add(byFile.get(at), simple, entry);
    }
  }
  return { byName, byFile, byNs, full, types };
}

export default {
  id: ID,
  version: VERSION,
  kind: 'framework',
  capabilities: {
    get files() { return globsFor(codeLanguageIds()); },
    executes: [],
    network: false,
  },

  extract(file, text) {
    const { path } = file;
    const lang = languageForPath(path)?.id;
    if (!lang || !codeLanguageIds().includes(lang)) return [];
    const candidates = diCandidates(path, text, lang);
    if (!candidates.length) return [];
    return capFacts([nodeFact('module', path, {
      path,
      attrs: { di_candidates: candidates, ...(text.length > MAX_TEXT ? { truncated: true } : {}) },
    }, P(path, 1, 'medium'))]);
  },

  // Without a registration link makes nothing (#145 M4); with one it reads the registering files, and the
  // types of the files changed since its last result (#145).
  linkInput: { gate: registers, reads: registers, changed: keptSince },

  link(ctx) {
    const { byName, byFile, byNs, full, types } = typeIndex(ctx.factsByFile, ctx.incremental);
    // What a C# registering file's namespaces and usings make of a name: one declaration, or null.
    const throughNamespaces = (raw, scope) => {
      const q = qualifiedTypeName(raw);
      if (!scope || !q) return null;
      const dot = q.indexOf('.');
      const al = scope.alias.get(dot < 0 ? q : q.slice(0, dot));
      // `S.Widget` under `using S = Shop;`: the alias stands for the namespace it names.
      const hits = dot >= 0 ? qualifiedType(al ? `${al.spec}${q.slice(dot)}` : q, scope, full)?.hits : al ? full.get(al.spec) : visibleTypes(q, scope, byNs);
      return hits?.length === 1 ? hits[0] : null;
    };
    const resolve = (raw, registeringPath, line, scope, qualified) => {
      const simple = simpleTypeName(raw);
      if (!simple || !/^[A-Za-z_$][\w$]*$/.test(simple)) return null;
      const named = (ctx.semantic?.get(registeringPath)?.types?.get(line) ?? []).filter((t) => t.name === simple);
      if (named.length && named.every((t) => t.path === named[0].path)) {
        const hit = byFile.get(named[0].path)?.get(simple);
        if (hit?.length === 1) return { ...hit[0], semantic: true };
      }
      const inScope = throughNamespaces(qualified ?? raw, scope);
      if (inScope) return inScope;
      // A C# qualifier that is not a type here (`ExternalLib.Widget`, a package's namespace) names a type outside
      // the repository, never the repository's own same-named one; an outer class (`Outer.Widget`) keeps the name rule.
      const segs = scope && qualifiedTypeName(qualified ?? raw)?.split('.');
      if (segs?.length > 1 && !byName.has(segs.at(-2))) return null;
      const local = byFile.get(registeringPath)?.get(simple);
      if (local?.length) return local.length === 1 ? local[0] : null;
      const all = byName.get(simple);
      return all?.length === 1 ? all[0] : null;
    };
    const out = [];
    const seen = new Set();
    let registrations = 0;
    let unresolved = 0;
    let semantic = 0;
    const emit = (fact) => {
      const key = `${fact.type}|${fact.from}|${fact.to}|${JSON.stringify(fact.attrs)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(assertFact(fact));
    };
    for (const path of [...ctx.factsByFile.keys()].sort()) {
      const facts = ctx.factsByFile.get(path);
      const module = facts.find((f) => f.kind === 'node' && f.type === 'module'
        && f.provenance.extractor === EXTRACTOR && f.attrs?.di_candidates);
      if (!module) continue;
      // The registering file's namespaces and usings, from the C# module fact the generic adapter states.
      const cs = facts.find((f) => f.kind === 'node' && f.type === 'module' && Array.isArray(f.attrs?.namespaces)
        && language(f.attrs.language)?.genericSyntax?.memberLinker === 'namespace');
      // shortcut: another file's `global using` is not read, so a name only it imports falls to the simple-name rule; read them if that misses registrations.
      const scope = cs ? csharpScope(cs.attrs) : null;
      const candidates = [...module.attrs.di_candidates].sort((a, b) => (a.index - b.index)
        || (a.service < b.service ? -1 : a.service > b.service ? 1 : 0)
        || (a.implementation < b.implementation ? -1 : a.implementation > b.implementation ? 1 : 0));
      for (const c of candidates) {
        registrations++;
        const svc = resolve(c.service, path, c.line, scope, c.service_qualified);
        const impl = resolve(c.implementation, path, c.line, scope, c.implementation_qualified);
        if (!svc || !impl) unresolved++;
        else if (svc.semantic || impl.semantic) semantic++;
        const pv = P(path, c.line, c.scanned ? 'low' : 'medium');
        if (svc && impl && svc.id !== impl.id) {
          emit(edgeFact('RESOLVES_TO', svc.id, impl.id, {
            via: 'container', container: c.container, lifetime: c.lifetime, registered_in: path, line: c.line,
            ...(c.properties && { properties: c.properties }),
          }, pv));
        }
        if (impl && impl.path && impl.path !== path) {
          emit(edgeFact('DEPENDS_ON', `module:${path}`, `module:${impl.path}`, {
            via: 'container', container: c.container, service: c.service, implementation: c.implementation, lifetime: c.lifetime,
            ...(c.properties && { properties: c.properties }),
          }, pv));
        }
      }
      delete module.attrs.di_candidates;
    }
    if (ctx.factsByFile.staged) ctx.factsByFile.finish((path, facts) => {
      const module = facts.find((f) => f.kind === 'node' && f.type === 'module' && f.provenance.extractor === EXTRACTOR && f.attrs?.di_candidates);
      if (module) delete module.attrs.di_candidates;
    });
    if (ctx.stats && registrations) ctx.stats.di = { registrations, semantic, by_name: registrations - semantic - unresolved, unresolved };
    if (ctx.notes && unresolved) {
      ctx.notes.push(`di: ${unresolved} of ${registrations} container registration(s) name a service or implementation type that could not be resolved to exactly one declared type; those sides have no edge (${semantic} resolved semantically, ${registrations - semantic - unresolved} by name, ${unresolved} unresolved)`);
    }
    // A closed gate hands no file: the kept index then stays as last published, and so do the changes since.
    if (ctx.factsByFile.size) ctx.incremental?.save({ v: STATE, types });
    return capFacts(out);
  },
};
