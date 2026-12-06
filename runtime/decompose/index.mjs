// /unknot:decompose (spec §15A.11): affinity graph → candidates → treatment selection →
// one recommendation per candidate, each with exactly one first slice. Read-only for
// source; writes the recommendation artifacts under .unknot/decompositions/.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJSON } from '../core/canonical.mjs';
import { UnknotError } from '../core/errors.mjs';
import { isDotDirectoryPath } from '../core/paths.mjs';
import { assertArtifact } from '../core/schema.mjs';
import { emptyScopeWarning, scopePredicate } from '../core/scope.mjs';
import { globalSignals } from '../diagnose/signals.mjs';
import { collapseBarrels } from '../graph/barrels.mjs';
import { readDerived, testSet } from '../graph/derived.mjs';
import { Graph } from '../graph/graph.mjs';
import { sharedKernelModules, sharedKernelSuggestions } from '../graph/shared-kernel.mjs';
import { card } from '../patterns/engine.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { barrelPackageBoundary, buildAffinity, buildUnits, moduleGroup, unitAffinity } from './affinity.mjs';
import { coChangeBoundaries, groupedCoChange } from '../graph/history.mjs';
import { mappedHistoryChanges } from '../graph/history-cache.mjs';
import { workspaceLinks } from '../enterprise/workspace.mjs';
import { disambiguate, findCandidates, sizeBandFor, topFiles } from './candidates.mjs';
import { declaredContext, readContextMap } from './context-map.mjs';
import { typeAffinity } from './drill-down.mjs';
import { analyzeFrontend, isFrontendModule } from './frontend.mjs';
import { fingerprintIndex, fingerprintOf, currentGeneration, flagUnspecificQuotes, loadRecords, predecessorOf } from './records.mjs';
import { capConfidence, daysBetween, runtimeSummary } from './runtime-evidence.mjs';
import { extractionReadiness, rankBy } from './readiness.mjs';
import { sequenceCandidates, valueTierMatcher } from './sequence.mjs';
import { EXPOSE_EVENTS_CARD, readinessFor, relativeLimits, selectTreatment } from './select.mjs';
import { toolingPackages } from './tooling.mjs';

const OBLIGATION_KINDS = new Set(['characterization', 'parse', 'lint', 'typecheck', 'unit', 'integration', 'contract', 'architecture-fitness', 'architecture-rules', 'security-scan', 'secrets-scan', 'migration-rehearsal', 'reconciliation', 'infra-plan', 'performance', 'smoke', 'rollback-rehearsal', 'human-review', 'api-compatibility', 'no-new-cycles', 'diff-budget', 'scope-check']);

function firstSlice(treatment, cand, sel) {
  const c = card(sel.card);
  const step = (c.transformations ?? [])[0] ?? 'Document the boundary and its rationale.';
  const where = cand.name;
  const templates = {
    T0: { objective: `Record why ${where} is retained, with the evidence that would change the decision`, changes: 'documentation only' },
    T1: { objective: `Introduce boundary rules for ${where} in warn mode with a baseline of existing violations`, changes: 'boundary configuration and an architecture-fitness check; no source moves' },
    T2: { objective: `Put a facade in front of ${where}; existing call sites keep working through it`, changes: 'add facade module; redirect no callers yet' },
    T3: { objective: `Add an identity routing facade for ${where} at 0% traffic, with parity checks`, changes: 'routing seam only; the monolith stays the system of record' },
    T4: { objective: `Introduce an interface over ${where} with an adapter delegating to the current implementation`, changes: 'interface plus delegating adapter; callers migrate in later slices' },
    T5: { objective: `Expand the contract of ${where} additively so old and new consumers both work`, changes: 'additive change only' },
    T6: { objective: `Annotate data ownership for ${where} and expose cross-boundary reads through a read-only view or wrapper`, changes: 'ownership annotation and read-only access path; no data moves' },
    T7: { objective: `Route ${where} through an identity reverse proxy or framework rewrite, then move one low-coupling route`, changes: 'proxy/rewrite configuration first; no route moves in this slice' },
    T8: { objective: `Introduce feature/layer import rules for ${where} in warn mode with a baseline`, changes: 'lint rules only' },
    T9: { objective: `Add one read-only BFF endpoint for one screen, proxying existing APIs`, changes: 'new endpoint only; clients switch behind a flag later' },
  };
  const exposure = sel.sequence.find((step) => step !== 'characterization') === 'expose-events' ? card(EXPOSE_EVENTS_CARD) : null;
  if (treatment === 'T0' && sel.prepare?.length) {
    return {
      treatment,
      objective: `Establish ${sel.prepare.join(', ')} for ${where} so the decomposition decision can be made on evidence`,
      change_shape: 'tests, instrumentation and ownership records only; no structural change and no data moves',
      pattern_step: 'Gather the missing evidence before choosing a treatment',
      scope: { include: cand.modules.map((m) => m.slice(7)), exclude: [] },
      include_total: cand.modules.length,
      truncated: false,
      sequence: sel.sequence,
      prerequisite: null,
    };
  }
  return {
    treatment,
    objective: exposure ? `Expose events first for ${where} with a versioned event contract and transactional outbox` : templates[treatment].objective,
    change_shape: exposure ? 'versioned event contract, outbox write and relay' : templates[treatment].changes,
    pattern_step: exposure ? exposure.transformations[0] : step,
    ...(exposure && { pattern: exposure.id }),
    scope: { include: cand.modules.map((m) => m.slice(7)), exclude: [] },
      include_total: cand.modules.length,
      truncated: false,
    sequence: sel.sequence,
    prerequisite: sel.sequence[0] === 'characterization' ? 'Add characterization tests that pin current behaviour of the scope before any structural change' : null,
  };
}

function obligationsFor(sel) {
  const c = card(sel.card);
  const patterns = sel.sequence.includes('expose-events') ? [card(EXPOSE_EVENTS_CARD), c] : [c];
  const kinds = patterns.flatMap((p) => p.proof_obligations ?? []).filter((k) => OBLIGATION_KINDS.has(k));
  if (!kinds.includes('characterization') && sel.treatment !== 'T0') kinds.unshift('characterization');
  if (sel.treatment !== 'T0' && !kinds.includes('no-new-cycles')) kinds.push('no-new-cycles');
  return [...new Set(kinds)];
}


const MEMBER_SIGNAL = /^(boundary|module|ownership|owners|requests|cycle|tests|layer|frontend)\./;
const EVIDENCE_CAP = 20;

/** Ids a favouring signal was measured on: its own evidence, else the candidate's members. */
function evidenceFor(signal, cand) {
  const own = cand.details?.evidence?.[signal];
  if (own?.length) return [...new Set(own)].slice(0, EVIDENCE_CAP);
  return MEMBER_SIGNAL.test(signal) ? [...new Set(cand.modules)].slice(0, EVIDENCE_CAP) : [];
}

/**
 * Provenance per driver: from the configuration, overridden by the command line. `given` is
 * `{source?, quote?}` for every driver named on the command line without an entry of its own,
 * and `byDriver` is `{id: {source?, quote?}}` for the ones with one.
 */
function provenanceFor(config, cliDrivers, allDrivers, given) {
  const byId = new Map((config.decomposition.drivers ?? []).map((d) => [d.id, { source: d.source ?? null, quote: d.quote ?? null }]));
  if (given?.source || given?.quote) for (const id of cliDrivers) byId.set(id, { source: given.source ?? null, quote: given.quote ?? null });
  for (const [id, p] of Object.entries(given?.byDriver ?? {})) {
    if (p?.source || p?.quote) byId.set(id, { source: p.source ?? null, quote: p.quote ?? null });
  }
  return flagUnspecificQuotes(allDrivers.map((driver) => ({ driver, source: byId.get(driver)?.source ?? null, quote: byId.get(driver)?.quote ?? null })));
}

const CHAIN_DEPTH = 50;

/**
 * The records a record at `start` replaced, newest first: `start` itself, then the record it
 * supersedes, and so on. A loop in the links, or a chain past the depth cap, ends the walk.
 */
function supersedesChain(records, start) {
  const byId = new Map(records.map((r) => [r.id, r]));
  const out = [];
  const seen = new Set();
  for (let at = start; at && !seen.has(at.id) && out.length < CHAIN_DEPTH; at = byId.get(at.supersedes)) {
    seen.add(at.id);
    out.push(at);
  }
  return out;
}

/**
 * A driver with neither a source nor a quote takes both from the nearest earlier record in
 * the chain (newest first) that has them for the same driver id, and says which
 * (`carried_from`). A record rewriting itself keeps what it had, with the note it already
 * carried, if any.
 */
function carryProvenance(base, earlier, self) {
  return flagUnspecificQuotes(base.map((p) => {
    if (p.source || p.quote) return p;
    for (const r of earlier) {
      const prev = (r.driver_provenance ?? []).find((x) => x.driver === p.driver && (x.source || x.quote));
      if (!prev) continue;
      const from = r.id === self ? prev.carried_from : r.id;
      return { driver: p.driver, source: prev.source ?? null, quote: prev.quote ?? null, ...(prev.quote_unspecific ? { quote_unspecific: true } : from ? { carried_from: from } : {}) };
    }
    return p;
  }));
}

/** Share of the import and call edges between modules, touching the members, that only name matching found (#77). */
function inferredShare(graph, modules) {
  const seen = new Set();
  let inferred = 0;
  for (const m of modules) {
    for (const e of [...graph.out(m), ...graph.in(m)]) {
      if ((e.type !== 'IMPORTS' && e.type !== 'CALLS') || seen.has(e.id)) continue;
      // A boundary rests on module-to-module edges; an import of an external package is no part of it.
      if (graph.node(e.from)?.type !== 'module' || graph.node(e.to)?.type !== 'module') continue;
      seen.add(e.id);
      if (e.label === 'inferred') inferred++;
    }
  }
  return { share: seen.size ? +(inferred / seen.size).toFixed(3) : 0, edges: seen.size };
}

const LOWER = { high: 'medium', medium: 'low', low: 'low' };
// CI configuration and its helper scripts build and ship the system; they are no part of it to split (#161).
// They stay in the affinity graph, so the partition of everything else does not move; they only join no candidate.
// Dot-directories hold CI, agent skills and editor setup; shell scripts glue builds together. Neither is a boundary to split.
const SCRIPT = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd)$/i;
const partOfSystem = (m) => !isDotDirectoryPath(m.slice('module:'.length)) && !SCRIPT.test(m);
const MIGRATION_DIR = /(?:^|\/)(?:migrations|alembic\/versions|db\/(?:migrate|migration|changelogs?|flyway|liquibase))\//i;

/** Client routes are a routable seam seen from the client side: served elsewhere until a workspace map names the repository. */
function seamGaps(cand, signals) {
  const calls = (cand.details?.contracts ?? []).filter((r) => r.source === 'client' && !r.client_repositories);
  if (!calls.length || signals['requests.interceptable'] === 1) return [];
  const unmapped = calls.filter((r) => !r.served_by?.length).length;
  const where = unmapped ? `served outside this repository until a workspace map confirms which repository serves ${unmapped === calls.length ? 'them' : `the other ${unmapped}`}` : 'served by the repository the workspace map names';
  return [`the candidate declares ${calls.length} client route${calls.length > 1 ? 's' : ''} (contracts.present, clients.count): a routable seam seen from the client side, ${where}`];
}

function candidateCoChange(changes, candidates, outsideOf, minShared) {
  if (!candidates.length) return [];
  const membership = new Map();
  for (const cand of candidates) for (const id of cand.modules) {
    if (!membership.has(id)) membership.set(id, []);
    membership.get(id).push(`candidate:${cand.id}`);
  }
  const result = groupedCoChange(changes, (path) => membership.get(`module:${path}`) ?? outsideOf(path), minShared);
  const boundaries = coChangeBoundaries(result);
  for (const cand of candidates) {
    const key = `candidate:${cand.id}`;
    let stats = boundaries.get(key);
    // A route group may share files with another candidate. For its leak, only
    // files outside this boundary can contribute crossing weight.
    if (cand.modules.some((id) => membership.get(id).length > 1)) {
      const exclusive = groupedCoChange(changes, (path) => {
        const groups = membership.get(`module:${path}`);
        return groups?.includes(key) ? [key] : groups ?? outsideOf(path);
      }, minShared);
      stats = coChangeBoundaries(exclusive).get(key);
    }
    if (stats) cand.metrics['module.co_change_leak'] = +(stats.crossing / (stats.inside + stats.crossing)).toFixed(3);
    else cand.metrics.gaps.push('no qualifying group co-change in the window: co_change_leak unknown');
  }
  return result.pairs.filter(({ a, b }) => a.startsWith('candidate:') || b.startsWith('candidate:'));
}

/**
 * @param {object} ctx
 * @param {{config: object, run?: object, scope?: string[], target?: 'auto'|'backend'|'frontend', drivers?: string[], driverProvenance?: {source?: string, quote?: string}, dryRun?: boolean, now?: string}} opts
 *   `now` is the reference time the age and expiry of imported evidence are measured against.
 */
export async function decompose(ctx, { config, run = null, scope = [], target = 'auto', drivers = [], driverProvenance = null, dryRun = false, onProgress = null, now = new Date().toISOString() }) {
  const raw = Graph.fromStore(ctx.store);
  // Co-change the map could not measure (shallow, too short or no history) is unmeasured, never 0 (#78).
  const history = JSON.parse(ctx.store.meta('mapped_history') ?? 'null');
  const historyGap = history?.unmeasured ? `co-change history unmeasured: ${history.unmeasured}` : null;
  if (!raw.size.nodes) throw new UnknotError('UK_BASELINE_INVALID', 'the graph is empty; run unknot map first');
  readDerived(ctx, 'scc', { graph: raw }); // seeds the stored facts candidates read
  const tests = testSet(raw);
  const allDrivers = [...new Set([...(config.decomposition.drivers ?? []).map((d) => d.id), ...drivers])];
  const effective = { ...config, decomposition: { ...config.decomposition, drivers: allDrivers.map((id) => ({ id })) } };
  const inScope = scopePredicate(raw, scope);
  const res = inScope.scope;
  const scopeInfo = { entries: scope, matched: res.matched, total: res.total, unresolved: res.unresolved };
  const warning = emptyScopeWarning(res);
  const tooling = toolingPackages(raw, tests);
  const scopedTooling = new Set([...tooling.modules].filter(([id]) => inScope(raw.node(id))).map(([, pkg]) => pkg));
  const excludedTooling = tooling.packages.filter((p) => inScope(p) || scopedTooling.has(p)).map((p) => p.attrs.dir);
  const toolingSummary = excludedTooling.length ? { excluded_tooling: excludedTooling } : {};
  const selectors = config.decomposition.shared_kernel ?? [];
  const { ids: excluded, notices: kernelNotices } = sharedKernelModules(raw, selectors);
  const sharedKernelNotices = kernelNotices.length ? { shared_kernel_notices: kernelNotices } : {};
  // A scope that selects nothing (or names a seed that is not there) records nothing.
  if (!res.all && (res.matched === 0 || res.unresolved.length)) return { targets: [], drivers: allDrivers, analyses: {}, recommendations: [], sequence: [], scope: scopeInfo, warning, dry_run: dryRun, details: [], ...toolingSummary, ...sharedKernelNotices };
  const graph = collapseBarrels(raw);
  const migrationPaths = new Set(raw.nodes('migration').map((n) => n.path));
  const excludedSource = (n) => tooling.modules.has(n.id) || migrationPaths.has(n.path) || MIGRATION_DIR.test(n.path ?? '');
  const isSource = (n) => n?.type === 'module' && !n.attrs.placeholder && !tests.has(n.id) && !excludedSource(n);
  const canCluster = graph !== raw ? barrelPackageBoundary(raw, (n) => isSource(n) && partOfSystem(n.id)) : null;
  const eligible = (n) => !excludedSource(n) && !excluded.has(n.id) && inScope(n);
  const scopedSource = graph.nodes('module').filter((n) => isSource(n) && inScope(n));
  const source = scopedSource.filter((n) => !excluded.has(n.id));
  const sharedIds = scopedSource.filter((n) => excluded.has(n.id) && partOfSystem(n.id)).map((n) => n.id).sort();
  const sharedKernel = selectors.length ? { selectors, count: sharedIds.length, ids: sharedIds.slice(0, 50) } : null;
  const suggestions = sharedKernelSuggestions(ctx.store, new Set(source.filter((n) => partOfSystem(n.id)).map((n) => n.id)));
  const front = source.filter((n) => isFrontendModule(graph, n));
  const targets = target === 'auto' ? [source.length - front.length >= 2 ? 'backend' : null, front.length >= 2 ? 'frontend' : null].filter(Boolean) : [target];
  const global = globalSignals(raw, effective);
  const d = config.decomposition;
  const changes = mappedHistoryChanges(ctx, history);
  const outsideGroups = new Map();
  const outsideOf = (path) => {
    if (!outsideGroups.has(path)) {
      const id = `module:${path}`;
      const node = graph.node(id);
      outsideGroups.set(path, node && !node.attrs.placeholder ? [moduleGroup(graph, id)] : []);
    }
    return outsideGroups.get(path);
  };
  const contextMap = d.context_map ? readContextMap(ctx, d.context_map) : null;
  const gen = currentGeneration(ctx);
  const weightsUsed = `weights structural=${d.weights.structural} data=${d.weights.data} evolutionary=${d.weights.evolutionary}`;
  const heuristics = [`ownership_alignment>=${d.thresholds.ownership_alignment}`, `co_change_leak<=${d.thresholds.co_change_leak}`, `chatty_calls_p95<=${d.thresholds.chatty_calls_p95}`, `robustness>=${d.thresholds.robustness}`];
  const bandUsed = {};
  const provenance = allDrivers.length ? provenanceFor(config, drivers, allDrivers, driverProvenance) : [];
  const workspace = workspaceLinks(ctx);
  const work = [];
  const analyses = {};
  const drillDown = [];
  const bandFor = (affinity, kind = 'modules') => {
    const band = d.size_band ?? sizeBandFor(affinity.nodes.length);
    return { band, bandText: `size_band=${band.join('-')}${d.size_band ? '' : ` (derived from ${affinity.nodes.length} ${kind})`}` };
  };
  // Candidates among `modules`: the run's own, or one oversized unit's files as a scoped run on its directory sees them.
  const partition = (t, modules) => {
    // A compiled language's build unit is the module; its files are the drill-down (#74).
    const units = t === 'frontend' ? null : buildUnits(graph, modules);
    const evolution = units && changes && groupedCoChange(changes, (path) => {
      const unit = units.unitOf.get(`module:${path}`);
      return unit ? [unit] : [];
    }, d.min_shared_commits);
    const fileAffinity = buildAffinity(graph, { modules, importGraph: raw, weights: evolution ? { ...d.weights, evolutionary: 0 } : d.weights });
    const affinity = units ? unitAffinity(fileAffinity, units.unitOf, evolution, d.weights.evolutionary) : fileAffinity;
    const { band, bandText } = bandFor(affinity);
    return { units, affinity, evolution, bandText, found: findCandidates(graph, affinity, { sizeBand: band, robustness: d.thresholds.robustness, eligible: modules, workspace, units, keep: partOfSystem, cycleGraph: raw, canCluster, now, groupedHistory: !!changes }) };
  };
  for (const t of targets) {
    const modules = (t === 'frontend' ? front : source.filter((n) => !isFrontendModule(graph, n))).map((n) => n.id).filter(partOfSystem);
    const { units, affinity, evolution, bandText, found } = partition(t, modules);
    bandUsed[t] = bandText;
    let fe = null;
    if (t === 'frontend') fe = analyzeFrontend(graph, { scopeFilter: eligible, routeGraph: raw });
    analyses[t] = { modules: affinity.nodes.length, ...(units && { units: affinity.nodes, files: modules.length }), affinity_edges: affinity.edges.length, components: { ...affinity.components, ...(historyGap && { evolutionary: 'unmeasured' }) }, modularity: found.modularity, robustness: found.stats, top_coupling: found.coupling.slice(0, 10), frontend: fe ? { groups: fe.groups.length, violations: fe.violations.length, shared_modules: fe.shared.length } : undefined };
    let candidates = t === 'frontend' && fe?.groups.length >= 2
      ? fe.groups.map((g, i) => ({ id: `R-${i + 1}`, name: `routes:/${g.name}`, name_basis: 'route', modules: g.modules, size: g.modules.length, robust: true, stability: 1, cohesion: null, metrics: { 'boundary.size': g.modules.length, gaps: [] }, teams: g.teams }))
      : found.candidates;
    const innerWork = [];
    const build = res.all && t === 'backend' ? units ?? buildUnits(graph, modules, { minProjects: 1 }) : null;
    if (build) {
      const robustUnits = new Set(candidates.filter((c) => c.robust)
        .flatMap((c) => c.modules.map((id) => build.unitOf.get(id))));
      const fullBuild = sharedKernel?.count ? buildUnits(graph, scopedSource.map((n) => n.id).filter(partOfSystem), { minProjects: 1 }) : build;
      const drilled = new Set();
      for (const [u, files] of build.files) {
        const total = fullBuild?.files.get(u)?.length ?? files.length;
        if (u.startsWith('module:') || total < d.drill_down_files || robustUnits.has(u)) continue;
        const inner = typeAffinity(graph, files, d.weights);
        const untyped = files.filter((id) => !inner.units.unitOf.has(id));
        const sizing = bandFor(inner.affinity, 'type groups');
        let bandText = sizing.bandText;
        let cands = inner.affinity.edges.length ? findCandidates(graph, inner.affinity, {
          units: inner.units, typeLevel: true, attachFiles: inner.attachFiles, sizeBand: sizing.band,
          robustness: d.thresholds.robustness, workspace, now, groupedHistory: !!changes,
        }).candidates.filter((c) => c.modules.length < files.length) : [];
        const assigned = new Set(cands.flatMap((c) => c.modules));
        let report = { level: 'type', unassigned_files: untyped.filter((id) => !assigned.has(id)).length };
        const dir = graph.node(u)?.attrs?.dir;
        if (!cands.length && units && files.length > d.drill_down_files && dir && dir !== '.') {
          const scoped = partition(t, files);
          bandText = scoped.bandText;
          cands = scoped.found.candidates.filter((c) => c.modules.length < files.length);
          report = { command: `unknot decompose '${dir}/**'` };
        }
        drillDown.push({ unit: u, files: total, candidates: cands.length, ...report, ...(changes && { co_change: candidateCoChange(changes, cands, outsideOf, d.min_shared_commits) }) });
        for (const cand of cands) {
          cand.top_files = topFiles(graph, cand.modules);
          cand.drill_down_of = u;
          if (report.level === 'type') cand.shared_layer_share = cand.modules.length / total;
          drilled.add(cand.modules.join('\0'));
          innerWork.push({ t, cand, fe: null, band: bandText });
        }
      }
      if (drilled.size) candidates = candidates.filter((c) => !drilled.has(c.modules.join('\0')));
    }
    analyses[t].candidates = candidates.length;
    analyses[t].robust_candidates = candidates.filter((c) => c.robust).length;
    if (changes) analyses[t].co_change = {
      ...(evolution && { modules: evolution.pairs }),
      candidates: candidateCoChange(changes, candidates, outsideOf, d.min_shared_commits),
    };
    for (const cand of candidates) {
      cand.top_files = topFiles(graph, cand.modules);
      work.push({ t, cand, fe });
    }
    work.push(...innerWork);
  }
  disambiguate(work.map((w) => w.cand));
  const known = fingerprintIndex(ctx);
  const prior = loadRecords(ctx);
  // A retained boundary keeps its record when only the drivers changed (#597): same target and members, no driver in the key.
  const memberKey = (target, modules) => fingerprintOf({ target, drivers: [], modules });
  const retainedRecord = new Map(prior.filter((r) => r.treatment === 'T0' && r.candidate?.modules).map((r) => [memberKey(r.target, r.candidate.modules), r.id]));
  // Records this run writes again are nobody's predecessor.
  const claimed = new Set(work.map((w) => known.get(fingerprintOf({ target: w.t, drivers: allDrivers, modules: w.cand.modules }))).filter(Boolean));
  const cohorts = new Map();
  const cohortOf = (t, cand) => JSON.stringify([t, cand.drill_down_of ?? null]);
  if (d.relative_thresholds) {
    for (const { t, cand } of work) {
      const key = cohortOf(t, cand);
      if (!cohorts.has(key)) cohorts.set(key, []);
      cohorts.get(key).push(cand);
    }
    for (const [key, candidates] of cohorts) cohorts.set(key, relativeLimits(candidates));
  }
  const valueTierFor = valueTierMatcher(graph, d.value_tiers);
  const recommendations = [];
  let done = 0;
  for (const { t, cand, fe, band } of work) {
    onProgress?.(done++, work.length, 'decompose candidates');
    const inf = inferredShare(graph, cand.modules);
    const partialDependencies = cand.modules.some((id) => graph.node(id)?.attrs.external_dependencies_partial);
    const signals = { ...global, ...cand.metrics, 'boundary.robust': cand.robust ? 1 : 0, 'boundary.inferred_share': inf.share, ...(fe?.signals ?? {}) };
    if (cand.teams) signals['frontend.teams'] = cand.teams.length || signals['frontend.teams'];
    delete signals.gaps;
    // Runtime and data signals measured on expired evidence: still reported, but marked stale (#239).
    const freshness = Object.fromEntries(Object.entries(cand.details?.freshness ?? {}).filter(([k]) => signals[k] !== undefined));
    const stale = Object.entries(freshness).filter(([, f]) => f.stale);
    const relative = cohorts.get(cohortOf(t, cand)) ?? {};
    const valueTier = valueTierFor(cand.modules);
    // A share of commits measured on a candidate under min_candidate_files files is low-support (#597).
    // Counted facts (cycle edges, violations, foreign keys) are not samples, so they keep their weight.
    const lowSupport = new Set(cand.modules.length < d.min_candidate_files ? ['module.co_change_leak'] : []);
    const sel = selectTreatment({ target: t, signals, drivers: allDrivers, thresholds: d.thresholds, relative, stale: new Set(stale.map(([k]) => k)), lowSupport, retainBecause: cand.retain_because });
    const cap = capConfidence(cand.robust ? sel.confidence : 'low', sel.treatment, cand.details?.runtime);
    // heuristic: a boundary resting mostly on name-matched edges is one step less sure.
    // heuristic: nothing crosses an isolated boundary, so perturbing its edges never tested it; its stability earns no confidence (#161).
    const isolated = cand.robust && cand.metrics['module.consumers'] === 0 && !(cand.metrics['boundary.coupling'] > 0);
    const byName = cand.robust && !isolated && cap.confidence !== 'low' && inf.share >= 0.5;
    const named = cand.robust && !isolated ? (byName ? LOWER[cap.confidence] : cap.confidence) : 'low';
    // Expired evidence lowers one step per record, however many signals it stands behind (#239).
    const confidence = stale.length ? LOWER[named] : named;
    const expiredText = stale.length ? `${stale.map(([k]) => k).join(', ')} rest on evidence that expired ${daysBetween(stale.map(([, f]) => f.expires_at).sort()[0], now)} day(s) ago` : null;
    const lowered = [
      isolated && cap.confidence !== 'low' ? `confidence lowered from ${cap.confidence} to low: no module outside the candidate uses it and no affinity crosses its boundary, so its stability was never tested` : byName ? `confidence lowered from ${cap.confidence} to ${named}: ${Math.round(inf.share * 100)}% of the ${inf.edges} import and call edges it rests on were matched by name (inferred), not resolved by a compiler or index` : null,
      expiredText && named !== confidence ? `confidence lowered from ${named} to ${confidence}: ${expiredText}` : null,
    ].filter(Boolean).join('; ') || null;
    const fingerprint = fingerprintOf({ target: t, drivers: allDrivers, modules: cand.modules });
    const retainedId = sel.treatment === 'T0' ? retainedRecord.get(memberKey(t, cand.modules)) : undefined;
    const existing = known.get(fingerprint) ?? (retainedId && !claimed.has(retainedId) ? retainedId : null);
    if (existing) claimed.add(existing);
    // A rerun overwrites its own record; only a new boundary takes a new id (never on a dry run).
    const id = existing ?? (dryRun ? 'new' : ctx.store.nextId('DEC', 4));
    // A boundary whose members changed gets a new id; it names the record it replaces. A record
    // a rerun rewrites keeps the link it had.
    const kept = existing && prior.find((r) => r.id === existing && r.supersedes);
    const pred = kept ? { id: kept.supersedes, overlap: kept.supersedes_overlap } : predecessorOf(prior, { target: t, modules: cand.modules, self: existing }, claimed);
    if (pred) claimed.add(pred.id);
    // The drivers' words survive a rerun: what this boundary's earlier record held for the same driver is carried forward.
    // The chain is walked to the nearest record that has them, not only the one directly replaced.
    const own = prior.find((r) => r.id === existing);
    const chain = [...(own ? [own] : []), ...supersedesChain(prior, prior.find((r) => r.id === (pred?.id ?? own?.supersedes)))].filter((r, i, a) => a.findIndex((x) => x.id === r.id) === i);
    const recProvenance = provenance.length ? carryProvenance(provenance, chain, existing) : [];
    const card0 = card(sel.card);
    const declared = contextMap ? declaredContext(contextMap, cand.modules.map((id) => graph.node(id)?.path)) : undefined;
    const rejectedTreatments = sel.rejected_treatments.map(({ treatment, reason, failed_predicates, evidence_needed }) => ({ treatment, reason, ...(failed_predicates ? { failed_predicates } : {}), ...(evidence_needed?.length ? { evidence_needed } : {}) }));
    const rec = {
      schema_version: '1.0',
      id: id === 'new' ? 'DEC-0000' : id,
      fingerprint,
      ...(cand.drill_down_of ? { drill_down_of: cand.drill_down_of } : {}),
      ...(cand.shared_layer_share !== undefined && { shared_layer_share: cand.shared_layer_share }),
      ...(declared ? { declared_context: declared } : {}),
      ...(pred ? { supersedes: pred.id, supersedes_overlap: pred.overlap } : {}),
      graph_generation: gen,
      // The run that wrote it, so an agent explaining the record can cite a real run.
      run_id: run?.id ?? null,
      scope: { entries: scope, matched: res.matched, total: res.total },
      target: t,
      driver: allDrivers,
      ...(recProvenance.length ? { driver_provenance: recProvenance } : {}),
      candidate: {
        id: cand.id,
        name: cand.name,
        name_basis: cand.name_basis,
        ...(cand.name_share !== undefined ? { name_share: cand.name_share } : {}),
        top_files: cand.top_files,
        modules: cand.modules,
        ...(cand.units ? { units: cand.units } : {}),
        robust: Boolean(cand.robust),
        metrics: Object.fromEntries(Object.entries(signals).filter(([k, v]) => typeof v === 'number' && (/^(boundary|module|ownership|owners|requests|cycle|tests|frontend|layer|traces|ci|driver|runtime|contracts|clients)\./.test(k) || k === 'service.deploy_coupling'))),
        ...(cand.details?.cycle_detail ? { cycle_detail: cand.details.cycle_detail } : {}),
        // Modules outside the candidate that it imports: the candidate depends on them.
        ...(cand.details?.reverse_targets ? { outbound_dependency_targets: cand.details.reverse_targets } : {}),
        ...(cand.details?.contracts ? { contracts: cand.details.contracts } : {}),
        ...(cand.details?.workspace ? { workspace: cand.details.workspace } : {}),
        ...(cand.folded ? { folded_siblings: cand.folded } : {}),
        ...(cand.details?.owners ? { owners: cand.details.owners, ...(cand.details.unowned ? { unowned_modules: cand.details.unowned } : {}) } : {}),
        ...(cand.broken_by ? { robustness_detail: { stability: cand.stability, threshold: d.thresholds.robustness, broken_by: cand.broken_by } } : {}),
      },
      treatment: sel.treatment,
      ...(valueTier ? { value_tier: valueTier } : {}),
      favoring_signals: sel.favoring_signals.map((f) => ({
        ...f,
        evidence: evidenceFor(f.signal, cand),
        source: f.signal.startsWith('driver.') ? 'recorded driver (configuration or --driver)' : `measured: ${f.signal}, graph generation ${gen}`,
      })),
      ...(sel.drivers_not_served.length ? { drivers_not_served: sel.drivers_not_served } : {}),
      contraindications_checked: sel.contraindications_checked,
      rejected_treatments: rejectedTreatments,
      readiness: extractionReadiness(signals, cand.modules.length, Boolean(cand.robust)),
      readiness_checks: readinessFor({ target: t, signals, thresholds: d.thresholds, relative, treatments: [...rejectedTreatments.map((r) => r.treatment), 'T3', 'T2', 'T6'], freshness })
        .map((r) => r.met && r.kind === 'applicability' && r.treatment === 'T6' ? { ...r, evidence: evidenceFor(r.signal, cand) } : r),
      evidence_gaps: [...new Set([...(cand.metrics.gaps ?? []), ...(partialDependencies ? ['External dependency evidence is partial. Additional edges may cross this boundary.'] : []), ...seamGaps(cand, signals), ...(fe?.gaps ?? []), ...sel.evidence_gaps.map((g) => `${g} not measured`), ...(cap.capped ? [cap.reason] : []), ...(lowered ? [lowered] : []), ...(historyGap ? [historyGap] : [])])],
      confidence,
      ...(historyGap && { unmeasured: ['evolutionary'] }),
      ...(Object.keys(freshness).length ? { evidence_age: freshness } : {}),
      ...(cand.details?.runtime && cand.metrics['runtime.cross_boundary_calls'] !== undefined ? { runtime_evidence: runtimeSummary(cand.details.runtime, cand.metrics) } : {}),
      ...(cand.details?.tableAccess ? { table_access_evidence: cand.details.tableAccess } : {}),
      ...(cand.details?.transactions ? { transaction_evidence: cand.details.transactions } : {}),
      ...(cand.details?.delivery?.window ? { delivery_evidence: cand.details.delivery } : {}),
      ...(cap.capped ? { confidence_cap: cap.reason } : {}),
      ...(lowered ? { confidence_lowered: lowered } : {}),
      ...(sel.treatment === 'T0' ? { retain_reason: sel.retain_reason } : { selection_reason: sel.selection_reason }),
      first_slice: firstSlice(sel.treatment, cand, sel),
      proof_obligations: obligationsFor(sel),
      recovery: { type: (card0.rollback_strategies ?? ['revert'])[0] ?? 'revert' },
      irreversible: false,
      retain_score: sel.treatment === 'T0' ? 1 : +Math.max(0, 1 - 0.25 * sel.favoring_signals.length).toFixed(2),
      heuristics_used: [cand.shared_layer_share === undefined ? `${weightsUsed} semantic=${d.weights.semantic}` : weightsUsed, ...heuristics, band ?? bandUsed[t], ...Object.entries(relative).map(([metric, limit]) => `relative threshold ${metric}<=${limit} (25th percentile with absolute floor)`)],
    };
    recommendations.push({ ...rec, id, reused: Boolean(existing), evaluations: sel.evaluations, sequence: sel.sequence, serves: sel.serves });
  }
  const sequence = sequenceCandidates(graph, recommendations);
  recommendations.sort(rankBy(d.min_candidate_files));
  const bodies = recommendations.map(({ reused, ...body }) => {
    assertArtifact('decomposition-recommendation', body.id === 'new' ? { ...body, id: 'DEC-0000' } : body);
    return body;
  });
  if (!dryRun) {
    const dir = join(ctx.paths.base, 'decompositions');
    mkdirSync(dir, { recursive: true });
    for (const body of bodies) {
      writeFileSync(join(dir, `${body.id}.json`), `${JSON.stringify(JSON.parse(canonicalJSON(body)), null, 2)}\n`);
    }
  }
  // Drivers whose words are recorded nowhere: not given, not in the configuration, not carried from an earlier record.
  // Every driver whose saved provenance has neither: empty only when each record holds words for each driver.
  const hasWords = (list, id) => (list ?? []).some((p) => p.driver === id && (p.source || (p.quote && !p.quote_unspecific)));
  const unrecorded = allDrivers.filter((id) => (recommendations.length ? recommendations.some((r) => !hasWords(r.driver_provenance, id)) : !hasWords(provenance, id)));
  const summary = { targets, drivers: allDrivers, driver_provenance_missing: unrecorded, scope: scopeInfo, warning, dry_run: dryRun, analyses, sequence,
    ...(sharedKernel && { shared_kernel: sharedKernel }), ...sharedKernelNotices,
    ...(suggestions.length && { candidate_shared_kernel: suggestions }),
    ...toolingSummary, ...(drillDown.length ? { drill_down: drillDown } : {}), recommendations: recommendations.map((r) => ({ id: r.id, target: r.target, name: r.candidate.name, candidate: r.candidate.name, size: r.candidate.modules.length, ...(r.drill_down_of ? { drill_down_of: r.drill_down_of } : {}), ...(r.shared_layer_share !== undefined && { shared_layer_share: r.shared_layer_share }), treatment: r.treatment, readiness: r.readiness, wave: r.wave, sequence: r.sequence, confidence: r.confidence, reused: r.reused })) };
  if (!dryRun) appendEvent(ctx, { type: 'decomposition.recommended', run_id: run?.id, actor: 'runtime:decompose', payload: { ...summary, graph_generation: gen } });
  return { ...summary, details: recommendations };
}
