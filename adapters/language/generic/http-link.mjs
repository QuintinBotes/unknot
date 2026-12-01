import { routeGroups, serverInterfaces } from '../http-ops.mjs';
import { controllerKeys, controllerRoutes } from './controller-routes.mjs';
import { normPath } from './frameworks.mjs';

const PREFIX = 'generic@';
const own = (f) => String(f.provenance?.extractor ?? '').startsWith(PREFIX);
const provenance = { extractor: PREFIX };
const bare = (n) => String(n).replace(/<.*$/, '').split(/[.:]/).pop();
const dir = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const add = (map, key, value) => (map.get(key) ?? map.set(key, []).get(key)).push(value);
const grouped = (f) => f.kind === 'node' && f.type === 'endpoint' && f.attrs?.route_group && own(f);
const controllerEndpoint = (f) => f.kind === 'node' && f.type === 'endpoint' && f.attrs?.route_controller && own(f);
const ordered = (pages) => new Map([...pages].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
// A plain router argument contributes an empty prefix. It is distinct from an expression
// the extractor could not read as a router argument (null).
const packRef = (ref) => ref === null ? null : ref.p || ref.o || ref.u ? [ref.p, ref.o, ref.u] : 0;
const unpackRef = (ref) => {
  if (ref === null) return null;
  const [p, o, u] = ref || ['', null, false];
  return { p, o, u };
};

/** The inputs to the HTTP passes, excluding facts only needed to rewrite their own file. */
export function httpSummary(facts) {
  const defs = new Set();
  const opens = [];
  const clients = [];
  const classes = new Set();
  const types = [];
  let calls, mounts, controllers, usings;
  for (const f of facts) {
    if (f.kind !== 'node' || !own(f)) continue;
    const a = f.attrs;
    if (f.type === 'module') {
      calls = a.route_calls?.map((c) => [c.fn, packRef(c.r), c.a.map(packRef)]);
      mounts = a.route_mounts;
      if (a.controller_routes) {
        controllers = a.controller_routes;
        usings = a.imports?.filter((i) => i.kind === 'using' || i.kind === 'alias').map(({ spec, kind, alias }) => ({ spec, kind, ...(alias && { alias }) }));
      }
    } else if (f.type === 'function' || f.type === 'method') defs.add(String(f.name).split('.').pop());
    else if (f.type === 'endpoint' && a.route_group) opens.push(a.route_group);
    else if (f.type === 'contract' && a.kind === 'http_client') clients.push(f);
    else if (f.type === 'class' || f.type === 'interface') {
      const bases = f.type === 'class' ? [...new Set([a.extends, a.implements, a.bases].flatMap((l) => [].concat(l ?? []).map(bare)))] : [];
      if (bases.length) classes.add(f.id);
      types.push([f.id, f.type, f.name, bases]);
    }
  }
  const children = new Map();
  const exposes = new Set();
  if (classes.size) for (const f of facts) {
    if (f.kind !== 'edge' || !own(f)) continue;
    if (f.type === 'CONTAINS' && classes.has(f.from)) add(children, f.from, f.to);
    if (f.type === 'EXPOSES') exposes.add(f.from);
  }
  for (const t of types) if (children.has(t[0])) t.push(children.get(t[0]).map((id) => [id, exposes.has(id)]));
  if (!calls?.length && !mounts?.length && !defs.size && !opens.length && !clients.length && !types.length && !controllers) return null;
  return {
    ...(calls?.length && { calls }), ...(mounts?.length && { mounts }),
    ...(defs.size && { defs: [...defs] }), ...(opens.length && { opens }),
    ...(types.length && { types }), ...(clients.length && { clients }),
    ...(controllers && { controllers, usings }),
  };
}

const paramKey = (fn) => `http.route.param:${fn}`;
const exportKey = (name) => `http.route.export:${name}`;
const typeKey = (name) => `http.type:${name}`;
const implKey = (name) => `http.impl:${name}`;
const clientKey = (name) => `http.client:${name}`;

/** The same keys are used for old/new summary diffs and by the HTTP lookups. */
export function httpKeys(http, put) {
  controllerKeys(http, put);
  for (const fn of http?.defs ?? []) put(paramKey(fn), 1);
  for (const c of http?.calls ?? []) put(paramKey(c[0]), c);
  for (const m of http?.mounts ?? []) put(exportKey(m.name), m);
  for (const open of http?.opens ?? []) if (open.kind === 'export') put(exportKey(open.name), 1);
  for (const t of http?.types ?? []) {
    put(typeKey(bare(t[2])), t[0]);
    for (const base of t[3]) put(implKey(base), t);
  }
  for (const c of http?.clients ?? []) put(clientKey(bare(c.name)), c);
}

/** Index providers by the keys the shared HTTP passes can read. */
export function httpLinker(paths, sums, source, visible) {
  let routeIndex, clientIndex, linkControllers;
  function indexRoutes() {
    const calls = new Map(), defs = new Map(), mounts = new Map(), exports = new Map();
    for (const path of paths) {
      const h = sums[path]?.http;
      for (const fn of h?.defs ?? []) add(defs, fn, path);
      for (const call of h?.calls ?? []) add(calls, call[0], [path, call]);
      for (const mount of h?.mounts ?? []) add(mounts, mount.name, [path, mount]);
      for (const open of h?.opens ?? []) if (open.kind === 'export') add(exports, open.name, path);
    }
    return { calls, defs, mounts, exports };
  }
  function indexClients() {
    const types = new Map(), impls = new Map();
    for (const path of paths) for (const t of sums[path]?.http?.types ?? []) {
      add(types, bare(t[2]), [path, t]);
      for (const base of t[3]) add(impls, base, [path, t]);
    }
    return { types, impls };
  }

  function resolveRoutes(path, facts, rec) {
    const { calls, defs, mounts, exports } = (routeIndex ??= indexRoutes());
    const endpoints = facts.filter(grouped);
    const inputs = new Map();
    const seen = new Set();
    const input = (p) => inputs.get(p) ?? inputs.set(p, { defs: new Set(), calls: new Set(), mounts: new Set(), exports: new Set() }).get(p);
    // Include all providers for each lookup, and follow the selected argument when it
    // forwards another parameter. Repeated lookups need only one copy of their inputs.
    const pending = endpoints.map((f) => [path, f.attrs.route_group]);
    while (pending.length) {
      const [from, open] = pending.pop();
      const { kind, fn, index, ext, name } = open;
      const key = JSON.stringify([from, kind, fn, index, ext, name]);
      if (seen.has(key)) continue;
      seen.add(key);
      const follow = (p, ref) => { if (ref?.o) pending.push([p, ref.o]); };
      if (kind === 'param') {
        rec(paramKey(fn));
        const declared = defs.get(fn) ?? [];
        for (const p of declared) input(p).defs.add(fn);
        for (const [p, call] of calls.get(fn) ?? []) {
          input(p).calls.add(call);
          if (declared.length > 1 && p !== from && dir(p) !== dir(from)) continue;
          const [, receiver, args] = call;
          const ref = ext && receiver !== null ? (index === 0 ? receiver : args[index - 1]) : args[index];
          if (ref?.[1]) pending.push([p, ref[1]]);
        }
      } else {
        rec(exportKey(name));
        for (const p of exports.get(name) ?? []) input(p).exports.add(name);
        for (const [p, m] of mounts.get(name) ?? []) {
          input(p).mounts.add(m);
          follow(p, m);
        }
      }
    }
    // Let the shared pass compute the replacement nodes and edge targets in its usual
    // order. Position tags and probe edges identify the original facts after it rewrites them.
    const ids = [...new Set(endpoints.map((f) => f.id))];
    const probes = ids.map((to, i) => ({ kind: 'edge', provenance, to, origin: i }));
    const pages = new Map([[path, [...endpoints.map((f, origin) => ({ ...f, origin })), ...probes]]]);
    for (const [p, a] of inputs) {
      pages.set(p, [
        ...(pages.get(p) ?? []),
        { kind: 'node', type: 'module', provenance, attrs: {
          route_calls: [...a.calls].map(([fn, r, args]) => ({ fn, r: unpackRef(r), a: args.map(unpackRef) })),
          route_mounts: [...a.mounts],
        } },
        ...[...a.defs].map((name) => ({ kind: 'node', type: 'function', provenance, name })),
        ...(p === path ? [] : [...a.exports].map((name) => ({ kind: 'node', type: 'endpoint', provenance, attrs: { route_group: { kind: 'export', name }, method: '', path: '' } }))),
      ]);
    }
    const work = ordered(pages);
    routeGroups(work, PREFIX, normPath);
    const nodes = endpoints.map(() => []);
    const targets = ids.map((id) => [id, []]);
    for (const { origin, ...f } of work.get(path)) {
      if (origin === undefined) continue;
      if (f.kind === 'node') nodes[origin].push(f);
      else targets[origin][1].push(f.to);
    }
    return { nodes, targets };
  }

  function resolveClients(path, facts, clients, rec) {
    const { types, impls } = (clientIndex ??= indexClients());
    const byPath = new Map();
    for (const c of clients) {
      const name = bare(c.name);
      rec(typeKey(name));
      rec(implKey(name));
      for (const [p, t] of [...(types.get(name) ?? []), ...(impls.get(name) ?? [])]) {
        if (p !== path) (byPath.get(p) ?? byPath.set(p, new Set()).get(p)).add(t);
      }
    }
    const pages = new Map([[path, facts]]);
    for (const [p, ts] of byPath) {
      const page = [];
      // The order of implementers is the extraction order, including when a class
      // implements several client interfaces.
      for (const t of sums[p].http.types) {
        if (!ts.has(t)) continue;
        const [id, type, name, bases, children] = t;
        page.push({ kind: 'node', type, id, name, path: p, attrs: { bases }, provenance });
        for (const [to, exposed] of children ?? []) {
          page.push({ kind: 'edge', type: 'CONTAINS', from: id, to, provenance });
          if (exposed) page.push({ kind: 'edge', type: 'EXPOSES', from: to, provenance });
        }
      }
      pages.set(p, page);
    }
    const work = ordered(pages);
    const linked = serverInterfaces(work, PREFIX, source);
    if (work.get(path) === facts) return {};
    const kept = new Set(work.get(path).map((f) => f.id));
    return { dropped: clients.filter((c) => !kept.has(c.id)).map((c) => [c.id, c.name]), linked };
  }

  return (path, facts, rec) => {
    const h = sums[path]?.http;
    for (const t of h?.types ?? []) for (const base of t[3]) rec(clientKey(base));
    const routes = h?.opens && resolveRoutes(path, facts, rec);
    const endpoints = h?.controllers && facts.filter(controllerEndpoint);
    const controllers = endpoints?.length ? (linkControllers ??= controllerRoutes(paths, sums, visible))(endpoints, rec) : undefined;
    // The clients pass needs only the exposed handler IDs from the local routes.
    // Group rewrites preserve those IDs, so it can also read the raw facts.
    const clients = h?.clients && resolveClients(path, facts, h.clients, rec);
    return routes || controllers || clients?.dropped ? { routes, controllers, ...clients } : null;
  };
}

/** Reapply the kept HTTP result to an extraction page when another linker or projection reads it. */
export function rewriteHttp(path, facts, { routes, controllers, dropped }) {
  if (routes || controllers) {
    const nodes = new Map(controllers);
    const targets = new Map(routes?.targets);
    for (const [from, node] of nodes) targets.set(from, [node.id]);
    let endpoint = 0;
    facts = facts.flatMap((f) => {
      if (grouped(f)) return routes.nodes[endpoint++];
      if (controllerEndpoint(f)) return [nodes.get(f.id)];
      if (f.kind === 'edge' && own(f) && targets.has(f.to)) return targets.get(f.to).map((to) => ({ ...f, to }));
      if (f.kind === 'edge' && f.type === 'OWNED_BY' && own(f) && targets.has(f.from)) return targets.get(f.from).map((from) => ({ ...f, from }));
      return [f];
    });
  }
  if (dropped) {
    const ids = new Set(dropped.map(([id]) => id));
    const names = new Set(dropped.map(([, name]) => name));
    facts = facts.filter((f) => !(ids.has(f.id) || (f.kind === 'edge' && (ids.has(f.from) || ids.has(f.to)
      || (f.type === 'CONSUMES' && names.has(f.attrs?.interface) && f.from === `module:${path}` && String(f.to).startsWith('contract:'))))));
    const used = new Set(facts.filter((f) => f.kind === 'edge').map((f) => f.to));
    facts = facts.filter((f) => !(f.kind === 'node' && f.type === 'contract' && f.attrs?.kind === 'client_operation' && !used.has(f.id)));
  }
  return facts;
}
