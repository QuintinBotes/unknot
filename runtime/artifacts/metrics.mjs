// System-level structure metrics for `architecture --metrics` (#520), over the IMPORTS graph
// between source modules (not tests, and with a language: no config or data files), self-imports ignored:
//  - propagation cost (MacCormack, Rusnak & Baldwin 2006): the density of the visibility matrix
//    (the transitive closure with the diagonal set), i.e. the mean share of modules one module reaches;
//  - core, shared, control and periphery (Baldwin, MacCormack & Rusnak 2014, "Hidden Structure"):
//    the core is the largest cyclic group, the rest is placed by visibility fan-in (VFI) and fan-out
//    (VFO) against the core's;
//  - the share of modules and lines in import cycles;
//  - mean distance from the main sequence over packages, D = |A + I - 1| (Martin), A the share of
//    abstract types, I = Ce / (Ca + Ce);
//  - modularity Q of the package partition of the undirected import graph.
// A package is a directory (a Java, Python or Go package; .NET namespaces mostly follow folders):
// declared packages are too coarse here, a Python distribution is one package for the whole app.

import { instability, stronglyConnectedIds } from '../graph/algorithms.mjs';
import { modularity } from '../graph/community.mjs';
import { isInterfaceLike, isTestModule } from '../diagnose/detectors/local.mjs';
import { moduleOf } from './model.mjs';

const IMPORTS = ['IMPORTS'];
// Word operations the exact closure may take (two passes over the condensed DAG, one 32-bit word
// per 32 modules); above it, propagation cost is estimated from forward BFS over sampled modules.
const COST_CAP = 2e9;
const SAMPLES = 1000;
const ROW_BYTES = 64 * 1024 * 1024; // bitset memory per chunk of target modules

const round = (x) => (x == null ? null : Math.round(x * 10000) / 10000);

function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Visibility counts per component (the modules it reaches, itself included), for components in
 * topological order `order` with successor lists `succ` and member lists `members`. Rows are
 * bitsets over modules, built sinks first, a chunk of target modules at a time to bound memory.
 */
function reachCounts(n, members, succ, order) {
  const nc = members.length;
  const counts = new Float64Array(nc);
  const width = Math.max(32, Math.min(Math.ceil(n / 32) * 32, Math.floor((ROW_BYTES * 8) / nc / 32) * 32));
  const words = width / 32;
  const rows = new Uint32Array(nc * words);
  for (let lo = 0; lo < n; lo += width) {
    rows.fill(0);
    for (let k = nc - 1; k >= 0; k--) {
      const c = order[k];
      const row = c * words;
      for (const m of members[c]) if (m >= lo && m < lo + width) rows[row + ((m - lo) >>> 5)] |= 1 << ((m - lo) & 31);
      for (const s of succ[c]) for (let w = 0, from = s * words; w < words; w++) rows[row + w] |= rows[from + w];
      let bits = 0;
      for (let w = 0; w < words; w++) bits += popcount(rows[row + w]);
      counts[c] += bits;
    }
  }
  return counts;
}

/** Propagation cost and the core/periphery split of the module import graph. */
function visibility(n, adj, comp, members, costCap) {
  const nc = members.length;
  const succ = members.map(() => new Set());
  const pred = members.map(() => new Set());
  let dagEdges = 0;
  for (let v = 0; v < n; v++) for (const w of adj[v]) {
    const a = comp[v];
    const b = comp[w];
    if (a !== b && !succ[a].has(b)) { succ[a].add(b); pred[b].add(a); dagEdges++; }
  }
  if (n === 0) return { propagation_cost: null, method: 'exact' };
  const cost = 2 * (dagEdges + nc) * Math.ceil(n / 32);
  if (cost > costCap) {
    // shortcut: above the cap only propagation cost is estimated (no VFI, so no core/periphery split); chunk the BFS or raise the cap if such graphs become common.
    const step = n / SAMPLES;
    let reached = 0;
    for (let i = 0; i < SAMPLES; i++) {
      const seen = new Uint8Array(n);
      const queue = [Math.floor(i * step)];
      seen[queue[0]] = 1;
      for (let q = 0; q < queue.length; q++) for (const w of adj[queue[q]]) if (!seen[w]) { seen[w] = 1; queue.push(w); }
      reached += queue.length;
    }
    return { propagation_cost: round(reached / SAMPLES / n), method: `sampled: forward BFS from ${SAMPLES} of ${n} modules (exact closure would take ${cost.toExponential(1)} word operations, cap ${costCap.toExponential(0)})` };
  }
  // Kahn order of the condensation: every component before its successors.
  const indeg = Int32Array.from(pred, (p) => p.size);
  const order = [];
  for (let c = 0; c < nc; c++) if (!indeg[c]) order.push(c);
  for (let k = 0; k < order.length; k++) for (const s of succ[order[k]]) if (--indeg[s] === 0) order.push(s);
  const vfo = reachCounts(n, members, succ, order);
  const vfi = reachCounts(n, members, pred, order.slice().reverse());
  let total = 0;
  for (let c = 0; c < nc; c++) total += vfo[c] * members[c].length;
  return { propagation_cost: round(total / (n * n)), method: 'exact', vfo, vfi };
}

/** @returns the metrics of `graph` (see the header); shares are 0..1, rounded to four places. */
export function architectureMetrics(graph, { costCap = COST_CAP } = {}) {
  const mods = [...graph.nodes('module')].filter((m) => !isTestModule(m) && m.attrs?.language).sort((a, b) => (a.id < b.id ? -1 : 1));
  const ids = mods.map((m) => m.id);
  const n = ids.length;
  const index = new Map(ids.map((id, i) => [id, i]));
  const adj = ids.map((id, v) => [...new Set(graph.out(id, IMPORTS).map((e) => index.get(e.to)).filter((w) => w !== undefined && w !== v))]);

  // Components: each import cycle (2+ modules) is one, every other module one of its own.
  const cycles = stronglyConnectedIds(graph, ids, IMPORTS).filter((c) => c.length > 1);
  const comp = new Int32Array(n).fill(-1);
  const members = cycles.map((c, k) => c.map((id) => { comp[index.get(id)] = k; return index.get(id); }));
  for (let v = 0; v < n; v++) if (comp[v] < 0) { comp[v] = members.length; members.push([v]); }
  const vis = visibility(n, adj, comp, members, costCap);

  // Core: the largest cyclic group (the first by id on a tie); the rest by VFI and VFO against it.
  let core = -1;
  for (let k = 0; k < cycles.length; k++) if (core < 0 || cycles[k].length > cycles[core].length) core = k;
  const classes = { core: 0, shared: 0, control: 0, periphery: 0 };
  const placed = core >= 0 && Boolean(vis.vfo);
  if (placed) {
    const [ci, co] = [vis.vfi[core], vis.vfo[core]];
    for (let v = 0; v < n; v++) {
      const [i, o] = [vis.vfi[comp[v]], vis.vfo[comp[v]]];
      classes[i >= ci ? (o >= co ? 'core' : 'shared') : (o >= co ? 'control' : 'periphery')]++;
    }
  }
  const share = (x) => (n ? round(x / n) : null);
  const coreSize = core >= 0 ? cycles[core].length : 0;

  // Cycles by modules and lines (modules without a measured size count 0 lines).
  const loc = (m) => (Number.isFinite(m.attrs?.loc) ? m.attrs.loc : 0);
  let linesAll = 0;
  let linesIn = 0;
  let modsIn = 0;
  for (let v = 0; v < n; v++) {
    linesAll += loc(mods[v]);
    if (members[comp[v]].length > 1) { modsIn++; linesIn += loc(mods[v]); }
  }

  // Distance from the main sequence per package with at least one type and one cross-package import.
  const dirs = new Map(mods.map((m) => {
    const path = m.path ?? m.id.slice('module:'.length);
    return [m.id, path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '.'];
  }));
  const dirOf = (id) => dirs.get(id);
  const types = new Map();
  for (const t of [...graph.nodes('class'), ...graph.nodes('interface')]) {
    const m = moduleOf(graph, t.id);
    const g = m && index.has(m.id) ? dirOf(m.id) : null;
    if (g == null) continue;
    const c = types.get(g) ?? { all: 0, abstract: 0 };
    c.all++;
    if (isInterfaceLike(t)) c.abstract++;
    types.set(g, c);
  }
  const packages = [];
  let distances = 0;
  for (const [g, { instability: i }] of instability(graph, ids, IMPORTS, dirOf)) {
    const t = types.get(g);
    if (i == null || !t) continue;
    const a = t.abstract / t.all;
    distances += Math.abs(a + i - 1);
    packages.push({ package: g, abstractness: round(a), instability: round(i), distance: round(Math.abs(a + i - 1)) });
  }
  packages.sort((x, y) => y.distance - x.distance || (x.package < y.package ? -1 : 1));

  const partition = new Map();
  for (const id of ids) partition.set(id, dirOf(id));
  const edges = adj.flatMap((ws, v) => ws.map((w) => ({ a: ids[v], b: ids[w], w: 1 })));

  return {
    modules: n,
    imports: edges.length,
    propagation_cost: vis.propagation_cost,
    propagation_method: vis.method,
    core: { size: coreSize, share: share(coreSize) },
    // Modules by Baldwin et al.'s quadrants; null when there is no cyclic group or the closure was sampled.
    classes: placed ? Object.fromEntries(Object.entries(classes).map(([k, v]) => [k, { size: v, share: share(v) }])) : null,
    cycles: { groups: cycles.length, modules: modsIn, module_share: share(modsIn), loc: linesIn, loc_share: linesAll ? round(linesIn / linesAll) : null },
    main_sequence: { packages: packages.length, mean_distance: packages.length ? round(distances / packages.length) : null, by_package: packages },
    modularity: { groups: new Set(partition.values()).size, q: edges.length ? round(modularity({ nodes: ids, edges }, partition)) : null },
  };
}

const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const num = (x) => (x == null ? 'n/a' : x.toFixed(3));

/** One table row per sample: the head first, then the history samples. */
export function renderMetricsTable(samples) {
  const head = ['sample', 'date', 'modules', 'prop. cost', 'core', 'core %', 'in cycles %', 'LOC in cycles %', 'mean D', 'Q'];
  const rows = samples.map((s) => [
    s.label, s.date ?? '', String(s.metrics.modules), pct(s.metrics.propagation_cost), String(s.metrics.core.size), pct(s.metrics.core.share),
    pct(s.metrics.cycles.module_share), pct(s.metrics.cycles.loc_share), num(s.metrics.main_sequence.mean_distance), num(s.metrics.modularity.q),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  return [head, ...rows].map((r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}
