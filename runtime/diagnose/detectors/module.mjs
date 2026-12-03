// Module-level (structural) detectors: dependency cycles, stability violations, hubs,
// co-change coupling, leaked internals, bloated APIs, low-cohesion packages and layer
// violations. They read IMPORTS / CO_CHANGES / CONTAINS edges only. Thresholds come from
// config.detectors['module.<name>'] and every one in effect is echoed in the draft.

import { concentrationDefaults, hasKnowledgeRisk } from '../../graph/history.mjs';
import { packageName } from '../../core/paths.mjs';
import { pathInScope, scopePredicate } from '../../core/scope.mjs';
import { condense, cycleBreakdown, instability, partialModuleGroups, shortestCycle, stronglyConnected } from '../../graph/algorithms.mjs';
import { collapseBarrels } from '../../graph/barrels.mjs';
import { MAX_CYCLES, derivedFor, impossibleByBuild, layerSpec, layersFor, strictView } from '../../graph/derived.mjs';
import { LANGUAGE_IDS } from '../../graph/languages.mjs';
import { clamp, isTestModule, opt } from './local.mjs';
import { inLibraryDir } from '../conventions.mjs';

const byId = (a, b) => (a.id < b.id ? -1 : 1);
const IMPORT = ['IMPORTS'];

/** Source (non-test) module nodes in stable order. */
function sourceModules(graph) {
  return [...graph.nodes('module')].filter((m) => !isTestModule(m)).sort(byId);
}

/** Module-to-module IMPORTS edges between source modules (tests and externals excluded). */
function moduleImports(graph, mods) {
  const ids = new Set(mods.map((m) => m.id));
  const out = [];
  for (const m of mods) for (const e of graph.out(m.id, IMPORT)) if (ids.has(e.to) && e.to !== m.id) out.push(e);
  return out;
}

/**
 * Package grouping: the CONTAINS parent of type package when there is one, otherwise the
 * first directory segment after any root directory (src, lib, ...) shared by every module.
 * Files at the top of the tree belong to no package (null).
 */
function packageGrouping(graph, mods) {
  const segs = mods.map((m) => (m.path ?? '').split('/').slice(0, -1));
  let skip = 0;
  while (segs.length && segs.every((s) => s.length > skip + 1 && s[skip] === segs[0][skip])) skip++;
  const cache = new Map();
  const groupOf = (id) => {
    if (cache.has(id)) return cache.get(id);
    const n = graph.node(id);
    let g = null;
    if (n && n.type === 'module') {
      const parent = graph.parent(id);
      if (parent && parent.type === 'package') g = parent.id;
      else {
        const dir = (n.path ?? '').split('/').slice(0, -1);
        g = dir.length > skip ? dir.slice(0, skip + 1).join('/') : null;
      }
    }
    cache.set(id, g);
    return g;
  };
  return { groupOf, label: (g) => (g.startsWith('package:') ? packageName(graph, g) : g) };
}

const pathOf = (graph, id) => graph.node(id)?.path ?? id.replace(/^module:/, '');
const sortedUnique = (a) => [...new Set(a)].sort();

/** Fields shared by every module draft; detectors add the specifics. */
function draft(spec) {
  return {
    quality_impacts: { changeability: 'high', reliability: 'low', security: 'low' },
    blast_radius: 'bounded',
    recovery: { type: 'revert', notes: 'Structural changes land as small commits; reverting restores the previous dependency shape.' },
    ...spec,
  };
}

function define({ name, kinds, defaults = {}, run, needsHistory = false }) {
  return {
    id: `module.${name}`,
    version: '1.0.0',
    category: 'module',
    kinds,
    ...(needsHistory && { needs_history: true }),
    detect(ctx) {
      const options = {};
      for (const [k, v] of Object.entries(defaults)) options[k] = opt(ctx.options, k, v);
      return run(ctx.graph, options, ctx.options ?? {}, ctx);
    },
  };
}

const testsOn = (graph, ids) => ids.reduce((n, id) => n + graph.in(id, 'TESTS').length, 0);
const verifyStructural = (tests) => [
  tests === 0
    ? 'Few or no tests cover these modules: add characterization tests for the imports being moved first.'
    : `Run the ${tests} covering test(s) before and after each step.`,
  'Re-run `unknot map` and confirm the finding disappears and no new cycle appears.',
  'Run the project type check, linter and build.',
];

// ---------------------------------------------------------------------------------------
// dependency-cycle (module level and package level)
// ---------------------------------------------------------------------------------------

/** Does the subgraph of `members` over `edgesOf(id)` still contain a cycle? (Kahn peeling: nodes left over are on or behind one.) */
function hasCycle(members, edgesOf) {
  const set = new Set(members);
  const indeg = new Map(members.map((id) => [id, 0]));
  const succ = new Map(members.map((id) => [id, edgesOf(id).map((e) => e.to).filter((t) => set.has(t) && t !== id)]));
  for (const list of succ.values()) for (const t of list) indeg.set(t, indeg.get(t) + 1);
  const queue = members.filter((id) => indeg.get(id) === 0);
  let removed = 0;
  while (queue.length) {
    const id = queue.pop();
    removed++;
    for (const t of succ.get(id)) {
      indeg.set(t, indeg.get(t) - 1);
      if (indeg.get(t) === 0) queue.push(t);
    }
  }
  return removed < members.length;
}

/** Cut edges listed as evidence of one cycle finding; the rest are counted. */
const MAX_CUT_EVIDENCE = 25;

function cycleLanguage(modules) {
  const languages = new Set(modules.map((m) => m.attrs?.language));
  if (languages.size === 1 && languages.has(LANGUAGE_IDS.CSHARP)) return LANGUAGE_IDS.CSHARP;
  if (languages.size && [...languages].every((lang) => lang === LANGUAGE_IDS.JAVA || lang === LANGUAGE_IDS.KOTLIN)) return 'jvm';
  return null;
}

function cycleAdvice(lang) {
  const dotnet = lang === LANGUAGE_IDS.CSHARP;
  const unit = dotnet ? 'project or namespace' : 'build module or package';
  return {
    why_accidental: `A dependency loop makes the types harder to change independently and can couple ${unit} boundaries.`,
    essential_considerations: [dotnet
      ? 'Bidirectional navigation properties can represent a required domain relationship. Check whether both sides need a concrete type.'
      : 'Mutually related domain types can belong to a single cohesive package. Check where a package boundary should be enforced.'],
    smallest_simplification: dotnet
      ? 'Check whether a concrete type reference, such as a navigation property, closes the loop. Move stable contracts to a shared namespace or project, or depend on an interface owned by the caller.'
      : 'Move shared contracts to a lower-level package or build module, or invert a concrete dependency through an interface owned by the caller.',
    invariants: [dotnet
      ? 'Preserve public type names, assembly compatibility and dependency injection registrations.'
      : 'Preserve public type names, build module exports and dependency injection bindings.',
    dotnet ? 'Preserve navigation, serialization and persistence behaviour where these relationships are mapped.'
      : 'Preserve runtime behaviour and reflection or serialization contracts.'],
    risks: [dotnet ? 'Moving a type can change assembly identity, dependency injection or ORM relationship mapping.'
      : 'Moving a type can change package visibility, module exports or framework discovery.'],
    alternatives: [
      { id: 'retain', summary: `Keep tightly coupled types together where they form one cohesive ${unit}.` },
      { id: 'extract-shared', summary: 'Move shared contracts to a lower-level dependency.' },
      { id: 'invert-dependency', summary: 'Depend on a caller-owned interface and wire the implementation at composition time.' },
    ],
  };
}

const dependencyCycle = define({
  name: 'dependency-cycle',
  kinds: ['module.dependency-cycle', 'module.package-cycle'],
  defaults: { min_size: 2 },
  run(graph, o, _raw, ctx) {
    const out = [];
    const mods = sourceModules(graph);
    const scoped = ctx?.scope?.length ? scopePredicate(graph, ctx.scope) : null;
    const modIds = new Set(mods.map((m) => m.id));

    // Lazy (function-body) and type-only imports do not form a runtime cycle: the derived
    // runtime components, the same ones `graph cycles` marks as reported.
    const strict = strictView(graph);
    const navigationByModule = new Map();
    for (const e of graph.edges('REFERENCES')) {
      if (e.attrs.orm !== 'efcore' || !e.attrs.navigations?.length) continue;
      const from = `module:${graph.node(e.from)?.path}`;
      const to = `module:${graph.node(e.to)?.path}`;
      if (from === to || !modIds.has(from) || !modIds.has(to)) continue;
      (navigationByModule.get(from) ?? navigationByModule.set(from, []).get(from)).push({ from, to, edge: e });
    }
    // A package cycle over exactly the files of a file cycle is one subject: it folds into that finding (#76).
    const fileCycles = new Map();
    for (const comp of derivedFor(graph, 'scc_strict').map((r) => r.body.members)) {
      const members = comp.filter((id) => modIds.has(id));
      if (members.length < o.min_size) continue;
      const lang = cycleLanguage(members.map((id) => graph.node(id)));
      const areas = lang && new Map(members.map((id) => {
        const node = graph.node(id);
        const dir = node.path?.split('/').slice(0, -1).join('/');
        return [id, JSON.stringify([dir, node.attrs?.namespace ?? node.attrs?.package])];
      }));
      const acrossAreas = lang && shortestCycle(strict, members, IMPORT, (a, b) => areas.get(a) !== areas.get(b));
      const cycle = acrossAreas || shortestCycle(strict, members, IMPORT) || members.slice(0, 2);
      const paths = cycle.map((id) => pathOf(graph, id));
      const tests = testsOn(graph, members);
      // The edges whose removal leaves the component acyclic, declared-only ones first; an ordering
      // heuristic past the size where the exact search stops being affordable.
      const breakdown = cycleBreakdown(strict, members, { edgeTypes: IMPORT, maxCycles: MAX_CYCLES });
      const build = impossibleByBuild(graph, members, strict);
      const cutEvidence = breakdown.cut.slice(0, MAX_CUT_EVIDENCE).map((e) => ({
        ref: e.from,
        // A cut edge matched by name is inferred, as the graph labels it (#77).
        label: breakdown.cut_heuristic || strict.out(e.from, IMPORT).find((x) => x.to === e.to)?.label === 'inferred' ? 'inferred' : 'observed',
        summary: `cut: ${pathOf(graph, e.from)} -> ${pathOf(graph, e.to)}${e.declared_only ? ` (declared-only: unused member ${e.unused_member ?? 'of that type'})` : ''}${e.closes ? `, closes ${e.closes} listed cycle${e.closes === 1 ? '' : 's'}` : ''}`,
        source_ref: `${pathOf(graph, e.from)}:${e.line ?? 1}`,
      }));
      if (breakdown.cut.length > cutEvidence.length) cutEvidence.push({ ref: members[0], label: 'inferred', summary: `${breakdown.cut.length - cutEvidence.length} more cut edges (graph cycles lists them all)`, source_ref: null });
      // Members a scoped run leaves out still close the cycle: say which.
      const outside = scoped ? members.filter((id) => !pathInScope(pathOf(graph, id), scoped)).map((id) => pathOf(graph, id)) : [];
      const outsideEvidence = outside.length ? [{ ref: members[0], label: 'observed', summary: `${outside.length} member${outside.length === 1 ? '' : 's'} outside the scope close${outside.length === 1 ? 's' : ''} this cycle: ${outside.slice(0, 20).join(', ')}${outside.length > 20 ? ', ...' : ''}`, source_ref: null }] : [];
      // Links that only declare a field or property nobody uses (attrs.declared_only).
      const inComp = new Set(members);
      const navigationEvidence = [];
      for (const id of members) {
        const targets = new Set(strict.out(id, IMPORT).map((e) => e.to));
        for (const { to, edge } of navigationByModule.get(id) ?? []) {
          if (!inComp.has(to) || !targets.has(to)) continue;
          for (const nav of edge.attrs.navigations) {
            if (navigationEvidence.length >= 10) break;
            navigationEvidence.push({
              ref: edge.id, label: 'inferred',
              summary: `EF Core navigation property ${graph.node(edge.from).name}.${nav.member} depends on ${graph.node(edge.to).name} (${pathOf(graph, to)})`,
              source_ref: nav.source_ref,
            });
          }
        }
      }
      const unusedLinks = [];
      for (const id of members) for (const e of strict.out(id, IMPORT)) if (e.attrs?.declared_only && inComp.has(e.to)) unusedLinks.push(e);
      const survives = !unusedLinks.length || hasCycle(members, (id) => strict.out(id, IMPORT).filter((e) => !e.attrs?.declared_only));
      const cycleLink = !survives && cycle.map((id, i) => strict.out(id, IMPORT).find((e) => e.to === cycle[(i + 1) % cycle.length] && e.attrs?.declared_only)).find(Boolean);
      const unusedOnly = cycleLink ? { file: pathOf(graph, cycleLink.from), member: cycleLink.attrs.unused_member } : null;
      const unusedEvidence = unusedLinks.slice(0, 10).map((e) => ({
        ref: e.from,
        label: e.label === 'inferred' ? 'inferred' : 'observed',
        summary: `unused link: ${pathOf(graph, e.from)} only declares ${e.attrs.unused_member ?? 'a member'} of type ${pathOf(graph, e.to)}`,
        source_ref: `${pathOf(graph, e.from)}:${e.attrs?.line ?? 1}`,
      }));
      const subject = lang ? 'files form a type dependency cycle' : 'modules form an import cycle';
      fileCycles.set(members.map((id) => pathOf(graph, id)).sort().join('\n'), out.length);
      out.push(draft({
        kind: 'module.dependency-cycle',
        title: unusedOnly
          ? `${members.length} ${subject} that closes only through ${unusedOnly.file}'s unused member ${unusedOnly.member}: ${[...paths, paths[0]].join(' -> ')}`
          : `${members.length} ${subject}: ${[...paths, paths[0]].join(' -> ')}`,
        scope: members.map((id) => pathOf(graph, id)),
        key: `cycle:${members[0]}`,
        evidence: cycle.map((id, i) => ({
          ref: id,
          label: 'observed',
          summary: `${lang ? 'depends on' : 'imports'} ${pathOf(graph, cycle[(i + 1) % cycle.length])}`,
          source_ref: `${pathOf(graph, id)}:${strict.out(id, IMPORT).find((e) => e.to === cycle[(i + 1) % cycle.length])?.attrs?.line ?? 1}`,
        })).concat(navigationEvidence, cutEvidence, outsideEvidence, unusedEvidence),
        measurements: { 'cycle.size': members.length, 'cycle.cut_edges': breakdown.cut.length, 'cycle.cut_declared_only': breakdown.cut.filter((e) => e.declared_only).length, ...(breakdown.cut_heuristic && { 'cycle.cut_heuristic': true }), ...(outside.length && { 'cycle.outside_scope': outside.length }), 'tests.present': tests, ...(unusedLinks.length && { 'cycle.unused_links': unusedLinks.length }) },
        thresholds: { min_size: o.min_size, 'min_size.note': 'a cycle of two or more modules is a defect in the acyclic-dependencies sense; no heuristic threshold' },
        why_accidental: 'Modules in a cycle cannot be understood, tested, versioned or released independently; the cycle is rarely a design choice.',
        essential_considerations: ['A cycle can be intentional in tightly coupled mutual recursion (parser and AST visitor) where splitting would be artificial.', 'Type-only or lazily evaluated imports may not form a runtime cycle.'],
        smallest_simplification: unusedOnly
          ? `The cycle closes only through ${unusedOnly.file}'s unused member ${unusedOnly.member}: remove the unused member (and its injection, if any) and the cycle is gone.`
          : `Break the cycle at its weakest edge: move the shared definitions that ${paths[paths.length - 1]} needs from ${paths[0]} into a third module both import, or invert one edge behind an interface.`,
        invariants: ['Exported names and their behaviour are unchanged.', 'Import-time side effects keep their order.'],
        risks: ['Moving a definition changes import order and can expose initialisation-order bugs.', 'Public import paths change unless the old module re-exports.'],
        verification: verifyStructural(tests),
        quality_impacts: { changeability: 'high', reliability: 'medium', security: 'low' },
        blast_radius: members.length > 5 ? 'moderate' : 'bounded',
        factors: unusedOnly
          ? { benefit: 1, evidence: 0.7, reversibility: 0.95, blast: 1, cost: 1, uncertainty: 1 }
          : { benefit: clamp(Math.round(2 + Math.log2(members.length)), 1, 5), evidence: 0.9, reversibility: 0.9, blast: members.length > 5 ? 3 : 2, cost: clamp(Math.ceil(members.length / 3) + 1, 2, 5), uncertainty: 1 },
        uncertainties: [lang
          ? 'Some type references are inferred from names. Verify their targets and project or package boundaries against the build.'
          : 'Type-only imports are counted as edges when the adapter does not label them, which may overstate a cycle.', ...(build ? [`impossible_by_build: the cycle spans build units ${build.units.join(', ')} that the build cannot have in a cycle, so one of its edges is an analysis artifact or the code does not build; check ${build.closing.slice(0, 5).map((e) => `${pathOf(graph, e.from)} -> ${pathOf(graph, e.to)}`).join(', ')}.`] : [])],
        alternatives: [
          { id: 'retain', summary: 'Keep the cycle if the modules are one conceptual unit; then merge them or document the grouping so it is treated as a single component.' },
          { id: 'extract-shared', summary: 'Move the shared definitions to a third module that both depend on.' },
          { id: 'invert-dependency', summary: 'Invert one edge behind an interface owned by the depending side.' },
        ],
        patterns: ['domain.acyclic-dependencies', 'domain.dependency-inversion'],
        ...(lang && cycleAdvice(lang)),
        ...(lang && unusedOnly && { smallest_simplification: `Remove ${unusedOnly.file}'s unused member ${unusedOnly.member} and its injection, if any. This removes the dependency that closes the cycle.` }),
      }));
    }

    // Package-level cycles: condense modules into packages and look for cycles of packages.
    const grouping = packageGrouping(graph, mods);
    const cg = condense(graph, (id) => (modIds.has(id) ? grouping.groupOf(id) : null), IMPORT);
    for (const comp of stronglyConnected(cg, { edgeTypes: ['DEPENDS_ON'] })) {
      if (comp.length < 2) continue;
      const cycle = shortestCycle(cg, comp, ['DEPENDS_ON']) ?? comp.slice(0, 2);
      const labels = cycle.map((g) => grouping.label(g));
      const members = mods.filter((m) => comp.includes(grouping.groupOf(m.id)));
      const edgeLines = cycle.map((g, i) => {
        const h = cycle[(i + 1) % cycle.length];
        const count = cg.out(g, 'DEPENDS_ON').find((e) => e.to === h)?.attrs.count ?? 0;
        return { from: g, to: h, count };
      });
      const sample = (g, h) => {
        for (const m of members) {
          if (grouping.groupOf(m.id) !== g) continue;
          const e = graph.out(m.id, IMPORT).find((x) => grouping.groupOf(x.to) === h);
          if (e) return `${m.path}:${e.attrs?.line ?? 1}`;
        }
        return null;
      };
      const tests = testsOn(graph, members.map((m) => m.id));
      const same = fileCycles.get(members.map((m) => m.path).sort().join('\n'));
      if (same !== undefined) {
        const d = out[same];
        d.related_kinds = ['module.package-cycle'];
        d.folds = [{ kind: 'module.package-cycle', key: `package-cycle:${comp[0]}` }];
        d.measurements['cycle.packages'] = comp.length;
        d.evidence.push({ ref: members[0].id, label: 'observed', summary: `the same files form a cycle of ${comp.length} packages: ${[...labels, labels[0]].join(' -> ')}`, source_ref: null });
        continue;
      }
      const lang = cycleLanguage(members);
      const units = lang === LANGUAGE_IDS.CSHARP ? 'projects or namespaces' : lang === 'jvm' ? 'build modules or packages' : 'packages';
      out.push(draft({
        kind: 'module.package-cycle',
        title: `${comp.length} ${units} depend on each other in a cycle: ${[...labels, labels[0]].join(' -> ')}`,
        scope: sortedUnique(edgeLines.map((l) => sample(l.from, l.to)?.split(':')[0]).filter(Boolean)).slice(0, 50),
        key: `package-cycle:${comp[0]}`,
        evidence: edgeLines.map((l) => ({
          ref: l.from,
          label: 'observed',
          summary: `${grouping.label(l.from)} -> ${grouping.label(l.to)} via ${l.count} import(s)`,
          source_ref: sample(l.from, l.to),
        })),
        measurements: { 'cycle.size': comp.length, 'tests.present': tests },
        thresholds: { min_packages: 2, note: 'packages are CONTAINS package nodes, else the first directory below any shared root (heuristic grouping)' },
        why_accidental: 'Packages that depend on each other in a loop cannot be layered, released or extracted separately.',
        essential_considerations: ['The directory grouping may not match real package boundaries; a cycle between folders of one package is harmless.'],
        smallest_simplification: `Cut the weakest package edge (${[...edgeLines].sort((a, b) => a.count - b.count)[0].count} import(s)) by moving the imported definitions to the depending side or a shared package.`,
        invariants: ['Exported names and behaviour are unchanged.'],
        risks: ['Moving definitions across packages changes public import paths.'],
        verification: verifyStructural(tests),
        quality_impacts: { changeability: 'high', reliability: 'low', security: 'low' },
        blast_radius: 'moderate',
        factors: { benefit: clamp(2 + comp.length, 1, 5), evidence: 0.6, reversibility: 0.9, blast: 3, cost: 4, uncertainty: 2 },
        uncertainties: ['Package membership is inferred from directories unless the adapter emitted package CONTAINS edges.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it if the "packages" are really one component split across folders.' },
          { id: 'merge-packages', summary: 'Merge the cyclic packages into one.' },
          { id: 'extract-shared', summary: 'Extract the mutually needed definitions into a lower package.' },
        ],
        patterns: ['domain.acyclic-dependencies', 'domain.dependency-inversion'],
        ...(lang && cycleAdvice(lang)),
      }));
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// unstable-dependency (Stable Dependencies Principle)
// ---------------------------------------------------------------------------------------

const unstableDependency = define({
  name: 'unstable-dependency',
  kinds: ['module.unstable-dependency'],
  defaults: { stable_max: 0.3, unstable_min: 0.7, min_dependents: 3 },
  run(graph, o) {
    const out = [];
    graph = collapseBarrels(graph);
    const mods = sourceModules(graph).filter((m) => !m.attrs.barrel);
    const ids = mods.map((m) => m.id);
    const edges = moduleImports(graph, mods);
    const emit = ({ key, fromLabel, toLabel, fromI, toI, fromCa, count, ref, source_ref, scope, level, tests }) => {
      out.push(draft({
        kind: 'module.unstable-dependency',
        title: `${level} ${fromLabel} (instability ${fromI.toFixed(2)}) depends on ${toLabel} (instability ${toI.toFixed(2)})`,
        scope,
        key,
        evidence: [{ ref, label: 'observed', summary: `stable ${level} with ${fromCa} dependents imports a volatile one (${count} import(s))`, source_ref }],
        measurements: { 'module.instability': fromI, 'tests.present': tests },
        thresholds: { stable_max: o.stable_max, unstable_min: o.unstable_min, min_dependents: o.min_dependents, note: 'heuristic: Martin instability I = Ce/(Ca+Ce); the cut-offs are conventions' },
        why_accidental: 'A widely depended-on unit that itself depends on volatile code spreads that volatility to all its dependents.',
        essential_considerations: ['Instability reflects current dependencies, not intended volatility; a young module looks unstable only because few use it yet.'],
        smallest_simplification: `Introduce an interface owned by ${fromLabel} that ${toLabel} implements, so the stable side no longer imports the volatile one.`,
        invariants: ['Behaviour of the stable unit is unchanged.', 'Its public exports are unchanged.'],
        risks: ['Adds an interface that has one implementation until a second consumer exists.'],
        verification: verifyStructural(tests),
        factors: { benefit: 2, evidence: 0.6, reversibility: 0.9, blast: 2, cost: 3, uncertainty: 3 },
        uncertainties: ['Heuristic: the principle is a guide, and instability computed from a partial graph can mislead.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it if the "unstable" target is in fact slow-changing (check its churn) or the dependency is a stable data type.' },
          { id: 'invert-dependency', summary: 'Invert the edge with an interface owned by the stable side.' },
        ],
        patterns: ['domain.stable-dependencies', 'domain.dependency-inversion'],
      }));
    };

    // Module level: only modules with enough dependents, so a leaf script never qualifies.
    const mi = instability(graph, ids, IMPORT);
    for (const e of edges) {
      const a = mi.get(e.from);
      const b = mi.get(e.to);
      if (!a || !b || a.instability == null || b.instability == null) continue;
      if (a.instability > o.stable_max || b.instability < o.unstable_min || a.ca < o.min_dependents) continue;
      // A re-export facade (package __init__, index barrel) depends on its submodules by
      // construction; "stable depends on volatile" says nothing about it.
      if (isFacade(graph, e.from)) continue;
      const ctx = pathOf(graph, e.from);
      emit({
        key: `sdp:${e.from}->${e.to}`, level: 'module', fromLabel: ctx, toLabel: pathOf(graph, e.to), fromI: a.instability, toI: b.instability,
        fromCa: a.ca, count: 1, ref: e.from, source_ref: `${ctx}:${e.attrs?.line ?? 1}`, scope: [ctx, pathOf(graph, e.to)], tests: testsOn(graph, [e.from, e.to]),
      });
    }

    // Package level over the same grouping used for cycles.
    const grouping = packageGrouping(graph, mods);
    const pkgOf = (id) => grouping.groupOf(id);
    const pi = instability(graph, ids, IMPORT, pkgOf);
    const pairs = new Map();
    for (const e of edges) {
      const g = pkgOf(e.from);
      const h = pkgOf(e.to);
      if (g == null || h == null || g === h) continue;
      const k = `${g}\0${h}`;
      if (!pairs.has(k)) pairs.set(k, { g, h, edges: [] });
      pairs.get(k).edges.push(e);
    }
    for (const k of [...pairs.keys()].sort()) {
      const { g, h, edges: es } = pairs.get(k);
      const a = pi.get(g);
      const b = pi.get(h);
      if (!a || !b || a.instability == null || b.instability == null) continue;
      if (a.instability > o.stable_max || b.instability < o.unstable_min || a.ca < o.min_dependents) continue;
      const first = es[0];
      emit({
        key: `sdp-package:${g}->${h}`, level: 'package', fromLabel: grouping.label(g), toLabel: grouping.label(h), fromI: a.instability, toI: b.instability,
        fromCa: a.ca, count: es.length, ref: first.from, source_ref: `${pathOf(graph, first.from)}:${first.attrs?.line ?? 1}`,
        scope: sortedUnique(es.slice(0, 10).flatMap((e) => [pathOf(graph, e.from), pathOf(graph, e.to)])), tests: testsOn(graph, es.map((e) => e.from)),
      });
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// hub-module
// ---------------------------------------------------------------------------------------

const hubModule = define({
  name: 'hub-module',
  kinds: ['module.hub-module'],
  defaults: { fan_in: 15, fan_out: 15 },
  run(graph, o, _raw, ctx) {
    const out = [];
    graph = collapseBarrels(graph);
    // No CO_CHANGES edges means none only when the map measured co-change: a shallow cut or a too-short history leaves it null.
    const coChangeMeasured = ctx?.history?.co_change_pairs != null;
    const mods = sourceModules(graph).filter((m) => !m.attrs.barrel);
    const ids = new Set(mods.map((m) => m.id));
    const groupOf = partialModuleGroups(graph, ids);
    // The stable-abstractions case (#558): who subclasses or implements a type in each module, and which modules declare only interfaces.
    const subtypers = new Map();
    for (const e of [...graph.edges('EXTENDS'), ...graph.edges('IMPLEMENTS')]) {
      const from = graph.node(e.from)?.path;
      const to = graph.node(e.to)?.path;
      if (from && to && from !== to) (subtypers.get(`module:${to}`) ?? subtypers.set(`module:${to}`, new Set()).get(`module:${to}`)).add(`module:${from}`);
    }
    // A file whose top-level declarations are all interfaces or type aliases: its importers can only use its types.
    const interfaceOnly = (id) => { const kids = graph.children(id); return kids.some((n) => n.type === 'interface') && kids.every((n) => n.type === 'interface' || n.type === 'type'); };
    const done = new Set();
    for (const m of mods) {
      const g = groupOf.get(m.id);
      if (g && done.has(g)) continue;
      if (g) done.add(g);
      const own = new Set(g ? g.files : [m.id]);
      // An import of a whole package targets every file in it, so it says nothing about this file.
      // A reference inside one package (where the package is the unit) is not an import of the file.
      const fi = sortedUnique([...own].flatMap((id) => graph.in(id, IMPORT)).filter((e) => !e.attrs?.package_level && !e.attrs?.intra_package).map((e) => e.from).filter((f) => !own.has(f) && ids.has(f)));
      const fo = sortedUnique([...own].flatMap((id) => graph.out(id, IMPORT)).filter((e) => !e.attrs?.intra_package).map((e) => e.to).filter((t) => !own.has(t) && ids.has(t)));
      if (fi.length < o.fan_in || fo.length < o.fan_out) continue;
      const tests = testsOn(graph, [...own]);
      const paths = [...own].map((id) => graph.node(id)?.path ?? id.slice(7)).sort();
      const churn = [...own].map((id) => graph.node(id)?.attrs?.churn_commits).filter((c) => c != null);
      const fiSet = new Set(fi);
      // Dependents that use the hub as a base or interface: they subclass or implement one of its types, or it declares only interfaces.
      const bases = [...own].every(interfaceOnly) ? fi.length : new Set([...own].flatMap((id) => [...(subtypers.get(id) ?? [])]).filter((f) => fiSet.has(f))).size;
      const coChanging = new Set([...own].flatMap((id) => [...graph.out(id, 'CO_CHANGES').map((e) => e.to), ...graph.in(id, 'CO_CHANGES').map((e) => e.from)]).filter((f) => fiSet.has(f))).size;
      // Mostly used as an abstraction and never edited together with its dependents: a hub by design, essential rather than accidental.
      // Unmeasured history (no churn on its files, or co-change unmeasured) cannot show that, so such a hub is not called stable.
      const stable = coChangeMeasured && churn.length > 0 && bases * 2 >= fi.length && coChanging === 0;
      out.push(draft({
        kind: 'module.hub-module',
        title: g ? `${g.name}, a partial type in ${paths.length} files, is a hub: ${fi.length} modules import it and it imports ${fo.length}` : `${m.path} is a hub: ${fi.length} modules import it and it imports ${fo.length}`,
        scope: g ? paths : [m.path],
        key: m.id,
        evidence: [{ ref: m.id, label: 'observed', summary: `fan-in ${fi.length}, fan-out ${fo.length}${g ? `, declared in ${paths.join(', ')}${g.others.length ? `, with ${[...new Set(g.others)].sort().join(', ')}` : ''}` : ''}`, source_ref: `${m.path}:1` }],
        measurements: { 'module.fan_in': fi.length, 'module.fan_out': fo.length, 'module.consumers': fi.length, 'module.loc': [...own].reduce((n, id) => n + (graph.node(id)?.attrs?.loc ?? 0), 0), 'module.base_dependents': bases, 'module.co_changing_dependents': coChanging, 'module.stable_abstraction': stable, 'tests.present': tests, ...(churn.length && { 'module.churn': Math.max(...churn) }) },
        thresholds: { fan_in: o.fan_in, fan_out: o.fan_out, note: 'heuristic: both directions high means changes ripple in and out' },
        why_accidental: 'A module both widely used and widely dependent is a coupling junction: any change to it or its dependencies touches many unrelated modules.',
        essential_considerations: ['An application composition root or an index/barrel file is expected to import widely.',
          ...(stable ? [`${bases} of its ${fi.length} dependents subclass or implement it and none changes with it: a stable base or interface is a hub by design, so it ranks as essential.`] : [])],
        smallest_simplification: `Split ${g ? `the type ${g.name} (${paths.join(', ')})` : m.path} so the part many modules use (stable types) is separate from the part that orchestrates many collaborators.`,
        invariants: ['Public exports remain importable from the original path (re-export).', 'Behaviour is unchanged.'],
        risks: ['Re-exports can hide new cycles.', 'Importers must be re-pointed in a coordinated change if re-exports are dropped.'],
        verification: verifyStructural(tests),
        blast_radius: 'high',
        factors: { benefit: stable ? 1 : 3, evidence: 0.9, reversibility: 0.9, blast: 4, cost: 4, uncertainty: stable ? 3 : 2 },
        uncertainties: ['A composition root or barrel file legitimately has high fan-out; check what the module is for before acting.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it if it is a composition root, router or barrel whose job is to connect things.' },
          { id: 'split-module', summary: 'Split the stable shared part from the orchestration part.' },
          { id: 'facade', summary: 'Narrow consumers to a small facade over the hub.' },
        ],
        patterns: ['anti-pattern.big-ball-of-mud', 'domain.module-facade'],
      }));
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// shotgun-surgery (change coupling across packages)
// ---------------------------------------------------------------------------------------

const shotgunSurgery = define({
  name: 'shotgun-surgery',
  kinds: ['module.shotgun-surgery'],
  needsHistory: true,
  defaults: { min_packages: 4, min_degree: 0.5 },
  run(graph, o) {
    const out = [];
    const mods = sourceModules(graph);
    const ids = new Set(mods.map((m) => m.id));
    const grouping = packageGrouping(graph, mods);
    for (const m of mods) {
      const partners = [];
      for (const e of [...graph.out(m.id, 'CO_CHANGES'), ...graph.in(m.id, 'CO_CHANGES')]) {
        const other = e.from === m.id ? e.to : e.from;
        const degree = e.attrs?.degree ?? 0;
        if (!ids.has(other) || degree < o.min_degree) continue;
        partners.push({ id: other, degree, shared: e.attrs?.shared ?? 0 });
      }
      const pkgs = sortedUnique(partners.map((p) => grouping.groupOf(p.id)).filter((g) => g != null));
      if (pkgs.length < o.min_packages) continue;
      partners.sort((a, b) => b.degree - a.degree || (a.id < b.id ? -1 : 1));
      const tests = graph.in(m.id, 'TESTS').length;
      out.push(draft({
        kind: 'module.shotgun-surgery',
        title: `Changing ${m.path} usually means changing ${partners.length} files across ${pkgs.length} packages`,
        scope: sortedUnique([m.path, ...partners.slice(0, 10).map((p) => pathOf(graph, p.id))]),
        key: m.id,
        evidence: [
          { ref: m.id, label: 'observed', summary: `${partners.length} co-change partners with degree >= ${o.min_degree} in ${pkgs.length} packages`, source_ref: `${m.path}:1` },
          ...partners.slice(0, 4).map((p) => ({ ref: p.id, label: 'observed', summary: `changed together in ${p.shared} commits (degree ${p.degree})`, source_ref: `${pathOf(graph, p.id)}:1` })),
        ],
        measurements: { 'module.churn': m.attrs.churn_commits ?? partners.reduce((n, p) => Math.max(n, p.shared), 0), 'module.co_change_leak': Math.min(1, partners.reduce((mx, p) => Math.max(mx, p.degree), 0)), 'tests.present': tests },
        thresholds: { min_packages: o.min_packages, min_degree: o.min_degree, note: 'heuristic: co-change shows historical coupling, not necessarily a design defect' },
        why_accidental: 'One conceptual change is smeared across many packages, so every change risks missing a spot.',
        essential_considerations: ['Bulk edits (renames, dependency bumps, formatting) can produce co-change that does not reflect coupling.', 'A genuinely cross-cutting concern (logging, auth) will legitimately touch many places.'],
        smallest_simplification: `Gather the duplicated knowledge that ${m.path} and its top partners (${partners.slice(0, 2).map((p) => pathOf(graph, p.id)).join(', ')}) all encode into one module that owns it.`,
        invariants: ['Behaviour of all touched modules is unchanged.'],
        risks: ['Co-change may come from mass edits rather than shared knowledge.', 'Consolidation moves code across package boundaries.'],
        verification: ['Inspect the commits behind the co-change to confirm they share a reason, not a mass edit.', ...verifyStructural(tests)],
        blast_radius: 'moderate',
        factors: { benefit: 3, evidence: 0.6, reversibility: 0.9, blast: 3, cost: 4, uncertainty: 3 },
        uncertainties: ['Derived from git history (inferred coupling), not from the dependency graph.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it if the co-change is a mass edit or a deliberate cross-cutting concern.' },
          { id: 'consolidate', summary: 'Move the shared knowledge into one owning module.' },
          { id: 'introduce-interface', summary: 'Put the changing decision behind one interface so partners stop changing with it.' },
        ],
        patterns: ['anti-pattern.shotgun-surgery', 'domain.package-by-feature'],
      }));
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// implementation-leakage
// ---------------------------------------------------------------------------------------

const baseSeg = (p) => p.split('/').pop();
const FACADE_FILE = /(^|\/)(__init__\.py|index\.(m?[jt]sx?|cjs))$/;
/** A barrel: an index/__init__ module that defines nothing itself. */
function isFacade(graph, id) {
  const m = graph.node(id);
  if (!m || !FACADE_FILE.test(m.path ?? '')) return false;
  return !graph.children(id).some((c) => ['function', 'method', 'class'].includes(c.type));
}
const isPrivateSeg = (s) => /^_[^_]/.test(s) || /^_$/.test(s);

/** Packages with a directory and the entry files they declare (main/exports/bin/...). */
function packageEntries(graph) {
  const pkgs = [];
  for (const p of graph.nodes('package')) {
    const dir = p.attrs?.dir && p.attrs.dir !== '.' ? p.attrs.dir : (p.path?.includes('/') ? p.path.slice(0, p.path.lastIndexOf('/')) : '');
    const entries = new Set();
    const collect = (v) => {
      if (typeof v === 'string') {
        const rel = `${dir ? `${dir}/` : ''}${v.replace(/^\.\//, '')}`.replace(/(\.d)?\.[^./]+$/, '');
        entries.add(rel);
        // Built output maps back to its source (tsup/tsc: dist/index.js <- src/index.ts).
        const src = rel.replace(/(^|\/)(dist|lib|build|out)\//, '$1src/');
        if (src !== rel) entries.add(src);
      }
      else if (Array.isArray(v)) v.forEach(collect);
      else if (v && typeof v === 'object') Object.values(v).forEach(collect);
    };
    for (const k of ['main', 'module', 'exports', 'bin', 'entry', 'types']) collect(p.attrs?.[k]);
    pkgs.push({ id: p.id, dir, entries });
  }
  // Longest directory first so nested workspace packages win over a root manifest.
  return pkgs.filter((p) => p.dir).sort((a, b) => b.dir.length - a.dir.length);
}

const implementationLeakage = define({
  name: 'implementation-leakage',
  kinds: ['module.implementation-leakage'],
  run(graph) {
    const out = [];
    const mods = sourceModules(graph);
    const grouping = packageGrouping(graph, mods);
    const pkgs = packageEntries(graph);
    const ownerOf = (path) => pkgs.find((p) => path === p.dir || path.startsWith(`${p.dir}/`)) ?? null;
    const regionOf = (m) => ownerOf(m.path ?? '')?.id ?? grouping.groupOf(m.id);

    const leaks = new Map(); // target id -> { reason, importers: [{ from, line }] }
    for (const e of moduleImports(graph, mods)) {
      const from = graph.node(e.from);
      const to = graph.node(e.to);
      if (!from.path || !to.path) continue;
      const rf = regionOf(from);
      const rt = regionOf(to);
      if (rf == null || rt == null || rf === rt) continue;
      const owner = ownerOf(to.path);
      const segs = to.path.split('/');
      let reason = null;
      if (segs.includes('internal')) reason = 'lives under an internal/ directory';
      else if (segs.some(isPrivateSeg)) reason = 'lives under an underscore-prefixed (private by convention) path';
      else if (owner && owner.entries.size && !owner.entries.has(to.path.replace(/\.[^./]+$/, '')) && !(baseSeg(to.path).replace(/\.[^.]+$/, '') === 'index' && owner.entries.has(to.path.replace(/\/index\.[^./]+$/, '')))) {
        reason = `is not one of the declared entry points of ${graph.node(owner.id)?.name ?? owner.dir}`;
      }
      if (!reason) continue;
      if (!leaks.has(to.id)) leaks.set(to.id, { reason, importers: [] });
      leaks.get(to.id).importers.push({ from: from.id, line: e.attrs?.line ?? 1 });
    }

    for (const id of [...leaks.keys()].sort()) {
      const { reason, importers } = leaks.get(id);
      const t = graph.node(id);
      const uniq = sortedUnique(importers.map((i) => i.from));
      const tests = graph.in(id, 'TESTS').length;
      out.push(draft({
        kind: 'module.implementation-leakage',
        title: `${uniq.length} module(s) in other packages import ${t.path}, which ${reason}`,
        scope: sortedUnique([t.path, ...uniq.slice(0, 10).map((f) => pathOf(graph, f))]),
        key: id,
        evidence: [
          { ref: id, label: 'observed', summary: `non-public module: ${reason}`, source_ref: `${t.path}:1` },
          ...importers.slice(0, 5).map((i) => ({ ref: i.from, label: 'observed', summary: `imports ${t.path} across a package boundary`, source_ref: `${pathOf(graph, i.from)}:${i.line}` })),
        ],
        measurements: { 'module.consumers': uniq.length, 'module.fan_in': uniq.length, 'tests.present': tests },
        thresholds: { note: 'heuristic: internal/, underscore paths and undeclared entry points are conventions for non-public code' },
        why_accidental: 'Importers depend on internals the owner never promised to keep, so the owner cannot refactor without breaking them.',
        essential_considerations: ['A deliberately shared "internal" helper used by sibling packages of one team may be fine inside a single repository.', 'Package directories inferred without manifests may not be true package boundaries.'],
        smallest_simplification: `Expose what the importers need through the owning package's public entry point (or a small facade) and re-point the ${uniq.length} importer(s) to it.`,
        invariants: ['Behaviour of the exported functions is unchanged.', 'The new public entry exposes only what importers actually use.'],
        risks: ['Widening the public surface commits the owner to supporting it.', 'Importer edits span several packages.'],
        verification: verifyStructural(tests),
        factors: { benefit: 2 + Math.min(2, uniq.length / 3), evidence: 0.6, reversibility: 0.9, blast: 2, cost: 2, uncertainty: 2 },
        uncertainties: ['Public/private status is inferred from path conventions and package manifests, not from a declared visibility rule.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the import if the packages are owned and released together and the path convention is not enforced.' },
          { id: 'module-facade', summary: 'Add a public facade and route importers through it.' },
          { id: 'move-module', summary: 'Move the module into the importing package if it is really theirs.' },
        ],
        patterns: ['domain.module-facade', 'domain.dependency-inversion'],
      }));
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// oversized-api
// ---------------------------------------------------------------------------------------

const names = (list) => (Array.isArray(list) ? list.map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean) : []);

const oversizedApi = define({
  name: 'oversized-api',
  kinds: ['module.oversized-api'],
  defaults: { min_exports: 10, max_used_ratio: 0.3 },
  run(graph, o) {
    const out = [];
    for (const m of sourceModules(graph)) {
      // A barrel only re-exports; a generated component library exports its whole set by
      // design; types used in public signatures are part of the API, not surplus.
      const exps = Array.isArray(m.attrs.exports) ? m.attrs.exports : [];
      if (exps.length && exps.every((e) => e?.from || e?.kind === 'reexport')) continue;
      if (inLibraryDir(graph, m.path)) continue;
      const exported = sortedUnique(names(exps.filter((e) => !['interface', 'type', 'type_alias', 'enum_type'].includes(e?.kind))));
      if (exported.length < o.min_exports) continue;
      const inbound = graph.in(m.id, IMPORT).filter((e) => e.from !== m.id && !isTestModule(graph.node(e.from)));
      if (!inbound.length) continue;
      // Usage is only knowable when every importer lists names: a namespace/star import hides it.
      let unknown = false;
      const used = new Set();
      for (const e of inbound) {
        const ns = names(e.attrs?.names);
        if (!Array.isArray(e.attrs?.names) || !ns.length || ns.includes('*')) { unknown = true; break; }
        ns.forEach((n) => used.add(n));
      }
      if (unknown) continue;
      const usedExports = exported.filter((n) => used.has(n));
      const ratio = usedExports.length / exported.length;
      if (ratio >= o.max_used_ratio) continue;
      const unused = exported.filter((n) => !used.has(n));
      const tests = graph.in(m.id, 'TESTS').length;
      out.push(draft({
        kind: 'module.oversized-api',
        title: `${m.path} exports ${exported.length} names but only ${usedExports.length} (${Math.round(ratio * 100)}%) are imported anywhere`,
        scope: [m.path],
        key: m.id,
        evidence: [{ ref: m.id, label: 'observed', summary: `${unused.length} exports never imported, e.g. ${unused.slice(0, 5).join(', ')}`, source_ref: `${m.path}:1` }],
        measurements: { 'module.public_exports': exported.length, 'module.consumers': inbound.length, 'symbol.references': usedExports.length, 'tests.present': tests },
        thresholds: { min_exports: o.min_exports, max_used_ratio: o.max_used_ratio, note: 'heuristic: only static named imports are visible; dynamic access and external consumers are not' },
        why_accidental: 'Exports nobody uses widen the surface the module must keep stable and hide the part that matters.',
        essential_considerations: ['The module may be a published library whose consumers are outside this repository.'],
        smallest_simplification: `Stop exporting the ${unused.length} unused names from ${m.path} (make them private), keeping the ${usedExports.length} in use.`,
        invariants: ['The names that are imported keep their signatures and behaviour.'],
        risks: ['External or dynamic consumers may use the unexported names.'],
        verification: verifyStructural(tests),
        blast_radius: 'local',
        factors: { benefit: 2, evidence: 0.6, reversibility: 0.9, blast: 1, cost: 2, uncertainty: 2 },
        uncertainties: ['Usage is derived from static named imports inside this repository.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the wide surface if this is a published API for external callers.' },
          { id: 'narrow-exports', summary: 'Un-export unused names.' },
          { id: 'facade', summary: 'Publish a small facade module and keep the rest internal.' },
        ],
        patterns: ['domain.module-facade', 'anti-pattern.speculative-generality'],
      }));
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// low-cohesion-package
// ---------------------------------------------------------------------------------------

const lowCohesionPackage = define({
  name: 'low-cohesion-package',
  kinds: ['module.low-cohesion-package'],
  defaults: { max_internal_ratio: 0.3, min_modules: 3, min_imports: 6 },
  run(graph, o) {
    const out = [];
    const mods = sourceModules(graph);
    const grouping = packageGrouping(graph, mods);
    const stats = new Map();
    for (const e of moduleImports(graph, mods)) {
      const g = grouping.groupOf(e.from);
      if (g == null) continue;
      const s = stats.get(g) ?? { internal: 0, total: 0, modules: new Set(), outward: [] };
      s.total++;
      if (grouping.groupOf(e.to) === g) s.internal++;
      else s.outward.push(e);
      stats.set(g, s);
    }
    for (const m of mods) {
      const g = grouping.groupOf(m.id);
      if (g != null && stats.has(g)) stats.get(g).modules.add(m.id);
    }
    for (const g of [...stats.keys()].sort()) {
      const s = stats.get(g);
      const members = mods.filter((m) => grouping.groupOf(m.id) === g);
      if (members.length < o.min_modules || s.total < o.min_imports) continue;
      const ratio = s.internal / s.total;
      if (ratio >= o.max_internal_ratio) continue;
      const targets = new Map();
      for (const e of s.outward) { const t = grouping.groupOf(e.to); targets.set(t, (targets.get(t) ?? 0) + 1); }
      const topTargets = [...targets].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, 3).map(([t, n]) => `${t == null ? '(top level)' : grouping.label(t)} (${n})`);
      const label = grouping.label(g);
      const tests = testsOn(graph, members.map((m) => m.id));
      out.push(draft({
        kind: 'module.low-cohesion-package',
        title: `Package ${label} is mostly outward-looking: ${s.internal} of ${s.total} imports (${Math.round(ratio * 100)}%) stay inside it`,
        scope: members.map((m) => m.path).slice(0, 50),
        key: `package:${g}`,
        evidence: [{ ref: members[0].id, label: 'observed', summary: `${members.length} modules; most imports go to ${topTargets.join(', ')}`, source_ref: `${members[0].path}:1` }],
        measurements: { 'module.fan_out': targets.size, 'module.consumers': stats.get(g).modules.size, 'tests.present': tests },
        thresholds: { max_internal_ratio: o.max_internal_ratio, min_modules: o.min_modules, min_imports: o.min_imports, note: 'heuristic: cohesion judged from import direction alone; grouping is by package node or first directory' },
        why_accidental: 'Modules grouped together but depending mostly on other packages suggest the grouping follows layers or history, not the thing that changes together.',
        essential_considerations: ['A layer-organised package (controllers, adapters) is expected to depend mostly outward.', 'Thin glue packages naturally import more than they share.'],
        smallest_simplification: `Move the modules of ${label} that mostly import one other package into that package (or a feature folder) and leave the genuinely shared ones.`,
        invariants: ['Behaviour is unchanged.', 'Public import paths are re-exported during the move.'],
        risks: ['Moving files changes import paths and git blame continuity.', 'Layered architectures are cohesive in a different sense.'],
        verification: verifyStructural(tests),
        blast_radius: 'moderate',
        factors: { benefit: 2, evidence: 0.6, reversibility: 0.9, blast: 3, cost: 3, uncertainty: 3 },
        uncertainties: ['Heuristic: low cohesion by imports is only a hint of poor boundaries; organisation by layer is a legitimate alternative.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it if the package is a deliberate layer or adapter group.' },
          { id: 'package-by-feature', summary: 'Regroup the modules by the feature they serve.' },
        ],
        patterns: ['domain.package-by-feature', 'anti-pattern.big-ball-of-mud'],
      }));
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// layer-bypass (needs configured layers)
// ---------------------------------------------------------------------------------------

const layerBypass = define({
  name: 'layer-bypass',
  kinds: ['module.layer-bypass'],
  defaults: { min_skipped: 2 },
  run(graph, o, raw) {
    // options.layers, top to bottom; membership is the stored layers fact (#245).
    const spec = layerSpec(raw.layers);
    if (!spec.length) return [];
    const strict = raw.strict === true;
    const layers = spec.map((l, index) => ({ name: l.name, index }));
    const rows = new Map(layersFor(graph, spec).map((r) => [r.key, layers[r.body.index]]));
    const mods = sourceModules(graph);
    const groups = new Map();
    for (const e of moduleImports(graph, mods)) {
      const a = rows.get(e.from);
      const b = rows.get(e.to);
      if (!a || !b || a.index === b.index) continue;
      let kind = null;
      if (a.index > b.index) kind = 'upward';
      else if (strict && b.index - a.index - 1 >= o.min_skipped) kind = 'skip';
      if (!kind) continue;
      const key = `${kind}:${a.name}->${b.name}`;
      if (!groups.has(key)) groups.set(key, { kind, a, b, edges: [] });
      groups.get(key).edges.push(e);
    }
    const out = [];
    for (const key of [...groups.keys()].sort()) {
      const { kind, a, b, edges } = groups.get(key);
      const first = edges[0];
      const tests = testsOn(graph, edges.map((e) => e.from));
      const skipped = b.index - a.index - 1;
      out.push(draft({
        kind: 'module.layer-bypass',
        title: kind === 'upward'
          ? `${edges.length} import(s) from lower layer ${a.name} up to higher layer ${b.name}`
          : `${edges.length} import(s) from ${a.name} skip ${skipped} layers to reach ${b.name}`,
        scope: sortedUnique(edges.slice(0, 20).flatMap((e) => [pathOf(graph, e.from)])),
        key,
        evidence: edges.slice(0, 5).map((e) => ({ ref: e.from, label: 'observed', summary: `imports ${pathOf(graph, e.to)} (${kind === 'upward' ? 'upward' : `skips ${skipped} layers`})`, source_ref: `${pathOf(graph, e.from)}:${e.attrs?.line ?? 1}` })),
        measurements: { 'layer.violations': edges.length, 'tests.present': tests },
        thresholds: { layers: layers.map((l) => l.name), strict, min_skipped: o.min_skipped, note: 'configured: violations are relative to the layer order in config, not inferred' },
        why_accidental: kind === 'upward' ? 'A lower layer reaching up inverts the intended dependency direction and couples it to its callers.' : 'Skipping intermediate layers bypasses the policy (validation, transactions, auth) those layers enforce.',
        essential_considerations: ['The configured layering may not reflect an intentional exception (a shared types module, a composition root).'],
        smallest_simplification: kind === 'upward'
          ? `Invert the dependency in ${pathOf(graph, first.from)}: define an interface in ${a.name} that ${b.name} implements.`
          : `Route ${pathOf(graph, first.from)} through the adjacent layer instead of importing ${pathOf(graph, first.to)} directly.`,
        invariants: ['Behaviour is unchanged.', 'The adjacent layer applies the same checks the bypass skipped.'],
        risks: ['An intermediate layer may need a new pass-through function.', 'The bypassed layer may enforce rules the direct import silently skipped.'],
        verification: verifyStructural(tests),
        blast_radius: 'bounded',
        factors: { benefit: 2 + Math.min(2, edges.length / 5), evidence: 0.9, reversibility: 0.9, blast: 2, cost: 3, uncertainty: 1 },
        uncertainties: ['Layer membership comes from the configured globs; modules matching no layer are ignored.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the import and add an explicit exception if it is a deliberate, documented shortcut.' },
          { id: 'invert-dependency', summary: 'Invert the edge behind an interface owned by the higher layer.' },
          { id: 'route-through-layer', summary: 'Route through the adjacent layer.' },
        ],
        patterns: ['domain.dependency-inversion', 'domain.acyclic-dependencies'],
      }));
    }
    return out;
  },
});

const knowledgeConcentration = define({
  name: 'knowledge-concentration',
  kinds: ['module.knowledge-concentration'],
  needsHistory: true,
  defaults: concentrationDefaults,
  run(graph, options) {
    return sourceModules(graph).flatMap((m) => {
      const { window_commits: commits, effective_contributors: effective, contributors } = m.attrs;
      if (!hasKnowledgeRisk(m.attrs, options)) return [];
      const inactive = m.attrs.inactive_contributors;
      const days = m.attrs.contributor_window_days;
      return [draft({
        kind: 'module.knowledge-concentration', key: m.id, scope: [m.path],
        title: inactive ? `No recorded contributor to ${m.path} committed in the repository in the last ${days} days`
          : `Changes to ${m.path} are concentrated among ${effective.toFixed(2)} effective contributors`,
        measurements: inactive ? { 'contributors.active': 0, 'contributors.previous': inactive, 'history.window_days': days }
          : { 'contributors.effective': effective, 'contributors.count': contributors, 'module.churn': commits },
        thresholds: inactive ? { window_days: days, active_contributors: 0 } : { ...options, note: 'Heuristic over non-bulk commits in the configured history window.' },
        evidence: [{ ref: m.id, label: 'observed', source_ref: m.path, summary: inactive ? `None of the ${inactive} recorded contributors committed anywhere in the repository during the window.`
          : `${commits} commits, ${contributors} contributors; effective count is the inverse sum of squared commit shares.` }],
        why_accidental: inactive ? 'Current maintainers may need more context to review changes to this module.'
          : 'Concentrated change history may leave a team dependent on a single reviewer.',
        essential_considerations: ['Commit authorship omits pairing, reviews and knowledge gained outside version control.'],
        smallest_simplification: 'Have another maintainer review a representative change and record the module’s assumptions.',
        invariants: ['The module’s behavior is preserved.'], risks: ['Commit shares can understate shared knowledge.'],
        verification: ['Ask another maintainer to explain and review the change.'],
        uncertainties: ['Commit concentration is a proxy for knowledge.'],
        alternatives: [{ id: 'retain', summary: 'Retain the arrangement when other maintainers already understand the module.' }],
        factors: { benefit: 2, evidence: 0.6, reversibility: 1, blast: 1, cost: 2, uncertainty: 3 }, patterns: [],
      })];
    });
  },
});

export default [
  knowledgeConcentration,
  dependencyCycle,
  unstableDependency,
  hubModule,
  shotgunSurgery,
  implementationLeakage,
  oversizedApi,
  lowCohesionPackage,
  layerBypass,
];
