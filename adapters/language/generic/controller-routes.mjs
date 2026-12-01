import { LANGUAGE_IDS } from '../../../runtime/graph/languages.mjs';
import { joinRoute } from '../http-ops.mjs';
import { normPath } from './frameworks.mjs';

const typeKey = (name, arity) => `http.controller:${name}${arity ? `<${arity}>` : ''}`;
const qualified = (ns, name) => ns ? `${ns}.${name}` : name;

export function controllerKeys(http, put) {
  for (const t of http?.controllers ?? []) {
    put(typeKey(qualified(t.ns, t.name), t.arity), [t, t.base ? http.usings : null]);
  }
}

/** Resolve the first class in a controller's base chain that declares a route. */
export function controllerRoutes(paths, sums, visible) {
  const index = new Map();
  const byId = new Map();
  for (const path of paths) {
    for (const t of sums[path]?.http?.controllers ?? []) {
      const key = typeKey(qualified(t.ns, t.name), t.arity);
      const entry = { ...t, path };
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(entry);
      byId.set(t.id, entry);
    }
  }
  const globals = paths.flatMap((p) => sums[p]?.m?.g ?? []);
  function baseOf(t, rec) {
    const [reference, arity] = t.base;
    const usings = [...(sums[t.path]?.http?.usings ?? []), ...globals];
    const lookup = (name) => {
      const key = typeKey(name, arity);
      rec(key);
      return (index.get(key) ?? []).filter((c) => {
        rec(`types:${c.name}`);
        return visible(t.path, c.path, c.name);
      });
    };
    if (reference.startsWith('global::')) return lookup(reference.slice(8));
    const name = reference.replace('::', '.');
    const head = name.split('.')[0];
    const alias = usings.find((i) => i.kind === 'alias' && i.alias === head);
    if (alias) return lookup(alias.spec + name.slice(head.length));

    let ns = t.ns;
    for (;;) {
      const found = lookup(qualified(ns, name));
      if (found.length || !ns) {
        return found.length ? found : [...new Set(usings.filter((i) => i.kind === 'using').flatMap((i) => lookup(qualified(i.spec, name))))];
      }
      ns = ns.slice(0, Math.max(0, ns.lastIndexOf('.')));
    }
  }

  function prefixOf(t, rec) {
    const seen = new Set([t.id]);
    while (t.base) {
      const bases = baseOf(t, rec);
      if (bases.length !== 1) break;
      const base = bases[0];
      if (!base.isClass || seen.has(base.id)) break;
      if (base.prefix !== undefined) return base.prefix;
      seen.add(base.id);
      t = base;
    }
    return '';
  }

  return (endpoints, rec) => {
    const prefixes = new Map();
    return endpoints.map((f) => {
      const { route_controller: { id, action }, ...attrs } = f.attrs;
      const controller = byId.get(id);
      if (controller && !prefixes.has(id)) prefixes.set(id, prefixOf(controller, rec));
      const names = { controller: controller?.name.replace(/Controller$/, '').toLowerCase(), action };
      const path = joinRoute(LANGUAGE_IDS.CSHARP, prefixes.get(id), attrs.path.slice(1), normPath, names);
      const name = `${attrs.method} ${path}`;
      return [f.id, { ...f, id: `endpoint:${name}`, name, attrs: { ...attrs, path } }];
    });
  };
}
