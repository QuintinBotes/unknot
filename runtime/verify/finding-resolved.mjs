// "The finding is resolved" (#525): a slice planned from a finding re-runs that finding's
// detector on the before and after graphs of its own patch. The verdict is measured here, in the
// verify run; the approved plan supplies only what to look for (kind, fingerprint, scope).

import { draftKey, edgeSourceRefs, fingerprintOf, loadDetectors } from '../diagnose/engine.mjs';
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

/** One source finding, as the approved plan recorded it (the findings row is mutable): {verdict, line, data}. */
async function judge(ctx, config, pair, slice, changes, id) {
  const f = (slice.body.source_findings ?? []).find((s) => s.id === id);
  const unmeasurable = (why) => ({ verdict: 'human', line: `${id} ${f?.kind ?? 'finding'}: ${why}; a person confirms it is resolved`, data: { finding: id, kind: f?.kind ?? null, measured: false, reason: why } });
  if (!f) return unmeasurable('the approved plan does not record what it measured');
  const { detectors } = await loadDetectors(config, [f.kind]);
  if (!detectors.length) return unmeasurable('its detector is disabled or not installed');
  if (detectors.some((d) => d.needs_history)) return unmeasurable('it is measured from change history, which a patch does not change');
  const before = detect(ctx, config, detectors, pair.before, f.kind);
  const was = before.find((d) => d.fingerprint === f.fingerprint);
  if (!was) return unmeasurable('its detector does not report it on the baseline graph');
  const after = detect(ctx, config, detectors, pair.after, f.kind);
  const now = after.find((d) => d.fingerprint === f.fingerprint);
  // A renamed or moved subject is a new fingerprint: any report of the same kind the baseline did not have, in the finding's files or a file the patch touches, counts as the same finding.
  const seen = new Set(before.map((d) => d.fingerprint));
  const touched = new Set([...f.scope, ...changes.map((c) => c.path)]);
  const moved = after.find((d) => !seen.has(d.fingerprint) && d.scope?.some((p) => touched.has(p)));
  const still = now ?? moved;
  // After values: the report that still fires, else the subject node's own attribute of that name (absent when it was removed).
  const subject = pair.after.node(draftKey(was));
  const measurements = Object.fromEntries(numeric(was.measurements).map(([k, v]) => [k, { before: v, after: still ? still.measurements?.[k] ?? null : subject?.attrs?.[k.split('.').pop()] ?? null }]));
  const shown = Object.entries(measurements).map(([k, v]) => `${k} ${v.before} → ${v.after ?? (subject ? '—' : 'removed')}`).join(', ');
  const thresholds = Object.entries(was.thresholds ?? {}).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`).join(', ');
  const data = { finding: id, kind: f.kind, fingerprint: f.fingerprint, measured: true, resolved: !still, measurements, thresholds: was.thresholds ?? {}, ...(still && { still_reported: still.title }) };
  // One report covers several members (dead code is one per module): fewer of them and none new may be a deliberate "retain" of the rest, which a person judges.
  if (now && !moved && Array.isArray(was.members) && Array.isArray(now.members)) {
    const shrank = was.members.filter((m) => !now.members.includes(m));
    if (shrank.length && now.members.every((m) => was.members.includes(m))) {
      return { verdict: 'human', line: `${id} ${f.kind}: ${shrank.length} of ${was.members.length} removed, still reported for ${now.members.join(', ')}; a person confirms they are kept on purpose`, data: { ...data, measured: false, removed: shrank, remaining: now.members } };
    }
  }
  if (still) return { verdict: 'fail', line: `${id} ${f.kind} still fires${now ? '' : ` (moved: ${moved.title})`}: ${shown}${thresholds ? ` (threshold ${thresholds})` : ''}`, data };
  return { verdict: 'pass', line: `${id} ${f.kind} no longer fires: ${shown}`, data };
}

export async function findingResolved({ ctx, slice, config, pair, changes }) {
  const ids = findingSources(slice.body);
  if (!ids.length) return { verdict: 'fail', detail: 'The slice was not planned from a finding.', data: {} };
  const judged = [];
  for (const id of ids) judged.push(await judge(ctx, config, pair, slice, changes, id));
  const detail = judged.map((j) => j.line).join('; ');
  const data = { findings: judged.map((j) => j.data) };
  if (judged.some((j) => j.verdict === 'fail')) return { verdict: 'fail', detail, data };
  if (judged.some((j) => j.verdict === 'human')) return { verdict: 'inconclusive', needsHuman: true, detail, data };
  return { verdict: 'pass', detail, data };
}
