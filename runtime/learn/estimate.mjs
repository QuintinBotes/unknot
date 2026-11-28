// Default planning ranges only. A diff budget is an upper limit, not an observed diff.
import { riskRank } from '../policy/defaults.mjs';

const formula = '(base_hours + planned_files × hours_per_file + diff_line_budget / lines_per_hour) × (1 + risk_steps × risk_step) × [low_factor, high_factor]';
const round = (value) => Math.round(value * 100) / 100;

export function estimateCampaign(id, slices, factors) {
  const estimates = slices.map((s) => {
    const files = new Set(s.changes.map((c) => c.path)).size;
    const lines = s.budgets.max_diff_lines;
    const hours = (factors.base_hours + files * factors.hours_per_file + lines / factors.lines_per_hour)
      * (1 + riskRank(s.risk) * factors.risk_step);
    return { id: s.id, planned_files: files, diff_line_budget: lines, risk: s.risk,
      low: round(hours * factors.low_factor), high: round(hours * factors.high_factor) };
  });
  const sum = (key) => round(estimates.reduce((n, s) => n + s[key], 0));
  return { campaign: id, basis: 'default heuristic', unit: 'reviewer-hours', factors, formula, slices: estimates, total: { low: sum('low'), high: sum('high') } };
}
