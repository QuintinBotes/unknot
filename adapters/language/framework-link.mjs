// Only build cross-file route, ORM and interface indexes for the kinds of evidence
// produced by this extractor. Active passes still see the full graph, including
// declarations in files that do not themselves register a route or perform a query.
import { digest } from '../../runtime/core/canonical.mjs';
import { bare, routeGroups, serverInterfaces } from './http-ops.mjs';
import { ormAccess } from './orm-maps.mjs';

/**
 * Whether module attributes `a` hold ORM evidence that can link anything (ormAccess): an entity, a
 * member or access, or a mapped superclass. Classes with bases alone only make it drop the attributes.
 */
export const ormEvidence = (a) => Boolean(a?.orm_access?.length || a?.orm_entities?.length || a?.orm_members?.length || a?.orm_classes?.some((c) => c.ab?.length));
export const ORM_KEYS = ['orm_classes', 'orm_entities', 'orm_members', 'orm_access'];

export function* linkFrameworks(files, prefix, normalize, ormSource, interfaceSource, opts) {
  const routeInputs = [];
  let groupedEndpoints = false, orm = false, clients = false;
  for (const facts of files.values()) {
    for (const f of facts) {
      if (f.kind !== 'node') continue;
      const a = f.attrs;
      if (f.type === 'module') {
        if (!String(f.provenance?.extractor ?? '').startsWith(prefix)) continue;
        if (!groupedEndpoints && (a.route_calls || a.route_mounts)) routeInputs.push(a);
        // Presence matters even for empty evidence: the ORM linker removes these
        // extraction-only fields from the projected module.
        orm ||= 'orm_classes' in a || 'orm_entities' in a || 'orm_members' in a || 'orm_access' in a;
      } else if (f.type === 'endpoint' && a?.route_group) {
        groupedEndpoints ||= String(f.provenance?.extractor ?? '').startsWith(prefix);
      } else if (f.type === 'contract' && a?.kind === 'http_client') {
        clients ||= String(f.provenance?.extractor ?? '').startsWith(prefix);
      }
    }
    if (groupedEndpoints && orm && clients) break;
  }
  if (groupedEndpoints) {
    routeGroups(files, prefix, normalize);
  } else {
    // A call can be a router argument even in a repository that declares no
    // grouped endpoint. Consume its extraction fields before projection.
    for (const attrs of routeInputs) {
      delete attrs.route_calls;
      delete attrs.route_mounts;
    }
  }
  // `opts.orm === false`: the adapter links ORM access itself, file by file.
  if (orm && opts?.orm !== false) yield* ormAccess(files, prefix, ormSource, opts);
  if (clients) yield* serverInterfaces(files, prefix, interfaceSource);
}

// --- the passes over kept per-file summaries (#569) -----------------------------------------
// A re-map runs linkFrameworks over what each file gives it, kept between maps, instead of reading
// every file. What the passes do to a file's facts is replayed on the file when it is read.

const ORIGIN = Symbol('origin');
const ROUTE_KEYS = ['route_calls', 'route_mounts'];
const basesOf = (a) => [a?.extends, a?.implements, a?.bases].flatMap((l) => [].concat(l ?? []).map(bare));
const ownBy = (prefix) => (f) => String(f.provenance?.extractor ?? '').startsWith(prefix);

/**
 * What a file adds to the repository-wide switches of the summaries: `g` it declares a grouped
 * endpoint (route groups then read every function name), `cn` the names of the client interfaces it
 * declares (serverInterfaces then reads the types of those names). Null when neither.
 */
export function frameworkFlags(facts, prefix) {
  const own = ownBy(prefix);
  let g = false;
  const cn = new Set();
  for (const f of facts) {
    if (f.kind !== 'node' || !own(f)) continue;
    if (f.type === 'endpoint' && f.attrs?.route_group) g = true;
    else if (f.type === 'contract' && f.attrs?.kind === 'http_client') {
      // The interface is a type of the same file (clientFacts in the Python and JavaScript extractors).
      const iface = facts.find((x) => x.id === f.attrs.interface && own(x));
      cn.add(bare(iface?.name ?? f.name));
    }
  }
  return g || cn.size ? { ...(g && { g: 1 }), ...(cn.size && { cn: [...cn].sort() }) } : null;
}

/**
 * What linkFrameworks reads of a file, as [index of the fact in the file's facts, the fact or the part
 * of it the passes read]; null when they read nothing. With the switches `g` and `cn` (frameworkFlags of
 * every file): a file the passes rewrite (route groups, a client interface, a class implementing one)
 * gives its own facts, edges and contracts whole.
 */
export function frameworkSummary(facts, prefix, { g = false, cn = [] } = {}) {
  const own = ownBy(prefix);
  const clients = new Set(cn);
  const routed = (f) => (f.type === 'module' && (f.attrs.route_calls || f.attrs.route_mounts)) || (f.type === 'endpoint' && f.attrs?.route_group);
  const whole = facts.some((f) => f.kind === 'node' && own(f) && ((g && routed(f)) || (f.type === 'contract' && f.attrs?.kind === 'http_client')
    || (clients.size > 0 && f.type === 'class' && basesOf(f.attrs).some((b) => clients.has(b)))));
  const out = [];
  facts.forEach((f, i) => {
    if (whole) {
      if (own(f) || f.kind === 'edge' || f.type === 'contract') out.push([i, structuredClone(f)]);
      return;
    }
    const part = own(f) && partOf(f, g, clients);
    if (part) out.push([i, part]);
  });
  return out.length ? out : null;
}

function partOf(f, g, clients) {
  const a = f.attrs ?? {};
  const base = { kind: f.kind, type: f.type, provenance: { extractor: f.provenance.extractor } };
  if (f.kind === 'edge') return clients.size && f.type === 'EXPOSES' ? { ...base, from: f.from, to: f.to } : null;
  if (f.type === 'module') {
    // Route attributes without a grouped endpoint anywhere, and empty ORM ones, are only dropped (the adapter's `finish`).
    const keys = [...(g ? ROUTE_KEYS.filter((k) => a[k]) : []), ...ORM_KEYS.filter((k) => a[k]?.length)];
    return keys.length ? { ...base, attrs: Object.fromEntries([['language', a.language], ...keys.map((k) => [k, structuredClone(a[k])])]) } : null;
  }
  const typed = Array.isArray(a.extends); // ormAccess's type bases
  const def = g && (f.type === 'function' || f.type === 'method'); // route groups' function names
  const type = clients.size > 0 && (f.type === 'class' || f.type === 'interface') && clients.has(bare(f.name));
  const handler = clients.size > 0 && f.type === 'endpoint' && typeof a.handler === 'string';
  if (!typed && !def && !type && !handler) return null;
  const attrs = {};
  for (const k of ['extends', 'implements', 'bases']) if ((typed || type) && a[k] !== undefined) attrs[k] = structuredClone(a[k]);
  if (handler) Object.assign(attrs, { handler: a.handler, ...(a.file && { file: a.file }) });
  return { ...base, id: f.id, name: f.name, ...(f.path !== undefined && { path: f.path }), attrs };
}

/**
 * linkFrameworks over the summaries (path → frameworkSummary, in path order): the facts it makes, and how it
 * rewrote each file it rewrote: `r` [index, the facts that replace the fact there], `a` the facts added at the end.
 */
export function linkFrameworkSummaries(sums, prefix, normalize, ormSource, interfaceSource, opts) {
  const files = new Map();
  const before = new Map();
  for (const [path, s] of sums) {
    const facts = s.map(([i, f]) => Object.assign(structuredClone(f), { [ORIGIN]: i }));
    files.set(path, facts);
    before.set(path, [facts, facts.slice()]);
  }
  const facts = [...linkFrameworks(files, prefix, normalize, ormSource, interfaceSource, opts)];
  const rewrites = new Map();
  for (const [path, [given, was]] of before) {
    const now = files.get(path);
    if (now === given && now.length === was.length) continue;
    const by = new Map();
    const a = [];
    for (const f of now) {
      if (f[ORIGIN] === undefined) a.push(f);
      else (by.get(f[ORIGIN]) ?? by.set(f[ORIGIN], []).get(f[ORIGIN])).push(f);
    }
    const r = [];
    for (const f of was) {
      const got = by.get(f[ORIGIN]) ?? [];
      if (got.length !== 1 || got[0] !== f) r.push([f[ORIGIN], structuredClone(got)]);
    }
    const rewrite = { r, a: structuredClone(a) };
    if (r.length || a.length) rewrites.set(path, { ...rewrite, sig: digest(rewrite).slice(7, 23) });
  }
  return { facts, rewrites };
}

/** A file's facts as linkFrameworks left them: `rewrite` from linkFrameworkSummaries, replayed on the facts it summarized. */
export function replayFrameworks(facts, { r, a }) {
  const by = new Map(r);
  const out = [];
  facts.forEach((f, i) => {
    if (by.has(i)) out.push(...structuredClone(by.get(i)));
    else out.push(f);
  });
  return a.length ? [...out, ...structuredClone(a)] : out;
}

/** Apply the rewrites to `files`: as pages replayed when read, or in place for a plain map. */
export function applyFrameworkRewrites(files, rewrites) {
  if (files.rewritePages) {
    files.rewritePages(new Map([...rewrites].map(([path, w]) => [path, w.sig])), (path, facts) => replayFrameworks(facts, rewrites.get(path)),
      (path) => (rewrites.get(path).r.length ? null : rewrites.get(path).a));
  }
  else for (const [path, w] of rewrites) files.set(path, replayFrameworks(files.get(path), w));
}
