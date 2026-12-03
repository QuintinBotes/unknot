// Candidate boundaries and their metrics (spec §15A.3–15A.4). Leiden proposes; a
// resolution sweep, label propagation and weight perturbation decide how robust each
// proposal is. Metrics are relative to this repository and carry what was not measured.

import { clusterMetrics, modularity, robustness } from '../graph/community.mjs';
import { cycleBreakdown } from '../graph/algorithms.mjs';
import { MAX_CYCLES, cycleView, sccsOf } from '../graph/derived.mjs';
import { efRelationshipFilter, efTablesOf, exposesWithin, moduleOf, pairKey } from './affinity.mjs';
import { maxOf, minOf } from '../core/arrays.mjs';
import { distinctNames, underRoot } from '../core/paths.mjs';
import { foldReason, foldSiblings } from './fold.mjs';
import { contractEvidence } from './contracts.mjs';
import { useCases } from '../graph/slice.mjs';
import { ageGaps, freshnessOf, runtimeBoundary, runtimeOwnersOf, runtimeTableEvidence } from './runtime-evidence.mjs';

/** The size band a repository of `n` modules gets when the configuration sets none: [5, 20] at 100 modules, growing with its square root. */
export const sizeBandFor = (n) => [Math.max(2, Math.round(Math.sqrt(n) / 2)), Math.max(3, Math.round(Math.sqrt(n) * 2))];

const REMAINDER_FILES = 1000;
const REMAINDER_SHARE = 0.2;
const REMAINDER_REASON = 'retain the tangled core / remainder because no stable split was found';

function hasStableSplit(input, nodes, countFiles, threshold, seed) {
  const inside = new Set(nodes);
  const edges = input.edges.filter(({ a, b }) => inside.has(a) && inside.has(b));
  const split = robustness({ nodes, edges }, { seed });
  return split.communities.filter((c) => countFiles(c.members) >= 2 && c.stability >= threshold).length >= 2;
}

/**
 * `units` (from buildUnits in affinity.mjs) means the affinity nodes are build units: each
 * candidate is measured on, and lists, the files of its units. `keep(id)` false leaves a node out of
 * every candidate without moving the partition of the rest.
 * @returns {{candidates: object[], modularity: number, stats: object}}
 */
export function findCandidates(graph, affinity, { sizeBand = [5, 20], robustness: threshold = 0.9, seed = 42, eligible = [], workspace = null, units = null, typeLevel = false, attachFiles, keep = () => true, cycleGraph = graph, canCluster = null, now = new Date().toISOString(), groupedHistory = false } = {}) {
  const input = { nodes: affinity.nodes, edges: affinity.edges.map(({ a, b, w }) => ({ a, b, w })) };
  const representative = (id) => units?.files.get(id)?.[0] ?? id;
  const clustering = canCluster ? { ...input, edges: input.edges.filter(({ a, b }) => canCluster(representative(a), representative(b))) } : input;
  const rob = robustness(clustering, { seed });
  const partition = rob.baseline;
  const cm = clusterMetrics(input, partition, { sizeBand });
  const stability = new Map();
  const brokenBy = new Map();
  for (const c of rob.communities) for (const m of c.members) stability.set(m, c.stability), brokenBy.set(m, c.broken_by);
  const cache = new Map();
  const tableOwners = ownersOfTables(graph, cache);
  const sccs = sccsOf(cycleGraph).map((c) => c.members);
  const countFiles = (members) => units ? members.reduce((n, u) => n + units.files.get(u).length, 0) : members.length;
  // A project alone in its community is still a candidate when it holds two files or more.
  const clusters = cm.clusters.filter((cl) => typeLevel ? cl.members.length >= 2 : countFiles(cl.members) >= 2);
  attachFiles?.(new Set(clusters.flatMap((cl) => cl.members)));
  // A build unit already holds its files; folding siblings is a file-level repair.
  const { folds, absorbed } = units ? { folds: new Map(), absorbed: new Set() } : foldSiblings(cycleGraph, clusters.map((cl) => cl.members), eligible, canCluster);
  const label = units && !typeLevel ? unitLabels([...units.files.keys()], graph) : null;
  const totalFiles = countFiles(input.nodes);
  const candidates = clusters
    .map((cl, i) => {
      if (absorbed.has(i)) return null;
      const folded = folds.get(i) ?? [];
      const parts = [...cl.members, ...folded.map((f) => f.module)].filter(keep).sort();
      const all = units ? parts.flatMap((u) => units.files.get(u)).filter(keep).sort() : parts;
      if (!all.length) return null;
      const members = new Set(all);
      const stab = minOf(cl.members.map((m) => stability.get(m) ?? 0));
      const touching = cl.internal + cl.external;
      const remainder = stab < threshold && all.length >= REMAINDER_FILES && all.length >= totalFiles * REMAINDER_SHARE
        && !hasStableSplit(input, parts, countFiles, threshold, seed);
      const named = remainder ? { name: 'tangled core / remainder', basis: 'remainder' }
        : label ? unitName(parts, label, units.files) : describeContent(all, graph);
      const partOf = units ? (m) => units.unitOf.get(m) : (m) => m;
      const metrics = boundaryMetrics(graph, members, { cache, tableOwners, sccs, cycleGraph, candidateOf: (m) => (partition.has(partOf(m)) ? partition.get(partOf(m)) : null), self: partition.get(cl.members[0]), workspace, now, groupedHistory });
      // Share of the affinity weight touching the candidate that stays inside, and that leaves it.
      metrics.metrics['boundary.cohesion'] = +cl.cohesion.toFixed(3);
      if (touching > 0) metrics.metrics['boundary.coupling'] = +(cl.external / touching).toFixed(3);
      metrics.metrics['boundary.stability'] = +stab.toFixed(3);
      return {
        id: `C-${i + 1}`,
        modules: all,
        ...(label && { units: parts.map((u) => ({ id: u, name: label(u), kind: u.startsWith('module:') ? 'file' : 'build_unit', ...(graph.node(u)?.attrs?.manifest && { manifest: graph.node(u).attrs.manifest }), files: units.files.get(u) })) }),
        size: all.length,
        ...(folded.length ? { folded: folded.map((f) => ({ module: f.module, reason: foldReason(f) })) } : {}),
        clustered: cl.members,
        size_flag: cl.sizeFlag,
        cohesion: +cl.cohesion.toFixed(3),
        stability: +stab.toFixed(3),
        robust: stab >= threshold,
        ...(stab < threshold && brokenBy.get(cl.members[0])?.length ? { broken_by: brokenBy.get(cl.members[0]) } : {}),
        metrics: { ...metrics.metrics, gaps: metrics.gaps },
        details: metrics.details,
        name: named.name,
        name_basis: named.basis,
        ...(named.share !== undefined ? { name_share: named.share } : {}),
        ...(remainder ? { retain_because: REMAINDER_REASON } : {}),
      };
    })
    .filter(Boolean);
  return {
    candidates,
    modularity: +modularity(input, partition).toFixed(4),
    coupling: cm.coupling.filter((c) => c.coupling > 0).sort((x, y) => y.coupling - x.coupling).slice(0, 50),
    stats: rob.stats,
    partition,
  };
}

/** Fan-in of a module: modules importing it. */
const fanIn = (graph, id) => new Set(graph.in(id, 'IMPORTS').map((e) => e.from)).size;

/** Up to `n` members by fan-in (then path), as repository paths. */
export function topFiles(graph, modules, n = 5) {
  return modules.map((m) => ({ path: m.replace(/^module:/, ''), fan: graph ? fanIn(graph, m) : 0 }))
    .sort((a, b) => b.fan - a.fan || a.path.localeCompare(b.path)).slice(0, n).map((x) => x.path);
}

const namespaceOf = (graph, id) => {
  const a = graph?.node(id)?.attrs ?? {};
  return [a.namespace, a.package].find((v) => typeof v === 'string' && v) ?? null;
};

const OUTLIER_LIST = 3;

/** `base (+n from A, B)`: the outliers grouped by where they live, largest first. */
function withOutliers(base, outliers) {
  if (!outliers.length) return base;
  const from = new Map();
  for (const o of outliers) from.set(o, (from.get(o) ?? 0) + 1);
  const ranked = [...from].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w]) => w);
  return `${base} (+${outliers.length} from ${ranked.slice(0, OUTLIER_LIST).join(', ')}${ranked.length > OUTLIER_LIST ? `, +${ranked.length - OUTLIER_LIST} more` : ''})`;
}

/** The deepest prefix of `paths` (arrays of segments) that a strict majority of `total` members share. */
function majorityPrefix(paths, total) {
  const counts = new Map();
  for (const seg of paths) {
    for (let i = 1; i <= seg.length; i++) {
      const key = seg.slice(0, i).join('\u0000');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const held = [...counts].filter(([, c]) => c * 2 > total).map(([k, c]) => [k.split('\u0000'), c]);
  held.sort((a, b) => b[0].length - a[0].length || b[1] - a[1] || a[0].join('.').localeCompare(b[0].join('.')));
  return held[0]?.[0] ?? null;
}

/** Shared plumbing that says nothing about a capability; a name never ends in one (keep this list small). */
const PLUMBING = /^(dtos?|contracts?|models?|requests?|responses?|viewmodels?)$/i;
const unplumbed = (seg) => { let n = seg.length; while (n > 1 && PLUMBING.test(seg[n - 1])) n--; return seg.slice(0, n); };

const startsWith = (seg, prefix) => prefix.every((p, i) => seg[i] === p);

/**
 * Name a candidate after what most of it is: the deepest namespace held by a strict majority
 * of its members, with the members elsewhere noted (`Shop.Orders (+1 from Shop.Billing)`).
 * Without a namespace majority, the deepest directory a strict majority share gets the same
 * treatment. When neither holds a majority (an even split) the name is the members' common
 * prefix: the dominant directory below the common directory prefix. `base` is the name
 * without the outlier note.
 * @returns {{name: string, base: string, basis: 'namespace'|'directory', share: number}}
 */
function describeContent(modules, graph) {
  const spaces = modules.map((m) => namespaceOf(graph, m));
  const ns0 = majorityPrefix(spaces.filter(Boolean).map((s) => s.split('.')), modules.length);
  const ns = ns0 && unplumbed(ns0);
  if (ns) {
    const outliers = modules.map((m, i) => (spaces[i] && startsWith(spaces[i].split('.'), ns) ? null : spaces[i] ?? m.replace(/^module:/, '').split('/').slice(0, -1).join('/'))).filter((x) => x !== null);
    const base = ns.join('.');
    return { name: withOutliers(base, outliers), base, basis: 'namespace', share: 1 - outliers.length / modules.length };
  }
  const parts = modules.map((m) => m.replace(/^module:/, '').split('/').slice(0, -1));
  let prefix = parts[0] ?? [];
  for (const p of parts) {
    let i = 0;
    while (i < prefix.length && prefix[i] === p[i]) i++;
    prefix = prefix.slice(0, i);
  }
  const dir0 = majorityPrefix(parts, modules.length);
  const dir = dir0 && unplumbed(dir0);
  if (dir && dir.length > prefix.length) {
    const base = dir.join('/');
    const outliers = parts.filter((p) => !startsWith(p, dir)).map((p) => p.join('/') || '.');
    return { name: withOutliers(base, outliers), base, basis: 'directory', share: 1 - outliers.length / modules.length };
  }
  const below = new Map();
  for (const p of parts) {
    const k = p[prefix.length];
    if (k !== undefined) below.set(k, (below.get(k) ?? 0) + 1);
  }
  const ranked = [...below].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = ranked.length < 2 || ranked[0][1] > ranked[1][1] ? ranked[0]?.[0] : undefined;
  // Directories that share nothing above them are named together.
  const named = top ? [top] : prefix.length ? [] : ranked.slice(0, 2).map(([k]) => k);
  const base = prefix.length || top ? [...prefix, ...named].join('/') : named.length ? `${named.join(' + ')}${ranked.length > 2 ? ` (+${ranked.length - 2} more)` : ''}` : 'repository root';
  return { name: base, base, basis: 'directory', share: named.length ? named.reduce((n, k) => n + below.get(k), 0) / modules.length : 1 };
}

export function describeName(modules, graph = null) {
  const { name, base, basis } = describeContent(modules, graph);
  return { name, base, basis };
}

/** Unit display names: a file by its path, a build unit by its name, with the shortest distinguishing path when two share one (#109). */
function unitLabels(ids, graph) {
  const names = distinctNames(ids.filter((u) => !u.startsWith('module:')).map((u) => graph.node(u)).filter(Boolean).map((n) => ({ id: n.id, name: n.name ?? n.id, dir: n.attrs?.dir ?? '', path: n.path })));
  return (id) => (id.startsWith('module:') ? id.slice(7) : names.get(id) ?? id.replace(/^\w+:/, ''));
}

/** Name the largest contributors by file count, retaining ties up to three names. */
function unitName(ids, label, files) {
  const ranked = ids.map((id) => ({ name: label(id), files: files.get(id).length }))
    .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
  const named = ranked.filter((u) => u.files === ranked[0].files).slice(0, 3);
  const base = named.map((u) => u.name).join(' + ');
  const other = ranked.length - named.length;
  return { name: other ? `${base} (+${other} more)` : base, basis: 'build_unit', share: named.length * ranked[0].files / ranked.reduce((n, u) => n + u.files, 0) };
}

/** Kept for callers that name a module list without a graph. */
export const nameFor = (modules, graph = null) => describeName(modules, graph).name;

/** Names unique within a run: a shared name gets the candidate's hub file, with its folder when hubs share a file name. */
export function disambiguate(candidates) {
  const byName = new Map();
  for (const c of candidates) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  const used = new Set();
  for (const [name, list] of byName) {
    if (list.length < 2) continue;
    const hub = (c) => (c.top_files?.[0] ?? c.modules[0]).replace(/^module:/, '').split('/');
    const files = list.map((c) => hub(c).at(-1));
    for (const c of list) {
      const h = hub(c);
      c.name = `${name} (hub ${files.filter((f) => f === h.at(-1)).length > 1 ? h.slice(-2).join('/') : h.at(-1)})`;
    }
  }
  for (const c of candidates) {
    let n = c.name;
    for (let i = 2; used.has(n); i++) n = `${c.name} #${i}`;
    c.name = n;
    used.add(n);
  }
  return candidates;
}

export function ownersOfTables(graph, cache) {
  // table → Map(module → 'w'|'r')
  const owners = new Map();
  const add = (table, module, write) => {
    let t = owners.get(table);
    if (!t) owners.set(table, (t = new Map()));
    if (write || !t.has(module)) t.set(module, write ? 'w' : 'r');
  };
  for (const type of ['MUTATES', 'WRITES', 'OWNS_DATA', 'QUERIES', 'READS']) {
    for (const e of graph.edges(type)) {
      const m = moduleOf(graph, e.from, cache);
      if (!m) continue;
      const write = type !== 'QUERIES' && type !== 'READS';
      if (write && graph.node(m)?.attrs?.is_test === true) continue;
      add(e.to, m, write);
    }
  }
  for (const e of graph.edges('RUNTIME_TABLE_ACCESS')) {
    if (e.attrs.count <= 0) continue;
    for (const m of runtimeOwnersOf(graph, e.from)) add(e.to, m, e.attrs.write_count > 0);
  }
  return owners;
}

const useCaseMemo = new WeakMap();
/** Each entry point's reached modules, computed once per graph. */
function useCasesOf(graph) {
  if (!useCaseMemo.has(graph)) useCaseMemo.set(graph, useCases(graph).filter((s) => s.modules.length).map((s) => ({ entry: s.entry, modules: s.modules.map((x) => x.id) })));
  return useCaseMemo.get(graph);
}

/**
 * Spec §15A.4 metrics for one candidate. Unmeasurable metrics are omitted and listed in
 * `gaps`, so the pattern engine reports them as insufficient evidence.
 */
export function boundaryMetrics(graph, members, { cache = new Map(), tableOwners, sccs, candidateOf, self, workspace = null, cycleGraph = graph, now = new Date().toISOString(), groupedHistory = false }) {
  const m = {};
  const gaps = [];
  // `details` carries the ids each metric was measured on, for the record's evidence, and the
  // age of the imported facts behind each runtime or data signal (`freshness`).
  const details = { freshness: {} };
  // IFN: members used from outside; reverse deps: imports from members into the rest.
  // An import resolved only by namespace (or marked low confidence) is a guess, so it is
  // not counted; imports into test modules are counted apart.
  const ifn = new Set();
  let internalImports = 0;
  let lowReverse = 0;
  const reverseEdges = [];
  const reverseTest = [];
  const reverseTargets = new Map();
  for (const id of members) {
    for (const e of graph.in(id, 'IMPORTS')) if (!members.has(e.from) && graph.node(e.from)?.type === 'module') ifn.add(id);
    for (const e of graph.out(id, 'IMPORTS')) {
      const t = graph.node(e.to);
      if (t?.type !== 'module') continue;
      if (members.has(e.to)) internalImports++;
      else if (e.attrs?.via === 'namespace' || e.attrs?.confidence === 'low' || e.attrs?.low) lowReverse++;
      else if (t.attrs?.is_test) reverseTest.push(e.id);
      else {
        reverseEdges.push(e.id);
        reverseTargets.set(e.to, (reverseTargets.get(e.to) ?? 0) + 1);
      }
    }
  }
  m['boundary.interface_count'] = ifn.size;
  // Outbound: imports from the candidate into the rest, i.e. what the candidate depends on.
  m['boundary.outbound_dependencies'] = reverseEdges.length;
  m['boundary.outbound_dependencies_test'] = reverseTest.length;
  // The same imports counted by the distinct modules they reach: 25 import edges into 2 modules
  // is two measures with two names, not one name with two values.
  m['boundary.outbound_dependency_modules'] = reverseTargets.size;
  if (lowReverse) {
    m['boundary.outbound_dependencies_low_confidence'] = lowReverse;
    gaps.push(`${lowReverse} import(s) from the candidate into the rest were resolved only by namespace (low confidence) and are not counted in outbound_dependencies`);
  }
  details.reverse_targets = [...reverseTargets].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([module, edges]) => ({ module, edges }));
  details.evidence = {
    'boundary.outbound_dependencies': reverseEdges,
    'boundary.interface_count': [...ifn].sort(),
  };
  m['boundary.size'] = members.size;
  const relationships = new Map();
  const relationshipEvidence = new Set();
  const usableRelationship = efRelationshipFilter(graph, tableOwners, cache);
  const events = new Set();
  for (const id of members) {
    for (const stack = [id]; stack.length;) {
      const node = stack.pop();
      if (graph.node(node)?.type === 'event') events.add(node);
      for (const e of graph.out(node, ['PUBLISHES', 'CONSUMES'])) events.add(e.id);
      for (const c of graph.children(node)) stack.push(c.id);
      for (const e of [...graph.out(node, 'REFERENCES'), ...graph.in(node, 'REFERENCES')]) {
        if (relationshipEvidence.has(e.id) || !usableRelationship(e)) continue;
        if (members.has(moduleOf(graph, e.from, cache)) === members.has(moduleOf(graph, e.to, cache))) continue;
        relationshipEvidence.add(e.id);
        const key = pairKey(e.from, e.to);
        (relationships.get(key) ?? relationships.set(key, []).get(key)).push(e);
      }
    }
  }
  m['boundary.orm_relationships'] = relationships.size;
  m['boundary.events_present'] = Number(events.size > 0);
  details.evidence['boundary.orm_relationships'] = [...relationshipEvidence].sort();
  details.evidence['boundary.events_present'] = [...events].sort();
  // SW and CBJ from table ownership: a table is owned by whoever writes it most.
  let shared = 0;
  const sharedTables = [];
  const sharedAccesses = [];
  const relatedTables = new Set();
  const ownedHere = new Set();
  const ownedElsewhere = new Set();
  let anyTables = false;
  for (const [table, users] of tableOwners) {
    if (graph.node(table)?.attrs?.runtime_usage) {
      for (const mod of users.keys()) {
        if (!members.has(mod)) continue;
        relatedTables.add(table);
        break;
      }
    }
    const writers = [...users].filter(([, k]) => k === 'w').map(([mod]) => mod);
    if (!writers.length) continue;
    anyTables = true;
    const here = writers.some((w) => members.has(w));
    const elsewhere = writers.some((w) => !members.has(w));
    if (here && elsewhere) {
      shared++;
      sharedTables.push(table);
      sharedAccesses.push(...graph.in(table, 'RUNTIME_TABLE_ACCESS').filter((e) => e.attrs.write_count > 0 && runtimeOwnersOf(graph, e.from).size));
    }
    const counts = new Map();
    for (const w of writers) {
      const c = members.has(w) ? self : candidateOf(w);
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top[0] === self) ownedHere.add(table);
    else ownedElsewhere.add(table);
  }
  if (anyTables) {
    m['boundary.shared_table_writers'] = shared;
    details.evidence['boundary.shared_table_writers'] = [...sharedTables, ...sharedAccesses.map((e) => e.id).sort()];
    if (sharedAccesses.length) details.freshness['boundary.shared_table_writers'] = freshnessOf(sharedAccesses.map((e) => e.attrs), now);
  } else gaps.push('no table access facts: shared_table_writers unknown');
  // Use-case affinity (#532), reported only: of the modules each entry point that touches the
  // candidate reaches, the mean share inside it. 1 means its use cases stay within it.
  const cases = useCasesOf(graph);
  const hits = cases.filter((u) => u.modules.some((id) => members.has(id)));
  if (hits.length) {
    m['boundary.use_cases'] = hits.length;
    m['boundary.use_case_affinity'] = +(hits.reduce((n, u) => n + u.modules.filter((id) => members.has(id)).length / u.modules.length, 0) / hits.length).toFixed(3);
    details.evidence['boundary.use_case_affinity'] = hits.map((u) => u.entry);
  } else if (cases.length) gaps.push('no entry point (route, job or handler) reaches the candidate: use_case_affinity unknown');
  const fkEvidence = [];
  const fkTablePairs = new Set();
  const joinEvidence = new Set();
  let fkRelationships = 0;
  let joins = 0;
  for (const edges of relationships.values()) {
    const keys = edges.filter((e) => e.attrs.foreign_keys?.length);
    if (!keys.length) continue;
    fkRelationships++;
    fkEvidence.push(...keys.map((e) => e.id));
    const { from, to } = keys[0];
    let crosses = false;
    for (const a of efTablesOf(graph, from)) for (const b of efTablesOf(graph, to)) {
      if (!(ownedHere.has(a) && ownedElsewhere.has(b)) && !(ownedHere.has(b) && ownedElsewhere.has(a))) continue;
      fkTablePairs.add(pairKey(a, b));
      crosses = true;
    }
    if (crosses) {
      joins++;
      for (const e of keys) joinEvidence.add(e.id);
    }
  }
  m['boundary.orm_foreign_keys'] = fkRelationships;
  details.evidence['boundary.orm_foreign_keys'] = fkEvidence.sort();
  if (anyTables || relationships.size) {
    for (const t of ownedHere) for (const e of [...graph.out(t, 'JOINS_WITH'), ...graph.in(t, 'JOINS_WITH')]) {
      if (ownedHere.has(e.from) === ownedHere.has(e.to) || joinEvidence.has(e.id)) continue;
      if (!fkTablePairs.has(pairKey(e.from, e.to))) joins++;
      joinEvidence.add(e.id);
    }
    m['boundary.cross_joins'] = joins;
    details.evidence['boundary.cross_joins'] = [...joinEvidence].sort();
  } else gaps.push('no table access or EF relationship facts: cross_joins unknown');
  // CBT: transactions spanning tables owned by different candidates (needs transaction facts).
  // Imported transaction facts carry a window and an expiry: expired ones still count, marked stale (#239).
  const tx = graph.edges('SHARES_TRANSACTION_WITH');
  if (tx.length) {
    const crossing = tx.filter((e) => ownedHere.has(e.from) !== ownedHere.has(e.to));
    m['boundary.cross_transactions'] = crossing.length;
    details.evidence['boundary.cross_transactions'] = crossing.map((e) => e.id).sort();
    // Only imported facts were measured over a window; facts read from SQL or ORM code have no age.
    const imported = (crossing.length ? crossing : tx).filter((e) => e.attrs?.imported).map((e) => e.attrs);
    if (imported.length) {
      details.freshness['boundary.cross_transactions'] = freshnessOf(imported, now);
      gaps.push(...ageGaps('transaction evidence', details.freshness['boundary.cross_transactions'], now));
    }
    const measured = crossing.filter((e) => e.attrs?.observed_window);
    if (measured.length) {
      const starts = measured.map((e) => e.attrs.observed_window.start).sort();
      const ends = measured.map((e) => e.attrs.observed_window.end).sort();
      details.transactions = {
        label: 'observed',
        window: { start: starts[0], end: ends[ends.length - 1] },
        sources: [...new Set(measured.flatMap((e) => (e.attrs.sources ?? []).map((x) => `import:${x}`)))].sort(),
        transactions: measured.reduce((n, e) => n + (e.attrs.transactions ?? 0), 0),
        edges: measured.map((e) => e.id).sort().slice(0, 50),
      };
    }
  } else gaps.push('no transaction-boundary facts: cross_transactions unknown');
  // Delivery: measured deployments of the units this candidate's modules belong to.
  // Imported delivery facts carry a window and an expiry: expired ones still count, marked stale (#239).
  const deliveryAll = graph.nodes('deployable').filter((n) => n.attrs?.delivery);
  const releasedAll = graph.edges('RELEASED_WITH');
  if (!deliveryAll.length && !releasedAll.length) {
    gaps.push('no delivery history: deploy frequency, change failure rate and lead time unknown; import with unknot import deliveries');
  } else if (deliveryAll.length) {
    const memberList = [...members].map((id) => graph.node(id)?.path ?? id.slice('module:'.length));
    const placed = deliveryAll
      .map((n) => ({ node: n, unit: n.id.slice('deployable:'.length), delivery: n.attrs.delivery, members_under: memberList.filter((p) => underRoot(p, n.attrs.delivery.code_root)).length }))
      .filter((u) => u.members_under > 0)
      .sort((a, b) => a.unit.localeCompare(b.unit));
    if (!placed.length) {
      gaps.push(`delivery history exists for ${deliveryAll.length} unit(s) but the units could not be placed under this candidate: no unit's code_root contains a member module; a code_root column in the delivery import places them`);
    } else {
      const own = new Set(placed.map((u) => u.node.id));
      const partnersOf = (id) => releasedAll
        .filter((e) => e.from === id || e.to === id)
        .map((e) => ({ unit: (e.from === id ? e.to : e.from).slice('deployable:'.length), share: e.attrs.share, edge: e }))
        .sort((a, b) => a.unit.localeCompare(b.unit));
      const starts = placed.map((u) => u.delivery.observed_window?.start).filter(Boolean).sort();
      const ends = placed.map((u) => u.delivery.observed_window?.end).filter(Boolean).sort();
      details.delivery = {
        label: 'observed',
        ...(starts.length ? { window: { start: starts[0], end: ends[ends.length - 1] } } : {}),
        sources: [...new Set(placed.flatMap((u) => (u.delivery.sources ?? []).map((x) => `import:${x}`)))].sort(),
        units: placed.map((u) => ({
          unit: u.unit,
          deployments: u.delivery.deployments,
          deploys_per_week: u.delivery.deploys_per_week,
          change_failure_rate: u.delivery.change_failure_rate,
          lead_time_median_hours: u.delivery.lead_time_median_hours ?? null,
          members_under: u.members_under,
          released_with: partnersOf(u.node.id).map(({ unit, share }) => ({ unit, share })),
        })),
      };
      const coupling = releasedAll.filter((e) => own.has(e.from) !== own.has(e.to));
      if (coupling.length) {
        m['service.deploy_coupling'] = Math.max(...coupling.map((e) => e.attrs.share ?? 0));
        details.evidence['service.deploy_coupling'] = coupling.map((e) => e.id).sort();
        details.freshness['service.deploy_coupling'] = freshnessOf([...placed.map((u) => u.delivery), ...coupling.map((e) => e.attrs)], now);
        gaps.push(...ageGaps('delivery evidence', details.freshness['service.deploy_coupling'], now));
      }
    }
  }
  // CCL: share of co-change weight that crosses the boundary.
  if (!groupedHistory) {
    let inside = 0;
    let crossing = 0;
    const leaks = [];
    for (const id of members) {
      for (const e of [...graph.out(id, 'CO_CHANGES'), ...graph.in(id, 'CO_CHANGES')]) {
        const other = e.from === id ? e.to : e.from;
        if (members.has(other)) inside += e.attrs.degree ?? 0;
        else {
          crossing += e.attrs.degree ?? 0;
          leaks.push(e.id);
        }
      }
    }
    details.evidence['module.co_change_leak'] = leaks;
    if (inside + crossing > 0) m['module.co_change_leak'] = +(crossing / (inside + crossing)).toFixed(3);
    else gaps.push('no co-change history in the window: co_change_leak unknown');
  }
  // OA: largest single-owner share.
  const owners = new Map();
  const ownerOf = new Map();
  let owned = 0;
  for (const id of members) {
    const edges = graph.out(id, 'OWNED_BY');
    const o = (edges.find((e) => e.attrs.source === 'attribute') ?? edges[0])?.to;
    if (o) {
      ownerOf.set(id, o);
      owners.set(o, (owners.get(o) ?? 0) + 1);
      owned++;
    }
  }
  if (owned) {
    const ranked = [...owners].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const top = ranked[0][0];
    // Who the owners are and what share each holds, so owners.count reads with alignment.
    details.owners = ranked.slice(0, 10).map(([o, n]) => ({ owner: graph.node(o)?.name ?? o, modules: n, share: +(n / members.size).toFixed(3) }));
    if (owned < members.size) details.unowned = members.size - owned;
    details.evidence['ownership.alignment'] = [...ownerOf].filter(([, owner]) => owner === top).map(([id]) => id).sort();
    m['ownership.alignment'] = +(maxOf(owners.values()) / members.size).toFixed(3);
    m['owners.count'] = owners.size;
  } else gaps.push('no ownership facts (CODEOWNERS, catalog or configured C# attributes): ownership alignment unknown');
  // Requests interceptable: the candidate exposes routable entry points.
  // The seam may also be inbound runtime evidence: a traced service or endpoint whose code
  // root maps into the candidate shows that requests reach it.
  const seams = [];
  for (const id of members) for (const e of exposesWithin(graph, id)) seams.push(e.id);
  const memberPaths = [...members].map((id) => graph.node(id)?.path ?? id.slice(7));
  const traced = (n) => n.attrs?.span_count > 0 || n.attrs?.calls > 0 || n.attrs?.request_count > 0 || graph.in(n.id, 'RUNTIME_CALLS').length > 0;
  for (const n of [...graph.nodes('service'), ...graph.nodes('endpoint')]) {
    const root = typeof n.attrs?.code_root === 'string' ? n.attrs.code_root.replace(/^\.\//, '').replace(/\/$/, '') : '';
    if (root && root !== '.' && traced(n) && memberPaths.some((p) => p.startsWith(`${root}/`))) seams.push(n.id);
  }
  m['requests.interceptable'] = seams.length > 0 ? 1 : 0;
  details.evidence['requests.interceptable'] = seams;
  if (!seams.length) gaps.push('no routable seam (HTTP route or queue entry) visible in this repository: a caller in another repository or a gateway would show an existing seam; import its traces (evidence.traces) or a catalog that names the endpoints (evidence.catalogs)');
  // Cycles touching the candidate.
  let tests = 0;
  const testEdges = [];
  for (const id of members) {
    tests += graph.in(id, 'TESTS').length;
    for (const e of graph.in(id, 'TESTS')) testEdges.push(e.id);
  }
  details.evidence['tests.present'] = testEdges;
  m['tests.present'] = tests;
  m['boundary.internal_imports'] = internalImports;
  // A cycle that crosses the boundary blocks extraction; one wholly inside it does not
  // (it is the candidate's own problem, reported separately).
  const touching = (sccs ?? sccsOf(cycleGraph).map((c) => c.members)).filter((c) => c.some((x) => members.has(x)));
  const crossingCycles = touching.filter((c) => c.some((x) => !members.has(x)));
  m['cycle.size'] = crossingCycles.length ? Math.max(...crossingCycles.map((c) => c.length)) : 0;
  const worst = crossingCycles.slice().sort((a, b) => b.length - a.length)[0] ?? [];
  const inCycle = new Set(worst);
  const closing = worst.flatMap((x) => cycleGraph.out(x, 'IMPORTS').filter((e) => inCycle.has(e.to) && members.has(x) !== members.has(e.to)).map((e) => e.id));
  details.evidence['cycle.size'] = [...worst, ...closing];
  // `cycle.size` counts only cycles that cross the boundary; the cycle wholly inside it is
  // `boundary.internal_cycle_size`. `cycle.crossing_size` names the first so neither reads as "the cycle".
  // Both are context: the size of a component the candidate touches is the same for every candidate in it.
  m['cycle.crossing_size'] = m['cycle.size'];
  // The candidate's own part in a cycle (#73): collapsed to one node, its boundary edges that lie on
  // a cycle through it. An edge out lies on one when its target reaches the candidate again, an edge
  // in when the candidate reaches its source, both through files outside it.
  const imports = (id, dir) => cycleGraph[dir](id, 'IMPORTS').filter((e) => !e.attrs?.intra_package);
  const outward = [...members].flatMap((x) => imports(x, 'out').filter((e) => !members.has(e.to)));
  const inward = [...members].flatMap((x) => imports(x, 'in').filter((e) => !members.has(e.from)));
  const walk = (starts, next) => {
    const seen = new Set(starts);
    const queue = [...seen];
    while (queue.length) for (const y of next(queue.pop())) if (!members.has(y) && !seen.has(y)) { seen.add(y); queue.push(y); }
    return seen;
  };
  const reaching = walk(inward.map((e) => e.from), (x) => imports(x, 'in').map((e) => e.from));
  const back = outward.filter((e) => reaching.has(e.to));
  // Every file on a cycle through the candidate reaches it, so the forward walk stays inside `reaching`.
  const reached = back.length ? walk(back.map((e) => e.to), (x) => imports(x, 'out').map((e) => e.to).filter((y) => reaching.has(y))) : new Set();
  const onCycle = [...back, ...inward.filter((e) => reached.has(e.from))].map((e) => e.id).sort();
  m['cycle.boundary_edges'] = onCycle.length;
  details.evidence['cycle.boundary_edges'] = onCycle;
  const wholly = touching.filter((c) => c.every((x) => members.has(x))).sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1));
  m['boundary.internal_cycle_size'] = wholly.length ? wholly[0].length : 0;
  if (wholly.length) {
    // The stored breakdown of that component, the one `graph cycles` and diagnose read.
    const b = sccsOf(cycleGraph).find((c) => c.members.join() === wholly[0].join()) ?? cycleBreakdown(cycleView(cycleGraph), wholly[0], { edgeTypes: ['IMPORTS'], maxCycles: MAX_CYCLES });
    details.cycle_detail = { scope: 'internal', size: wholly[0].length, members: b.members, cycles: b.cycles.map((c) => c.nodes), cycles_truncated: b.truncated, cut: b.cut, declared_only: b.cut.filter((e) => e.declared_only).length };
  }
  // Consumers, contracts, per-unit CI and chattiness (spec §15A.4 and the card vocabulary).
  const consumers = new Set();
  let endpointsTotal = 0;
  for (const id of members) {
    for (const e of graph.in(id, 'IMPORTS')) if (!members.has(e.from) && graph.node(e.from)?.type === 'module') consumers.add(e.from);
    endpointsTotal += exposesWithin(graph, id).length;
  }
  m['module.consumers'] = consumers.size;
  details.evidence['module.consumers'] = [...consumers].sort();
  // A contract is an OpenAPI or Pact description of a served endpoint, or a typed HTTP client
  // its callers use; the routes and the clients per route go in the record.
  const contract = contractEvidence(graph, members, workspace);
  if (endpointsTotal || contract.present) m['contracts.present'] = contract.present ? 1 : 0;
  if (workspace && contract.routes.some((r) => r.workspace_mapped_at)) {
    details.workspace = { repository: workspace.repository, mapped_at: workspace.mapped_at, stale: workspace.stale };
    if (workspace.stale) gaps.push(`stale cross-repository evidence: this repository was mapped after the workspace map of ${workspace.mapped_at}; run unknot workspace map to refresh the clients and endpoints other repositories declare`);
  }
  if (contract.present) {
    details.contracts = contract.routes;
    details.evidence['contracts.present'] = contract.evidence;
    m['clients.count'] = contract.clients;
    const channels = contract.routes.filter((r) => r.source === 'messaging');
    if (channels.length) {
      m['contracts.consumers_per_channel'] = Math.max(...channels.map((r) => r.consumers));
      details.evidence['contracts.consumers_per_channel'] = channels.flatMap((r) => r.consumer_modules ?? []);
    }
    details.evidence['clients.count'] = contract.routes.flatMap((r) => r.interfaces).filter((x, i, a) => a.indexOf(x) === i).sort();
  }
  const dirs = [...new Set([...members].map((id) => (graph.node(id)?.path ?? id.slice(7)).split('/').slice(0, -1).join('/')))];
  const common = dirs.reduce((a, b) => {
    const x = a.split('/');
    const y = b.split('/');
    let i = 0;
    while (i < x.length && x[i] === y[i]) i++;
    return x.slice(0, i).join('/');
  }, dirs[0] ?? '');
  const workflows = graph.nodes('workflow');
  if (workflows.length) {
    m['ci.per_unit_pipeline'] = common && workflows.some((w) => (w.attrs?.paths ?? w.attrs?.path_filters ?? []).length && (w.attrs.paths ?? w.attrs.path_filters).every((p) => String(p).startsWith(common))) ? 1 : 0;
  }
  const services = graph.nodes('service').filter((sv) => sv.attrs?.code_root && common && (sv.attrs.code_root.startsWith(common) || common.startsWith(sv.attrs.code_root)));
  const perRequest = services.flatMap((sv) => graph.out(sv.id, 'RUNTIME_CALLS').map((e) => e.attrs.per_request_p95 ?? 0));
  if (perRequest.length) m['boundary.calls_per_request_p95'] = Math.max(...perRequest);
  else if (!graph.edges('RUNTIME_CALLS').length) gaps.push('no runtime traces: chattiness (calls per request) unknown');
  // Measured traffic across the boundary (imported tables or traces), with the window it covers.
  const rt = runtimeBoundary(graph, members, { now });
  Object.assign(m, rt.metrics);
  Object.assign(details.freshness, rt.freshness);
  gaps.push(...rt.gaps);
  if (rt.runtime) details.runtime = rt.runtime;
  const tableEvidence = runtimeTableEvidence(graph, members, relatedTables, now);
  if (tableEvidence) {
    details.tableAccess = tableEvidence.summary;
    if (tableEvidence.summary.edges.length) {
      m['runtime.table_accesses'] = tableEvidence.summary.accesses;
      details.freshness['runtime.table_accesses'] = tableEvidence.freshness;
    }
    gaps.push(...ageGaps('table usage evidence', tableEvidence.freshness, now));
  }
  return { metrics: m, gaps, details };
}
