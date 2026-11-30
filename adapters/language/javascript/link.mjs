// Cross-file linking: import resolution, call targets, inheritance, tests, route components
// and package containment. It works only from the cached per-file facts, so it is cheap to
// recompute on every map, and a re-map links again only the files a change reaches (#145).
// Resolution is by name and path (no type information), so call and inheritance edges are
// marked confidence 'medium'.

import { digest, sha256 } from '../../../runtime/core/canonical.mjs';
import { enclosingRoots } from '../../../runtime/core/paths.mjs';
import { linkFrameworks } from '../framework-link.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { LANGUAGE_IDS } from '../../../runtime/graph/languages.mjs';
import { EXTRACTOR } from './config.mjs';
import { joinPath } from './frameworks.mjs';
import { createResolver, normalize as normalizePath } from './resolver.mjs';
import { MEMBER_SYNTAX } from '../generic/member-syntax.mjs';
import { declaredEdge, dropMemberAttrs, memberReach, withSemantic } from '../generic/members.mjs';

const KIND_ORDER = ['static', 'reexport', 'require', 'dynamic', 'type'];

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** directory -> signature of the file names in it: where files came or went since the last link. */
function directories(files) {
  const names = new Map();
  for (const p of files.keys()) {
    const d = dirOf(p);
    (names.get(d) ?? names.set(d, []).get(d)).push(p);
  }
  const out = {};
  for (const [d, ps] of names) out[d] = sha256(ps.sort().join('\0')).slice(0, 16);
  return out;
}

// A kept edge as a row: what P() and edgeFact always set (the extractor, empty scope and
// contradictions, the file's own module as source) is left out.
const packFact = (f, path) => (f.kind === 'edge' && f.provenance.extractor === EXTRACTOR && !f.provenance.scope.length && !f.provenance.contradicts.length
  ? [f.type, f.from === `module:${path}` ? 0 : f.from, f.to, f.attrs, f.provenance.source_type, f.provenance.source_ref, f.provenance.confidence]
  : f);
const unpackFact = (e, path) => (Array.isArray(e)
  ? { kind: 'edge', type: e[0], from: e[1] === 0 ? `module:${path}` : e[1], to: e[2], attrs: e[3], provenance: { source_type: e[4], source_ref: e[5], extractor: EXTRACTOR, confidence: e[6], scope: [], contradicts: [] } }
  : e);
const mapRecord = (rec, fn) => Object.fromEntries(Object.entries(rec).map(([k, vs]) => [k, k === 'deps' ? vs : vs.map((v) => (k === 'renders' ? [v[0], fn(v[1])] : fn(v)))]));
const pack = (rec, path) => mapRecord(rec, (f) => packFact(f, path));
const unpack = (rec, path) => mapRecord(rec, (f) => unpackFact(f, path));

export function linkFacts(ctx) {
  const files = ctx.files;
  // factsByFile holds every adapter's facts; this linker reasons only about its own.
  const byFile = new Map();
  for (const [path, facts] of ctx.factsByFile) {
    const own = facts.filter((f) => String(f.provenance?.extractor ?? '').startsWith('javascript@'));
    if (own.length) byFile.set(path, own);
  }
  const paths = [...byFile.keys()].sort(cmp);

  const mods = new Map(); // path -> module attrs
  const symbols = new Map(); // path -> Map<qname, { id, type, node }>
  const packages = [];
  const tsconfigs = new Map();
  for (const path of paths) {
    for (const f of byFile.get(path)) {
      if (f.kind !== 'node') continue;
      if (f.type === 'module' && f.attrs.imports) mods.set(path, f.attrs);
      else if (f.type === 'package') packages.push({ path, dir: f.attrs.dir ?? dirOf(path), name: f.attrs.name, id: f.id, attrs: f.attrs });
      else if (f.type === 'build_target') tsconfigs.set(path, f.attrs);
      else if (['function', 'method', 'class', 'interface'].includes(f.type)) {
        const q = f.id.slice(f.id.indexOf('#') + 1);
        if (!symbols.has(path)) symbols.set(path, new Map());
        symbols.get(path).set(q, { id: f.id, type: f.type, node: f });
      }
    }
  }
  packages.sort((a, b) => cmp(a.path, b.path));

  const has = (p) => files.has(p) || byFile.has(p);
  const aliases = paths.flatMap((p) => (mods.get(p)?.bundler_aliases ?? []).map((a) => ({ ...a, dir: dirOf(p) })));
  const R = createResolver({ has, tsconfigs, packages, aliases });
  const out = [];
  const P = (path, line, confidence = 'high') => prov({ source_type: 'ast', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence });

  // What the file being linked reads of other files (#145): the modules it looks into, and the
  // directories its resolutions probed. It is linked again when one of them changes.
  let refs = null;
  let dirs = null;
  const resolvedImports = new Map(); // path -> Map<specifier, resolution>
  function resolutionsOf(path) {
    let m = resolvedImports.get(path);
    if (!m) {
      resolvedImports.set(path, (m = new Map()));
      for (const imp of mods.get(path)?.imports ?? []) m.set(imp.specifier, R.resolve(path, imp.specifier));
    }
    return m;
  }

  // ---- exports and bindings ----------------------------------------------------

  const bindingCache = new Map();
  function bindingsOf(path) {
    if (bindingCache.has(path)) return bindingCache.get(path);
    const m = new Map();
    const attrs = mods.get(path);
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
    const attrs = mods.get(path);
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

  const sym = (path, q) => symbols.get(path)?.get(q) ?? null;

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
  const memberPaths = new Set(paths.filter((path) => {
    const a = mods.get(path);
    return ctx.semantic?.get(path) || (a?.language === LANGUAGE_IDS.TYPESCRIPT && a.refs && a.decl_only);
  }));
  const syn = MEMBER_SYNTAX[LANGUAGE_IDS.TYPESCRIPT];
  let reach = null;
  if (memberPaths.size) {
    // A candidate can be used in any file, including one with no candidate of its own.
    const files = [];
    const typeNames = new Set();
    for (const path of paths) {
      const a = mods.get(path);
      if (a?.language === LANGUAGE_IDS.TYPESCRIPT && a.acc) files.push({ path, attrs: a });
      for (const f of byFile.get(path)) if (f.kind === 'node' && (f.type === 'class' || f.type === 'interface')) typeNames.add(f.name.split('.').pop());
    }
    reach = memberReach(files, typeNames, () => false);
  }

  /** Adds what a file's members say to its internal imports (`aggs`); returns the IMPORTS only a semantic index saw. */
  function memberEdges(path, aggs) {
    const a = mods.get(path);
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
  for (const [path, attrs] of mods) for (const c of attrs.mongo_collections ?? []) if (c.binding) collectionOf.set(`${path}\0${c.binding}`, { ...c, path });

  /**
   * One file's share of the output, by section of `out`, merged in path order below. `deps` holds
   * [name, builtin, line] and `renders` [route id, fact]; the rest hold facts.
   */
  function linkOne(path) {
    const rec = {};
    const add = (k, v) => (rec[k] ??= []).push(v);
    const attrs = mods.get(path);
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
          add('deps', [r.name, r.builtin ? 1 : 0, imp.line]);
        }
        const to = r.t === 'module' ? `module:${r.path}` : `dependency:${r.name}`;
        let agg = edges.get(to);
        if (!agg) {
          agg = { from: `module:${path}`, to, names: new Set(), kinds: new Set(), line: imp.line, path, via: r.via ?? null, internal: r.t === 'module' };
          edges.set(to, agg);
        }
        for (const nm of imp.names) agg.names.add(nm);
        agg.kinds.add(imp.kind);
        agg.line = Math.min(agg.line, imp.line);
      }
      // Preserve import order for both the IMPORTS and TESTS observations.
      const aggs = [...edges.values()].sort((a, b) => cmp(a.to, b.to));
      for (const agg of aggs) {
        const kinds = KIND_ORDER.filter((k) => agg.kinds.has(k));
        const attrs = { names: [...agg.names].sort(), kind: kinds[0], line: agg.line };
        if (kinds.length > 1) attrs.kinds = kinds;
        // `import type` and `export type ... from` are erased at compile time: no runtime edge.
        if (kinds.length === 1 && kinds[0] === 'type') attrs.type_only = true;
        // So is a named import of interfaces and type aliases only, written without `type`.
        const exported = agg.internal ? mods.get(agg.to.slice('module:'.length))?.exports : null;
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
      for (const f of byFile.get(path)) {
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
        if (mods.get(agg.to.slice('module:'.length))?.is_test) continue;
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
    for (const f of byFile.get(path)) {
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
  // unused-member evidence read every file's member accesses and are always linked again. A change
  // to the resolver's configuration (tsconfigs, manifests, bundler aliases) or a semantic index links
  // every file.
  const inc = ctx.incremental;
  let again = null;
  if (inc) {
    const env = digest({ tsconfigs: [...tsconfigs], packages, aliases });
    const listing = directories(files);
    const prev = inc.previous;
    const changed = prev?.env === env && !ctx.semantic?.size ? inc.changed : null;
    if (changed) {
      const moved = [...new Set([...Object.keys(prev.dirs), ...Object.keys(listing)])].filter((d) => prev.dirs[d] !== listing[d]);
      const probed = inc.refsTo(moved.map((d) => `${d}/`));
      const reached = probed && inc.refsTo([...changed, ...probed]);
      if (reached) again = new Set([...changed, ...probed, ...reached, ...memberPaths]);
    }
    inc.save({ env, dirs: listing });
  }
  const kept = again ? inc.files() : new Map();
  const records = new Map();
  const linkedNow = new Map();
  const readNow = new Map();
  for (const path of paths) {
    const prior = again && !again.has(path) ? kept.get(path) : undefined;
    if (prior) {
      records.set(path, unpack(prior, path));
      continue;
    }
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
  if (inc) {
    inc.saveFiles(linkedNow);
    inc.saveRefs(readNow);
    if (ctx.stats) (ctx.stats.link ??= {}).javascript = { relinked: linkedNow.size, files: paths.length };
  }
  for (const a of mods.values()) dropMemberAttrs(a);

  // Merge in the order one pass over every file emits.
  const each = (k, fn) => { for (const [path, rec] of records) for (const v of rec[k] ?? []) fn(v, path); };
  const emit = (f) => { out.push(f); };
  const depNames = new Set();
  each('deps', ([name, builtin, line], path) => {
    if (depNames.has(name)) return;
    depNames.add(name);
    out.push(nodeFact('dependency', name, { name, attrs: builtin ? { external: true, builtin: true } : { external: true } }, P(path, line)));
  });
  each('unresolved', emit);
  each('imports', emit);
  each('semantic', emit);
  const calls = [];
  each('calls', (f) => { calls.push(f); });
  calls.sort((x, y) => cmp(x.type, y.type) || cmp(x.from, y.from) || cmp(x.to, y.to));
  for (const f of calls) out.push(f);
  each('tests', emit);
  const renders = [];
  each('renders', ([id, f], path) => { renders.push({ id, path, f }); });
  renders.sort((a, b) => cmp(a.id, b.id) || cmp(a.path, b.path));
  for (const r of renders) out.push(r.f);
  each('contains', emit);
  each('references', emit);
  const tables = new Set();
  each('mongo', (f) => {
    if (f.kind === 'node') {
      if (tables.has(f.id)) return;
      tables.add(f.id);
    }
    out.push(f);
  });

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
  for (const f of linkFrameworks(ctx.factsByFile, 'javascript@', joinPath, ormSource, (p, line) => P(p, line, 'medium'))) out.push(f);
  return out;
}
