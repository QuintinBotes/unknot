// Cross-file linking for the Python adapter. Recomputed on every map from the cached
// per-file facts, so it only does map lookups: import resolution against source roots,
// call targets through import bindings, class inheritance, tests and package containment.

import { enclosingRoots } from '../../../runtime/core/paths.mjs';
import { linkFrameworks } from '../framework-link.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { LANGUAGE_IDS, extensionsFor, languageForPath } from '../../../runtime/graph/languages.mjs';
import { EXTRACTOR, isDjangoConventionPath } from './build.mjs';
import { normalizeRoute } from './frameworks.mjs';
import { MANIFEST_RE, manifestKind } from './manifests.mjs';
import { DIST_ALIASES, STDLIB, normalizeDist } from './stdlib.mjs';
import { resolveFlatSiblingImport } from '../generic/imports.mjs';
import { MEMBER_SYNTAX } from '../generic/member-syntax.mjs';
import { declaredEdge, dropMemberAttrs, memberReach, withSemantic } from '../generic/members.mjs';

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (dir, rest) => (dir ? `${dir}/${rest}` : rest);
const cleanRoot = (r) => String(r).replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '');
const PYTHON_EXTENSIONS = extensionsFor([LANGUAGE_IDS.PYTHON]);
const pythonExtension = (path) => PYTHON_EXTENSIONS.find((extension) => path.endsWith(extension)) ?? null;
const pythonPath = (base) => `${base}${PYTHON_EXTENSIONS[0]}`;

/** Dotted module name of a file relative to a source root, or null when not importable. */
function dottedName(rel) {
  const extension = pythonExtension(rel);
  const parts = (extension ? rel.slice(0, -extension.length) : rel).split('/');
  if (parts[parts.length - 1] === '__init__') parts.pop();
  if (!parts.length || parts.some((s) => !/^[A-Za-z_]\w*$/.test(s))) return null;
  return parts.join('.');
}

/**
 * @param {{files: Map<string,object>, factsByFile: Map<string,object[]>, options?: object}} ctx
 * @returns {object[]} link-time graph facts
 */
export function link(ctx) {
  const factsByFile = ctx.factsByFile ?? new Map();
  const out = [];
  const emitted = new Set();
  const emit = (fact) => {
    const key = fact.kind === 'node' ? fact.id : `${fact.type}|${fact.from}|${fact.to}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    out.push(fact);
  };

  // --- index python modules, symbols and manifests -----------------------------------
  const modules = new Map(); // path -> module fact
  const classNames = new Set();
  const manifests = []; // { path, dir, kind, packageId }
  for (const [path, facts] of factsByFile) {
    for (const f of facts) {
      if (f.kind !== 'node') continue;
      if (f.type === 'class' && f.attrs?.language === LANGUAGE_IDS.PYTHON) classNames.add(f.name.split('.').pop());
      if (f.type === 'module' && f.attrs.language === LANGUAGE_IDS.PYTHON) modules.set(path, f);
      else if (f.type === 'package' && MANIFEST_RE.test(path)) {
        manifests.push({ path, dir: dirOf(path), kind: manifestKind(path), packageId: f.id });
      }
    }
  }
  const orderedModules = [...modules.keys()].sort();
  const memberFiles = [...modules].filter(([, m]) => m.attrs.acc).map(([path, m]) => ({ path, attrs: m.attrs }));
  const reach = memberReach(memberFiles, classNames, () => false);
  const pyPaths = new Set([...modules.keys()]);
  for (const p of ctx.files?.keys?.() ?? []) if (languageForPath(p)?.id === LANGUAGE_IDS.PYTHON) pyPaths.add(p);

  // --- source roots and the dotted-name index ------------------------------------------
  const roots = new Set(['', 'src']);
  for (const m of manifests) {
    if (m.kind === 'requirements') continue;
    roots.add(m.dir);
    roots.add(join(m.dir, 'src'));
  }
  for (const r of ctx.options?.roots ?? []) roots.add(cleanRoot(r));
  const sourceRoots = enclosingRoots(roots);
  const index = new Map(); // dotted -> first path, with an index by root only for ambiguous names
  const tops = new Set();
  for (const path of [...pyPaths].sort()) {
    for (const root of sourceRoots(path)) {
      const dotted = dottedName(root ? path.slice(root.length + 1) : path);
      if (!dotted) continue;
      const first = index.get(dotted);
      if (!first) index.set(dotted, { path, root });
      else if (first.root !== root) {
        first.byRoot ??= new Map([[first.root, first.path]]);
        if (!first.byRoot.has(root)) first.byRoot.set(root, path);
      }
      tops.add(dotted.split('.')[0]);
    }
  }
  const resolveDotted = (dotted, importer) => {
    const first = index.get(dotted);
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
    return STDLIB.has(dotted) ? null : resolveFlatSiblingImport(language, importer, dotted, pyPaths);
  };
  const tryRel = (dir, parts) => {
    const base = join(dir, parts.join('/'));
    const stems = parts.length ? [base, `${base}/__init__`] : [join(dir, '__init__')];
    for (const cand of stems.flatMap((stem) => PYTHON_EXTENSIONS.map((extension) => `${stem}${extension}`))) {
      if (pyPaths.has(cand)) return cand;
    }
    return null;
  };

  const lowQuality = (path) => modules.get(path)?.attrs.parse_quality === 'lexical';
  const pvFor = (path, line, confidence = 'high') => (lowQuality(path)
    ? prov({ source_type: 'inference', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence: 'low' })
    : prov({ source_type: 'ast', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence }));
  const inferredPv = (path, line) => prov({ source_type: 'inference', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence: 'low' });

  // --- imports: bindings, IMPORTS edges, external dependencies ---------------------------
  const bindings = new Map(); // path -> Map<name, { path, symbol }>
  const importedModules = new Map(); // test path -> sorted import targets
  for (const path of orderedModules) {
    const mod = modules.get(path);
    const bind = new Map();
    bindings.set(path, bind);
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

    for (const imp of mod.attrs.imports ?? []) {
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
        if (!resolved) { if (!tops.has(parts[0])) external(parts[0], imp.line); continue; }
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
      if (!any && !tops.has(parts[0])) external(parts[0], imp.line);
      else if (target && !imp.names.length) internal(target.path, imp.line, null, target.inferred);
    }

    const moduleId = `module:${path}`;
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
    if (a.is_test) importedModules.set(path, sorted.map(([target]) => target));
    const items = sorted.map(([target, t]) => ({
      to: target,
      line: t.line,
      attrs: { names: [...new Set(t.names)].sort(), line: t.line, ...(t.lazy && { lazy: true }), ...(t.typeOnly && { type_only: true }), ...(t.inferred && { inferred: true, via: 'flat-sibling' }), ...(found.has(target) && declaredEdge(path, found.get(target), a.public_owners ?? {}, reach, MEMBER_SYNTAX.python).attrs) },
      inferred: t.inferred,
    }));
    for (const e of withSemantic(sem, items)) {
      let attrs = e.attrs;
      if (attrs.via === 'type') {
        const { spec, via, ...rest } = attrs;
        attrs = { names: [spec].filter(Boolean), line: e.line, ...rest };
      }
      emit(edgeFact('IMPORTS', moduleId, `module:${e.to}`, attrs, e.semantic
        ? prov({ source_type: 'lsp', source_ref: `${path}:${e.line}`, extractor: EXTRACTOR, confidence: 'high' })
        : e.inferred ? inferredPv(path, e.line) : pvFor(path, e.line)));
    }
    dropMemberAttrs(a);
    for (const [id, e] of [...externals].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      emit(nodeFact('dependency', id.slice('dependency:'.length), {
        name: id.slice('dependency:'.length),
        attrs: { ecosystem: e.stdlib ? 'python-stdlib' : 'pypi' },
      }, pvFor(path, e.line)));
      emit(edgeFact('IMPORTS', moduleId, id, { line: e.line, external: true, stdlib: e.stdlib }, pvFor(path, e.line)));
    }
  }

  // --- Django conventions that need the project layout (manage.py, sibling apps.py) ------
  const managePath = pythonPath('manage');
  const appsPath = pythonPath('apps');
  const hasManage = [...pyPaths].some((p) => p === managePath || p.endsWith(`/${managePath}`));
  for (const [path, mod] of modules) {
    if (mod.attrs.django_convention || !isDjangoConventionPath(path)) continue;
    const base = path.slice(path.lastIndexOf('/') + 1);
    const sibling = [appsPath, pythonPath('admin'), pythonPath('models'), pythonPath('urls')].includes(base) && pyPaths.has(join(dirOf(path), appsPath));
    if (hasManage || sibling) emit(nodeFact('module', path, { name: path, path, attrs: { django_convention: true } }, pvFor(path, 1, 'medium')));
  }

  // --- name resolution -----------------------------------------------------------------
  // Imports can target census paths without a Python module fact. Build each target's
  // symbol index from all its extractors the first time name resolution needs it.
  const symbols = new Map();
  const symbolsOf = (path) => {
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
    const bind = bindings.get(path);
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

  // --- CALLS, EXTENDS, Django view exposure --------------------------------------------
  for (const path of orderedModules) {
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
            emit(edgeFact('CALLS', f.id, target, { callee: call }, pvFor(path, f.attrs.start_line, 'medium')));
          }
        }
      } else if (f.kind === 'node' && f.type === 'class') {
        for (const b of f.attrs.bases ?? []) {
          const r = resolveName(path, b);
          const target = r ? lookup(r.path, r.qual) : null;
          if (target?.startsWith('class:') && target !== f.id) {
            emit(edgeFact('EXTENDS', f.id, target, { base: b }, pvFor(path, f.attrs.start_line)));
          }
        }
      } else if (f.kind === 'edge' && f.type === 'EXPOSES' && f.attrs.view && f.from.startsWith('module:')) {
        const r = resolveName(path, f.attrs.view);
        const target = r ? lookup(r.path, r.qual) : null;
        if (target) emit(edgeFact('EXPOSES', target, f.to, { framework: f.attrs.framework }, f.provenance));
      }
    }
  }

  // --- TESTS ---------------------------------------------------------------------------
  for (const [path, mod] of modules) {
    if (!mod.attrs.is_test) continue;
    for (const target of importedModules.get(path)) {
      if (modules.get(target)?.attrs.is_test) continue;
      emit(edgeFact('TESTS', `module:${path}`, `module:${target}`, {}, pvFor(path, 1)));
    }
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
  for (const path of orderedModules) {
    const dir = packageRoots(path).at(-1);
    if (dir === undefined) continue;
    emit(edgeFact('CONTAINS', byDir.get(dir).packageId, `module:${path}`, {}, pvFor(path, 1)));
  }
  // Modules named by dotted path in strings (settings such as DRF authentication classes,
  // Celery task routes, entry-point tables): referenced, though nothing imports them.
  for (const [path, mod] of modules) {
    for (const ref of mod.attrs?.dotted_strings ?? []) {
      const parts = ref.split('.');
      for (let n = parts.length; n >= 2; n--) {
        const target = index.get(parts.slice(0, n).join('.'))?.path;
        if (target && target !== path) {
          emit(edgeFact('REFERENCES', `module:${path}`, `module:${target}`, { via: 'dotted string' }, prov({ source_type: 'ast', source_ref: `${path}:1`, extractor: EXTRACTOR, confidence: 'medium' })));
          break;
        }
      }
    }
  }
  const source = (p, line) => prov({ source_type: 'inference', source_ref: `${p}:${line}`, extractor: EXTRACTOR, confidence: 'medium' });
  for (const f of linkFrameworks(factsByFile, 'python@', normalizeRoute, source, source, { attrs: (orm, model) => ({ columns: [], orm, model }) })) emit(f);
  return out;
}
