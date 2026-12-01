const clamp = (n) => Math.max(0, Math.min(1, n));
const inverse = (n) => Number.isFinite(n) ? 1 / (1 + Math.max(0, n)) : null;
const bounded = (n) => Number.isFinite(n) ? clamp(n) : null;

/** Six equally weighted terms. Missing measurements contribute a neutral 0.5. */
export function extractionReadiness(metrics, files, robust) {
  const terms = [
    bounded(metrics['boundary.cohesion']),
    inverse(metrics['cycle.boundary_edges']),
    inverse(metrics['boundary.outbound_dependencies'] / Math.max(1, files)),
    Number.isFinite(metrics['module.co_change_leak']) ? 1 - clamp(metrics['module.co_change_leak']) : null,
    bounded(metrics['boundary.stability'] ?? (typeof robust === 'boolean' ? Number(robust) : null)),
    inverse(metrics['boundary.shared_table_writers']),
  ];
  return +(terms.reduce((sum, term) => sum + (term ?? 0.5), 0) / terms.length).toFixed(3);
}

// Top-level candidates first: a drill-down fragment of a few files always looks "ready" and would bury the boundaries (#390).
const level = (r) => (r.drill_down_of ? 1 : 0);
export const compareReadiness = (a, b) => level(a) - level(b) || b.readiness - a.readiness || a.id.localeCompare(b.id);
