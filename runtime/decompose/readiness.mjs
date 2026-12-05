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

const retain = (r) => Number(r.treatment === 'T0');
const level = (r) => (r.drill_down_of ? 1 : 0);
const size = (r) => r.candidate?.modules?.length ?? 0;
const coupling = (r) => r.candidate?.metrics?.['boundary.coupling'] ?? 1;

// Default of decomposition.min_candidate_files: a smaller candidate ranks after the rest (#597).
const MIN_CANDIDATE_FILES = 5;

/** Actionable before retain, then candidates of at least `minFiles` files, top-level before drill-down, then readiness. */
export const rankBy = (minFiles = MIN_CANDIDATE_FILES) => (a, b) => retain(a) - retain(b)
  || Number(size(a) < minFiles) - Number(size(b) < minFiles)
  || level(a) - level(b)
  || b.readiness - a.readiness
  || size(b) - size(a)
  || coupling(a) - coupling(b)
  || a.id.localeCompare(b.id);

export const compareReadiness = rankBy();
