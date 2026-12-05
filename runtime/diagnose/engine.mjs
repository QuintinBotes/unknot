// The diagnostic engine (spec §11, §12). Detectors propose drafts; the engine owns
// everything that must be consistent across them: fingerprints, the §12 priority, the
// mandatory `retain` alternative, pattern fit, required approvers, schema validation,
// stable ids across runs, and suppression by human decisions.

import { appendFileSync, readFileSync } from 'node:fs';
import { canonicalJSON, digest } from '../core/canonical.mjs';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { resolveInside } from '../core/paths.mjs';
import { validateArtifact } from '../core/schema.mjs';
import { pathInScope, scopePredicate, unmatchedScopeWarning } from '../core/scope.mjs';
import { head } from '../apply/git.mjs';
import { committedBaseline } from '../graph/architecture-baseline.mjs';
import { readDerived } from '../graph/derived.mjs';
import { Graph } from '../graph/graph.mjs';
import { isTestInput } from '../graph/census.mjs';
import { mappedHistoryChanges } from '../graph/history-cache.mjs';
import { findingTraits, ruleMatches } from '../learn/calibration.mjs';
import { evaluateAll } from '../patterns/engine.mjs';
import { DEFAULT_MAX_PER_KIND, aboutConfiguration, byRank, capPerKind, changeFrequency, churnHotspots, describeHotspots, impactOf, impactRank } from './impact.mjs';
import { classifyRisk, requiredApprovals } from '../policy/risk.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { DETECTORS } from './detectors/index.mjs';
import { applyObjective } from './objectives.mjs';
import { readAnalysisCoverage } from './analysis-coverage.mjs';
import { globalSignals, scopeSignals } from './signals.mjs';

export const FINDING_SCHEMA_VERSION = '1.0';

export const SEVERITIES = ['low', 'medium', 'high'];
/** A finding's severity for `diagnose --fail-on` (#101): `diagnose.severity` by kind, then by category, else medium. */
export const severityOf = (f, config) => config.diagnose?.severity?.[f.kind] ?? config.diagnose?.severity?.[f.category] ?? 'medium';
/** Where to look first: the first evidence `source_ref`, else the first path in scope. */
export const locationOf = (f) => f.evidence.find((e) => e.source_ref)?.source_ref ?? f.scope[0] ?? null;

const clamp = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

/** Spec §12: benefit × evidence × reversibility ÷ (blast radius × cost × uncertainty). */
export function priority(f = {}) {
  const factors = {
    benefit: clamp(f.benefit, 1, 5, 2),
    evidence: clamp(f.evidence, 0, 1, 0.5),
    reversibility: clamp(f.reversibility, 0, 1, 0.5),
    blast: clamp(f.blast, 1, 5, 2),
    cost: clamp(f.cost, 1, 5, 2),
    uncertainty: clamp(f.uncertainty, 1, 5, 2),
  };
  const score = (factors.benefit * factors.evidence * factors.reversibility) / (factors.blast * factors.cost * factors.uncertainty);
  return { score: +score.toFixed(4), factors };
}

const OBJECTIVE_TERMS = [
  [/deploy|release|coupl|lockstep|independen/i, ['service', 'delivery', 'decomposition', 'module']],
  [/database|schema|query|table|index|migration|data/i, ['database']],
  [/infra|cloud|terraform|kubernetes|k8s|cost|network|iam/i, ['infrastructure']],
  [/secur|auth|secret|privilege|vulnerab/i, ['security']],
  [/complex|readab|simplif|duplicat|dead|clean/i, ['local', 'module']],
  [/front|ui|route|micro-?front/i, ['frontend', 'decomposition']],
  [/monolith|decompos|split|extract|boundar/i, ['decomposition', 'module', 'service']],
];

export function objectiveCategories(objective) {
  if (!objective) return null;
  const cats = new Set();
  for (const [re, list] of OBJECTIVE_TERMS) if (re.test(objective)) list.forEach((c) => cats.add(c));
  return cats.size ? cats : null;
}

const KIND_TO_SLICE = { database: 'database', infrastructure: 'infrastructure', decomposition: 'decomposition' };

const CONFIDENCE = ['low', 'medium', 'high'];
const WEAK_LABELS = new Set(['inferred', 'unknown', 'contradicted']);
const FULL_PARSE = new Set(['ok', 'ast', 'semantic']);
// "Low confidence: ...", "... so confidence is low", "Inference from names only: low confidence"; not "Medium/low".
const SAYS_LOW = /(?<![/\w])low confidence|confidence is low/i;

/**
 * How sure a finding is (#179), one rule for every detector: from the parse quality of the
 * modules its evidence rests on, whether that evidence is observed, the detector's evidence
 * factor and what its uncertainties say. A detector that judges its own `confidence` keeps it
 * (the unused-member detectors weigh lexical reads themselves; #46 relies on it).
 * Not part of identity: the fingerprint never reads it.
 */
export function findingConfidence(draft, graph) {
  const evidence = draft.evidence ?? [];
  const paths = new Set(draft.scope ?? []);
  for (const e of evidence) { const p = graph?.node(e.ref)?.path; if (p) paths.add(p); }
  const qualities = [...paths].map((p) => graph?.node(`module:${p}`)?.attrs?.parse_quality).filter(Boolean);
  // Weak when the entry says so, or the graph fact it points at was inferred (an endpoint guessed from a lexical read).
  const weak = evidence.filter((e) => WEAK_LABELS.has(e.label ?? 'observed') || WEAK_LABELS.has(graph?.node(e.ref)?.label)).length;
  const factor = draft.factors?.evidence ?? 0.5;
  let level = 'high';
  if ((qualities.length && qualities.every((q) => q === 'lexical')) || (evidence.length && weak === evidence.length)
    || factor < 0.5 || (draft.uncertainties ?? []).some((u) => SAYS_LOW.test(u))) level = 'low';
  else if (qualities.some((q) => !FULL_PARSE.has(q)) || weak || factor < 0.8) level = 'medium';
  return CONFIDENCE.includes(draft.confidence) ? draft.confidence : level;
}

/** A draft's identity: its kind and key (the sorted scope when the detector gives no key). */
export const draftKey = (draft) => draft.key ?? [...new Set(draft.scope ?? [])].sort().join(',');
export const fingerprintOf = (draft) => digest({ kind: draft.kind, key: draftKey(draft) });

function finalize(draft, detector, signals, config, graph) {
  const scope = [...new Set(draft.scope ?? [])].sort();
  const key = draftKey(draft);
  const fingerprint = fingerprintOf(draft);
  const pr = priority(draft.factors);
  const alternatives = [...(draft.alternatives ?? [])];
  if (!alternatives.some((a) => a.id === 'retain')) {
    alternatives.unshift({ id: 'retain', summary: 'Keep the current design and document why; revisit if the measured cost grows.' });
  }
  const measured = { ...signals, ...(draft.measurements ?? {}) };
  // Risk comes from what the change would touch: paths, plus measured surfaces (a plan
  // that deletes or replaces, widened privilege, public exposure) the paths cannot show.
  const m = draft.measurements ?? {};
  const surfaces = {
    ...(draft.surfaces ?? {}),
    destructive_infra: Boolean(draft.surfaces?.destructive_infra || (m['plan.deletes'] ?? 0) > 0 || (m['plan.replaces'] ?? 0) > 0),
    data_movement: Boolean(draft.surfaces?.data_movement),
  };
  const risk = classifyRisk(
    { kind: KIND_TO_SLICE[detector.category] ?? 'code', changes: scope.map((path) => ({ path, description: `${draft.kind} ${draft.title}` })), objective: draft.title, treatment: draft.treatment },
    { config, surfaces },
  );
  const approvals = requiredApprovals(risk, config);
  return {
    schema_version: FINDING_SCHEMA_VERSION,
    kind: draft.kind,
    category: detector.category,
    title: draft.title,
    scope,
    fingerprint,
    key,
    evidence: (draft.evidence ?? []).map((e) => ({ ref: e.ref, label: e.label ?? 'observed', summary: e.summary ?? '', source_ref: e.source_ref ?? null })),
    confidence: findingConfidence(draft, graph),
    measurements: draft.measurements ?? {},
    ...(draft.related_kinds?.length && { related_kinds: draft.related_kinds }),
    // Findings folded into this one, by fingerprint: their stored rows are reported as replaced by it.
    ...(draft.folds?.length && { replaces: draft.folds.map((x) => digest({ kind: x.kind, key: x.key })) }),
    thresholds: draft.thresholds ?? {},
    why_accidental: draft.why_accidental ?? '',
    essential_considerations: draft.essential_considerations ?? [],
    smallest_simplification: draft.smallest_simplification ?? '',
    invariants: draft.invariants ?? [],
    risks: draft.risks ?? [],
    verification: draft.verification ?? [],
    recovery: draft.recovery ?? { type: 'revert' },
    quality_impacts: draft.quality_impacts ?? {},
    blast_radius: draft.blast_radius ?? 'bounded',
    uncertainties: draft.uncertainties ?? [],
    alternatives,
    patterns: evaluateAll(draft.patterns ?? [], measured),
    priority: pr,
    approvers: approvals.roles,
    risk: risk.risk,
    detector: { id: detector.id, version: detector.version },
    status: 'open',
  };
}

const FUNCTION_KINDS = ['code.long-function', 'code.complex-function', 'code.deep-nesting'];

/**
 * One function can trip the long-function, complex-function and deep-nesting detectors; that
 * is one thing to fix, so those findings (same single-symbol `key`) collapse into one. The
 * highest-priority kind is the primary and keeps its own kind, key and fingerprint, so a
 * decision recorded against it still applies and calibration still counts it under its
 * detector. Measurements and evidence of the others are folded in, their kinds listed in
 * `related_kinds`, and the title names every aspect. Mutates `findings` in place.
 */
export function mergeFunctionFindings(findings) {
  const groups = new Map();
  for (const f of findings) {
    if (!FUNCTION_KINDS.includes(f.kind) || !f.key) continue;
    if (!groups.has(f.key)) groups.set(f.key, []);
    groups.get(f.key).push(f);
  }
  const drop = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => b.priority.score - a.priority.score || FUNCTION_KINDS.indexOf(a.kind) - FUNCTION_KINDS.indexOf(b.kind));
    const [primary, ...rest] = group;
    const m = { ...primary.measurements };
    const seen = new Set(primary.evidence.map((e) => `${e.ref}|${e.summary}`));
    for (const o of rest) {
      // The block advice belongs to the same function even when complexity is its primary finding.
      if (o.kind === 'code.long-function' && o.measurements['function.extraction']) primary.smallest_simplification += ' ' + o.smallest_simplification;
      for (const [k, v] of Object.entries(o.measurements)) if (!(k in m)) m[k] = v;
      for (const [k, v] of Object.entries(o.thresholds)) if (!(k in primary.thresholds)) primary.thresholds[k] = v;
      for (const e of o.evidence) {
        const id = `${e.ref}|${e.summary}`;
        if (!seen.has(id)) { seen.add(id); primary.evidence.push(e); }
      }
      for (const p of o.patterns ?? []) if (!primary.patterns.some((x) => x.id === p.id)) primary.patterns.push(p);
      drop.add(o);
    }
    primary.measurements = m;
    primary.related_kinds = rest.map((o) => o.kind).sort();
    const name = primary.key.replace(/^[a-z]+:/, '').split('#').pop();
    const has = (k) => group.some((g) => g.kind === k);
    const aspects = [];
    if (has('code.long-function') && m['function.lines'] != null) aspects.push(`${m['function.lines']} lines long`);
    if (has('code.complex-function') && m['function.cyclomatic'] != null) aspects.push(`cyclomatic ${m['function.cyclomatic']}`);
    if (has('code.deep-nesting') && m['function.max_nesting'] != null) aspects.push(`nested ${m['function.max_nesting']} deep`);
    if (aspects.length > 1) primary.title = `${name} is ${aspects.slice(0, -1).join(', ')} and ${aspects.at(-1)}`;
  }
  for (let i = findings.length - 1; i >= 0; i--) if (drop.has(findings[i])) findings.splice(i, 1);
}

export async function loadDetectors(config, only) {
  const out = [];
  const errors = [];
  // A group (or its prefix) runs that group; a finding kind runs the detectors that report it.
  const groups = only?.filter((o) => !o.includes('.'));
  const kinds = only?.filter((o) => o.includes('.'));
  const unknownGroup = groups?.find((o) => !o || !DETECTORS.some((entry) => entry.id.startsWith(o)));
  if (unknownGroup !== undefined) throw new UnknotError('UK_SCHEMA_INVALID', `--only ${unknownGroup}: no such detector group or finding kind; the groups are ${DETECTORS.map((d) => d.id).join(', ')}`);
  const reported = new Set();
  for (const entry of DETECTORS) {
    const whole = !only || groups.some((o) => entry.id.startsWith(o));
    if (!whole && !kinds.length) continue;
    if (config.detectors?.[entry.id]?.enabled === false) continue;
    try {
      const mod = await import(new URL(entry.module, new URL('./detectors/', import.meta.url)));
      for (const d of Array.isArray(mod.default) ? mod.default : [mod.default]) {
        for (const k of d.kinds ?? []) reported.add(k);
        if (whole) out.push(d);
        else if (d.kinds?.some((k) => kinds.includes(k))) out.push(Object.assign(Object.create(d), { onlyKinds: kinds }));
      }
    } catch (err) {
      errors.push({ detector: entry.id, error: err.code === 'ERR_MODULE_NOT_FOUND' ? 'not installed' : err.message });
    }
  }
  const unknownKind = kinds?.find((k) => !reported.has(k));
  if (unknownKind && !errors.length) throw new UnknotError('UK_SCHEMA_INVALID', `--only ${unknownKind}: no such detector group or finding kind; the groups are ${DETECTORS.map((d) => d.id).join(', ')}`);
  return { detectors: out, errors };
}

/** The source references of an edge, from its provenance or else its stored facts. */
export const edgeSourceRefs = (ctx) => (edge) => edge.provenance?.map((p) => p.source_ref) ?? ctx.store.all(
  'SELECT source_ref FROM facts_by_key WHERE id_key IN (SELECT unknot_fact_key(value) FROM json_each(?)) AND source_ref IS NOT NULL ORDER BY source_ref',
  JSON.stringify(edge.fact_ids ?? []),
).map((row) => row.source_ref);

function suppressionFor(ctx, fingerprint, at) {
  const d = ctx.store.get('SELECT decision, suppress_until FROM decisions WHERE fingerprint = ? ORDER BY at DESC LIMIT 1', fingerprint);
  if (!d) return null;
  if (d.decision === 'accept') return 'accepted';
  if (d.decision === 'reject' && (!d.suppress_until || d.suppress_until > at)) return 'suppressed';
  return null;
}

/**
 * Run detectors over the current graph and persist findings.
 * @returns {{findings: object[], stats: object, errors: object[]}}
 */
async function diagnoseInner(ctx, { config, run = null, scope = [], objective = null, only = null, graph = null, all = false, hotspots = false }) {
  const t0 = Date.now();
  const g = graph ?? Graph.fromStore(ctx.store);
  if (g.size.nodes === 0) throw new UnknotError('UK_BASELINE_INVALID', 'the graph is empty; run unknot map first');
  const languages = readAnalysisCoverage(ctx.store.meta('mapped_analysis_coverage'));
  const analysis = { languages, unavailable: languages.filter((entry) => entry.missing.length || entry.file_gaps?.length) };
  readDerived(ctx, 'scc', { graph: g }); // the stored facts detectors read through derivedFor
  const { detectors, errors } = await loadDetectors(config, only);
  const global = globalSignals(g, config);
  const at = nowISO();
  const commit = ctx.store.meta('mapped_commit') || null;
  // Co-change the map could not measure (#78) is not evidence that a coupling is gone: those findings stay as they are.
  const history = JSON.parse(ctx.store.meta('mapped_history') ?? 'null');
  const uncommitted = new Set(JSON.parse(ctx.store.meta('mapped_uncommitted') ?? '[]'));
  const unmeasured = history?.unmeasured;
  if (!history?.window_measured) analysis.history_gap = history?.window_gap ?? unmeasured ?? 'windowed history unmeasured; rerun map';
  const heldKinds = new Set(unmeasured ? detectors.filter((d) => d.needs_history).flatMap((d) => d.kinds) : []);
  if (history?.contributor_gap) analysis.contributor_gap = history.contributor_gap;
  if ((!history?.window_measured || history.contributor_gap) && config.detectors?.['module.knowledge-concentration']?.enabled !== false) heldKinds.add('module.knowledge-concentration');
  const held = [];
  const drafts = [];
  const excluded = new Set(); // fingerprints an accepted scoped exclusion hides this run
  const testInput = new Set(); // test-input files whose infrastructure findings were skipped (#595)
  const sourceRefs = edgeSourceRefs(ctx);
  for (const d of detectors) {
    try {
      if (config.detectors?.[d.id]?.enabled === false) continue;
      const out = d.detect({ graph: g, sourceRefs, options: config.detectors?.[d.id] ?? {}, config, scope, history, historyChanges: () => mappedHistoryChanges(ctx, history) }) ?? [];
      // Scoped exclusions a person accepted (detectors.<id>.exclude, proposed by `learn propose`; #529).
      const rules = config.detectors?.[d.id]?.exclude ?? [];
      // A detector run for named kinds keeps only those.
      for (const draft of out) {
        if (d.onlyKinds && !d.onlyKinds.includes(draft.kind)) continue;
        // Infrastructure on test input (fixtures, testdata) is skipped, as code detectors skip test code.
        if (aboutConfiguration({ category: d.category, kind: draft.kind }) && draft.scope?.length && draft.scope.every(isTestInput)) {
          for (const p of draft.scope) testInput.add(p);
          continue;
        }
        if (rules.length && rules.some((r) => ruleMatches(r, findingTraits(g, draft)))) excluded.add(fingerprintOf(draft));
        else drafts.push({ draft, detector: d });
      }
    } catch (err) {
      errors.push({ detector: d.id, error: String(err?.message ?? err) });
    }
  }
  const scoped = scopePredicate(g, scope);
  const inScope = (f) => scoped.scope.all || f.scope.some((p) => pathInScope(p, scoped));
  // Functions the adapter recognised as generated; the size and complexity detectors skip them (#599).
  const generated = ['function', 'method'].flatMap((t) => [...g.nodes(t)]).filter((n) => n.attrs?.generated && inScope({ scope: n.path ? [n.path] : [] })).length;
  if (generated) analysis.generated_functions = generated;
  const frozen = drafts.some(({ draft }) => draft.kind === 'architecture.rule-violation')
    ? committedBaseline(ctx.root, head(ctx.root)).violations : {};
  const findings = [];
  for (const { draft, detector } of drafts) {
    const subject = draft.evidence?.map((e) => e.ref).filter((r) => g.node(r)) ?? [];
    const f = finalize(draft, detector, { ...global, ...scopeSignals(g, subject) }, config, g);
    if (!inScope(f)) continue;
    if (Object.hasOwn(frozen, f.fingerprint)) f.baselined = true;
    if (detector.category === 'local' || detector.category === 'module') Object.assign(f.measurements, changeFrequency(f.scope, g, history, detector.category === 'local' ? f.evidence?.[0]?.ref : null, uncommitted));
    const v = validateArtifact('finding', { ...f, id: 'F-0000' });
    if (!v.valid) {
      errors.push({ detector: detector.id, error: `invalid finding ${f.kind}: ${v.errors.slice(0, 2).map((e) => `${e.path} ${e.message}`).join('; ')}` });
      continue;
    }
    findings.push(f);
  }
  mergeFunctionFindings(findings);
  // De-duplicate by fingerprint (two detectors may see the same thing): keep the stronger.
  const byFp = new Map();
  for (const f of findings) if (!byFp.has(f.fingerprint) || byFp.get(f.fingerprint).priority.score < f.priority.score) byFp.set(f.fingerprint, f);

  const persisted = ctx.store.tx(() => {
    const seen = new Set();
    const out = [];
    for (const f of byFp.values()) {
      seen.add(f.fingerprint);
      const existing = ctx.store.get('SELECT id, status, version, first_seen_commit FROM findings WHERE fingerprint = ?', f.fingerprint);
      const decided = suppressionFor(ctx, f.fingerprint, at);
      const status = decided ?? 'open';
      const id = existing?.id ?? ctx.store.nextId('F', 4);
      const body = { ...f, id, status, first_seen_commit: existing?.first_seen_commit ?? commit, last_seen_commit: commit };
      if (existing) {
        ctx.store.update('findings', id, existing.version, { status, priority: f.priority.score, body, last_seen_commit: commit, last_run_id: run?.id ?? null, updated_at: at, kind: f.kind, category: f.category });
      } else {
        ctx.store.insert('findings', { id, fingerprint: f.fingerprint, schema_version: FINDING_SCHEMA_VERSION, kind: f.kind, category: f.category, status, priority: f.priority.score, body, first_seen_commit: commit, last_seen_commit: commit, last_run_id: run?.id ?? null, created_at: at, updated_at: at });
      }
      out.push(body);
    }
    // Findings that were open in this scope and are no longer detected are resolved; one folded into
    // another finding says which.
    const replacedBy = new Map(out.flatMap((b) => (b.replaces ?? []).map((fp) => [fp, b.id])));
    // A finding an accepted exclusion now hides is closed even when only some detectors ran.
    if (!only || excluded.size) {
      for (const row of ctx.store.all("SELECT id, version, body FROM findings WHERE status = 'open'")) {
        const body = JSON.parse(row.body);
        if (seen.has(body.fingerprint) || !inScope(body)) continue;
        if (only && !excluded.has(body.fingerprint)) continue;
        if (heldKinds.has(body.kind) && !excluded.has(body.fingerprint)) {
          held.push(body.id);
          continue;
        }
        const by = replacedBy.get(body.fingerprint);
        ctx.store.update('findings', row.id, row.version, { status: 'resolved', body: { ...body, status: 'resolved', ...(by && { replaced_by: by }) }, updated_at: at });
      }
    }
    return out;
  });
  if (held.length) analysis.held_open = { findings: held, reason: `history unmeasured: ${unmeasured ?? history?.contributor_gap ?? history?.window_gap ?? 'window unavailable'}` };
  const cats = objectiveCategories(objective);
  // Human decisions recalibrate ranking per detector (the learning loop); the §12
  // priority itself is unchanged and stays comparable across runs.
  const { calibrate, detectorFeedback } = await import('../learn/calibration.mjs');
  const feedback = detectorFeedback(ctx);
  const open = calibrate(persisted.filter((f) => f.status === 'open'), feedback);
  // Impact first (impact.mjs), then the objective and calibration weights; ties go to the larger impact, then the id.
  const rank = (f) => impactRank(f) * (cats && cats.has(f.category) ? 1.5 : 1) * (f.calibration?.multiplier ?? 1);
  const ranked = capPerKind(open.sort(byRank(rank)), config.diagnose?.max_per_kind ?? DEFAULT_MAX_PER_KIND);
  for (const f of ranked) f.impact = +impactOf(f).toFixed(2);
  const stats = {
    detectors: detectors.length,
    drafts: drafts.length,
    findings: persisted.length,
    open: ranked.length,
    suppressed: persisted.filter((f) => f.status === 'suppressed').length,
    accepted: persisted.filter((f) => f.status === 'accepted').length,
    ...(excluded.size && { excluded: excluded.size }),
    ...(testInput.size && { test_input_skipped: testInput.size }),
    by_category: Object.fromEntries([...new Set(ranked.map((f) => f.category))].map((c) => [c, ranked.filter((f) => f.category === c).length])),
    duration_ms: Date.now() - t0,
    objective,
  };
  appendEvent(ctx, { type: 'finding.upserted', run_id: run?.id, actor: 'runtime:diagnose', payload: { ...stats, errors: errors.length } });
  const named = applyObjective(ranked, objective, { all });
  const warning = unmatchedScopeWarning(g, scoped);
  return { findings: named?.findings ?? ranked, stats, errors, analysis, ...(warning && { warning }),
    ...(named && { objective: named.objective, hidden: named.hidden, hidden_kinds: named.hidden_kinds }),
    ...(hotspots && { hotspots: describeHotspots(churnHotspots(g.nodes('module'), scoped, history), g, (path) => {
      try { return readFileSync(resolveInside(ctx.root, path).real, 'utf8'); } catch { return null; }
    }, uncommitted) }) };
}

/** Why a finding was rejected; mirrors the accuracy corpus labels (docs/accuracy.md). */
export const REJECT_REASONS = Object.freeze(['wrong', 'not-worth', 'other']);

/** Fingerprint → reason of its latest rejection; rejections from before reasons existed count as other. */
export function rejectReasons(ctx) {
  return new Map(ctx.store.all("SELECT fingerprint, reason FROM decisions WHERE decision = 'reject' ORDER BY at").map((d) => [d.fingerprint, d.reason ?? 'other']));
}

export function getFinding(ctx, id) {
  const row = ctx.store.get('SELECT * FROM findings WHERE id = ? OR fingerprint = ?', id, id);
  if (!row) throw new UnknotError('UK_NOT_FOUND', `no finding ${id}`);
  return JSON.parse(row.body);
}

/**
 * Record a human decision (spec §2.1: "record human decisions and suppress rejected
 * findings for a configured period"). Also appended to .unknot/decisions.jsonl so the
 * team shares decisions through version control.
 */
export function recordDecision(ctx, { finding, decision, rationale, actor, days, reason }) {
  if (!['accept', 'reject'].includes(decision)) throw new UnknotError('UK_SCHEMA_INVALID', `bad decision ${decision}`);
  if (decision === 'accept' && reason != null) throw new UnknotError('UK_SCHEMA_INVALID', 'a reason is given only when rejecting');
  if (decision === 'reject') reason ??= 'other';
  if (reason != null && !REJECT_REASONS.includes(reason)) throw new UnknotError('UK_SCHEMA_INVALID', `reason must be one of ${REJECT_REASONS.join(', ')}`);
  if (!rationale || rationale.trim().length < 10) throw new UnknotError('UK_SCHEMA_INVALID', 'a rationale of at least 10 characters is required');
  const at = nowISO();
  const suppress_until = decision === 'reject' ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
  const record = { schema_version: '1.0', id: `D-${ctx.store.nextId('D', 4).slice(2)}`, finding_id: finding.id, fingerprint: finding.fingerprint, decision, ...(reason && { reason }), rationale: rationale.trim(), actor, suppress_until, at };
  const v = validateArtifact('decision', record);
  if (!v.valid) throw new UnknotError('UK_SCHEMA_INVALID', `decision invalid: ${v.errors[0].path} ${v.errors[0].message}`);
  ctx.store.tx(() => {
    const { schema_version, ...decisionRow } = record;
    ctx.store.insert('decisions', decisionRow);
    const row = ctx.store.get('SELECT version, body FROM findings WHERE id = ?', finding.id);
    const status = decision === 'accept' ? 'accepted' : 'rejected';
    ctx.store.update('findings', finding.id, row.version, { status, body: { ...JSON.parse(row.body), status }, updated_at: at });
    appendEvent(ctx, { type: 'decision.recorded', actor, payload: { decision_id: record.id, finding: finding.id, decision, ...(reason && { reason }), suppress_until } });
  });
  appendFileSync(ctx.paths.decisions, `${canonicalJSON(record)}\n`);
  return record;
}

/** Instrumented entry point (spec §27); a no-op span when telemetry is disabled. */
export async function diagnose(ctx, opts) {
  const { withSpan } = await import('../telemetry/otel.mjs');
  return withSpan('diagnose', {}, () => diagnoseInner(ctx, opts));
}
