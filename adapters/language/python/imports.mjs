// Resolve Python import syntax against the census and configured source roots.
import { enclosingRoots } from '../../../runtime/core/paths.mjs';
import { sha256 } from '../../../runtime/core/canonical.mjs';
import { LANGUAGE_IDS, extensionsFor } from '../../../runtime/graph/languages.mjs';
import { resolveFlatSiblingImport } from '../generic/imports.mjs';
import { DIST_ALIASES, STDLIB, normalizeDist } from './stdlib.mjs';

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (dir, rest) => (dir ? `${dir}/${rest}` : rest);
const PYTHON_EXTENSIONS = extensionsFor([LANGUAGE_IDS.PYTHON]);
const pythonExtension = (path) => PYTHON_EXTENSIONS.find((extension) => path.endsWith(extension)) ?? null;

/** Dotted module name of a file relative to a source root, or null when not importable. */
function dottedName(rel) {
  const extension = pythonExtension(rel);
  const parts = (extension ? rel.slice(0, -extension.length) : rel).split('/');
  if (parts[parts.length - 1] === '__init__') parts.pop();
  if (!parts.length || parts.some((s) => !/^[A-Za-z_]\w*$/.test(s))) return null;
  return parts.join('.');
}

function importIndex(pyPaths, orderedPaths, roots) {
  const sourceRoots = enclosingRoots(roots);
  const index = new Map(); // dotted -> first path, with an index by root only for ambiguous names
  const tops = new Set();
  for (const path of orderedPaths) {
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

  function resolve(path, a) {
    const bind = new Map();
    const targets = new Map(); // target path -> { names, line }
    const externals = new Map(); // dependency id -> { top, line, stdlib }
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

    const byPath = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
    return { bind: [...bind], targets: [...targets].sort(byPath), externals: [...externals].sort(byPath) };
  }

  return { resolve, firstPath: (dotted) => index.get(dotted)?.path };
}

// Bindings depend on the import list and available paths, including census-only
// targets. Call, inheritance, visibility and SCIP evidence are evaluated anew.
export function pythonImports(incremental, paths, roots) {
  let orderedPaths, layout, previous, index;
  const updates = new Map();
  let modules = 0;
  const resolver = () => index ??= importIndex(paths, orderedPaths ?? [...paths].sort(), roots);
  return {
    forModule(path, attrs) {
      modules++;
      if (!incremental) return resolver().resolve(path, attrs);
      if (!previous) {
        orderedPaths = [...paths].sort();
        layout = sha256(JSON.stringify([1, [...roots].sort(), orderedPaths]));
        previous = incremental.previous?.layout === layout ? incremental.files() : new Map();
      }
      const imports = JSON.stringify(attrs.imports ?? []);
      const kept = previous.get(path);
      if (kept && kept.imports === imports) return kept;
      const resolved = { imports, ...resolver().resolve(path, attrs) };
      updates.set(path, resolved);
      return resolved;
    },
    firstPath(dotted) { return resolver().firstPath(dotted); },
    finish(stats) {
      if (!incremental) return;
      if (modules && stats) (stats.link ??= {}).python = { imports_resolved: updates.size, modules };
      // A layout change discards all old pages, including removal of the last Python file.
      if (updates.size || (!modules && incremental.previous?.layout)) {
        incremental.save({ layout: layout ?? null }, { trackChanges: false });
        incremental.saveFiles(updates);
      }
    },
  };
}
