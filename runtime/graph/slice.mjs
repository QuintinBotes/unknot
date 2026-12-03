// Use-case slices (#532): the modules and tables one entry point (an HTTP endpoint, a route, a
// job or a message handler) reaches over static code edges, depth-bounded, and the use-case ×
// table read/write matrix over every entry point.

export const ENTRY_TYPES = ['endpoint', 'route', 'job', 'event', 'topic', 'queue'];
export const SLICE_DEPTH = 3;
export const MAX_SLICE_DEPTH = 6;
/** A node more than this many distinct callers/importers use is listed but not walked through. */
export const HUB_FAN_IN = 50;
const NODE_CAP = 2000;
const WALK = ['CALLS', 'REFERENCES', 'IMPORTS'];
const CODE = new Set(['module', 'class', 'function', 'method', 'interface', 'type', 'component']);
const ACCESS = { QUERIES: 'read', READS: 'read', MUTATES: 'write', WRITES: 'write' };
const TABLE_EDGES = Object.keys(ACCESS);
/** Edge types a slice reads, for loading only them. */
export const SLICE_EDGE_TYPES = [...WALK, ...TABLE_EDGES, 'EXPOSES', 'RENDERS', 'CONSUMES', 'CONTAINS'];

const moduleOf = (g, n) => (n?.type === 'module' ? n : n?.path ? g.node(`module:${n.path}`) : null);
const isTest = (g, n) => Boolean(n?.attrs?.is_test || moduleOf(g, n)?.attrs?.is_test);
// A path is as sure as its weakest hop.
const RANK = ['contradicted', 'unknown', 'inferred', 'observed', 'corroborated'];
const weaker = (a, b) => RANK[Math.min(RANK.indexOf(a ?? 'inferred'), RANK.indexOf(b ?? 'inferred'))] ?? 'inferred';

/**
 * The code an entry point starts in: an endpoint's exposing functions (the URL table that names
 * them only when nothing finer exposes it), a route's rendered modules, a job's function, a
 * channel's consumers. Any other node is its own handler. Test code never is one.
 */
export function handlersOf(g, id) {
  const n = g.node(id);
  if (!n) return [];
  const live = (ids) => [...new Set(ids)].filter((h) => g.node(h) && !isTest(g, g.node(h))).sort();
  if (n.type === 'endpoint') {
    const all = live(g.in(id, 'EXPOSES').map((e) => e.from));
    const fine = all.filter((h) => g.node(h).type !== 'module');
    return fine.length ? fine : all;
  }
  if (n.type === 'route') return live([...g.out(id, 'RENDERS').map((e) => e.to), ...(n.path ? [`module:${n.path}`] : [])]);
  if (n.type === 'job') {
    if (n.attrs?.function) return live([n.attrs.function]);
    if (n.attrs?.task && g.node(`job:${n.attrs.task}`)?.attrs?.function) return live([g.node(`job:${n.attrs.task}`).attrs.function]);
    return live(g.in(id, 'CONTAINS').map((e) => e.from).filter((h) => g.node(h)?.type === 'module'));
  }
  if (['event', 'topic', 'queue'].includes(n.type)) return live(g.in(id, 'CONSUMES').map((e) => e.from));
  return live([id]);
}

/**
 * What entry point `id` reaches: each module with the hop count, the edge type that first reached
 * it and the weakest label on that path; each table with read/write access and the modules whose
 * ORM edges show it. Hubs (more than HUB_FAN_IN distinct users) and test code are not walked.
 */
export function slice(g, id, { depth = SLICE_DEPTH } = {}) {
  const handlers = handlersOf(g, id);
  const seen = new Map(handlers.map((h) => [h, { depth: 0, via: 'handler', label: g.node(h).label, hub: false }]));
  let frontier = [...handlers];
  let capped = false;
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next = [];
    for (const from of frontier) {
      const at = seen.get(from);
      if (at.hub) continue;
      for (const e of g.out(from, WALK)) {
        const t = g.node(e.to);
        if (seen.has(e.to) || !CODE.has(t?.type) || isTest(g, t)) continue;
        if (seen.size >= NODE_CAP) { capped = true; break; }
        const hub = new Set(g.in(e.to, WALK).map((x) => x.from)).size > HUB_FAN_IN;
        seen.set(e.to, { depth: d, via: e.type, label: weaker(at.label, e.label), hub });
        next.push(e.to);
      }
    }
    frontier = next;
  }
  const modules = new Map();
  for (const [nid, r] of seen) {
    const m = moduleOf(g, g.node(nid));
    if (!m) continue;
    const prev = modules.get(m.id);
    if (!prev || r.depth < prev.depth) modules.set(m.id, { id: m.id, depth: r.depth, via: r.via, label: r.label, ...(r.hub && { hub: true }) });
  }
  const tables = new Map();
  for (const src of new Set([...seen.keys(), ...modules.keys()])) {
    for (const e of g.out(src, TABLE_EDGES)) {
      const t = tables.get(e.to) ?? tables.set(e.to, { id: e.to, access: new Set(), via: new Set(), label: 'corroborated' }).get(e.to);
      t.access.add(ACCESS[e.type]);
      t.via.add(moduleOf(g, g.node(src))?.id ?? src);
      t.label = weaker(t.label, weaker(modules.get(moduleOf(g, g.node(src))?.id)?.label, e.label));
    }
  }
  const byId = (a, b) => a.id.localeCompare(b.id);
  return {
    entry: id,
    handlers,
    depth,
    modules: [...modules.values()].sort((a, b) => a.depth - b.depth || byId(a, b)),
    tables: [...tables.values()].map((t) => ({ id: t.id, access: [...t.access].sort(), via: [...t.via].sort(), label: t.label })).sort(byId),
    ...(capped && { capped: true }),
  };
}

const cell = (access) => (access.includes('read') ? 'R' : '') + (access.includes('write') ? 'W' : '');

/** Every entry point with code behind it, and its slice. */
export function useCases(g, { depth = SLICE_DEPTH } = {}) {
  return ENTRY_TYPES.flatMap((t) => g.nodes(t)).map((n) => n.id).sort()
    .filter((id) => handlersOf(g, id).length)
    .map((id) => slice(g, id, { depth }));
}

/** The use-case × table matrix: one row per entry point that reaches a table, cells R, W or RW. */
export function tableMatrix(slices) {
  const rows = slices.filter((s) => s.tables.length).map((s) => ({ entry: s.entry, tables: Object.fromEntries(s.tables.map((t) => [t.id, cell(t.access)])) }));
  return {
    entry_points: slices.length,
    tables: [...new Set(rows.flatMap((r) => Object.keys(r.tables)))].sort(),
    rows,
  };
}
