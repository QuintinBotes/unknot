// Cross-file linking for the Python adapter. Works only from the cached per-file facts with map
// lookups: import resolution against source roots, call targets through import bindings, class
// inheritance, tests and package containment. A re-map links again only the files a change
// reaches (#145).

import { digest } from '../../../runtime/core/canonical.mjs';
import { enclosingRoots } from '../../../runtime/core/paths.mjs';
import { ORM_KEYS, linkFrameworks, ormEvidence } from '../framework-link.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { LANGUAGE_IDS, extensionsFor, languageForPath } from '../../../runtime/graph/languages.mjs';
import { directories, linkedPages, packFact, unpackFact } from '../../../runtime/graph/link-state.mjs';
import { EXTRACTOR, isDjangoConventionPath } from './build.mjs';
import { normalizeRoute } from './frameworks.mjs';
import { MANIFEST_RE, manifestKind } from './manifests.mjs';
import { DIST_ALIASES, STDLIB, normalizeDist } from './stdlib.mjs';
import { resolveFlatSiblingImport } from '../generic/imports.mjs';
import { MEMBER_SYNTAX } from '../generic/member-syntax.mjs';
import { declaredEdge, dropMemberAttrs, memberReach, withSemantic } from '../generic/members.mjs';
import { BoundedMap } from '../../../runtime/core/bounded-map.mjs';

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (dir, rest) => (dir ? `${dir}/${rest}` : rest);
const cleanRoot = (r) => String(r).replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '');
const PYTHON_EXTENSIONS = extensionsFor([LANGUAGE_IDS.PYTHON]);
const pythonExtension = (path) => PYTHON_EXTENSIONS.find((extension) => path.endsWith(extension)) ?? null;
const pythonPath = (base) => `${base}${PYTHON_EXTENSIONS[0]}`;
const mapRecord = (rec, fn) => Object.fromEntries(Object.entries(rec).map(([k, fs]) => [k, fs.map(fn)]));

/** Dotted module name of a file relative to a source root, or null when not importable. */
function dottedName(rel) {
  const extension = pythonExtension(rel);
  const parts = (extension ? rel.slice(0, -extension.length) : rel).split('/');
  if (parts[parts.length - 1] === '__init__') parts.pop();
  if (!parts.length || parts.some((s) => !/^[A-Za-z_]\w*$/.test(s))) return null;
  return parts.join('.');
}

/** The source roots the manifests and options name. */
function rootSet(manifests, options) {
  const roots = new Set(['', 'src']);
  for (const m of manifests) {
    if (m.kind === 'requirements') continue;
    roots.add(m.dir);
    roots.add(join(m.dir, 'src'));
  }
  for (const r of options?.roots ?? []) roots.add(cleanRoot(r));
  return roots;
}
const rootsOf = (manifests, options) => digest([...rootSet(manifests, options)].sort());
const manifestsOf = (parts) => Object.keys(parts).filter((p) => parts[p].pkg).sort().flatMap((p) => parts[p].pkg);

const own = (f) => String(f.provenance?.extractor ?? '').startsWith('python@');
// What needs every module read: route groups, ORM, clients, and view exposure (deduplicated across modules).
const framework = (f) => (f.kind === 'edge' ? f.type === 'EXPOSES' && Boolean(f.attrs?.view) && f.from.startsWith('module:')
  : own(f) && ((f.type === 'module' && ormEvidence(f.attrs))
    || (f.type === 'endpoint' && Boolean(f.attrs?.route_group)) || (f.type === 'contract' && f.attrs?.kind === 'http_client')));

/** What a file adds to what every module's link reads (#145 M4). */
function contribution(path, facts) {
  const c = {};
  let mod = null;
  for (const f of facts) {
    if (framework(f)) c.fw = 1;
    if (f.kind !== 'node') continue;
    if (f.type === 'module' && f.attrs.language === LANGUAGE_IDS.PYTHON) mod = f;
    else if (f.type === 'package' && MANIFEST_RE.test(path)) (c.pkg ??= []).push({ path, dir: dirOf(path), kind: manifestKind(path), packageId: f.id });
  }
  if (mod) {
    const a = mod.attrs;
    c.mod = 1;
    if (a.decl_only) c.member = 1;
    if (a.parse_quality === 'lexical') c.lex = 1;
    if (a.django_convention) c.dj = 1;
    if (a.dotted_strings?.length) c.dotted = a.dotted_strings;
  }
  return Object.keys(c).length ? c : null;
}

// The link-only attributes a full link drops from every file's facts; run on files read after a link that read few (#145 M4).
function finish(path, facts) {
  let mod = null;
  for (const f of facts) {
    if (f.kind !== 'node' || f.type !== 'module' || !f.attrs) continue;
    if (f.attrs.language === LANGUAGE_IDS.PYTHON) mod = f;
    if (own(f)) for (const k of ['route_calls', 'route_mounts', ...ORM_KEYS]) delete f.attrs[k];
  }
  if (mod) dropMemberAttrs(mod.attrs);
}

function pageOf(rec) {
  const seen = new Set();
  return [...(rec.imports ?? []), ...(rec.external ?? []), ...(rec.calls ?? []), ...(rec.tests ?? [])].filter((f) => {
    const key = `${f.type}|${f.from}|${f.to}`;
    return !seen.has(key) && seen.add(key);
  });
}

const unpackPage = (record, path) => pageOf(mapRecord(record, (e) => unpackFact(e, path, EXTRACTOR)));

/**
 * @param {{files: Map<string,object>, factsByFile: Map<string,object[]>, options?: object}} ctx
 * @returns {object[]} link-time graph facts
 */
export function link(ctx) {
  const factsByFile = ctx.factsByFile ?? new Map();
  const out = [];
  const emitted = new Set();
  const mark = ctx.staging?.seen('python:observations');
  const firstObservation = (fact) => {
    const key = fact.kind === 'node' ? fact.id : `${fact.type}|${fact.from}|${fact.to}`;
    if (mark) return mark(key);
    if (emitted.has(key)) return false;
    emitted.add(key);
    return true;
  };
  const emit = (fact) => { if (firstObservation(fact)) out.push(fact); };

  // --- index python modules, symbols and manifests -----------------------------------
  // Each file's facts are read when first needed (#145 M4): a re-map reads the changed files and the
  // modules their links look into. What every module's link reads of the others (manifests, the module
  // set) is kept per file (`contribution`); every file is read when there is no kept state, local
  // semantic coverage, unused-member evidence (member reach reads every module) or framework evidence.
  const inc = ctx.incremental;
  const prev = inc?.previous;
  const modules = ctx.staging ? new BoundedMap(256) : new Map();
  const loadModule = (path, facts) => {
    if (!modules.has(path)) {
      let mod = null;
      for (const f of facts ?? factsByFile.get(path) ?? []) if (f.kind === 'node' && f.type === 'module' && f.attrs.language === LANGUAGE_IDS.PYTHON) mod = f;
      modules.set(path, mod);
    }
    return modules.get(path);
  };
  const moduleOf = (path) => loadModule(path) ?? undefined;
  const semantic = ctx.semantic?.size > 0 && [...factsByFile.keys()].some((path) => ctx.semantic.has(path));
  let parts = null, kept = null, orderedModules;
  if (inc?.changed && prev?.parts && prev.semantic === false && !semantic) {
    parts = { ...prev.parts };
    for (const path of inc.changed) {
      delete parts[path];
      const c = factsByFile.has(path) ? contribution(path, factsByFile.get(path)) : null;
      if (c) parts[path] = c;
    }
    if (rootsOf(manifestsOf(parts), ctx.options) === prev.env && !Object.values(parts).some((c) => c.member || c.fw)) kept = inc.kept?.();
  }
  if (kept) {
    orderedModules = [...kept.index.keys()].filter((p) => !inc.changed.has(p));
    for (const p of inc.changed) if (parts[p]?.mod) orderedModules.push(p);
    orderedModules.sort();
  }
  else {
    parts = {};
    for (const [path, facts] of factsByFile) {
      loadModule(path, facts);
      const c = contribution(path, facts);
      if (c) parts[path] = c;
    }
    orderedModules = Object.keys(parts).filter((p) => parts[p].mod).sort();
  }
  const classNames = new Set();
  let reach = null;
  if (!kept) {
    for (const facts of factsByFile.values()) for (const f of facts) if (f.kind === 'node' && f.type === 'class' && f.attrs?.language === LANGUAGE_IDS.PYTHON) classNames.add(f.name.split('.').pop());
    const accesses = [];
    for (const path of orderedModules) {
      const attrs = moduleOf(path).attrs;
      if (attrs.acc) accesses.push({ path, attrs });
    }
    reach = memberReach(accesses, classNames, () => false);
  }
  const manifests = manifestsOf(parts);
  const pyPaths = new Set(orderedModules);
  for (const [p, entry] of ctx.files ?? []) if ((entry?.language ?? languageForPath(p)?.id) === LANGUAGE_IDS.PYTHON) pyPaths.add(p);

  // --- source roots and the dotted-name index ------------------------------------------
  const layout = inc && digest([...pyPaths]);
  const roots = rootSet(manifests, ctx.options);
  const sourceRoots = enclosingRoots(roots);
  const index = new Map(); // dotted -> first path, with an index by root only for ambiguous names
  const lazyIndex = kept && prev.layout === layout && prev.tops;
  const tops = new Set(lazyIndex || []);
  function addDotted(dotted, path, root) {
    const first = index.get(dotted);
    if (!first) index.set(dotted, { path, root });
    else if (first.root !== root) {
      first.byRoot ??= new Map([[first.root, first.path]]);
      if (!first.byRoot.has(root)) first.byRoot.set(root, path);
    }
  }
  const nameFrom = (path, root) => dottedName(root ? path.slice(root.length + 1) : path);
  if (!lazyIndex) {
    for (const path of [...pyPaths].sort()) for (const root of sourceRoots(path)) {
      const dotted = nameFrom(path, root);
      if (!dotted) continue;
      addDotted(dotted, path, root);
      tops.add(dotted.split('.')[0]);
    }
  }
  function dottedEntry(dotted) {
    if (lazyIndex && !index.has(dotted)) {
      const base = dotted.replaceAll('.', '/');
      const hits = [];
      for (const root of roots) for (const stem of [base, `${base}/__init__`]) for (const extension of PYTHON_EXTENSIONS) {
        const path = join(root, stem + extension);
        if (pyPaths.has(path) && nameFrom(path, root) === dotted) hits.push([path, root]);
      }
      hits.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [path, root] of hits) addDotted(dotted, path, root);
      if (!hits.length) index.set(dotted, null);
    }
    return index.get(dotted);
  }
  // What a file's resolution reads of the module layout (#145): `mod:` a dotted name, `top:` a
  // top-level package, `stem:` a relative or sibling candidate (a path without its extension or
  // `/__init__`). A file added or removed there can change the answer.
  let reads = null;
  const layoutKeys = (path) => {
    const keys = [`stem:${path.slice(0, -pythonExtension(path).length).replace(/(^|\/)__init__$/, '')}`];
    for (const root of sourceRoots(path)) {
      const dotted = dottedName(root ? path.slice(root.length + 1) : path);
      if (dotted) keys.push(`mod:${dotted}`, `top:${dotted.split('.')[0]}`);
    }
    return keys;
  };
  const isTop = (top) => {
    reads?.add(`top:${top}`);
    return tops.has(top);
  };
  const resolveDotted = (dotted, importer) => {
    reads?.add(`mod:${dotted}`);
    const first = dottedEntry(dotted);
    if (!first?.byRoot) return first?.path ?? null;
    const roots = sourceRoots(importer);
    for (let i = roots.length - 1; i >= 0; i--) {
      const hit = first.byRoot.get(roots[i]);
      if (hit) return hit;
    }
    return first.path;
  };
  // A dotted module name is the normal, observed resolution. A bare name can additionally
  // match a sibling when a script runs from that directory; that generic rule is inferred,
  // and never for a standard-library name (`from collections import ...` beside collections.py).
  const resolveAbsolute = (language, dotted, importer) => {
    const path = resolveDotted(dotted, importer);
    if (path) return { path, inferred: false };
    if (STDLIB.has(dotted)) return null;
    reads?.add(`stem:${join(dirOf(importer), dotted)}`);
    return resolveFlatSiblingImport(language, importer, dotted, pyPaths);
  };
  const tryRel = (dir, parts) => {
    const base = join(dir, parts.join('/'));
    reads?.add(`stem:${parts.length ? base : dir}`);
    const stems = parts.length ? [base, `${base}/__init__`] : [join(dir, '__init__')];
    for (const cand of stems.flatMap((stem) => PYTHON_EXTENSIONS.map((extension) => `${stem}${extension}`))) {
      if (pyPaths.has(cand)) return cand;
    }
    return null;
  };

  const lowQuality = (path) => (kept ? Boolean(parts[path]?.lex) : moduleOf(path)?.attrs.parse_quality === 'lexical');
  const pvFor = (path, line, confidence = 'high') => (lowQuality(path)
    ? prov({ source_type: 'inference', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence: 'low' })
    : prov({ source_type: 'ast', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence }));
  const inferredPv = (path, line) => prov({ source_type: 'inference', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence: 'low' });

  // The other files the file being linked reads (#145): it is linked again when one changes.
  let refs = null;

  // --- imports: bindings and their targets, external dependencies ----------------------
  const bindings = ctx.staging ? new BoundedMap(1024) : new Map();
  // Another module's bindings are read only after its symbols (resolveName), which records it in refs.
  function bindingsOf(path) {
    if (bindings.has(path)) return bindings.get(path);
    const mod = moduleOf(path);
    if (!mod) {
      bindings.set(path, null);
      return null;
    }
    reads = new Set();
    const bind = new Map();
    const targets = new Map(); // target path -> { names, line }
    const externals = new Map(); // dependency id -> { top, line, stdlib }
    const a = mod.attrs;
    let cur = {};
    const internal = (target, line, name, inferred = false) => {
      if (target === path) return;
      const t = targets.get(target) ?? { names: [], line, lazy: true, typeOnly: true, inferred: true };
      t.lazy = t.lazy && Boolean(cur.lazy || cur.type_only);
      t.typeOnly = t.typeOnly && Boolean(cur.type_only);
      t.inferred = t.inferred && Boolean(inferred);
      if (name) t.names.push(name);
      targets.set(target, t);
    };
    const external = (top, line) => {
      if (!top) return;
      const stdlib = STDLIB.has(top);
      const id = stdlib ? `dependency:python:${top}` : `dependency:${normalizeDist(DIST_ALIASES[top] ?? top)}`;
      if (!externals.has(id)) externals.set(id, { top, line, stdlib });
    };

    for (const imp of a.imports ?? []) {
      cur = imp;
      const parts = imp.module ? imp.module.split('.') : [];
      if (imp.level > 0) {
        let dir = dirOf(path);
        for (let k = 1; k < imp.level && dir !== null; k++) dir = dir.includes('/') ? dirOf(dir) : dir === '' ? null : '';
        if (dir === null) continue;
        const target = parts.length ? tryRel(dir, parts) : tryRel(dir, []);
        for (const n of imp.names) {
          if (n.name === '*') { if (target) internal(target, imp.line, '*'); continue; }
          const local = n.as ?? n.name;
          const sub = tryRel(dir, [...parts, n.name]);
          if (sub) { bind.set(local, { path: sub, symbol: null }); internal(sub, imp.line, n.name); } else if (target) {
            bind.set(local, { path: target, symbol: n.name });
            internal(target, imp.line, n.name);
          }
        }
        if (!imp.names.length && target) internal(target, imp.line);
        continue;
      }
      if (imp.kind === 'import') {
        let resolvedLen = 0;
        let resolved = null;
        for (let len = parts.length; len > 0; len--) {
          resolved = resolveAbsolute(a.language, parts.slice(0, len).join('.'), path);
          if (resolved) { resolvedLen = len; break; }
        }
        if (!resolved) { if (!isTop(parts[0])) external(parts[0], imp.line); continue; }
        internal(resolved.path, imp.line, null, resolved.inferred);
        if (imp.as && resolvedLen === parts.length) bind.set(imp.as, { path: resolved.path, symbol: null });
        else if (!imp.as) {
          for (let len = 1; len <= resolvedLen; len++) {
            const p = resolveAbsolute(a.language, parts.slice(0, len).join('.'), path);
            if (p) bind.set(parts.slice(0, len).join('.'), { path: p.path, symbol: null });
          }
        }
        continue;
      }
      // from <absolute> import names
      const target = resolveAbsolute(a.language, imp.module, path);
      let any = Boolean(target);
      for (const n of imp.names) {
        if (n.name === '*') { if (target) internal(target.path, imp.line, '*', target.inferred); continue; }
        const local = n.as ?? n.name;
        const sub = resolveAbsolute(a.language, `${imp.module}.${n.name}`, path);
        if (sub) { bind.set(local, { path: sub.path, symbol: null }); internal(sub.path, imp.line, n.name, sub.inferred); any = true; } else if (target) {
          bind.set(local, { path: target.path, symbol: n.name });
          internal(target.path, imp.line, n.name, target.inferred);
        }
      }
      if (!any && !isTop(parts[0])) external(parts[0], imp.line);
      else if (target && !imp.names.length) internal(target.path, imp.line, null, target.inferred);
    }
    const b = { bind, targets, externals, reads };
    reads = null;
    bindings.set(path, b);
    return b;
  }

  // --- name resolution -----------------------------------------------------------------
  // Imports can target census paths without a Python module fact. Build each target's
  // symbol index from all its extractors the first time name resolution needs it.
  const symbols = ctx.staging ? new BoundedMap(1024) : new Map();
  const symbolsOf = (path) => {
    refs?.add(path);
    if (!symbols.has(path)) {
      const names = new Map();
      for (const f of factsByFile.get(path) ?? []) {
        if (f.kind === 'node' && (f.type === 'function' || f.type === 'method' || f.type === 'class')) {
          names.set(f.id.slice(f.id.indexOf('#') + 1), f.id);
        }
      }
      symbols.set(path, names);
    }
    return symbols.get(path);
  };
  const lookup = (path, qual) => symbolsOf(path).get(qual) ?? null;
  /** Where a dotted name used in `path` points: { path, qual } or null. */
  const resolveName = (path, name) => {
    if (symbolsOf(path).has(name)) return { path, qual: name };
    const bind = bindingsOf(path)?.bind;
    if (!bind) return null;
    const parts = name.split('.');
    for (let len = parts.length; len > 0; len--) {
      const b = bind.get(parts.slice(0, len).join('.'));
      if (!b) continue;
      const rest = parts.slice(len);
      const qual = b.symbol ? [b.symbol, ...rest].join('.') : rest.join('.');
      if (!qual) return null;
      return { path: b.path, qual };
    }
    return null;
  };
  const classBases = (path, qual) => {
    const id = lookup(path, qual);
    const node = id ? factsByFile.get(path).find((f) => f.id === id) : null;
    const out2 = [];
    for (const b of node?.attrs.bases ?? []) {
      const r = resolveName(path, b);
      if (r && lookup(r.path, r.qual)?.startsWith('class:')) out2.push(r);
    }
    return out2;
  };
  const findMethod = (path, cls, name, depth = 0) => {
    const own = lookup(path, `${cls}.${name}`);
    if (own) return own;
    if (depth > 5) return null;
    for (const b of classBases(path, cls)) {
      const found = findMethod(b.path, b.qual, name, depth + 1);
      if (found) return found;
    }
    return null;
  };

  /** One module's share of the output, by section: internal and external IMPORTS, CALLS (with EXTENDS and EXPOSES), TESTS. */
  function linkOne(path) {
    const rec = {};
    const add = (k, f) => (rec[k] ??= []).push(f);
    const a = moduleOf(path).attrs;
    const { bind, targets, externals, reads: keys } = bindingsOf(path);
    for (const k of keys) refs?.add(k);
    const moduleId = `module:${path}`;
    const forwarded = new Map();
    if (a.barrel) {
      for (const [exported, { path: target, symbol }] of bind) {
        if (targets.has(target)) (forwarded.get(target) ?? forwarded.set(target, []).get(target)).push([exported, symbol ?? '*']);
      }
    }
    // A type held only through a member nothing reads (members.mjs): every name imported from a
    // module must be such a type, and nothing may import it for its effects or by `*`.
    const sem = ctx.semantic?.get(path) ?? null;
    const found = new Map(); // target path -> what the file's members say
    if (a.refs && a.decl_only && !sem) {
      const bound = new Map();
      for (const [local, b] of bind) {
        if (b.path === path) continue;
        bound.set(b.path, (bound.get(b.path) ?? 0) + 1);
        let h = found.get(b.path);
        if (!h) found.set(b.path, (h = { spec: local, decl: true, members: new Set(), pub: new Set() }));
        if (b.symbol && Object.hasOwn(a.decl_only, local)) {
          for (const m of a.decl_only[local].split(', ')) h.members.add(m);
          if (a.decl_public && Object.hasOwn(a.decl_public, local)) {
            for (const m of a.decl_public[local]) h.pub.add(m);
          }
        } else h.decl = false;
      }
      for (const [target, t] of targets) if (found.has(target) && bound.get(target) !== t.names.length) found.get(target).decl = false;
    }
    const sorted = [...targets].sort((x, y) => (x[0] < y[0] ? -1 : 1));
    const items = sorted.map(([target, t]) => {
      const routes = forwarded.get(target) ?? [];
      if (a.barrel && t.names.includes('*')) routes.push(['*', '*']);
      return {
        to: target,
        line: t.line,
        attrs: { names: [...new Set(t.names)].sort(), line: t.line, ...(t.lazy && { lazy: true }), ...(t.typeOnly && { type_only: true }), ...(t.inferred && { inferred: true, via: 'flat-sibling' }), ...(found.has(target) && declaredEdge(path, found.get(target), a.public_owners ?? {}, reach, MEMBER_SYNTAX.python).attrs),
          ...(routes.length && { barrel_exports: routes }) },
        inferred: t.inferred,
      };
    });
    for (const e of withSemantic(sem, items)) {
      let attrs = e.attrs;
      if (attrs.via === 'type') {
        const { spec, via, ...rest } = attrs;
        attrs = { names: [spec].filter(Boolean), line: e.line, ...rest };
      }
      add('imports', edgeFact('IMPORTS', moduleId, `module:${e.to}`, attrs, e.semantic
        ? prov({ source_type: 'lsp', source_ref: `${path}:${e.line}`, extractor: EXTRACTOR, confidence: 'high' })
        : e.inferred ? inferredPv(path, e.line) : pvFor(path, e.line)));
    }
    for (const [id, e] of [...externals].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      refs?.add(`dep:${id}`);
      add('external', edgeFact('IMPORTS', moduleId, id, { line: e.line, external: true, stdlib: e.stdlib }, pvFor(path, e.line)));
    }

    // --- CALLS, EXTENDS, Django view exposure ------------------------------------------
    for (const f of factsByFile.get(path)) {
      if (f.kind === 'node' && (f.type === 'function' || f.type === 'method')) {
        const cls = f.attrs.class;
        for (const call of f.attrs.calls ?? []) {
          let target = null;
          const parts = call.split('.');
          if ((parts[0] === 'self' || parts[0] === 'cls') && parts.length === 2 && cls) {
            target = findMethod(path, cls, parts[1]);
          } else {
            const r = resolveName(path, call);
            if (r) target = lookup(r.path, r.qual);
          }
          if (target && target !== f.id && !target.startsWith('class:')) {
            add('calls', edgeFact('CALLS', f.id, target, { callee: call }, pvFor(path, f.attrs.start_line, 'medium')));
          }
        }
      } else if (f.kind === 'node' && f.type === 'class') {
        for (const b of f.attrs.bases ?? []) {
          const r = resolveName(path, b);
          const target = r ? lookup(r.path, r.qual) : null;
          if (target?.startsWith('class:') && target !== f.id) {
            add('calls', edgeFact('EXTENDS', f.id, target, { base: b }, pvFor(path, f.attrs.start_line)));
          }
        }
      } else if (f.kind === 'edge' && f.type === 'EXPOSES' && f.attrs.view && f.from.startsWith('module:')) {
        const r = resolveName(path, f.attrs.view);
        const target = r ? lookup(r.path, r.qual) : null;
        if (target) add('calls', edgeFact('EXPOSES', target, f.to, { framework: f.attrs.framework }, f.provenance));
      }
    }

    // --- TESTS -------------------------------------------------------------------------
    if (a.is_test) {
      for (const [target] of sorted) {
        refs?.add(target);
        if (moduleOf(target)?.attrs.is_test) continue;
        add('tests', edgeFact('TESTS', moduleId, `module:${target}`, {}, pvFor(path, 1)));
      }
    }
    return rec;
  }

  // Incremental (#145): each module's share of the output is kept with what it read (link_refs):
  // the files whose symbols or bindings it looked up, and the layout keys its resolution read. A
  // module is linked again when it changed, when a file it read changed or was linked again for a
  // layout key, or when a file came or went where its resolution looked. Modules with unused-member
  // evidence read every module's member accesses and are always linked again. A change to the
  // source roots or a semantic index links every module.
  let again = null;
  const env = rootsOf(manifests, ctx.options);
  const listing = inc ? (prev?.layout === layout ? prev.dirs : directories(pyPaths)) : null;
  if (inc) {
    const changed = prev?.env === env && prev.semantic === false && !semantic ? inc.changed : null;
    if (changed) {
      const moved = prev.dirs === listing ? new Set() : new Set([...Object.keys(prev.dirs), ...Object.keys(listing)].filter((d) => prev.dirs[d] !== listing[d]));
      const probed = inc.refsTo([...changed].filter((p) => pythonExtension(p) && moved.has(dirOf(p))).flatMap(layoutKeys));
      const reached = probed && inc.refsTo([...changed, ...probed]);
      if (reached) again = new Set([...changed, ...probed, ...reached, ...(kept ? [] : orderedModules.filter((p) => moduleOf(p).attrs.decl_only))]);
    }
  }
  // One row per module (`single`): read each kept module's result by path (#567).
  const keptRecs = again && !kept ? inc.kept?.() : null;
  if (kept && again) for (const p of orderedModules) if (!kept.index.has(p)) again.add(p);
  const records = ctx.staging?.records('python:records') ?? new Map();
  const linkedNow = ctx.staging?.records('python:packed') ?? new Map();
  const readNow = ctx.staging?.records('python:refs') ?? new Map();
  const linkPaths = kept && again ? [...again].filter((p) => parts[p]?.mod).sort() : orderedModules;
  for (const path of linkPaths) {
    const prior = keptRecs && !again.has(path) ? keptRecs.get(path) : undefined;
    if (prior) {
      records.set(path, mapRecord(prior, (e) => unpackFact(e, path, EXTRACTOR)));
      continue;
    }
    refs = inc ? new Set() : null;
    const rec = linkOne(path);
    records.set(path, rec);
    if (!inc) continue;
    refs.delete(path);
    linkedNow.set(path, mapRecord(rec, (f) => packFact(f, path, EXTRACTOR)));
    readNow.set(path, [...refs]);
  }
  refs = null;
  for (const m of modules.values()) if (m) dropMemberAttrs(m.attrs);
  if (kept) factsByFile.finish?.(finish);

  if (kept && again) {
    // Only the modules linked now are in memory: the others' shares are pages read when projection needs them.
    const keptRec = (path) => {
      const r = kept.get(path);
      if (!r) throw new Error(`the kept Python link of ${path} changed during the map: map again`);
      return mapRecord(r, (e) => unpackFact(e, path, EXTRACTOR));
    };
    out.pages = new Map();
    const counts = new Map();
    for (const [path, rec] of records) {
      const page = pageOf(rec);
      counts.set(path, page.length);
      if (page.length) out.pages.set(path, ctx.staging ? records.reader(path, pageOf) : () => page);
    }
    out.pages = linkedPages(out.pages, kept, again, 'Python', unpackPage);
    // Each dependency node from the first module that imports it.
    const deps = { ...prev.deps };
    const gone = again;
    const names = new Set();
    const externalsOf = (path) => (records.get(path) ?? keptRec(path)).external ?? [];
    for (const p of gone) {
      if (kept.index.has(p)) for (const f of keptRec(p).external ?? []) names.add(f.to);
      for (const f of records.get(p)?.external ?? []) names.add(f.to);
    }
    for (const id of names) {
      delete deps[id];
      let first = [...records].find(([, rec]) => rec.external?.some((f) => f.to === id))?.[0];
      for (const p of inc.refsTo([`dep:${id}`]) ?? []) if (!gone.has(p) && !(first <= p)) first = p;
      if (first === undefined) continue;
      const i = externalsOf(first).findIndex((f) => f.to === id);
      const f = externalsOf(first)[i];
      deps[id] = [first, f.attrs.stdlib ? 1 : 0, f.attrs.line, i];
    }
    for (const [id, [path, stdlib, line]] of Object.entries(deps).sort(([, a], [, b]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[3] - b[3]))) {
      const name = id.slice('dependency:'.length);
      emit(nodeFact('dependency', name, { name, attrs: { ecosystem: stdlib ? 'python-stdlib' : 'pypi' } }, pvFor(path, line)));
    }
    inc.save({ env, dirs: listing, layout, tops: [...tops], parts, deps, semantic });
    inc.saveFiles(linkedNow, counts);
  } else {
    // Merge in the order one pass over every module emits. A module's own facts are its page: projection
    // keeps them while the module is not linked again (#145 M4).
    out.pages = new Map();
    const stagedPages = ctx.staging && !ctx.importsReadGraph;
    const kinds = ['imports', 'calls', 'tests'];
    const batches = stagedPages ? kinds.map((kind) => ctx.staging.records(`python:page:${kind}`)) : null;
    const pageCounts = new Map();
    let page = [];
    const savePage = (batch, path) => {
      if (!page.length) return;
      batches[batch].set(path, page);
      pageCounts.set(path, (pageCounts.get(path) ?? 0) + page.length);
      page = [];
    };
    const emitAt = (f, path) => {
      if (!firstObservation(f)) return;
      if (stagedPages) page.push(f);
      else {
        out.push(f);
        (out.pages.get(path) ?? out.pages.set(path, []).get(path)).push(f);
      }
    };
    const deps = {};
    for (const path of orderedModules) {
      const rec = records.get(path);
      for (const f of rec.imports ?? []) emitAt(f, path);
      (rec.external ?? []).forEach((f, i) => {
        const name = f.to.slice('dependency:'.length);
        deps[f.to] ??= [path, f.attrs.stdlib ? 1 : 0, f.attrs.line, i];
        emit(nodeFact('dependency', name, { name, attrs: { ecosystem: f.attrs.stdlib ? 'python-stdlib' : 'pypi' } }, pvFor(path, f.attrs.line)));
        emitAt(f, path);
      });
      if (stagedPages) savePage(0, path);
    }
    for (let i = 1; i < kinds.length; i++) {
      for (const path of orderedModules) {
        for (const f of records.get(path)[kinds[i]] ?? []) emitAt(f, path);
        if (stagedPages) savePage(i, path);
      }
    }
    if (stagedPages) {
      for (const path of pageCounts.keys()) out.pages.set(path, () => batches.flatMap((batch) => batch.get(path) ?? []));
    }
    if (inc) {
      inc.save({ env, dirs: listing, layout, tops: [...tops], parts, deps, semantic });
      inc.saveFiles(linkedNow, stagedPages ? pageCounts : new Map([...linkedNow.keys()].map((p) => [p, out.pages.get(p)?.length ?? 0])));
    }
  }
  if (inc) {
    inc.saveRefs(readNow);
    if (ctx.stats) (ctx.stats.link ??= {}).python = { relinked: linkedNow.size, files: orderedModules.length };
  }

  // --- Django conventions that need the project layout (manage.py, sibling apps.py) ------
  const managePath = pythonPath('manage');
  const appsPath = pythonPath('apps');
  const hasManage = [...pyPaths].some((p) => p === managePath || p.endsWith(`/${managePath}`));
  for (const path of orderedModules) {
    if (parts[path]?.dj || !isDjangoConventionPath(path)) continue;
    const base = path.slice(path.lastIndexOf('/') + 1);
    const sibling = [appsPath, pythonPath('admin'), pythonPath('models'), pythonPath('urls')].includes(base) && pyPaths.has(join(dirOf(path), appsPath));
    if (hasManage || sibling) emit(nodeFact('module', path, { name: path, path, attrs: { django_convention: true } }, pvFor(path, 1, 'medium')));
  }

  // --- package containment ---------------------------------------------------------------
  const rank = { pyproject: 0, 'setup.cfg': 1, 'setup.py': 2 };
  const byDir = new Map();
  for (const m of manifests) {
    if (!(m.kind in rank)) continue;
    const cur = byDir.get(m.dir);
    if (!cur || rank[m.kind] < rank[cur.kind]) byDir.set(m.dir, m);
  }
  const packageRoots = enclosingRoots(byDir);
  for (const path of byDir.size ? orderedModules : []) {
    const dir = packageRoots(path).at(-1);
    if (dir === undefined) continue;
    emit(edgeFact('CONTAINS', byDir.get(dir).packageId, `module:${path}`, {}, pvFor(path, 1)));
  }
  // Modules named by dotted path in strings (settings such as DRF authentication classes,
  // Celery task routes, entry-point tables): referenced, though nothing imports them.
  for (const path of orderedModules) {
    for (const ref of parts[path]?.dotted ?? []) {
      const parts = ref.split('.');
      for (let n = parts.length; n >= 2; n--) {
        const target = dottedEntry(parts.slice(0, n).join('.'))?.path;
        if (target && target !== path) {
          emit(edgeFact('REFERENCES', `module:${path}`, `module:${target}`, { via: 'dotted string' }, prov({ source_type: 'ast', source_ref: `${path}:1`, extractor: EXTRACTOR, confidence: 'medium' })));
          break;
        }
      }
    }
  }
  const source = (p, line) => prov({ source_type: 'inference', source_ref: `${p}:${line}`, extractor: EXTRACTOR, confidence: 'medium' });
  // With no framework evidence (`contribution`), linking frameworks would only drop route attributes (`finish`).
  if (!kept && (!ctx.staging || Object.values(parts).some((c) => c.fw))) {
    for (const f of linkFrameworks(factsByFile, 'python@', normalizeRoute, source, source, { attrs: (orm, model) => ({ columns: [], orm, model }) })) emit(f);
  }
  if (ctx.staging && !kept) factsByFile.finish(finish);
  return out;
}
