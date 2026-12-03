// Cross-file linking: import resolution, call targets, inheritance, tests, route components
// and package containment. It works only from the cached per-file facts, so it is cheap to
// recompute on every map, and a re-map links again only the files a change reaches (#145).
// Resolution is by name and path (no type information), so call and inheritance edges are
// marked confidence 'medium'.

import { BoundedMap } from '../../../runtime/core/bounded-map.mjs';
import { digest } from '../../../runtime/core/canonical.mjs';
import { enclosingRoots } from '../../../runtime/core/paths.mjs';
import { ORM_KEYS, applyFrameworkRewrites, frameworkFlags, frameworkSummary, linkFrameworkSummaries } from '../framework-link.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { LANGUAGE_IDS } from '../../../runtime/graph/languages.mjs';
import { directories, linkedPages, packFact, unpackFact } from '../../../runtime/graph/link-state.mjs';
import { EXTRACTOR } from './config.mjs';
import { joinPath } from './frameworks.mjs';
import { createResolver, normalize as normalizePath } from './resolver.mjs';
import { MEMBER_SYNTAX } from '../generic/member-syntax.mjs';
import { declaredEdge, dropMemberAttrs, memberReach, notedReach, reachChanges, withSemantic } from '../generic/members.mjs';

const KIND_ORDER = ['static', 'reexport', 'require', 'dynamic', 'type'];

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function forwardedExports(exports, imp) {
  const pairs = [];
  for (const e of exports) {
    if (e.from) {
      if (e.from !== imp.specifier || e.line !== imp.line) continue;
      if (e.name === '*' && !imp.bindings?.length) pairs.push(['*', '*']);
      const b = imp.bindings?.find((binding) => binding.local === e.name);
      if (b) pairs.push([e.name, b.imported]);
    } else if (imp.kind === 'static' || imp.kind === 'type') {
      const b = imp.bindings?.find((binding) => binding.local === e.local);
      if (b) pairs.push([e.name, b.imported]);
    }
  }
  return pairs;
}

const mapRecord = (rec, fn) => Object.fromEntries(Object.entries(rec).map(([k, vs]) => [k, k === 'deps' ? vs : vs.map((v) => (k === 'renders' ? [v[0], fn(v[1])] : fn(v)))]));
const pack = (rec, path) => mapRecord(rec, (f) => packFact(f, path, EXTRACTOR));
const unpack = (rec, path) => mapRecord(rec, (f) => unpackFact(f, path, EXTRACTOR));

const isOwn = (f) => String(f.provenance?.extractor ?? '').startsWith('javascript@');
// Bump when what `summaryOf` keeps changes: a kept state of another version links every file again.
const STATE = 2;

/**
 * What a file adds to what every file's link reads (#145 M4): manifests, tsconfigs, aliases, collections, member
 * evidence, and the repository-wide switches of the summaries (frameworkFlags; `dp` the members its unused-member evidence names).
 */
function contribution(path, own) {
  const c = { ...frameworkFlags(own, 'javascript@') };
  let mod = null;
  for (const f of own) {
    if (f.kind !== 'node') continue;
    if (f.type === 'module' && f.attrs.imports) mod = f.attrs;
    else if (f.type === 'package') (c.pkg ??= []).push({ path, dir: f.attrs.dir ?? dirOf(path), name: f.attrs.name, id: f.id, attrs: f.attrs });
    else if (f.type === 'build_target') c.ts = f.attrs;
  }
  if (mod?.bundler_aliases?.length) c.aliases = mod.bundler_aliases;
  const mongo = (mod?.mongo_collections ?? []).filter((x) => x.binding);
  if (mongo.length) c.mongo = mongo;
  if (mod?.language === LANGUAGE_IDS.TYPESCRIPT && mod.refs && mod.decl_only) c.member = 1;
  const dp = mod?.language === LANGUAGE_IDS.TYPESCRIPT ? [...new Set(Object.values(mod.decl_public ?? {}).flat())].sort() : [];
  if (dp.length) c.dp = dp;
  return Object.keys(c).length ? c : null;
}

/** The repository-wide switches of the summaries, from every file's contribution. */
function flagsOf(parts) {
  const cn = new Set();
  const names = new Set();
  let g = false;
  for (const c of Object.values(parts)) {
    g ||= Boolean(c.g);
    for (const n of c.cn ?? []) cn.add(n);
    for (const n of c.dp ?? []) names.add(n);
  }
  return { g, cn: [...cn].sort(), names: [...names].sort() };
}

/**
 * What linking a file reads of a file it does not link again, kept between maps (#569): `fw` what the framework
 * passes read of its facts (all adapters', frameworkSummary); with unused-member evidence anywhere (`names`), `m` its
 * TypeScript module's member accesses of those names, its unused-member candidates and type bases, and `cls` the
 * names of the types it declares (memberReach). Null when it is read for none of them.
 */
function summaryOf(facts, flags) {
  const s = {};
  const fw = frameworkSummary(facts, 'javascript@', flags);
  if (fw) s.fw = fw;
  if (flags.names.length) {
    const names = new Set(flags.names);
    const types = new Set();
    for (const f of facts) {
      if (f.kind !== 'node' || !isOwn(f)) continue;
      if (f.type === 'class' || f.type === 'interface') types.add(f.name.split('.').pop());
      else if (f.type === 'module' && f.attrs.imports && f.attrs.language === LANGUAGE_IDS.TYPESCRIPT && f.attrs.acc) {
        const a = f.attrs;
        s.m = { acc: Object.fromEntries(Object.entries(a.acc).filter(([n]) => names.has(n))), ...(a.decl_public && { decl_public: a.decl_public }), ...(a.type_bases && { type_bases: a.type_bases }) };
      }
    }
    if (types.size) s.cls = [...types].sort();
  }
  return Object.keys(s).length ? s : null;
}

// The link-only attributes a full link drops from every file's facts; run on files read after a link that read few (#145 M4).
function finish(path, facts) {
  let mod = null;
  for (const f of facts) {
    if (f.kind !== 'node' || f.type !== 'module' || !isOwn(f) || !f.attrs) continue;
    if (f.attrs.imports) mod = f.attrs;
    for (const k of ['route_calls', 'route_mounts', ...ORM_KEYS]) delete f.attrs[k];
  }
  if (mod) dropMemberAttrs(mod);
}

// A file's share keeps its order relative to every observation of the same node or edge.
const pageOf = (rec) => [...(rec.unresolved ?? []), ...(rec.imports ?? []), ...(rec.semantic ?? []),
  ...(rec.calls ?? []).toSorted((x, y) => cmp(x.type, y.type) || cmp(x.from, y.from) || cmp(x.to, y.to)), ...(rec.tests ?? []),
  ...(rec.renders ?? []).toSorted((a, b) => cmp(a[0], b[0])).map((r) => r[1]), ...(rec.contains ?? []), ...(rec.references ?? []),
  ...(rec.mongo ?? []).filter((f) => f.kind === 'edge')];
const unpackPage = (record, path) => pageOf(unpack(record, path));

export function linkFacts(ctx) {
  const files = ctx.files;
  const inc = ctx.incremental;
  const prev = inc?.previous;
  // Each file's own facts (factsByFile holds every adapter's) and their indexes, read when first needed.
  const byFile = new Map();
  const mods = new Map(); // path -> module attrs
  const symbols = new Map(); // path -> Map<qname, { id, type, node }>
  const load = (path) => {
    if (byFile.has(path)) return byFile.get(path);
    if (ctx.staging && byFile.size === 128) {
      const evicted = byFile.keys().next().value;
      byFile.delete(evicted);
      mods.delete(evicted);
      symbols.delete(evicted);
    }
    const own = (ctx.factsByFile.get(path) ?? []).filter(isOwn);
    byFile.set(path, own);
    for (const f of own) {
      if (f.kind !== 'node') continue;
      if (f.type === 'module' && f.attrs.imports) mods.set(path, f.attrs);
      else if (['function', 'method', 'class', 'interface'].includes(f.type)) {
        const q = f.id.slice(f.id.indexOf('#') + 1);
        if (!symbols.has(path)) symbols.set(path, new Map());
        symbols.get(path).set(q, { id: f.id, type: f.type, node: f });
      }
    }
    return own;
  };
  const modOf = (path) => (load(path), mods.get(path));

  // A re-map reads only the changed files (#145 M4): what every file's link reads of the others is
  // kept per file (`contribution`), and the files to link again and their reads come from link_refs.
  // What the framework passes and member reach read of every file is kept per file too (`summaryOf`, #569),
  // valid while the switches it was made with (`flagsOf`) hold. Every file is read when there is no kept
  // state, local semantic coverage, or a change to the resolver's configuration or the switches.
  const keys = [...ctx.factsByFile.keys()].sort(cmp);
  const semantic = ctx.semantic?.size > 0 && keys.some((path) => ctx.semantic.has(path));
  const envOf = (ps) => {
    const cs = Object.keys(ps).sort(cmp);
    return digest({ tsconfigs: cs.filter((p) => ps[p].ts).map((p) => [p, ps[p].ts]), packages: cs.flatMap((p) => ps[p].pkg ?? []), aliases: cs.flatMap((p) => (ps[p].aliases ?? []).map((a) => ({ ...a, dir: dirOf(p) }))) });
  };
  const layout = inc && digest([...files.keys()]);
  const listing = inc ? (prev?.layout === layout ? prev.dirs : directories(files.keys())) : null;
  let parts = null, again = null, kept = null, flags, sums;
  const sumUpdates = new Map();
  const reachKeys = new Set(); // what member reach answers differently after the change (#569)
  if (inc?.changed && prev?.v === STATE && prev.parts && prev.semantic === false && !semantic) {
    parts = { ...prev.parts };
    for (const path of inc.changed) {
      delete parts[path];
      const c = ctx.factsByFile.has(path) ? contribution(path, load(path)) : null;
      if (c) parts[path] = c;
    }
    flags = flagsOf(parts);
    if (envOf(parts) === prev.env && JSON.stringify(flags) === prev.flags) {
      const moved = prev.dirs === listing ? [] : [...new Set([...Object.keys(prev.dirs), ...Object.keys(listing)])].filter((d) => prev.dirs[d] !== listing[d]);
      const probed = inc.refsTo(moved.map((d) => `${d}/`));
      const reached = probed && inc.refsTo([...inc.changed, ...probed]);
      if (reached) kept = inc.kept?.();
      if (kept) again = new Set([...inc.changed, ...probed, ...reached]);
    }
  }
  if (again) sums = inc.summaries();
  const lazy = Boolean(again) && sums.size === prev.sums;
  let paths;
  if (lazy) {
    paths = keys;
    for (const path of inc.changed) {
      const s = ctx.factsByFile.has(path) ? summaryOf(ctx.factsByFile.get(path), flags) : null;
      for (const k of reachChanges(sums.get(path), s)) reachKeys.add(k);
      sumUpdates.set(path, s);
      if (s) sums.set(path, s);
      else sums.delete(path);
    }
  } else {
    paths = [];
    parts = {};
    for (const path of keys) {
      const facts = load(path);
      if (!facts.length) continue;
      paths.push(path);
      const c = contribution(path, facts);
      if (c) parts[path] = c;
    }
    flags = flagsOf(parts);
    sums = new Map();
    for (const path of paths) {
      const s = summaryOf(ctx.factsByFile.get(path), flags);
      if (s) sums.set(path, s);
    }
  }
  const sumPaths = [...sums.keys()].sort(cmp);
  const own = new Set(paths);
  const contributors = Object.keys(parts).sort(cmp);
  const packages = contributors.flatMap((p) => parts[p].pkg ?? []);
  const tsconfigs = new Map(contributors.filter((p) => parts[p].ts).map((p) => [p, parts[p].ts]));

  const has = (p) => files.has(p) || own.has(p);
  const aliases = contributors.flatMap((p) => (parts[p].aliases ?? []).map((a) => ({ ...a, dir: dirOf(p) })));
  const R = createResolver({ has, tsconfigs, packages, aliases, cacheEntries: ctx.staging ? 4096 : Infinity });
  const P = (path, line, confidence = 'high') => prov({ source_type: 'ast', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence });

  // What the file being linked reads of other files (#145): the modules it looks into, and the
  // directories its resolutions probed. It is linked again when one of them changes.
  let refs = null;
  let dirs = null;
  const resolvedImports = ctx.staging ? new BoundedMap(1024) : new Map();
  function resolutionsOf(path) {
    let m = resolvedImports.get(path);
    if (!m) {
      resolvedImports.set(path, (m = new Map()));
      for (const imp of modOf(path)?.imports ?? []) m.set(imp.specifier, R.resolve(path, imp.specifier));
    }
    return m;
  }

  // ---- exports and bindings ----------------------------------------------------

  const bindingCache = ctx.staging ? new BoundedMap(1024) : new Map();
  function bindingsOf(path) {
    if (bindingCache.has(path)) return bindingCache.get(path);
    const m = new Map();
    const attrs = modOf(path);
    for (const imp of attrs?.imports ?? []) {
      if (imp.kind === 'reexport') continue;
      const r = resolutionsOf(path).get(imp.specifier);
      if (!r || r.t !== 'module') continue;
      for (const b of imp.bindings ?? []) if (!m.has(b.local)) m.set(b.local, { imported: b.imported ?? '*', target: r.path });
    }
    bindingCache.set(path, m);
    return m;
  }

  function resolveExport(path, name, depth = 0, seen = new Set()) {
    const key = `${path}\0${name}`;
    if (depth > 8 || seen.has(key)) return null;
    seen.add(key);
    refs?.add(path);
    const attrs = modOf(path);
    if (!attrs) return null;
    for (const e of attrs.exports) if (e.name === name && !e.from) return { path, local: e.local ?? name };
    for (const e of attrs.exports) {
      if (e.name !== name || !e.from) continue;
      const r = resolutionsOf(path).get(e.from);
      if (!r || r.t !== 'module') continue;
      // Prefer the re-export that binds this name: `export * from './x'` and
      // `export Y from './x'` share a specifier, and only the second binds Y.
      const cands = attrs.imports.filter((i) => i.specifier === e.from && (i.kind === 'reexport' || i.kind === 'type'));
      const imp = cands.find((i) => (i.bindings ?? []).some((x) => x.local === name)) ?? cands[0];
      const b = imp?.bindings?.find((x) => x.local === name);
      const hit = resolveExport(r.path, b?.imported ?? name, depth + 1, seen);
      if (hit) return hit;
    }
    if (name !== 'default') {
      for (const e of attrs.exports) {
        if (e.name !== '*' || !e.from) continue;
        const r = resolutionsOf(path).get(e.from);
        if (!r || r.t !== 'module') continue;
        const hit = resolveExport(r.path, name, depth + 1, seen);
        if (hit) return hit;
      }
    }
    return null;
  }

  const sym = (path, q) => (load(path), symbols.get(path)?.get(q) ?? null);

  /** Resolves a dotted name used in `path` to a symbol, via local scope or an import binding. */
  function resolveName(path, name, callerQ, wanted) {
    const parts = name.split('.');
    const first = parts[0];
    if (parts.length === 1) {
      let q = callerQ;
      for (;;) {
        const s = sym(path, q ? `${q}.${first}` : first);
        if (s && wanted.includes(s.type)) return s;
        if (!q) break;
        q = q.includes('.') ? q.slice(0, q.lastIndexOf('.')) : '';
      }
    } else {
      const s = sym(path, parts.join('.'));
      if (s && wanted.includes(s.type) ) return s;
    }
    const b = bindingsOf(path).get(first);
    if (!b) return null;
    let rest = parts.slice(1);
    let r;
    if (b.imported === '*') {
      if (parts.length === 1) r = resolveExport(b.target, 'default');
      else { r = resolveExport(b.target, parts[1]); rest = parts.slice(2); }
    } else r = resolveExport(b.target, b.imported);
    if (!r) return null;
    const q = rest.length ? `${r.local}.${rest.join('.')}` : r.local;
    const s = sym(r.path, q);
    return s && wanted.includes(s.type) ? s : null;
  }

  // ---- unused members ----------------------------------------------------------
  // A type held only through a member nothing reads (members.mjs): every name a file imports from a
  // module must be such a type, and the import must bind names (not run the module for its effects).
  const memberPaths = new Set(lazy ? contributors.filter((path) => parts[path].member) : paths.filter((path) => {
    const a = modOf(path);
    return ctx.semantic?.get(path) || (a?.language === LANGUAGE_IDS.TYPESCRIPT && a.refs && a.decl_only);
  }));
  const syn = MEMBER_SYNTAX[LANGUAGE_IDS.TYPESCRIPT];
  let reach = null;
  if (memberPaths.size) {
    // A candidate can be used in any file, including one with no candidate of its own: read from the summaries.
    const files = [];
    const typeNames = new Set();
    for (const path of sumPaths) {
      const s = sums.get(path);
      if (s.m) files.push({ path, attrs: s.m });
      for (const n of s.cls ?? []) typeNames.add(n);
    }
    reach = notedReach((k) => refs?.add(k), memberReach(files, typeNames, () => false));
  }

  /** Adds what a file's members say to its internal imports (`aggs`); returns the IMPORTS only a semantic index saw. */
  function memberEdges(path, aggs) {
    const a = modOf(path);
    const sem = ctx.semantic?.get(path) ?? null;
    const found = new Map(); // module path -> what the file's members say
    if (!sem) {
      const bare = new Set();
      for (const imp of a.imports) {
        const r = resolutionsOf(path).get(imp.specifier);
        if (r?.t === 'module' && (!(imp.bindings ?? []).length || !['static', 'type'].includes(imp.kind))) bare.add(r.path);
      }
      for (const [local, b] of bindingsOf(path)) {
        const r = b.imported === '*' ? { path: b.target } : resolveExport(b.target, b.imported);
        const to = r?.path ?? b.target;
        if (to === path) continue;
        let h = found.get(to);
        if (!h) found.set(to, (h = { spec: local, decl: !bare.has(to), members: new Set(), pub: new Set() }));
        if (Object.hasOwn(a.decl_only, local)) {
          for (const m of a.decl_only[local].split(', ')) h.members.add(m);
          for (const m of a.decl_public?.[local] ?? []) h.pub.add(m);
        } else h.decl = false;
      }
    }
    const items = [];
    for (const agg of aggs) {
      if (!agg.internal) continue;
      const to = agg.to.slice('module:'.length);
      const h = found.get(to);
      items.push({ to, line: agg.line, attrs: h ? declaredEdge(path, h, a.public_owners ?? {}, reach, syn).attrs : {}, agg });
    }
    const only = [];
    for (const e of withSemantic(sem, items)) {
      if (e.agg) {
        Object.assign(e.agg.attrs, e.attrs);
        e.agg.semantic = e.semantic;
      } else {
        const { spec, via, ...attrs } = e.attrs;
        only.push(edgeFact('IMPORTS', `module:${path}`, `module:${e.to}`, { names: [spec].filter(Boolean), line: e.line, ...attrs }, prov({ source_type: 'lsp', source_ref: `${path}:${e.line}`, extractor: EXTRACTOR, confidence: 'high' })));
      }
    }
    return only;
  }

  const packageDirs = new Map();
  // Packages are already in manifest path order. Keep that tie-break within a directory.
  for (const pkg of packages) if (!packageDirs.has(pkg.dir)) packageDirs.set(pkg.dir, pkg);
  const packageRoots = enclosingRoots(packageDirs);

  // MongoDB collections: resolve each binding used for a read or write to the module that
  // defines the collection (through imports and re-exports), so data affinity and the
  // database detectors see which modules share a collection.
  const collectionOf = new Map(); // `${path}\0${binding}` -> definition
  for (const path of contributors) for (const c of parts[path].mongo ?? []) collectionOf.set(`${path}\0${c.binding}`, { ...c, path });

  /**
   * One file's share of the output, by section of `out`, merged in path order below. `deps` holds
   * [name, builtin, line] and `renders` [route id, fact]; the rest hold facts.
   */
  function linkOne(path) {
    const rec = {};
    const add = (k, v) => (rec[k] ??= []).push(v);
    const attrs = modOf(path);
    if (attrs) {
      // ---- imports -------------------------------------------------------------
      const resMap = new Map();
      resolvedImports.set(path, resMap);
      const edges = new Map(); // to -> aggregate
      const unresolved = [];
      const deps = new Set();
      for (const imp of attrs.imports) {
        const r = R.resolve(path, imp.specifier, dirs);
        resMap.set(imp.specifier, r);
        if (r.t === 'unresolved') {
          unresolved.push({ specifier: imp.specifier, line: imp.line, reason: r.reason });
          continue;
        }
        if (r.t === 'asset' || r.t === 'ignore') continue;
        if (r.t === 'module') refs.add(r.path);
        else if (!deps.has(r.name)) {
          deps.add(r.name);
          refs.add(`dep:${r.name}`);
          add('deps', [r.name, r.builtin ? 1 : 0, imp.line]);
        }
        const to = r.t === 'module' ? `module:${r.path}` : `dependency:${r.name}`;
        let agg = edges.get(to);
        if (!agg) {
          agg = { from: `module:${path}`, to, names: new Set(), kinds: new Set(), line: imp.line, path, via: r.via ?? null, internal: r.t === 'module' };
          edges.set(to, agg);
        }
        for (const nm of imp.names) agg.names.add(nm);
        if (attrs.barrel) (agg.forwarded ??= []).push(...forwardedExports(attrs.exports, imp));
        agg.kinds.add(imp.kind);
        agg.line = Math.min(agg.line, imp.line);
      }
      // Preserve import order for both the IMPORTS and TESTS observations.
      const aggs = [...edges.values()].sort((a, b) => cmp(a.to, b.to));
      for (const agg of aggs) {
        const kinds = KIND_ORDER.filter((k) => agg.kinds.has(k));
        const attrs = { names: [...agg.names].sort(), kind: kinds[0], line: agg.line };
        if (agg.forwarded?.length) attrs.barrel_exports = agg.forwarded;
        if (kinds.length > 1) attrs.kinds = kinds;
        // `import type` and `export type ... from` are erased at compile time: no runtime edge.
        if (kinds.length === 1 && kinds[0] === 'type') attrs.type_only = true;
        // So is a named import of interfaces and type aliases only, written without `type`.
        const exported = agg.internal ? modOf(agg.to.slice('module:'.length))?.exports : null;
        if (!attrs.type_only && exported && kinds.length === 1 && kinds[0] === 'static' && agg.names.size) {
          const erased = (n) => exported.some((e) => e.name === n && (e.kind === 'interface' || e.kind === 'type')) && !exported.some((e) => e.name === n && e.kind !== 'interface' && e.kind !== 'type');
          if ([...agg.names].every(erased)) attrs.type_only = true;
        }
        agg.attrs = attrs;
      }
      if (unresolved.length) add('unresolved', nodeFact('module', path, { name: path, path, attrs: { unresolved } }, P(path, unresolved[0].line, 'medium')));
      const semanticOnly = memberPaths.has(path) ? memberEdges(path, aggs) : [];
      for (const agg of aggs) {
        add('imports', edgeFact('IMPORTS', agg.from, agg.to, agg.attrs, agg.semantic
          ? prov({ source_type: 'lsp', source_ref: `${agg.path}:${agg.line}`, extractor: EXTRACTOR, confidence: 'high' })
          : P(agg.path, agg.line, agg.via === 'relative' || !agg.internal ? 'high' : 'medium')));
      }
      for (const f of semanticOnly) add('semantic', f);

      // ---- calls, inheritance --------------------------------------------------
      const calls = new Map();
      const addEdge = (type, from, to, line) => {
        if (from === to && type !== 'CALLS') return;
        const key = `${type}|${from}|${to}`;
        const hit = calls.get(key);
        if (hit) { hit.count++; hit.line = Math.min(hit.line, line); return; }
        calls.set(key, { type, from, to, line, count: 1 });
      };
      for (const f of load(path)) {
        if (f.kind !== 'node') continue;
        const q = f.id.slice(f.id.indexOf('#') + 1);
        if (f.type === 'function' || f.type === 'method') {
          const cls = f.attrs.class;
          for (const c of f.attrs.calls ?? []) {
            let target = null;
            if (c.name.startsWith('this.') && cls && c.name.split('.').length === 2) {
              const s = sym(path, `${cls}.${c.name.slice(5)}`);
              if (s && (s.type === 'method' || s.type === 'function')) target = s;
            } else if (!c.name.startsWith('this.') && !c.name.startsWith('super.')) {
              target = resolveName(path, c.name, q, c.new ? ['class'] : ['function', 'method']);
            }
            if (!target) continue;
            addEdge(c.new ? 'INSTANTIATES' : 'CALLS', f.id, target.id, c.line);
          }
        } else if (f.type === 'class') {
          const ext = f.attrs.extends;
          if (ext) {
            const t = resolveName(path, ext, '', ['class']);
            if (t) addEdge('EXTENDS', f.id, t.id, f.attrs.start_line);
          }
          for (const impl of f.attrs.implements ?? []) {
            const t = resolveName(path, impl, '', ['class', 'interface']);
            if (t) addEdge('IMPLEMENTS', f.id, t.id, f.attrs.start_line);
          }
        }
      }
      for (const a of calls.values()) add('calls', edgeFact(a.type, a.from, a.to, { line: a.line, count: a.count }, P(path, a.line, 'medium')));

      // ---- tests ---------------------------------------------------------------
      for (const agg of aggs) {
        if (!agg.internal || !attrs.is_test) continue;
        if (modOf(agg.to.slice('module:'.length))?.is_test) continue;
        add('tests', edgeFact('TESTS', agg.from, agg.to, { names: [...agg.names].sort(), line: agg.line }, P(path, agg.line, 'medium')));
      }

      // ---- packages ------------------------------------------------------------
      const pkg = packageDirs.get(packageRoots(path).at(-1));
      if (pkg) add('contains', edgeFact('CONTAINS', pkg.id, `module:${path}`, {}, P(pkg.path, 1)));
      // Files named by path in code (spawned scripts, workers): the module starts them, so they
      // are referenced even though nothing imports them.
      const dir = dirOf(path);
      for (const m of attrs.path_mentions ?? []) {
        const rel = m.replace(/^\.\//, '');
        const target = [dir ? normalizePath(`${dir}/${rel}`) : rel, rel].find((c) => c && c !== path && (dirs.add(dirOf(c)), ctx.files.has(c)));
        if (target) add('references', edgeFact('REFERENCES', `module:${path}`, `module:${target}`, { via: 'path string' }, P(path, 1, 'medium')));
      }

      // ---- MongoDB collections -------------------------------------------------
      // Each binding used for a read or write resolves to the module that defines the collection
      // (through imports and re-exports), so data affinity and the database detectors see which
      // modules share a collection.
      const table = (c) => add('mongo', nodeFact('table', c.name, { name: c.name, path, attrs: { engine: 'mongodb', kind: 'collection', orm: c.orm ?? null, defined_in: path } }, P(path, c.line ?? 1, c.orm === 'driver' ? 'medium' : 'high')));
      for (const c of attrs.mongo_collections ?? []) table(c);
      const mongoEdges = new Set();
      for (const o of attrs.mongo_ops ?? []) {
        let c = null;
        if (o.name) c = { name: o.name, orm: 'driver', line: o.line };
        else {
          c = collectionOf.get(`${path}\0${o.binding}`) ?? null;
          if (!c) {
            const imp = attrs.imports.find((i) => (i.bindings ?? []).some((b) => b.local === o.binding));
            const b = imp?.bindings.find((x) => x.local === o.binding);
            const r = imp ? resMap.get(imp.specifier) : null;
            if (r?.t === 'module') {
              const hit = resolveExport(r.path, b.imported);
              if (hit) c = collectionOf.get(`${hit.path}\0${hit.local}`) ?? null;
            }
          }
        }
        if (!c) continue;
        if (o.name) table(c);
        const type = o.kind === 'write' ? 'MUTATES' : 'QUERIES';
        const key = `${type}\0${c.name}`;
        if (mongoEdges.has(key)) continue;
        mongoEdges.add(key);
        add('mongo', edgeFact(type, `module:${path}`, `table:${c.name}`, { line: o.line, kind: o.op, via: 'mongodb' }, P(path, o.line, 'medium')));
      }
    }

    // ---- route components ------------------------------------------------------
    for (const f of load(path)) {
      if (f.kind !== 'node' || f.type !== 'route' || !f.attrs.components) continue;
      const file = f.attrs.file ?? path;
      if (file !== path) refs.add(file);
      for (const comp of f.attrs.components) {
        let target = null;
        if (comp.import_spec) {
          const r = R.resolve(file, comp.import_spec, dirs);
          if (r.t === 'module') target = r.path;
        }
        if (!target && comp.name) {
          const name = comp.name.split('.')[0];
          const b = bindingsOf(file).get(name);
          if (b) {
            const r = b.imported === '*' ? resolveExport(b.target, comp.name.split('.')[1] ?? 'default') : resolveExport(b.target, b.imported);
            target = r ? r.path : b.target;
          } else if (sym(file, name)) target = file;
        }
        if (!target) continue;
        const attrs = { component: comp.name };
        if (comp.layout) attrs.layout = true;
        add('renders', [f.id, edgeFact('RENDERS', f.id, `module:${target}`, attrs, P(file, f.attrs.line ?? 1, 'medium'))]);
      }
    }
    return rec;
  }

  // Incremental (#145): each file's share of the output is kept with what it read of other files
  // (link_refs). A file is linked again when it changed, when a file it read changed or was linked
  // again for a probe, or when a file came or went in a directory its resolutions probed. Files with
  // unused-member evidence read member reach over every file's summary, and are linked again when what
  // they asked it changed (`reach` keys, #569), or always without kept summaries. A change
  // to the resolver's configuration (tsconfigs, manifests, bundler aliases) or a semantic index links
  // every file. A kept result is read only when something asks for it (#145 M4).
  if (again) {
    // From the kept summaries, a file with unused-member evidence is linked again when what it asked member reach changed.
    for (const p of (lazy && inc.refsTo([...reachKeys])) || memberPaths) again.add(p);
    for (const p of paths) if (!kept.index.has(p)) again.add(p);
  }
  const keptRecs = new Map();
  const keptRec = (path) => {
    if (!keptRecs.has(path)) {
      const r = kept.get(path);
      if (!r) throw new Error(`the kept JavaScript link of ${path} changed during the map: map again`);
      keptRecs.set(path, unpack(r, path));
    }
    return keptRecs.get(path);
  };
  const removed = again && !lazy ? [...kept.index.keys()].filter((p) => !own.has(p)) : [];
  const records = ctx.staging?.records('javascript:records') ?? new Map();
  const linkedNow = ctx.staging?.records('javascript:packed') ?? new Map();
  const readNow = ctx.staging?.records('javascript:refs') ?? new Map();
  for (const path of again ? [...again].filter((p) => own.has(p)).sort(cmp) : paths) {
    refs = new Set();
    dirs = new Set();
    const rec = linkOne(path);
    records.set(path, rec);
    if (!inc) continue;
    refs.delete(path);
    linkedNow.set(path, pack(rec, path));
    readNow.set(path, [...refs, ...[...dirs].map((d) => `${d}/`)]);
  }
  refs = dirs = null;
  for (const a of mods.values()) dropMemberAttrs(a);
  // The framework passes run on the summaries: the link-only attributes of every file read are dropped here.
  if (ctx.factsByFile.finish) ctx.factsByFile.finish(finish);
  else for (const [path, facts] of ctx.factsByFile) finish(path, facts);

  // In a map (`inc`) a file's share is a page projection reads when it needs it, outside `out`.
  const out = [];
  const counts = new Map();
  if (inc) {
    out.pages = new Map();
    for (const [path, rec] of records) {
      const page = pageOf(rec);
      counts.set(path, page.length);
      if (page.length) out.pages.set(path, ctx.staging ? records.reader(path, pageOf) : () => page);
    }
    if (again) out.pages = linkedPages(out.pages, kept, new Set([...again, ...removed]), 'JavaScript', unpackPage);
  }

  // Facts no single file owns, in the order one pass over every file emits them: each dependency
  // node from the first file that imports it, each MongoDB collection node once.
  const depsOf = (path) => (records.get(path) ?? keptRec(path)).deps ?? [];
  let deps = {};
  if (!again) {
    for (const path of paths) depsOf(path).forEach(([name, builtin, line], i) => { deps[name] ??= [path, builtin, line, i]; });
  } else {
    deps = { ...prev.deps };
    const gone = new Set([...again, ...removed]);
    const names = new Set();
    for (const p of gone) {
      if (kept.index.has(p)) for (const [name] of keptRec(p).deps ?? []) names.add(name);
      for (const [name] of records.get(p)?.deps ?? []) names.add(name);
    }
    for (const name of names) {
      delete deps[name];
      let first = [...records].find(([, rec]) => rec.deps?.some((d) => d[0] === name))?.[0];
      for (const p of inc.refsTo([`dep:${name}`]) ?? []) if (!gone.has(p) && !(first <= p)) first = p;
      if (first === undefined) continue;
      const i = depsOf(first).findIndex((d) => d[0] === name);
      deps[name] = [first, depsOf(first)[i][1], depsOf(first)[i][2], i];
    }
  }
  for (const [name, [path, builtin, line]] of Object.entries(deps).sort(([, a], [, b]) => cmp(a[0], b[0]) || a[3] - b[3])) {
    out.push(nodeFact('dependency', name, { name, attrs: builtin ? { external: true, builtin: true } : { external: true } }, P(path, line)));
  }
  const tables = new Set();
  const table = (f) => {
    if (f.kind === 'node') {
      if (tables.has(f.id)) return;
      tables.add(f.id);
    }
    out.push(f);
  };
  const mongo = again ? { ...prev.mongo } : {};
  if (!inc) {
    // Every file's share in the order one pass emits it, for a caller outside a map.
    const each = (k, fn) => { for (const rec of records.values()) for (const v of rec[k] ?? []) fn(v); };
    const emit = (f) => { out.push(f); };
    each('unresolved', emit);
    each('imports', emit);
    each('semantic', emit);
    const calls = [];
    each('calls', (f) => { calls.push(f); });
    calls.sort((x, y) => cmp(x.type, y.type) || cmp(x.from, y.from) || cmp(x.to, y.to));
    for (const f of calls) out.push(f);
    each('tests', emit);
    const renders = [];
    for (const [path, rec] of records) for (const [id, f] of rec.renders ?? []) renders.push({ id, path, f });
    renders.sort((a, b) => cmp(a.id, b.id) || cmp(a.path, b.path));
    for (const r of renders) out.push(r.f);
    each('contains', emit);
    each('references', emit);
    each('mongo', table);
  } else {
    for (const p of again ? [...again, ...removed] : []) delete mongo[p];
    for (const [path, rec] of records) {
      const nodes = (rec.mongo ?? []).filter((f) => f.kind === 'node');
      if (nodes.length) mongo[path] = nodes;
    }
    for (const path of Object.keys(mongo).sort(cmp)) for (const f of mongo[path]) table(f);
  }
  if (inc) {
    inc.save({ v: STATE, env: envOf(parts), dirs: listing, layout, parts, deps, mongo, semantic, flags: JSON.stringify(flags), sums: sums.size });
    inc.saveFiles(linkedNow, counts);
    inc.saveRefs(readNow);
    inc.saveSummaries(lazy ? sumUpdates : sums, !lazy);
    if (ctx.stats) (ctx.stats.link ??= {}).javascript = { relinked: linkedNow.size, files: paths.length };
  }

  const workspaceNames = R.pkgByName;
  for (const pkg of packages) {
    for (const [group, deps] of Object.entries(pkg.attrs.dependencies ?? {})) {
      for (const dep of Object.keys(deps).sort()) {
        const other = workspaceNames.get(dep);
        if (other && other !== pkg) out.push(edgeFact('DEPENDS_ON', pkg.id, other.id, { range: deps[dep], group, workspace: true }, P(pkg.path, 1)));
      }
    }
  }
  const ormSource = (p, line) => prov({ source_type: 'inference', source_ref: `${p}:${line}`, extractor: EXTRACTOR, confidence: 'medium' });
  // Route groups, ORM and client interfaces, over what each file gives them (#569).
  const fw = new Map(sumPaths.filter((p) => sums.get(p).fw).map((p) => [p, sums.get(p).fw]));
  const linked = linkFrameworkSummaries(fw, 'javascript@', joinPath, ormSource, (p, line) => P(p, line, 'medium'));
  for (const f of linked.facts) out.push(f);
  applyFrameworkRewrites(ctx.factsByFile, linked.rewrites);
  return out;
}
