// Derived facts (roadmap item 6): conclusions every command shares, computed once per graph
// generation from the projected graph and stored in `derived(generation, kind, key, body)`.
// `graph cycles`, the cycle and unused-injected-member detectors, decomposition and the
// API-compatibility check read them here instead of deriving their own view, so they cannot
// disagree.
//
//   scc          every strongly connected component over module IMPORTS edges: members,
//                elementary cycles (capped, `truncated`), edges to cut, and whether `diagnose`
//                reports it (`finding`) or why not (`reason`)
//   scc_strict   the same over IMPORTS edges that are neither lazy nor type-only (runtime cycles)
//   declared_only every IMPORTS edge held only by a member nobody uses, with its component
//   public_surface per module: exported symbols and public members
//   test_code    modules that are test code
//   ownership    module -> owners (OWNED_BY)
//   layers       per non-test module in a layer: its layer, the layer's place in the order (`index`, top
//                first) and the `source` of the assignment: the layers configured for `module.layer-bypass`
//                (`configured`), else the directory names the layered style knows (`directory`)

import { textBind } from '../state/dictionary-keys.mjs';
import { packText, unpackText } from '../core/packed-text.mjs';
import { BoundedMap } from '../core/bounded-map.mjs';
import { cycleBreakdown, stronglyConnected, stronglyConnectedIds } from './algorithms.mjs';
import { language } from './languages.mjs';
import { globToRegExp } from '../core/glob.mjs';
import { packageName } from '../core/paths.mjs';

export const DERIVED_KINDS = ['scc', 'scc_strict', 'declared_only', 'public_surface', 'test_code', 'ownership', 'layers'];
/** The only edges derived facts read: a graph of these and every node computes the same facts. */
export const DERIVED_EDGE_TYPES = ['IMPORTS', 'CONTAINS', 'DEPENDS_ON', 'OWNED_BY'];
// Bumped when a stored body changes shape, so facts an older version wrote for the same generation are recomputed.
// 2: scc carries impossible_by_build (#72). 3: rows keep the generation they were written at and the `_done` row of a
// generation names it (`rows`), so a map that changes a few rows does not rewrite the others (#145).
// 4: layers, and the `_done` row names the layer configuration they were worked out for (#245).
// 5: scc stores `closing_edges` and `cut` edges with `from`/`to` as indexes into `members` (#145); `unpackScc` restores them.
// 6: the component membership lookup accompanies the derived rows.
const DERIVED_VERSION = 6;

const edgesOf = (edges, f) => edges?.map((e) => ({ ...e, from: f(e.from), to: f(e.to) }));
const remap = (b, f) => (b.cut ? { ...b, ...(b.closing_edges && { closing_edges: edgesOf(b.closing_edges, f) }), cut: edgesOf(b.cut, f) } : b);
/** The stored form of a row body: an scc's edges name members by index, not by identifier. */
export const packScc = (b) => { const at = new Map(b.members.map((m, i) => [m, i])); return remap(b, (id) => at.get(id) ?? id); };
/** The body `packScc` stored. */
export const unpackScc = (b) => remap(b, (i) => (typeof i === 'number' ? b.members[i] : i));
// A large body (an scc's edge list runs to megabytes) is kept compressed (#145 M5).
const dump = (kind, body) => packText(JSON.stringify(kind === 'scc' ? packScc(body) : body));
/** A stored row body, decoded. */
export const loadDerived = (kind, stored) => {
  const b = JSON.parse(unpackText(stored));
  return kind === 'scc' ? unpackScc(b) : b;
};
const load = loadDerived;

const doneOf = (ctx, generation) => JSON.parse(ctx.store.get("SELECT body FROM derived WHERE kind = '_done' AND generation = ?", generation)?.body ?? '{}');
const sameSpec = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
/** Whether the stored facts are complete for `generation`, written by this version and, given `spec`, for those layers. */
export const derivedDone = (ctx, generation, spec) => {
  const done = doneOf(ctx, generation);
  return done.v === DERIVED_VERSION && (spec === undefined || sameSpec(done.layers, spec));
};
/** The generation the rows of `generation`'s facts are stored under, or null when there are none. */
export const rowsGeneration = (ctx, generation) => {
  const done = doneOf(ctx, generation);
  return done.v === DERIVED_VERSION ? done.rows : null;
};
/** Cycles listed per component; consumers needing more recompute that one component. */
export const MAX_CYCLES = 50;
/** Smallest component the cycle detector reports (its default `min_size`). */
export const MIN_FINDING_SIZE = 2;

const IMPORT = ['IMPORTS'];
const isTest = (n) => !n || n.attrs?.is_test === true;

/** Directory names of the layered style, top to bottom: the layers of a repository that configures none. */
const DIRECTORY_LAYERS = [
  ['presentation', /^(controllers?|handlers?|routes?|routers?|api|web|presentation|ui|pages|endpoints|resources)$/],
  ['business', /^(services?|application|business|domain|logic|usecases?|use-cases?|core)$/],
  ['data', /^(repositor(y|ies)|dao|daos|persistence|data|db|database|stores?)$/],
];

/**
 * The layers configured for `module.layer-bypass` (`layers`, top to bottom; each entry a glob, a
 * list of globs or {name, glob(s)}) as [{name, globs}]; fewer than two are no layering: [].
 * A glob that is not a non-empty string matches nothing, so a bad entry cannot fail a map.
 */
export function layerSpec(layers) {
  if (!Array.isArray(layers) || layers.length < 2) return [];
  return layers.map((l, i) => {
    const globs = typeof l === 'string' ? [l] : Array.isArray(l) ? l : [].concat(l?.globs ?? l?.glob ?? []);
    const name = typeof l === 'object' && !Array.isArray(l) && l?.name ? l.name : (globs[0] ?? `layer-${i}`);
    return { name, globs: globs.filter((g) => typeof g === 'string' && g && !g.includes('\0')) };
  });
}
/** The layer spec of a loaded config. */
export const configuredLayers = (config) => layerSpec(config?.detectors?.['module.layer-bypass']?.layers);

/** A module's layers row under `spec`: configured globs when there are any, else directory names (deepest first). */
function layerOf(m, spec) {
  if (isTest(m)) return null;
  if (spec.length) {
    const path = m.path ?? m.id.replace(/^module:/, '');
    const index = spec.findIndex((l) => l.globs.some((g) => globToRegExp(g).test(path)));
    return index === -1 ? null : { layer: spec[index].name, index, source: 'configured' };
  }
  const segs = (m.path ?? '').toLowerCase().split('/').slice(0, -1);
  for (let i = segs.length - 1; i >= 0; i--) {
    const index = DIRECTORY_LAYERS.findIndex(([, re]) => re.test(segs[i]));
    if (index !== -1) return { layer: DIRECTORY_LAYERS[index][0], index, source: 'directory' };
  }
  return null;
}

/**
 * The graph without references between files of one package where the language makes the
 * package the unit (`intra_package`, Go): such files form no import cycle.
 */
export function cycleView(graph) {
  const view = Object.create(graph);
  view.out = (id, type) => graph.out(id, type).filter((e) => !e.attrs?.intra_package);
  return view;
}

/** The cycle view without lazy (function-body) and type-only imports: what a runtime cycle needs. */
export function strictView(graph) {
  const base = cycleView(graph);
  const strict = Object.create(graph);
  strict.out = (id, type) => base.out(id, type).filter((e) => !(e.attrs?.lazy || e.attrs?.type_only));
  return strict;
}

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/**
 * Whether a component spans build units its build refuses to have in a cycle (#72): .NET projects,
 * Maven and Gradle modules, crates (`buildUnit`) and Go packages (`packageUnit`), for languages whose
 * row sets `acyclicUnits`. Then an edge is an analysis artifact or the code does not build;
 * `closing_edges` are the edges between units that go against the declared references, each with
 * its `reason`, else every edge whose units' references are not known (Go packages, Maven and Gradle
 * modules, a project with an unresolved reference). When every edge follows a declared reference
 * (a Cargo dev-dependency runs both ways), the build allows it: no mark.
 * A file of a unit whose project file could not be read is unknown, and decides nothing.
 * @returns {{units: string[], closing: object[]} | null}
 */
export function impossibleByBuild(graph, members, view = cycleView(graph)) {
  const unitOf = new Map();
  for (const id of members) {
    const n = graph.node(id);
    const row = language(n?.attrs?.language);
    if (!row?.acyclicUnits) continue;
    if (row.genericSyntax?.packageUnit) { unitOf.set(id, { id: `dir:${dirOf(n.path ?? '')}`, name: dirOf(n.path ?? '') || '.' }); continue; }
    const pkg = graph.in(id, 'CONTAINS').map((e) => graph.node(e.from)).find((p) => p?.type === 'package');
    if (!pkg) continue;
    if (pkg.attrs?.parse_error) continue;
    // Only .NET and Cargo references are read completely (see adapters/language/generic/build-graph.mjs).
    unitOf.set(id, { id: pkg.id, name: packageName(graph, pkg.id), known: ['dotnet', 'cargo'].includes(pkg.attrs?.ecosystem) && !pkg.attrs?.references_unresolved });
  }
  if (new Set([...unitOf.values()].map((u) => u.id)).size < 2) return null;
  const reaches = (a, b) => {
    const seen = new Set([a]);
    for (const queue = [a]; queue.length;) for (const e of graph.out(queue.pop(), 'DEPENDS_ON')) if (!seen.has(e.to)) { if (e.to === b) return true; seen.add(e.to); queue.push(e.to); }
    return false;
  };
  // An edge follows a reference its source declares; it goes against the build when its target
  // declares the reverse (the edge would close a cycle) or its source declares no path to it.
  const verdict = (x, y) => {
    if (x.known && reaches(x.id, y.id)) return 'declared';
    if (y.known && reaches(y.id, x.id)) return `${y.name} references ${x.name}`;
    return x.known ? `${x.name} does not reference ${y.name}` : 'unknown';
  };
  const closing = [];
  let hasAgainst = false;
  for (const [id, from] of unitOf) {
    for (const e of view.out(id, 'IMPORTS')) {
      const to = unitOf.get(e.to);
      if (!to || from.id === to.id) continue;
      const reason = verdict(from, to);
      if (reason === 'declared' || (hasAgainst && reason === 'unknown')) continue;
      if (!hasAgainst && reason !== 'unknown') {
        closing.length = 0;
        hasAgainst = true;
      }
      closing.push({ from: e.from, to: e.to, from_unit: from.name, to_unit: to.name, ...(reason !== 'unknown' && { reason }) });
    }
  }
  if (!closing.length) return null;
  closing.sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1));
  return { units: [...new Set([...unitOf.values()].map((u) => u.name))].sort(), closing };
}

/** One warning line per component the build forbids. */
export const impossibleWarning = (c) => `cycle across build units ${c.build_units.join(' and ')} cannot be built: one of its edges is an analysis artifact, or the code does not build; check ${c.closing_edges.slice(0, 5).map((e) => `${e.from.replace(/^module:/, '')} → ${e.to.replace(/^module:/, '')}${e.reason ? ` (${e.reason})` : ''}`).join('; ')}${c.closing_edges.length > 5 ? `; and ${c.closing_edges.length - 5} more` : ''}`;

/** A component's body; `strictHere` are the strict (runtime) components among its members. */
function sccBody(graph, view, members, strictHere) {
  const b = cycleBreakdown(view, members, { edgeTypes: IMPORT, maxCycles: MAX_CYCLES });
  const nonTest = (c) => c.filter((id) => !isTest(graph.node(id))).length;
  const reported = strictHere.some((c) => nonTest(c) >= MIN_FINDING_SIZE);
  const reason = reported ? undefined
    : members.length === 1 ? 'a module importing itself is not a dependency cycle'
    : !strictHere.length ? 'closes only through lazy or type-only imports, which are not a runtime cycle'
    : 'fewer than two non-test modules take part';
  const build = impossibleByBuild(graph, members, view);
  return { ...(build && { impossible_by_build: true, build_units: build.units, closing_edges: build.closing }), members, size: members.length, cycles: b.cycles, truncated: b.truncated, cut: b.cut, ...(b.cut_heuristic && { cut_heuristic: true }), ...(b.cut_minimal === false && { cut_minimal: false }), declared_only: b.cut.filter((e) => e.declared_only).length, finding: reported, ...(reason && { reason }) };
}

/** The row of an IMPORTS edge held only by an unused member; `comp` is the component holding both ends, or null. */
function declaredRow(graph, e, comp) {
  const from = graph.node(e.from);
  const to = graph.node(e.to);
  return { key: `${e.from}>${e.to}`, body: { from: e.from, to: e.to, member: e.attrs.unused_member ?? null, visibility: e.attrs.member_visibility ?? null, line: e.attrs.line ?? null, ...(e.attrs.injected_by && { injected_by: e.attrs.injected_by }), component: comp, modules: from?.type === 'module' && to?.type === 'module', test: isTest(from) || isTest(to) } };
}

/** @returns {Record<string, {key: string, body: object}[]>} the facts by kind, each sorted by key; `spec` is layerSpec's */
export function computeDerived(graph, spec = []) {
  const view = cycleView(graph);
  const sccs = stronglyConnected(view, { edgeTypes: IMPORT, nodeTypes: ['module'] });
  const strict = stronglyConnected(strictView(graph), { edgeTypes: IMPORT, nodeTypes: ['module'] });
  const compOf = new Map();
  for (const c of sccs) for (const id of c) compOf.set(id, c[0]);
  const strictByComponent = Map.groupBy(strict, (members) => compOf.get(members[0]));
  const scc = sccs.map((members) => {
    return { key: members[0], body: sccBody(graph, view, members, strictByComponent.get(members[0]) ?? []) };
  });

  const declared = graph.edges('IMPORTS').filter((e) => e.attrs?.declared_only && e.from !== e.to)
    .sort(compareDeclared)
    .map((e) => declaredRow(graph, e, compOf.get(e.from) !== undefined && compOf.get(e.from) === compOf.get(e.to) ? compOf.get(e.from) : null));

  return {
    scc,
    scc_strict: strict.map((members) => ({ key: members[0], body: { members } })),
    declared_only: declared,
    ...nodeFacts(graph, spec),
  };
}

/** The facts read straight off module nodes: cheap, so they never wait for the components. */
function nodeFacts(graph, spec = []) {
  const out = { public_surface: [], test_code: [], ownership: [], layers: [] };
  for (const m of [...graph.nodes('module')].sort((a, b) => (a.id < b.id ? -1 : 1))) for (const [kind, body] of moduleRows(graph, m, spec)) out[kind].push({ key: m.id, body });
  return out;
}

/** What one module puts in the node-level kinds, as [kind, body] pairs. */
function moduleRows(graph, m, spec) {
  const rows = [];
  const exports = (m.attrs?.exports ?? []).map((e) => e.name ?? e).filter((x) => typeof x === 'string');
  const members = m.attrs?.public_members ?? [];
  if (exports.length || members.length) rows.push(['public_surface', { exports, public_members: members }]);
  if (m.attrs?.is_test === true) rows.push(['test_code', {}]);
  const own = [...new Set(graph.out(m.id, 'OWNED_BY').map((e) => e.to))].sort();
  if (own.length) rows.push(['ownership', { owners: own }]);
  const layer = layerOf(m, spec);
  if (layer) rows.push(['layers', layer]);
  return rows;
}

const bodies = (rows) => rows.map((r) => r.body);
const MEMBERSHIP_STAMP = 'derived:membership';

function writeMembership(store, components, strict) {
  const strictOf = new Map();
  for (const members of strict) for (const id of members) strictOf.set(id, members[0]);
  const insert = store.db.prepare('INSERT INTO derived_members(member, component, strict) VALUES (?, ?, ?)');
  for (const members of components) for (const id of members) insert.run(id, members[0], strictOf.get(id) ?? null);
}

function replaceMembership(store, generation, components, strict) {
  store.run('CREATE TABLE IF NOT EXISTS derived_members (member TEXT PRIMARY KEY, component TEXT NOT NULL, strict TEXT) WITHOUT ROWID');
  store.run('DELETE FROM derived_members');
  writeMembership(store, components, strict);
  store.meta(MEMBERSHIP_STAMP, generation);
}
const tag = (d, generation, spec = []) => Object.defineProperties(d, { generation: { value: generation }, layerSpec: { value: spec } });
const NODE_KINDS = new Set(['public_surface', 'test_code', 'ownership', 'layers']);
const nodeCache = new WeakMap();
const cache = new WeakMap(); // graph -> derived facts (stored ones when read through readDerived)

/** Facts of one kind for an in-memory graph: the ones seeded from the store, else computed once. */
export function derivedFor(graph, kind) {
  let d = cache.get(graph);
  if (!d && NODE_KINDS.has(kind)) {
    // A node-level kind of a graph nothing has seeded: compute only those, not the components.
    const own = nodeCache.get(graph) ?? nodeCache.set(graph, nodeFacts(graph)).get(graph);
    return own[kind];
  }
  if (!d) cache.set(graph, (d = computeDerived(graph)));
  return d[kind];
}

/** The component bodies with the member list of each, in key order. */
export const sccsOf = (graph) => bodies(derivedFor(graph, 'scc'));
export const testSet = (graph) => new Set(derivedFor(graph, 'test_code').map((r) => r.key));

/**
 * The layers rows of `graph` for `spec` (layerSpec): the stored ones when they were worked out for
 * those layers, else (the config changed since the map) computed from the graph and not kept.
 */
export function layersFor(graph, spec = []) {
  const d = cache.get(graph);
  return d && sameSpec(d.layerSpec, spec) ? d.layers : computeLayers(graph, spec);
}

/** The layers rows `graph` and `spec` give, worked out now. */
export const computeLayers = (graph, spec = []) => [...graph.nodes('module')].sort((a, b) => (a.id < b.id ? -1 : 1)).flatMap((m) => {
  const body = layerOf(m, spec);
  return body ? [{ key: m.id, body }] : [];
});

/** Replace the stored facts with those of `graph` and the layers of `spec`, tagged with the generation. */
export function writeDerived(ctx, graph, generation = Number(ctx.store.meta('generation') ?? 0), spec = []) {
  const d = computeDerived(graph, spec);
  cache.set(graph, tag(d, generation, spec));
  const ins = ctx.store.db.prepare('INSERT INTO derived(generation, kind, key, body) VALUES (?, ?, ?, ?)');
  ctx.store.tx(() => {
    ctx.store.run('DELETE FROM derived');
    for (const kind of DERIVED_KINDS) for (const r of d[kind]) ins.run(generation, kind, r.key, dump(kind, r.body));
    replaceMembership(ctx.store, generation, d.scc.map((r) => r.body.members), d.scc_strict.map((r) => r.body.members));
    ctx.store.run("INSERT OR REPLACE INTO derived(generation, kind, key, body) VALUES (?, '_done', '', ?)", generation, JSON.stringify({ v: DERIVED_VERSION, rows: generation, layers: spec }));
  });
  return d;
}

/** The stored graph read one node and one adjacency list at a time, in the order `Graph.fromStore` gives them. */
export function storeGraph(store) {
  const nodes = new BoundedMap(4096);
  const getNode = store.db.prepare(`SELECT * FROM nodes WHERE ${textBind('id')}`);
  const edge = (r) => ({ id: r.id, type: r.type, from: r.src, to: r.dst, attrs: JSON.parse(r.attrs), label: r.label, fact_ids: JSON.parse(r.fact_ids) });
  const out = store.db.prepare(`SELECT * FROM edges WHERE ${textBind('src')} ORDER BY id`);
  const inn = store.db.prepare(`SELECT * FROM edges WHERE ${textBind('dst')} ORDER BY id`);
  const outType = store.db.prepare(`SELECT * FROM edges WHERE ${textBind('src')} AND type = ? ORDER BY id`);
  const inType = store.db.prepare(`SELECT * FROM edges WHERE ${textBind('dst')} AND type = ? ORDER BY id`);
  const pick = (rows, type) => (type ? rows.filter((r) => (Array.isArray(type) ? type.includes(r.type) : r.type === type)) : rows).map(edge);
  const singleType = (type) => Array.isArray(type) && type.length === 1 ? type[0] : type;
  const g = {
    node(id) {
      if (!nodes.has(id)) {
        const r = getNode.get(id);
        nodes.set(id, r ? { ...r, id, attrs: JSON.parse(r.attrs) } : null);
      }
      return nodes.get(id);
    },
    nodes: (type) => store.all('SELECT id FROM nodes WHERE type = ? ORDER BY id', type).map((r) => g.node(r.id)),
    out(id, types) {
      const type = singleType(types);
      return typeof type === 'string' ? outType.all(id, type).map(edge) : pick(out.all(id), type);
    },
    in(id, types) {
      const type = singleType(types);
      return typeof type === 'string' ? inType.all(id, type).map(edge) : pick(inn.all(id), type);
    },
  };
  return g;
}

/**
 * Graph-shaped reads for questions about a few nodes (#473): a node by id, the nodes of one type
 * and one node's edges, each from the store's indexes, without loading every edge. Nodes and edges
 * have the shape and order Graph.fromStore gives them.
 */
export function lookupGraph(store) {
  const g = storeGraph(store);
  const shape = (r) => r && { id: r.id, type: r.type, name: r.name, path: r.path, attrs: r.attrs, label: r.label, fact_ids: JSON.parse(r.fact_ids) };
  const byType = new Map();
  const nodes = (type) => store.all('SELECT * FROM nodes WHERE type = ? ORDER BY id', type).map((r) => shape({ ...r, attrs: JSON.parse(r.attrs) }));
  const edge = (r) => ({ id: r.id, type: r.type, from: r.src, to: r.dst, attrs: JSON.parse(r.attrs), label: r.label, fact_ids: JSON.parse(r.fact_ids) });
  return {
    node: (id) => shape(g.node(id)),
    nodes: (type) => byType.get(type) ?? byType.set(type, nodes(type)).get(type),
    out: g.out,
    in: g.in,
    /** The first `limit` nodes of a type in id order, and how many there are (#481). */
    nodePage: (type, limit) => ({
      nodes: store.all('SELECT * FROM nodes WHERE type = ? ORDER BY id LIMIT ?', type, limit).map((r) => shape({ ...r, attrs: JSON.parse(r.attrs) })),
      total: store.get('SELECT COUNT(*) AS n FROM nodes WHERE type = ?', type).n,
    }),
    /** The first `limit` edges of a type in id order, and how many there are (#481). */
    edgePage: (type, limit) => ({
      edges: store.all('SELECT * FROM edges WHERE type = ? ORDER BY id LIMIT ?', type, limit).map(edge),
      total: store.get('SELECT COUNT(*) AS n FROM edges WHERE type = ?', type).n,
    }),
    /** Node and edge totals and nodes per type, types in the order of their first node id, as Graph gives them. */
    counts: () => {
      const types = {};
      for (const r of store.all('SELECT type, COUNT(*) AS n, MIN(id) AS first FROM nodes GROUP BY type ORDER BY first')) types[r.type] = r.n;
      return { nodes: Object.values(types).reduce((a, b) => a + b, 0), edges: store.get('SELECT COUNT(*) AS n FROM edges').n, types };
    },
  };
}

/** Derive inside the candidate publication, keeping only component IDs across passes. */
export function writeStagedDerived(store, generation, spec) {
  const graph = storeGraph(store);
  const imports = store.db.prepare(`SELECT dst,attrs FROM edges WHERE ${textBind('src')} AND type='IMPORTS' ORDER BY dst`);
  const out = graph.out;
  graph.out = (id, type) => type === IMPORT || type === 'IMPORTS'
    ? imports.all(id).map((r) => ({ from: id, to: r.dst, attrs: JSON.parse(r.attrs) }))
    : out(id, type);
  const modules = [];
  for (const { id } of store.iterate("SELECT id FROM nodes WHERE type='module'")) modules.push(id);
  modules.sort();
  const view = cycleView(graph);
  const components = stronglyConnectedIds(view, modules, IMPORT);
  const strict = stronglyConnectedIds(strictView(graph), modules, IMPORT);
  replaceMembership(store, generation, components, strict);
  const compOf = new Map();
  for (const members of components) for (const id of members) compOf.set(id, members[0]);
  const strictByComponent = Map.groupBy(strict, (members) => compOf.get(members[0]));
  const ins = store.db.prepare('INSERT INTO derived(generation, kind, key, body) VALUES (?, ?, ?, ?)');
  const write = (kind, key, body) => ins.run(generation, kind, key, dump(kind, body));
  store.run('DELETE FROM derived');
  for (const members of components) write('scc', members[0], sccBody(graph, view, members, strictByComponent.get(members[0]) ?? []));
  for (const members of strict) write('scc_strict', members[0], { members });
  compOf.size && globalThis.gc?.();
  // JavaScript sorts these rows by concatenated endpoints in UTF-16 order.
  store.db.function('map_utf16_key', { deterministic: true }, (value) => Buffer.from(value, 'utf16le').swap16());
  for (const r of store.iterate(`SELECT src,dst,attrs FROM edges WHERE type='IMPORTS' AND src<>dst
    AND json_extract(attrs,'$.declared_only') ORDER BY map_utf16_key(src||dst),id,src,dst`)) {
    const component = compOf.get(r.src);
    const { key, body } = declaredRow(graph, { from: r.src, to: r.dst, attrs: JSON.parse(r.attrs) }, component === compOf.get(r.dst) ? component ?? null : null);
    write('declared_only', key, body);
  }
  // Keep the existing kind-major row order while reading the module bodies once.
  store.db.exec('CREATE TEMP TABLE map_derived_nodes(kind INTEGER, seq INTEGER, key TEXT, body ANY, PRIMARY KEY(kind,seq)) WITHOUT ROWID');
  const stage = store.db.prepare('INSERT INTO temp.map_derived_nodes VALUES (?,?,?,?)');
  const kinds = [...NODE_KINDS];
  for (const [seq, id] of modules.entries()) {
    for (const [kind, body] of moduleRows(graph, graph.node(id), spec)) stage.run(kinds.indexOf(kind), seq, id, dump(kind, body));
  }
  for (const [i, kind] of kinds.entries()) store.run('INSERT INTO derived SELECT ?,?,key,body FROM temp.map_derived_nodes WHERE kind=? ORDER BY seq', generation, kind, i);
  store.run("INSERT INTO derived(generation,kind,key,body) VALUES (?,'_done','',?)", generation, JSON.stringify({ v: DERIVED_VERSION, rows: generation, layers: spec }));
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compareDeclared = (a, b) => compare(a.from + a.to, b.from + b.to) || compare(`${a.from}|${a.to}`, `${b.from}|${b.to}`);
const cycleShape = (a) => a && [a.intra_package, a.lazy, a.type_only, a.line, a.declared_only, a.unused_member];
const declarationShape = (a) => a?.declared_only && [a.line, a.unused_member, a.member_visibility, a.injected_by];
const inCycleView = (a) => a && !a.intra_package;

function reachable(start, neighbours, allowed = () => true) {
  const seen = new Set([start]);
  for (const id of seen) for (const next of neighbours(id)) if (allowed(next)) seen.add(next);
  return seen;
}

/** Find exactly the region where import components may have changed. */
function componentChanges(store, graph, at, memberOf, seeds, additions, next) {
  const view = cycleView(graph);
  const old = store.db.prepare("SELECT body FROM derived WHERE generation=? AND kind='scc' AND key=?");
  const region = new Set();
  const oldComponents = new Set();
  function include(id) {
    region.add(id);
    const key = memberOf(id)?.component;
    if (key === undefined || oldComponents.has(key)) return;
    oldComponents.add(key);
    const { members } = load('scc', old.get(at, key).body);
    for (const member of members) region.add(member);
  }
  for (const id of seeds) include(id);
  const isModule = (id) => graph.node(id)?.type === 'module';
  const after = (id) => view.out(id, 'IMPORTS').map((e) => e.to).filter(isModule);
  const predecessors = (id) => graph.in(id, 'IMPORTS').filter((e) => !e.attrs.intra_package).map((e) => e.from).filter(isModule);
  // A new component using src→dst is exactly the nodes dst can reach that can get back
  // to src. Removed edges can only split an old component, already in the region.
  for (const [src, dst] of additions) {
    if (!isModule(src) || !isModule(dst)) continue;
    const component = memberOf(src)?.component;
    if (component !== undefined && component === memberOf(dst)?.component && region.has(src)) continue;
    const downstream = reachable(dst, after);
    if (downstream.has(src)) for (const id of reachable(src, predecessors, (id) => downstream.has(id))) include(id);
  }
  const componentOf = new Map();
  if (!region.size) return { region, componentOf, loose: [], strict: [] };
  for (const key of oldComponents) next.get('scc').set(key, null);
  for (const id of region) {
    const key = memberOf(id)?.strict;
    if (key != null) next.get('scc_strict').set(key, null);
  }
  const local = Object.create(graph);
  local.nodeMap = new Map([...region].map((id) => [id, graph.node(id)]).filter(([, n]) => n?.type === 'module'));
  const opts = { edgeTypes: IMPORT, nodeTypes: ['module'] };
  const loose = stronglyConnected(cycleView(local), opts);
  const strict = stronglyConnected(strictView(local), opts);
  for (const members of loose) for (const id of members) componentOf.set(id, members[0]);
  const strictByComponent = Map.groupBy(strict, (members) => componentOf.get(members[0]));
  for (const members of strict) next.get('scc_strict').set(members[0], { members });
  for (const members of loose) next.get('scc').set(members[0], sccBody(graph, view, members, strictByComponent.get(members[0]) ?? []));
  return { region, componentOf, loose, strict };
}

function saveChanges(store, at, next) {
  const put = store.db.prepare(`INSERT INTO derived(generation, kind, key, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(generation, kind, key) DO UPDATE SET body=excluded.body WHERE derived.body<>excluded.body`);
  const drop = store.db.prepare('DELETE FROM derived WHERE generation = ? AND kind = ? AND key = ?');
  for (const [kind, changes] of next) {
    for (const [key, body] of changes) {
      if (body === null) drop.run(at, kind, key);
      else put.run(at, kind, key, dump(kind, body));
    }
  }
}

/**
 * Bring derived facts forward from the previous publication. A before/after projection
 * delta identifies changed import edges and build evidence. Old membership localizes
 * deletions and edge payload changes, while new edges can also connect old components.
 */
export function updateDerived(ctx, delta, from, generation, spec = []) {
  const { store } = ctx;
  const done = doneOf(ctx, from);
  if (done.v !== DERIVED_VERSION || !sameSpec(done.layers, spec)) return false;
  const at = done.rows;
  if (!store.get("SELECT 1 AS present FROM sqlite_schema WHERE name='derived_members'")) return false;
  // An older staged recompute could leave the membership of a preceding graph.
  if (store.meta(MEMBERSHIP_STAMP) !== String(at)
      && JSON.parse(store.meta('map:last') ?? 'null')?.summary?.staging_bytes !== undefined) return false;
  const typeOf = (id) => id.slice(0, id.indexOf(':'));
  const graph = storeGraph(store);
  const touched = new Set();
  const nodesChanged = new Set();
  const seeds = new Set();
  const additions = [];
  const memberRows = new Map();
  const getMember = store.db.prepare('SELECT component, strict FROM derived_members WHERE member=?');
  const memberOf = (id) => {
    if (!memberRows.has(id)) memberRows.set(id, getMember.get(id));
    return memberRows.get(id);
  };
  const declared = new Map();
  const addDeclared = (src, dst, attrs) => {
    if (src !== dst) declared.set(`${src}>${dst}`, { from: src, to: dst, attrs });
  };
  const build = new Set();
  const packageNames = new Set();
  for (const [id, [before, after]] of delta.nodes) {
    if (before === after) return false; // The delta does not describe a replacement.
    const a = before && JSON.parse(before.attrs);
    const b = after && JSON.parse(after.attrs);
    if (typeOf(id) === 'package') {
      if (!before || !after || before.name !== after.name || before.path !== after.path || a.dir !== b.dir) {
        if (before) packageNames.add(before.name ?? id.slice(8));
        if (after) packageNames.add(after.name ?? id.slice(8));
      }
      if (!a || !b || a.parse_error !== b.parse_error || a.ecosystem !== b.ecosystem || a.references_unresolved !== b.references_unresolved) build.add(id);
    }
    const wasModule = before?.type === 'module';
    const isModule = after?.type === 'module';
    if (wasModule || isModule) touched.add(id);
    if (before?.type !== after?.type || (a?.is_test === true) !== (b?.is_test === true)) nodesChanged.add(id);
    if (wasModule !== isModule || ((wasModule || isModule) && (before?.path !== after?.path || a?.language !== b?.language || nodesChanged.has(id)))) {
      if (memberOf(id)) seeds.add(id);
      if (!wasModule && isModule) for (const e of graph.out(id, 'IMPORTS')) if (inCycleView(e.attrs)) additions.push([id, e.to]);
    }
  }
  if (packageNames.size) for (const p of graph.nodes('package')) if (packageNames.has(p.name ?? p.id.slice(8))) build.add(p.id);

  for (const [type, src, dst, before, after] of delta.edges) {
    if (type === 'OWNED_BY' && graph.node(src)?.type === 'module') touched.add(src);
    if (type === 'CONTAINS' && typeOf(dst) === 'module') {
      if (before === undefined) return false;
      if (typeOf(src) === 'package' && (before === null) !== (after === null) && memberOf(dst)) seeds.add(dst);
    }
    if (type === 'DEPENDS_ON') {
      if (before === undefined) return false;
      if ((before === null) !== (after === null)) {
        for (const id of reachable(src, (id) => graph.in(id, 'DEPENDS_ON').map((e) => e.from))) build.add(id);
      }
    }
    if (type !== 'IMPORTS') continue;
    if (before === undefined) return false;
    const a = before && JSON.parse(before);
    const b = after && JSON.parse(after);
    if (JSON.stringify(declarationShape(a)) !== JSON.stringify(declarationShape(b))) addDeclared(src, dst, b);
    if (JSON.stringify(cycleShape(a)) === JSON.stringify(cycleShape(b))) continue;
    const component = memberOf(src)?.component;
    if (component !== undefined && component === memberOf(dst)?.component && (inCycleView(a) || inCycleView(b))) seeds.add(src);
    if (!inCycleView(a) && inCycleView(b)) additions.push([src, dst]);
  }
  // Build reachability starts at the packages containing cycle members. Only such
  // members whose package could reach a changed reference can have a new build verdict.
  for (const id of build) {
    if (typeOf(id) !== 'package') continue;
    for (const e of graph.out(id, 'CONTAINS')) if (memberOf(e.to)) seeds.add(e.to);
  }

  const next = new Map(DERIVED_KINDS.map((kind) => [kind, new Map()]));
  for (const id of touched) {
    const n = graph.node(id);
    const now = new Map(n?.type === 'module' ? moduleRows(graph, n, spec) : []);
    for (const kind of NODE_KINDS) next.get(kind).set(id, now.get(kind) ?? null);
  }
  const { region, componentOf, loose, strict } = componentChanges(store, graph, at, memberOf, seeds, additions, next);
  for (const id of region) if (memberOf(id)?.component !== componentOf.get(id)) nodesChanged.add(id);
  const component = (id) => region.has(id) ? componentOf.get(id) : memberOf(id)?.component;
  for (const id of nodesChanged) {
    for (const e of [...graph.out(id, 'IMPORTS'), ...graph.in(id, 'IMPORTS')]) if (e.attrs.declared_only) addDeclared(e.from, e.to, e.attrs);
  }
  for (const [key, e] of declared) {
    const c = component(e.from);
    next.get('declared_only').set(key, e.attrs?.declared_only ? declaredRow(graph, e, c !== undefined && c === component(e.to) ? c : null).body : null);
  }

  store.tx(() => {
    saveChanges(store, at, next);
    if (region.size) {
      const drop = store.db.prepare('DELETE FROM derived_members WHERE member=?');
      for (const id of region) if (memberOf(id)) drop.run(id);
      writeMembership(store, loose, strict);
    }
    store.meta(MEMBERSHIP_STAMP, at);
    store.run("DELETE FROM derived WHERE kind = '_done'");
    store.run("INSERT INTO derived(generation, kind, key, body) VALUES (?, '_done', '', ?)", generation, JSON.stringify({ v: DERIVED_VERSION, rows: at, layers: spec }));
  });
  return true;
}

/** Read just the stored components for commands that do not need the rest of the graph. */
export function storedSccs(ctx) {
  const at = rowsGeneration(ctx, Number(ctx.store.meta('generation') ?? 0));
  if (at == null) return null;
  return ctx.store.all("SELECT body FROM derived WHERE generation = ? AND kind = 'scc'", at)
    .map((r) => loadDerived('scc', r.body));
}

/** One stored fact of `kind` by key, without building the graph: its body, null when the stored facts have no such key, or undefined when none are stored. */
export function storedDerived(ctx, kind, key) {
  const at = rowsGeneration(ctx, Number(ctx.store.meta('generation') ?? 0));
  if (at == null) return undefined;
  const r = ctx.store.get('SELECT body FROM derived WHERE generation = ? AND kind = ? AND key = ?', at, kind, key);
  return r ? loadDerived(kind, r.body) : null;
}

/**
 * The current generation's facts of `kind`. A store mapped by an older version has no rows:
 * they are computed from the graph, stored and returned. Seeds the graph's facts so detectors
 * reading through `derivedFor` see exactly what is stored.
 */
export function readDerived(ctx, kind, { graph }) {
  const generation = Number(ctx.store.meta('generation') ?? 0);
  let d = cache.get(graph);
  if (!d || d.generation !== generation) {
    if (derivedDone(ctx, generation)) {
      d = Object.fromEntries(DERIVED_KINDS.map((k) => [k, []]));
      for (const r of ctx.store.iterate("SELECT kind, key, body FROM derived WHERE generation = ? AND kind != '_done'", rowsGeneration(ctx, generation))) d[r.kind].push({ key: r.key, body: load(r.kind, r.body) });
      // Publication updates rows in place and appends new keys. Readers keep the same
      // order as a cold calculation, regardless of the order changes were made.
      for (const k of DERIVED_KINDS) d[k].sort((a, b) => k === 'declared_only' ? compareDeclared(a.body, b.body) : compare(a.key, b.key));
      cache.set(graph, tag(d, generation, doneOf(ctx, generation).layers ?? []));
    } else {
      try {
        d = writeDerived(ctx, graph, generation);
      } catch {
        d = tag(computeDerived(graph), generation); // a read-only store: computed, not kept
        cache.set(graph, d);
      }
    }
  }
  return d[kind];
}
