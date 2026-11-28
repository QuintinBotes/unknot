// Effort ranges from planned budgets, optionally scaled by elapsed time observed in the local ledger.
import { riskRank } from '../policy/defaults.mjs';

const formula = '(base_hours + planned_files × hours_per_file + diff_line_budget / lines_per_hour) × (1 + risk_steps × risk_step)';
const round = (value) => Math.round(value * 100) / 100;
const baseHours = (files, lines, risk, f) => (f.base_hours + files * f.hours_per_file + lines / f.lines_per_hour) * (1 + riskRank(risk) * f.risk_step);

/** One completed apply/verify/accept sequence per slice. Re-plans discard the old patch; a rollback withdraws the sample. */
export function settledRatios(store, exclude, factors) {
  const samples = new Map();
  for (const event of store.iterate(`SELECT slice_id, type, at,
      json_extract(payload,'$.risk') AS risk, json_extract(payload,'$.to') AS target,
      json_extract(payload,'$.stat.lines') AS lines, json_extract(payload,'$.stat.files') AS files
    FROM events WHERE slice_id IS NOT NULL AND type IN ('slice.created','slice.reclassified','state.transition','apply.started','apply.finished')
    ORDER BY seq`)) {
    if (exclude.has(event.slice_id)) continue;
    if (event.type === 'slice.created') {
      samples.set(event.slice_id, { risk: event.risk });
      continue;
    }
    const s = samples.get(event.slice_id);
    if (!s) continue;
    const time = Date.parse(event.at);
    if (event.type === 'slice.reclassified') s.risk = event.target;
    if (event.type === 'apply.started') Object.assign(s, { start: time, staged: null, ready: null, accepted: null });
    if (event.type === 'apply.finished') Object.assign(s, { staged: time, files: event.files, lines: event.lines, ready: null, accepted: null });
    if (event.type !== 'state.transition') continue;
    if (event.target === 'REVIEW_READY') s.ready = time;
    else if (event.target === 'ACCEPTED') s.accepted = time;
    else if (['NEEDS_REPLAN', 'ROLLED_BACK', 'ABANDONED'].includes(event.target)) samples.set(event.slice_id, { risk: s.risk });
    else Object.assign(s, { ready: null, accepted: null });
  }
  const ratios = [];
  for (const s of samples.values()) {
    if (![s.start, s.staged, s.ready, s.accepted].every(Number.isFinite) ||
        !(s.start <= s.staged && s.staged <= s.ready && s.ready <= s.accepted && s.start < s.accepted)) continue;
    if (riskRank(s.risk) < 0 || !Number.isSafeInteger(s.files) || s.files < 1 || !Number.isSafeInteger(s.lines) || s.lines < 0) continue;
    ratios.push((s.accepted - s.start) / 3.6e6 / baseHours(s.files, s.lines, s.risk, factors));
  }
  return ratios.sort((a, b) => a - b);
}

export function estimateCampaign(id, slices, factors, ratios = []) {
  const count = ratios.length;
  const calibrated = count >= 5;
  const scale = calibrated ? (ratios[Math.floor((count - 1) / 2)] + ratios[Math.floor(count / 2)]) / 2 : 1;
  const basis = calibrated ? `calibrated from ${count} settled slices` : 'default heuristic';
  const estimates = slices.map((s) => {
    const files = new Set(s.changes.map((c) => c.path)).size;
    const lines = s.budgets.max_diff_lines;
    const hours = baseHours(files, lines, s.risk, factors) * scale;
    return { id: s.id, planned_files: files, diff_line_budget: lines, risk: s.risk, basis,
      low: round(hours * factors.low_factor), high: round(hours * factors.high_factor) };
  });
  const sum = (key) => round(estimates.reduce((n, s) => n + s[key], 0));
  return { campaign: id, basis, unit: 'reviewer-hours', factors, settled_slices: count, scale,
    formula: formula + (calibrated ? ' × median(elapsed_hours / actual_diff_base_hours)' : '') + ' × [low_factor, high_factor]',
    ...(calibrated && { caveat: 'Apply-to-accept elapsed time includes waiting and approximates reviewer effort.' }),
    slices: estimates, total: { low: sum('low'), high: sum('high') } };
}

/** Review exposure if each eligible change prompted a review of the affected module's lines. */
export function yearlyInterest(finding, graph, history, factors) {
  const formula = 'sum(module_lines × eligible_commits) × 365 / window_days / lines_per_hour × [low_factor, high_factor]';
  const base = { basis: 'yearly review heuristic', formula, unit: 'reviewer-hours/year' };
  const days = history?.window_days ?? Number(/^(\d+) days$/.exec(history?.window)?.[1]);
  if (!history?.window_measured || !(days > 0)) return { ...base, low: null, high: null, reason: 'history window unmeasured' };
  const paths = new Set(finding.scope ?? []);
  let exposure = 0;
  for (const path of paths) {
    const attrs = graph.node('module:' + path)?.attrs;
    if (!Number.isFinite(attrs?.loc) || attrs.loc < 0) return { ...base, low: null, high: null, reason: 'scope has no measured module size' };
    exposure += attrs.loc * (attrs.window_commits ?? 0);
  }
  if (!paths.size) return { ...base, low: null, high: null, reason: 'scope has no measured module size' };
  const hours = exposure * 365 / days / factors.lines_per_hour;
  return { ...base, window_days: days, lines_times_commits: exposure, lines_per_hour: factors.lines_per_hour, low_factor: factors.low_factor, high_factor: factors.high_factor,
    low: round(hours * factors.low_factor), high: round(hours * factors.high_factor) };
}
