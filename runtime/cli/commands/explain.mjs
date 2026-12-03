// /unknot:explain <finding> — the ten questions of spec §1.1 for one finding, with the
// provenance of every piece of evidence and the full pattern-fit reasoning.

import { textBind } from '../../state/dictionary-keys.mjs';
import { yearlyInterest } from '../../learn/estimate.mjs';
import { scopeCoverage } from '../../../adapters/quality/coverage.mjs';
import { head } from '../../apply/git.mjs';
import { nowISO } from '../../core/clock.mjs';
import { IMPACT, impactOf } from '../../diagnose/impact.mjs';
import { getFinding } from '../../diagnose/engine.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { scopeSignals, globalSignals } from '../../diagnose/signals.mjs';
import { Graph } from '../../graph/graph.mjs';
import { card, evaluate } from '../../patterns/engine.mjs';
import { output } from '../util.mjs';
import { open } from './_shared.mjs';

const QUESTIONS = Object.freeze([
  ['1_what', '1. What complexity exists?'],
  ['2_evidence', '2. What evidence supports that?'],
  ['3_why_accidental', '3. Why is it accidental rather than essential?'],
  ['4_smallest_simplification', '4. What is the smallest useful simplification?'],
  ['5_invariants', '5. What behaviour and qualities must remain unchanged?'],
  ['6_what_could_fail', '6. What could fail?'],
  ['7_verification', '7. How will it be verified?'],
  ['8_recovery', '8. How can it be reversed or restored?'],
  ['9_approvers', '9. Who must approve it?'],
  ['10_uncertainty', '10. What uncertainty remains?'],
]);

const dash = '—';
const inline = (value) => {
  if (value === null || value === undefined || value === '') return dash;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
};

const bullets = (values) => {
  const items = Array.isArray(values) ? values : values === null || values === undefined ? [] : [values];
  return items.length ? items.map((item) => `- ${inline(item)}`).join('\n') : dash;
};

const fields = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return inline(value);
  const entries = Object.entries(value);
  return entries.length ? entries.map(([key, item]) => `${key.replace(/_/g, ' ')}: ${inline(item)}`).join('\n') : dash;
};

function evidenceLocation(evidence) {
  const refs = [evidence.source_ref, ...(evidence.provenance ?? []).map((p) => p.source_ref)].filter(Boolean);
  return refs.find((ref) => /:\d+(?::\d+)?$/.test(ref)) ?? refs[0] ?? evidence.ref;
}

function renderEvidence(evidence) {
  if (!evidence.length) return dash;
  const lines = [];
  const sources = new Map();
  for (const item of evidence) {
    const detail = [item.label, item.summary].filter(Boolean).join(': ') || item.node_label;
    const refs = new Set();
    for (const p of item.provenance ?? []) {
      const source = `${p.source_type}, ${p.extractor}, ${p.confidence}`;
      if (!sources.has(source)) sources.set(source, sources.size + 1);
      refs.add(sources.get(source));
    }
    const citations = refs.size ? ` [${[...refs].join(', ')}]` : '';
    lines.push(`- ${evidenceLocation(item)} — ${detail}${citations}`);
  }
  if (sources.size) lines.push('', 'Evidence provenance', ...[...sources].map(([source, number]) => `  [${number}] ${source}`));
  return lines.join('\n');
}

function answer(key, value) {
  if (key === '2_evidence') return renderEvidence(value);
  if (key === '3_why_accidental') {
    const essential = bullets(value.essential_considerations);
    return `${inline(value.argument)}\n\nEssential considerations:\n${essential}`;
  }
  if (['5_invariants', '6_what_could_fail', '7_verification', '10_uncertainty'].includes(key)) return bullets(value);
  if (key === '8_recovery' || key === '9_approvers') return fields(value);
  return inline(value);
}

/** Readable terminal rendering of the same record that --json returns. */
export function renderExplain(out) {
  const lines = [`${out.id} · ${out.status}`];
  for (const [key, heading] of QUESTIONS) lines.push('', heading, answer(key, out[key]));
  lines.push('', 'Alternatives', bullets(out.alternatives.map((alternative) => `${alternative.id}: ${alternative.summary}`)));
  if (out.pattern_fit.length) lines.push('', 'Pattern fit', bullets(out.pattern_fit.map((fit) => `${fit.id}: ${fit.fit}${fit.reasons?.length ? ` (${fit.reasons.join('; ')})` : ''}`)));
  const pf = out.priority.factors;
  lines.push('', `Priority: ${out.priority.score}${pf ? ` (benefit ${pf.benefit} × evidence ${pf.evidence} × reversibility ${pf.reversibility} ÷ (blast ${pf.blast} × cost ${pf.cost} × uncertainty ${pf.uncertainty}))` : ''}`);
  if (out.impact) lines.push(`Impact: ${out.impact.value} (${out.impact.measure}; ${out.measurements['module.stable_abstraction'] ? 'stable base or interface, scored as essential; ' : ''}change-frequency multiplier ${out.impact.churn_multiplier ?? 'unmeasured'}${out.impact.function_churn_multiplier ? `, function change-frequency multiplier ${out.impact.function_churn_multiplier}` : ''})`);
  if (out.yearly_interest) {
    const y = out.yearly_interest;
    lines.push('', y.basis, y.formula, y.low === null ? 'Unmeasured: ' + y.reason : `${y.low}–${y.high} ${y.unit}`);
  }
  if (Object.keys(out.measurements).length) lines.push('', 'Measurements', fields(out.measurements));
  if (Object.keys(out.thresholds).length) lines.push('', 'Thresholds', fields(out.thresholds));
  if (out.decisions.length) lines.push('', 'Earlier decisions', bullets(out.decisions.map((decision) => `${decision.decision}${decision.decision === 'reject' ? ` (${decision.reason ?? 'other'})` : ''}: ${decision.rationale} (${decision.actor}, ${decision.at})`)));
  return lines.join('\n');
}

export async function run({ positional, flags }) {
  const { ctx, config } = open(flags);
  if (!positional[0]) throw new UnknotError('UK_USAGE', 'usage: unknot explain <F-id>');
  const f = getFinding(ctx, positional[0]);
  const g = Graph.fromStore(ctx.store);
  const sourceByRef = new Map();
  const evidence = f.evidence.map((e) => {
    if (!sourceByRef.has(e.ref)) {
      const node = ctx.store.get(`SELECT id, type, label, fact_ids FROM nodes WHERE ${textBind('id')}`, e.ref);
      const edge = g.edgeMap.get(e.ref);
      const facts = node?.fact_ids ?? (edge && JSON.stringify(edge.fact_ids));
      const provenance = facts ? ctx.store.all('SELECT source_type, source_ref, extractor, confidence, observed_at, commit_sha FROM facts_by_key WHERE id_key IN (SELECT unknot_fact_key(value) FROM json_each(?)) ORDER BY object IS NOT NULL, id LIMIT 5', facts) : [];
      sourceByRef.set(e.ref, { node_label: node?.label ?? edge?.label ?? 'unknown', provenance });
    }
    return { ...e, ...sourceByRef.get(e.ref) };
  });
  const signals = { ...globalSignals(g, config), ...scopeSignals(g, f.evidence.map((e) => e.ref)), ...f.measurements };
  const fit = f.patterns.map((p) => {
    try {
      return evaluate(card(p.id), signals);
    } catch {
      return p;
    }
  });
  const decisions = ctx.store.all('SELECT decision, reason, rationale, actor, suppress_until, at FROM decisions WHERE fingerprint = ? ORDER BY at', f.fingerprint);
  const report = JSON.parse(ctx.store.meta('coverage_report') ?? 'null');
  const coverage = report && scopeCoverage(report, f.scope ?? [], head(ctx.root), nowISO());
  const coverageNote = coverage && `Imported coverage: ${coverage.covered}/${coverage.executable} executable lines across ${coverage.measured_files} reported files in scope (${coverage.share === null ? 'unmeasured' : (100 * coverage.share).toFixed(1) + '%'}). Source ${coverage.source}, ${coverage.age_days.toFixed(1)} days old${coverage.stale ? ', stale' : ''}. Files absent from the report are unmeasured.`;
  const out = {
    id: f.id,
    status: f.status,
    yearly_interest: yearlyInterest(f, g, JSON.parse(ctx.store.meta('mapped_history') ?? 'null'), config.estimates),
    '1_what': f.title,
    '2_evidence': evidence,
    '3_why_accidental': { argument: f.why_accidental, essential_considerations: f.essential_considerations },
    '4_smallest_simplification': f.smallest_simplification,
    '5_invariants': f.invariants,
    '6_what_could_fail': f.risks,
    '7_verification': f.verification,
    '8_recovery': f.recovery,
    '9_approvers': { risk: f.risk, roles: f.approvers },
    '10_uncertainty': coverage ? [...f.uncertainties, coverageNote] : f.uncertainties,
    ...(coverage && { coverage }),
    alternatives: f.alternatives,
    pattern_fit: fit,
    priority: f.priority,
    ...(['module', 'local'].includes(f.category) && { impact: { value: +impactOf(f).toFixed(2),
      measure: IMPACT[f.kind]?.measure ?? 'distinct files in scope', churn_multiplier: f.measurements['module.churn_multiplier'] ?? null,
      ...(f.measurements['function.churn_multiplier'] && { function_churn_multiplier: f.measurements['function.churn_multiplier'] }) } }),
    measurements: f.measurements,
    thresholds: f.thresholds,
    decisions,
  };
  output(flags.json ? out : renderExplain(out), { json: Boolean(flags.json) });
}
