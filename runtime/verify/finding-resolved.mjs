// "The finding is resolved" (#525): a slice planned from a finding re-runs that finding's
// detector on the before and after graphs of its own patch. The verdict is measured here, in the
// verify run; the stored finding row supplies only what to look for (kind, fingerprint, scope).

import { draftKey, edgeSourceRefs, fingerprintOf, getFinding, loadDetectors } from '../diagnose/engine.mjs';
import { mappedHistoryChanges } from '../graph/history-cache.mjs';
import { findingSources } from '../plan/obligations.mjs';

const numeric = (m = {}) => Object.entries(m).filter(([k, v]) => typeof v === 'number' && k !== 'tests.present');

function detect(ctx, config, detectors, graph, kind) {
  const history = JSON.parse(ctx.store.meta('mapped_history') ?? 'null');
  const out = [];
  for (const d of detectors) {
    for (const draft of d.detect({ graph, sourceRefs: edgeSourceRefs(ctx), options: config.detectors?.[d.id] ?? {}, config, scope: [], historyChanges: () => mappedHistoryChanges(ctx, history) }) ?? []) {
      if (draft.kind === kind) out.push({ ...draft, fingerprint: fingerprintOf(draft) });
    }
  }
  return out;
}

/** One source finding: {verdict, line, data}. */
async function judge(ctx, config, pair, id) {
  const f = getFinding(ctx, id);
  const { detectors } = await loadDetectors(config, [f.kind]);
  const unmeasurable = (why) => ({ verdict: 'human', line: `${id} ${f.kind}: ${why}; a person confirms it is resolved`, data: { finding: id, kind: f.kind, measured: false, reason: why } });
  if (!detectors.length) return unmeasurable('its detector is disabled or not installed');
  if (detectors.some((d) => d.needs_history)) return unmeasurable('it is measured from change history, which a patch does not change');
  const before = detect(ctx, config, detectors, pair.before, f.kind);
  const was = before.find((d) => d.fingerprint === f.fingerprint);
  if (!was) return unmeasurable('its detector does not report it on the baseline graph');
  const after = detect(ctx, config, detectors, pair.after, f.kind);
  const now = after.find((d) => d.fingerprint === f.fingerprint);
  // A renamed or moved subject is a new fingerprint: a new report of the same kind in the same files, on a subject the baseline did not have, is the same finding.
  const seen = new Set(before.map((d) => d.fingerprint));
  const moved = now ? null : after.find((d) => !seen.has(d.fingerprint) && d.scope?.some((p) => f.scope.includes(p)) && !pair.before.node(draftKey(d)));
  const still = now ?? moved;
  // After values: the report that still fires, else the subject node's own attribute of that name (absent when it was removed).
  const subject = pair.after.node(draftKey(was));
  const measurements = Object.fromEntries(numeric(was.measurements).map(([k, v]) => [k, { before: v, after: still ? still.measurements?.[k] ?? null : subject?.attrs?.[k.split('.').pop()] ?? null }]));
  const shown = Object.entries(measurements).map(([k, v]) => `${k} ${v.before} → ${v.after ?? (subject ? '—' : 'removed')}`).join(', ');
  const thresholds = Object.entries(was.thresholds ?? {}).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`).join(', ');
  const data = { finding: id, kind: f.kind, fingerprint: f.fingerprint, measured: true, resolved: !still, measurements, thresholds: was.thresholds ?? {}, ...(still && { still_reported: still.title }) };
  if (still) return { verdict: 'fail', line: `${id} ${f.kind} still fires${moved ? ` (moved: ${moved.title})` : ''}: ${shown}${thresholds ? ` (threshold ${thresholds})` : ''}`, data };
  return { verdict: 'pass', line: `${id} ${f.kind} no longer fires: ${shown}`, data };
}

export async function findingResolved({ ctx, slice, config, pair }) {
  const ids = findingSources(slice.body);
  if (!ids.length) return { verdict: 'fail', detail: 'The slice was not planned from a finding.', data: {} };
  const judged = [];
  for (const id of ids) judged.push(await judge(ctx, config, pair, id));
  const detail = judged.map((j) => j.line).join('; ');
  const data = { findings: judged.map((j) => j.data) };
  if (judged.some((j) => j.verdict === 'fail')) return { verdict: 'fail', detail, data };
  if (judged.some((j) => j.verdict === 'human')) return { verdict: 'inconclusive', needsHuman: true, detail, data };
  return { verdict: 'pass', detail, data };
}
