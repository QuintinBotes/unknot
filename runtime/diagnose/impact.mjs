// What fixing a finding is worth, by kind (#76): the ranking reads this before any tie-breaker.
// A kind with no row is measured by the distinct files in its scope. docs/concepts.md lists them.

import { commitsTouching, indentComplexity } from '../graph/history.mjs';

const churnMultiplier = (commits) => 1 + Math.min(1, Math.log2(1 + commits) / 6);

export const IMPACT = {
  'module.dependency-cycle': { measure: 'cycle.size + cycle.cut_edges: the files in the cycle and the edges that must go', of: (m) => (m['cycle.size'] ?? 0) + (m['cycle.cut_edges'] ?? 0) },
  'module.package-cycle': { measure: 'cycle.size: the packages in the cycle', of: (m) => m['cycle.size'] ?? 0 },
  // Log-scaled (#558): raw reach alone put framework base classes at the top of large repositories.
  'module.hub-module': {
    measure: 'log2(1 + module.fan_in × module.loc / 100) × co-change multiplier (1 to 2, from module.co_changing_dependents): how far a change can reach, log-scaled, weighted by how many dependents change with it',
    of: (m) => Math.log2(1 + ((m['module.fan_in'] ?? 0) * (m['module.loc'] ?? 0)) / 100) * churnMultiplier(m['module.co_changing_dependents'] ?? 0),
  },
};

/**
 * Window commits that changed a line of a function or method node, or null when unmeasured (#527).
 * A file with uncommitted changes when mapped (`uncommitted`) is unmeasured: its function lines
 * are the working tree's, its window ranges HEAD's.
 */
export function functionChurn(graph, node, uncommitted) {
  if (!node?.path || (node.type !== 'function' && node.type !== 'method') || uncommitted?.has(node.path)) return null;
  const start = node.attrs?.start_line;
  const end = node.attrs?.end_line ?? (Number.isInteger(node.attrs?.lines) ? start + node.attrs.lines - 1 : undefined);
  const lines = graph.node(`module:${node.path}`)?.attrs?.window_lines;
  if (!Number.isInteger(start) || !Number.isInteger(end) || !lines) return null;
  return commitsTouching(lines, start, end);
}

/**
 * The busiest file in a multi-file finding supplies its churn. A measured quiet file has zero commits.
 * A finding about one function or method also gets that function's own churn (`ref`, #527), a second multiplier.
 */
export function changeFrequency(scope, graph, history, ref = null, uncommitted = undefined) {
  if (!history?.window_measured) return { 'module.churn': null, 'module.last_change': null, 'module.churn_basis': history?.window_gap ?? history?.unmeasured ?? 'history unmeasured; rerun map' };
  let commits = 0;
  let latest = null;
  for (const path of scope) {
    const attrs = graph.node(`module:${path}`)?.attrs;
    if (attrs?.window_commits > commits || (attrs?.window_commits === commits && (!latest || attrs.window_last_change > latest))) {
      commits = attrs.window_commits;
      latest = attrs.window_last_change;
    }
  }
  const fn = functionChurn(graph, ref && graph.node(ref), uncommitted);
  return { 'module.churn': commits, 'module.last_change': latest, 'module.churn_multiplier': churnMultiplier(commits),
    ...(fn !== null && { 'function.churn': fn, 'function.churn_multiplier': churnMultiplier(fn) }) };
}

/** Find the elbow of the descending, scoped file/commit curve. The elbow's entire
 * tie group is below the cutoff. Two distinct levels need no interpolation.
 */
export function churnHotspots(modules, scoped, history) {
  if (!history?.window_measured) return { measured: false, cutoff: null, files: [] };
  const files = [];
  for (const m of modules) {
    if (!m.path || m.attrs.is_test || !scoped(m)) continue;
    files.push({ path: m.path, commits: m.attrs.window_commits ?? 0 });
  }
  files.sort((a, b) => b.commits - a.commits || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const max = files[0]?.commits;
  const min = files.at(-1)?.commits;
  let cutoff = null;
  if (max > min) {
    const span = files.length - 1;
    let best = 0;
    for (let i = 1; i < span; i++) {
      // Vertical distance below the chord, scaled to integer units.
      const distance = (max - files[i].commits) * span - (max - min) * i;
      if (distance > best) { best = distance; cutoff = files[i].commits; }
    }
    if (cutoff === null && files.every((f) => f.commits === min || f.commits === max)) cutoff = min;
  }
  return { measured: true, cutoff, files: cutoff === null ? [] : files.filter((f) => f.commits > cutoff) };
}

/**
 * Each hotspot file's indentation complexity now (in indents: four spaces or a tab, summed over its
 * lines), its change over the window's commits, and the functions those commits changed most (#527).
 * Hotspots then run by commits × complexity, CodeScene-style. `read` returns a file's text or null.
 */
export function describeHotspots(hot, graph, read, uncommitted = undefined) {
  const paths = new Set(hot.files.map((f) => f.path));
  const functions = new Map();
  for (const type of ['function', 'method']) {
    for (const n of graph.nodes(type)) {
      if (!paths.has(n.path)) continue;
      const commits = functionChurn(graph, n, uncommitted);
      if (commits) (functions.get(n.path) ?? functions.set(n.path, []).get(n.path)).push({ name: n.name ?? n.id, line: n.attrs.start_line, commits });
    }
  }
  const files = hot.files.map((f) => {
    const text = read(f.path);
    const delta = graph.node(`module:${f.path}`)?.attrs?.window_indent_delta;
    const top = (functions.get(f.path) ?? []).sort((a, b) => b.commits - a.commits || a.line - b.line).slice(0, 3);
    return { ...f, complexity: text === null ? null : Math.round(indentComplexity(text) / 4),
      complexity_trend: Number.isFinite(delta) ? Math.round(delta / 4) : null, top_functions: top };
  });
  const weight = (f) => f.commits * Math.max(1, f.complexity ?? 1);
  files.sort((a, b) => weight(b) - weight(a) || b.commits - a.commits || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ...hot, files };
}

export const impactOf = (f) => Math.max(0, IMPACT[f.kind]?.of(f.measurements ?? {}) ?? new Set(f.scope ?? []).size)
  * (f.measurements?.['module.churn_multiplier'] ?? 1) * (f.measurements?.['function.churn_multiplier'] ?? 1);

// Supply-chain security kinds read the same manifests, charts and Dockerfiles as the infrastructure detectors (#595).
const CONFIGURATION_KINDS = new Set(['security.unpinned-build-inputs', 'security.privilege-sprawl']);
/** A finding about infrastructure configuration: skipped on test input, ranked lower under examples/ and samples/. */
export const aboutConfiguration = (f) => f.category === 'infrastructure' || CONFIGURATION_KINDS.has(f.kind);
const ILLUSTRATION = /(^|\/)(examples?|samples?)\//;
// Configuration that only illustrates (every path under examples/ or samples/) ranks at half that of deployed configuration.
const illustrative = (f) => aboutConfiguration(f) && f.scope?.length > 0 && f.scope.every((p) => ILLUSTRATION.test(p));

/** The priority scaled by the square root of impact, so a large subject outranks a cheap small one. */
export const impactRank = (f) => f.priority.score * Math.sqrt(1 + impactOf(f)) * (illustrative(f) ? 0.5 : 1);

/** Highest `rank` first; ties go to the larger impact, then to the id, so the order is the same on every run. */
export const byRank = (rank) => (a, b) => rank(b) - rank(a) || impactOf(b) - impactOf(a) || a.id.localeCompare(b.id);

export const DEFAULT_MAX_PER_KIND = 10;

/** At most `cap` findings of each kind first, in rank order; the rest follow in rank order, so nothing is hidden. */
export function capPerKind(ranked, cap) {
  if (!(cap > 0)) return ranked;
  const seen = new Map();
  const head = [];
  const rest = [];
  for (const f of ranked) {
    const n = seen.get(f.kind) ?? 0;
    seen.set(f.kind, n + 1);
    (n < cap ? head : rest).push(f);
  }
  return [...head, ...rest];
}
