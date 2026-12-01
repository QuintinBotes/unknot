// The composite affinity graph (spec §15A.3):
//   w(a,b) = α·S(a,b) + β·D(a,b) + γ·E(a,b) + δ·M(a,b)
// over source modules. Each component is normalised to [0, 1] before weighting, so the
// weights mean what they say. The default weights are heuristics and are reported as such.

import { enclosingRoots } from '../core/paths.mjs';
import { importWeight } from '../graph/barrels.mjs';
import { affinityTerms, language } from '../graph/languages.mjs';
import { runtimeOwnersOf } from './runtime-evidence.mjs';
import { javascriptPackages } from './tooling.mjs';

const STOP = new Set(['src', 'lib', 'app', 'apps', 'packages', 'internal', 'pkg', 'cmd', 'main', 'index', 'utils', 'util', 'common', 'shared', 'core', 'helpers', 'helper', 'base', 'impl', 'types', 'type', 'model', 'models', 'service', 'services', 'controller', 'controllers', 'handler', 'handlers', 'module', 'modules', 'test', 'tests', 'spec', ...affinityTerms(), 'default', 'get', 'set', 'new', 'init']);

export function terms(text) {
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOP.has(t) && !/^\d+$/.test(t));
}

export const pairKey = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
const MAX_DATA_USERS = 40;

/** The module a node belongs to (functions/methods/classes roll up through CONTAINS). */
export function moduleOf(graph, id, cache = new Map()) {
  if (cache.has(id)) return cache.get(id);
  let cur = graph.node(id);
  let guard = 0;
  while (cur && cur.type !== 'module' && guard++ < 8) cur = graph.parent(cur.id);
  const out = cur?.type === 'module' ? cur.id : null;
  cache.set(id, out);
  return out;
}

export function moduleGroup(graph, id) {
  const pkg = graph.in(id, 'CONTAINS').find((e) => graph.node(e.from)?.type === 'package');
  if (pkg) return pkg.from;
  const p = (graph.node(id)?.path ?? id.slice(7)).split('/');
  return `dir:${p.slice(0, p.length > 2 ? 2 : 1).join('/')}`;
}

const isEfRelationship = (e) => e.attrs.orm === 'efcore' && (e.attrs.navigations?.length || e.attrs.foreign_keys?.length);
export const efTablesOf = (graph, id) => graph.out(id, 'REFERENCES')
  .filter((e) => e.attrs.orm === 'efcore' && e.attrs.relation === 'table_mapping').map((e) => e.to);

/** Skip high fan-out entities and entities mapped to tables with too many users. */
export function efRelationshipFilter(graph, tableUsers, cache) {
  const hubs = new Map();
  const isHub = (id) => {
    if (!hubs.has(id)) {
      const owner = moduleOf(graph, id, cache);
      const users = new Set();
      for (const e of [...graph.out(id, 'REFERENCES'), ...graph.in(id, 'REFERENCES')]) {
        if (!isEfRelationship(e)) continue;
        const m = moduleOf(graph, e.from === id ? e.to : e.from, cache);
        if (m && m !== owner) users.add(m);
      }
      hubs.set(id, users.size > MAX_DATA_USERS || efTablesOf(graph, id).some((table) => tableUsers.get(table)?.size > MAX_DATA_USERS));
    }
    return hubs.get(id);
  };
  return (e) => e.from !== e.to && isEfRelationship(e) && !isHub(e.from) && !isHub(e.to);
}

/** An imported package barrel exposes a boundary that redirecting its imports must preserve. */
export function barrelPackageBoundary(graph, isSource) {
  const barrels = graph.nodes('module').filter((n) => n.attrs.barrel && n.path);
  if (!barrels.length) return null;
  const dirs = new Set(javascriptPackages(graph).map((n) => n.attrs.dir));
  if (!dirs.size) return null;
  const roots = enclosingRoots(dirs);
  const packageOf = (id) => roots(graph.node(id)?.path ?? id.slice(7)).at(-1);
  const exposed = new Set();
  for (const barrel of barrels) {
    const pkg = packageOf(barrel.id);
    if (pkg === undefined || exposed.has(pkg)) continue;
    if (graph.in(barrel.id, 'IMPORTS').some((e) => isSource(graph.node(e.from))
      && packageOf(e.from) !== pkg)) exposed.add(pkg);
  }
  if (!exposed.size) return null;
  const partitionOf = (id) => {
    const pkg = packageOf(id);
    return exposed.has(pkg) ? pkg : undefined;
  };
  return (a, b) => partitionOf(a) === partitionOf(b);
}

/** EXPOSES edges of a node and everything it contains: a Spring or ASP.NET handler is a method inside a class inside the module. */
export function exposesWithin(graph, id) {
  const out = [];
  for (const stack = [id]; stack.length;) {
    const n = stack.pop();
    out.push(...graph.out(n, 'EXPOSES'));
    for (const c of graph.children(n)) stack.push(c.id);
  }
  return out;
}

/**
 * Build units (#74): a file of a language whose table row declares `buildUnit` belongs to the
 * project, Maven or Gradle module or crate that contains it (the package the language adapter
 * assigns it to, the nearest manifest); any other file is its own unit. Null with fewer than three
 * build units by default: one or two projects leave no groups of projects to choose between, so
 * their files stay the modules. A drill-down can lower `minProjects` to discover individual units.
 * @returns {{unitOf: Map<string, string>, files: Map<string, string[]>} | null}
 */
export function buildUnits(graph, modules, { minProjects = 3 } = {}) {
  const unitOf = new Map();
  const files = new Map();
  for (const id of modules) {
    const row = language(graph.node(id)?.attrs?.language);
    const unit = row?.buildUnit ? graph.in(id, 'CONTAINS').find((e) => graph.node(e.from)?.type === 'package')?.from : null;
    const u = unit ?? id;
    unitOf.set(id, u);
    if (!files.has(u)) files.set(u, []);
    files.get(u).push(id);
  }
  return [...files.keys()].filter((u) => !u.startsWith('module:')).length >= minProjects ? { unitOf, files } : null;
}

/** The affinity graph between units: the weights between their files, summed; a unit's own weight is a self-loop, as when the community code aggregates. */
export function unitAffinity(affinity, unitOf, evolution, evolutionaryWeight) {
  const pairs = new Map();
  const add = (a, b, w) => {
    const k = pairKey(a, b);
    pairs.set(k, { a, b, w: (pairs.get(k)?.w ?? 0) + w });
  };
  for (const { a, b, w } of affinity.edges) {
    const [x, y] = [unitOf.get(a), unitOf.get(b)].sort();
    add(x, y, w);
  }
  if (evolution) {
    const edges = [...evolution.pairs];
    for (const [id, count] of evolution.internal) edges.push({ a: id, b: id, degree: count / evolution.revisions.get(id) });
    const max = edges.reduce((m, e) => Math.max(m, e.degree), 0);
    if (evolutionaryWeight > 0) for (const { a, b, degree } of edges) add(a, b, evolutionaryWeight * degree / max);
  }
  return {
    ...affinity,
    ...(evolution && { components: { ...affinity.components, evolutionary: evolution.pairs.length }, weights: { ...affinity.weights, evolutionary: evolutionaryWeight } }),
    nodes: [...new Set(affinity.nodes.map((n) => unitOf.get(n)))].sort(),
    edges: [...pairs.values()].sort((p, q) => pairKey(p.a, p.b).localeCompare(pairKey(q.a, q.b))),
  };
}

export const MAX_TABLE_AFFINITY_USERS = MAX_DATA_USERS;

/**
 * @param {import('../graph/graph.mjs').Graph} graph
 * @param {{modules: string[], weights: object, importGraph?: import('../graph/graph.mjs').Graph}} opts
 * @returns {{nodes: string[], edges: {a, b, w, parts}[], components: object, weights: object}}
 */
export function buildAffinity(graph, { modules, weights, importGraph = graph }) {
  const set = new Set(modules);
  const cache = new Map();
  const comp = { S: new Map(), D: new Map(), E: new Map(), M: new Map() };
  const add = (m, a, b, w) => {
    if (a === b || !set.has(a) || !set.has(b)) return;
    const k = pairKey(a, b);
    m.set(k, (m.get(k) ?? 0) + w);
  };
  // S: imports between modules, and calls rolled up to their modules.
  for (const e of graph.edges('IMPORTS')) add(comp.S, e.from, e.to, importWeight(e));
  // Forwarding links keep the barrels connected to the modules they expose.
  if (importGraph !== graph) {
    for (const id of modules) {
      if (!importGraph.node(id)?.attrs.barrel) continue;
      for (const e of importGraph.out(id, 'IMPORTS')) add(comp.S, e.from, e.to, importWeight(e));
    }
  }
  for (const e of graph.edges('CALLS')) add(comp.S, moduleOf(graph, e.from, cache), moduleOf(graph, e.to, cache), 1);
  // D: EF relationships and shared tables, with writes weighted above reads.
  const touch = new Map();
  const touchBy = (table, module, weight) => {
    if (!module) return;
    let t = touch.get(table);
    if (!t) touch.set(table, (t = new Map()));
    t.set(module, Math.max(t.get(module) ?? 0, weight));
  };
  for (const type of ['QUERIES', 'MUTATES', 'OWNS_DATA', 'READS', 'WRITES']) {
    for (const e of graph.edges(type)) {
      const m = moduleOf(graph, e.from, cache);
      touchBy(e.to, m, type === 'QUERIES' || type === 'READS' ? 0.5 : 1);
    }
  }
  for (const e of graph.edges('RUNTIME_TABLE_ACCESS')) {
    if (e.attrs.count <= 0) continue;
    for (const m of runtimeOwnersOf(graph, e.from)) touchBy(e.to, m, e.attrs.write_count > 0 ? 1 : 0.5);
  }
  for (const users of touch.values()) {
    // Keep the table affinity cap relative to the selected modules.
    const list = [...users].filter(([m]) => set.has(m));
    if (list.length > MAX_DATA_USERS) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [a, wa] = list[i];
      const [b, wb] = list[j];
      add(comp.D, a, b, wa * wb);
    }
  }
  const usableRelationship = efRelationshipFilter(graph, touch, cache);
  const relationshipPairs = new Set();
  for (const e of graph.edges('REFERENCES')) {
    if (!usableRelationship(e)) continue;
    const key = pairKey(e.from, e.to);
    if (relationshipPairs.has(key)) continue;
    relationshipPairs.add(key);
    add(comp.D, moduleOf(graph, e.from, cache), moduleOf(graph, e.to, cache), 1);
  }
  // E: co-change degree (already filtered for changeset size and minimum shared commits).
  for (const e of graph.edges('CO_CHANGES')) add(comp.E, e.from, e.to, e.attrs.degree ?? 0);
  // M: domain-term overlap, only for pairs that are already related or share a directory,
  // so this stays linear-ish instead of quadratic in the module count.
  const termCache = new Map();
  const termsOf = (id) => {
    if (!termCache.has(id)) {
      const n = graph.node(id);
      const names = (n?.attrs?.exports ?? []).map((x) => x.name ?? x).join(' ');
      termCache.set(id, new Set(terms(`${(n?.path ?? id.slice(7)).replace(/\.[a-z]+$/, '')} ${names}`)));
    }
    return termCache.get(id);
  };
  const related = new Set([...comp.S.keys(), ...comp.D.keys(), ...comp.E.keys()]);
  const byDir = new Map();
  for (const m of modules) {
    const dir = m.slice(7).split('/').slice(0, -1).join('/');
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(m);
  }
  for (const list of byDir.values()) if (list.length <= 60) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) related.add(pairKey(list[i], list[j]));
  for (const k of related) {
    const [a, b] = k.split('\u0000');
    const ta = termsOf(a);
    const tb = termsOf(b);
    if (!ta.size || !tb.size) continue;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    const j = inter / (ta.size + tb.size - inter);
    if (j > 0) comp.M.set(k, j);
  }
  // R: runtime coupling from traces. Services carry a code root; a traced call between
  // two services couples their entry modules (those exposing endpoints, or a sample).
  comp.R = new Map();
  if ((weights.runtime ?? 0) > 0) {
    const entry = new Map();
    for (const svc of graph.nodes('service')) {
      const root = svc.attrs?.code_root;
      if (!root) continue;
      const mods = modules.filter((m) => m.slice(7).startsWith(`${root.replace(/\/$/, '')}/`));
      const exposing = mods.filter((m) => exposesWithin(graph, m).length);
      entry.set(svc.id, (exposing.length ? exposing : mods).slice(0, 20));
    }
    for (const e of graph.edges('RUNTIME_CALLS')) {
      const a = entry.get(e.from) ?? [];
      const b = entry.get(e.to) ?? [];
      const w = Math.log1p(e.attrs.calls ?? 1);
      for (const x of a) for (const y of b) add(comp.R, x, y, w);
    }
  }
  const norm = (m) => {
    let max = 0;
    for (const v of m.values()) max = Math.max(max, v);
    return max ? new Map([...m].map(([k, v]) => [k, v / max])) : m;
  };
  const N = { S: norm(comp.S), D: norm(comp.D), E: norm(comp.E), M: norm(comp.M), R: norm(comp.R) };
  const w = { S: weights.structural, D: weights.data, E: weights.evolutionary, M: weights.semantic, R: comp.R.size ? weights.runtime ?? 0 : 0 };
  const keys = new Set([...N.S.keys(), ...N.D.keys(), ...N.E.keys(), ...N.M.keys(), ...N.R.keys()]);
  const edges = [];
  for (const k of [...keys].sort()) {
    const parts = { S: N.S.get(k) ?? 0, D: N.D.get(k) ?? 0, E: N.E.get(k) ?? 0, M: N.M.get(k) ?? 0, R: N.R.get(k) ?? 0 };
    const total = w.S * parts.S + w.D * parts.D + w.E * parts.E + w.M * parts.M + w.R * parts.R;
    if (total <= 0) continue;
    const [a, b] = k.split('\u0000');
    edges.push({ a, b, w: +total.toFixed(6), parts });
  }
  return {
    nodes: [...modules].sort(),
    edges,
    components: { structural: comp.S.size, data: comp.D.size, evolutionary: comp.E.size, semantic: comp.M.size, runtime: comp.R.size },
    weights: { ...weights, heuristic: true },
  };
}
