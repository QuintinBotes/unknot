// The learning loop (spec §21.1). Human decisions are the feedback: every accept and
// reject of a finding is evidence about the precision of the detector that produced it.
//
// What the loop may do on its own: re-rank findings by calibrated precision. What it may
// only propose: changing a detector threshold, which goes to config.proposed.yaml for a
// human to accept like any other configuration change. It never disables a detector and
// never edits accepted configuration.

import { nowISO } from '../core/clock.mjs';
import { classRegistration, isConstructor } from '../diagnose/detectors/local.mjs';

const PRIOR = { accepted: 2, rejected: 2 }; // Beta(2,2): neutral, and slow to swing on a few votes

// Detector option ← the measurement that crossed it, for threshold proposals.
export const THRESHOLD_FOR = Object.freeze({
  'local.long-function': { option: 'lines', metric: 'function.lines' },
  'local.complex-function': { option: 'cyclomatic', metric: 'function.cyclomatic' },
  'local.deep-nesting': { option: 'max_nesting', metric: 'function.max_nesting' },
  'local.long-parameter-list': { option: 'params', metric: 'function.params' },
  'local.constructor-over-injection': { option: 'dependencies', metric: 'class.dependencies' },
  'local.large-class': { option: 'methods', metric: 'class.methods' },
  'local.feature-envy': { option: 'foreign', metric: 'method.foreign_fields' },
  'local.data-clump': { option: 'functions', metric: 'clump.functions' },
  'local.data-class': { option: 'users', metric: 'class.foreign_users' },
  'local.repeated-switch': { option: 'places', metric: 'switch.places' },
  'local.large-module': { option: 'sloc', metric: 'module.loc' },
  'local.duplicated-code': { option: 'min_similarity', metric: 'duplication.similarity' },
});

/**
 * Per-detector feedback. A rejection carries a reason, as the accuracy corpus labels findings:
 * `wrong` (factually not a problem) is a false positive and lowers precision; `not-worth` (true,
 * but not worth doing) lowers actionability only; `other`, which is also every rejection from
 * before reasons existed, lowers neither.
 * @returns {Map<string, {detector, accepted, rejected, wrong, not_worth, other, precision, actionability, multiplier, wrongValues: number[], acceptedValues: number[], wrongFindings: object[], acceptedFindings: object[]}>}
 */
export function detectorFeedback(ctx) {
  const rows = ctx.store.all(`
    SELECT d.decision, d.reason, f.body FROM decisions d
    JOIN findings f ON f.fingerprint = d.fingerprint
    WHERE d.at = (SELECT MAX(d2.at) FROM decisions d2 WHERE d2.fingerprint = d.fingerprint)`);
  const out = new Map();
  for (const r of rows) {
    const f = JSON.parse(r.body);
    const id = f.detector?.id ?? f.kind;
    if (!out.has(id)) out.set(id, { detector: id, accepted: 0, rejected: 0, wrong: 0, not_worth: 0, other: 0, wrongValues: [], acceptedValues: [], wrongFindings: [], acceptedFindings: [] });
    const e = out.get(id);
    const t = THRESHOLD_FOR[id];
    const v = t ? f.measurements?.[t.metric] : undefined;
    if (r.decision === 'accept') {
      e.accepted++;
      e.acceptedFindings.push(f);
      if (typeof v === 'number') e.acceptedValues.push(v);
    } else {
      e.rejected++;
      const reason = r.reason ?? 'other';
      e[reason === 'not-worth' ? 'not_worth' : reason]++;
      if (reason === 'wrong') e.wrongFindings.push(f);
      if (reason === 'wrong' && typeof v === 'number') e.wrongValues.push(v);
    }
  }
  const calibrated = (bad, a) => +((a + PRIOR.accepted) / (a + bad + PRIOR.accepted + PRIOR.rejected)).toFixed(3);
  for (const e of out.values()) {
    e.precision = calibrated(e.wrong, e.accepted);
    e.actionability = calibrated(e.not_worth, e.accepted);
    // 0.5 is the prior; scale ranking by how far feedback moved it, within bounds so a
    // handful of decisions cannot bury or promote a detector entirely.
    e.multiplier = +Math.min(1.5, Math.max(0.3, e.precision / 0.5)).toFixed(3);
  }
  return out;
}

/**
 * Threshold proposals: when people keep rejecting findings just above a threshold as wrong
 * and accept the larger ones, the threshold is set too low for this codebase. Only `wrong`
 * rejections count: "true, but not worth doing" says nothing about the threshold.
 */
export function thresholdProposals(feedback, config, { minDecisions = 4, maxPrecision = 0.45 } = {}) {
  const proposals = [];
  for (const e of feedback.values()) {
    const t = THRESHOLD_FOR[e.detector];
    if (!t || e.accepted + e.wrong < minDecisions || e.precision > maxPrecision || e.wrongValues.length < 3) continue;
    const current = config.detectors?.[e.detector]?.[t.option];
    const rejectedMax = Math.max(...e.wrongValues);
    const acceptedMin = e.acceptedValues.length ? Math.min(...e.acceptedValues) : Infinity;
    // Raise the threshold to just above the largest rejected value, but never past a value
    // people accepted: that would hide findings they told us are real.
    const proposed = t.option === 'min_similarity' ? +Math.min(0.95, rejectedMax + 0.05).toFixed(2) : Math.ceil(rejectedMax);
    if (proposed >= acceptedMin) continue;
    if (current != null && proposed <= current) continue;
    proposals.push({
      detector: e.detector,
      option: t.option,
      current: current ?? 'default',
      proposed,
      reason: `${e.wrong} of ${e.accepted + e.wrong} decisions rejected ${e.detector} findings as wrong (calibrated precision ${e.precision}); the largest wrong ${t.metric} was ${rejectedMax}${Number.isFinite(acceptedMin) ? `, the smallest accepted ${acceptedMin}` : ''}`,
    });
  }
  return proposals;
}

/**
 * Structural traits of a finding's subject that a scoped exclusion can name (#529), read from the
 * graph: a constructor, a class a DI container registers (the same test constructor-over-injection
 * uses, #523), and the decorators on the member or its class. Null when the subject is not in the graph.
 */
export function findingTraits(graph, finding) {
  const id = [finding.key, ...(finding.evidence ?? []).map((e) => e.ref)].find((r) => r && graph.node(r));
  const n = id && graph.node(id);
  if (!n) return null;
  const cls = n.type === 'class' ? n : graph.parent(n.id);
  const owner = cls?.type === 'class' ? cls : null;
  const traits = {};
  if (n.type !== 'class' && (n.attrs?.kind === 'constructor' || isConstructor(n) || (owner && String(n.name ?? '').split('.').pop() === owner.name))) traits.member_kind = 'constructor';
  if (owner && classRegistration(graph, owner)) traits.di_registered = true;
  const decorators = [...new Set([...(n.attrs?.decorators ?? []), ...(n !== owner ? owner?.attrs?.decorators ?? [] : [])].map(String))];
  if (decorators.length) traits.decorators = decorators;
  return traits;
}

/** Whether a scoped exclusion rule (every key it names) holds for these traits. */
export function ruleMatches(rule, traits) {
  if (!traits) return false;
  if (rule.member_kind && traits.member_kind !== rule.member_kind) return false;
  if (rule.di_registered && !traits.di_registered) return false;
  return (rule.decorators ?? []).every((d) => traits.decorators?.includes(d));
}

const TRAIT_WORDS = { member_kind: (v) => `a ${v}`, di_registered: () => 'on a class the DI container registers', decorators: (v) => `decorated ${v.join(', ')}` };
const describeRule = (rule) => Object.entries(rule).map(([k, v]) => TRAIT_WORDS[k](v)).join(', ');

/**
 * Scoped exclusion proposals (#529): when at least `minRejections` findings of one detector were
 * rejected as wrong and share a structural trait, propose excluding that detector on everything
 * with all the traits they share. Never a rule an accepted finding of the detector matches.
 */
export function exclusionProposals(feedback, graph, config, openFindings = [], { minRejections = 5 } = {}) {
  const proposals = [];
  for (const e of feedback.values()) {
    const wrong = e.wrongFindings.map((f) => findingTraits(graph, f)).filter(Boolean);
    if (wrong.length < minRejections) continue;
    const accepted = e.acceptedFindings.map((f) => findingTraits(graph, f));
    const open = openFindings.filter((f) => (f.detector?.id ?? f.kind) === e.detector).map((f) => findingTraits(graph, f));
    // A trait every open and accepted finding of the detector has scopes nothing: a rule of it turns the detector off.
    const everywhere = (has) => [...open, ...accepted].every((t) => t && has(t));
    const existing = new Set((config.detectors?.[e.detector]?.exclude ?? []).map((r) => JSON.stringify(r)));
    const anchors = [...new Set(wrong.flatMap((t) => [t.member_kind && 'member_kind', t.di_registered && 'di_registered', ...(t.decorators ?? []).map((d) => `@${d}`)].filter(Boolean)))];
    const seen = new Set();
    for (const anchor of anchors) {
      const members = wrong.filter((t) => (anchor.startsWith('@') ? t.decorators?.includes(anchor.slice(1)) : t[anchor]));
      if (members.length < minRejections) continue;
      // The rule is everything the members share, so it is as narrow as the evidence allows.
      const rule = {};
      const kind = members[0].member_kind;
      if (members.every((t) => t.member_kind && t.member_kind === kind) && !everywhere((t) => t.member_kind === kind)) rule.member_kind = kind;
      if (members.every((t) => t.di_registered) && !everywhere((t) => t.di_registered)) rule.di_registered = true;
      const decorators = (members[0].decorators ?? []).filter((d) => members.every((t) => t.decorators?.includes(d)) && !everywhere((t) => t.decorators?.includes(d)));
      if (decorators.length) rule.decorators = decorators;
      if (!Object.keys(rule).length) continue;
      const key = JSON.stringify(rule);
      if (seen.has(key) || existing.has(key) || accepted.some((t) => ruleMatches(rule, t))) continue;
      seen.add(key);
      const hides = open.filter((t) => ruleMatches(rule, t)).length;
      proposals.push({
        detector: e.detector,
        exclude: rule,
        rejections: members.length,
        hides,
        reason: `${members.length} of ${e.wrong} findings of ${e.detector} rejected as wrong are ${describeRule(rule)}${e.accepted ? `; none of the ${e.accepted} accepted is` : ''}; excluding them hides ${hides} open finding(s)`,
      });
    }
  }
  return proposals;
}

/** Apply calibration to a ranked finding list (ranking only; priority stays the §12 formula). */
export function calibrate(findings, feedback) {
  return findings.map((f) => {
    const e = feedback.get(f.detector?.id);
    if (!e) return f;
    return { ...f, calibration: { precision: e.precision, decisions: e.accepted + e.rejected, multiplier: e.multiplier, at: nowISO() } };
  });
}
