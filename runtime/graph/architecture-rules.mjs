// Architecture rules operate on projected dependencies, independently of the adapter that emitted them.
import { digest } from '../core/canonical.mjs';
import { resolveScope } from '../core/scope.mjs';
import { moduleOf } from '../decompose/affinity.mjs';

const DEPENDENCIES = ['IMPORTS', 'CALLS', 'EXTENDS', 'IMPLEMENTS', 'INSTANTIATES', 'REFERENCES', 'DEPENDS_ON'];

export function architecturePolicyDigest(config) {
  return digest({ architecture: config.architecture, scope: config.scope, adapters: config.adapters,
    evidence: config.evidence, limits: config.limits, generated_paths: config.generated_paths });
}

/** The modules (or package and its modules) a rule selector names. */
export function selected(graph, selector) {
  const unit = graph.node(selector);
  if (unit?.type === 'package') return new Set([unit.id, ...graph.children(unit.id, 'module').map((n) => n.id)]);
  if (unit?.type === 'module') return new Set([unit.id]);
  const result = resolveScope(graph, [selector]);
  return result.all ? new Set() : result.ids;
}

/** Endpoint -> index of the first entry selecting it; an entry may be a list of selectors. */
function assign(entries, select) {
  const index = new Map();
  for (const [i, entry] of entries.entries()) {
    for (const selector of [entry].flat()) for (const id of select(selector)) if (!index.has(id)) index.set(id, i);
  }
  return index;
}

function compileRule(rule, select, deps) {
  if (rule.forbid) {
    const from = select(rule.forbid.from);
    const to = select(rule.forbid.to);
    return (src, dst) => from.has(src) && to.has(dst);
  }
  if (rule['allow-only']) {
    const from = select(rule['allow-only'].from);
    const to = select(rule['allow-only'].to);
    return (src, dst) => from.has(src) && !from.has(dst) && !to.has(dst);
  }
  if (rule.component) {
    const inside = select(rule.component);
    const exposed = rule.accessible.map(select);
    return (src, dst) => !inside.has(src) && inside.has(dst) && !exposed.some((part) => part.has(dst));
  }
  if (rule['cycles-free']) {
    // A dependency between two slices violates the rule when the target slice reaches the source.
    const slice = assign(rule['cycles-free'], select);
    const out = new Map();
    for (const { from, to } of deps) {
      const a = slice.get(from);
      const b = slice.get(to);
      if (a !== undefined && b !== undefined && a !== b) out.set(a, (out.get(a) ?? new Set()).add(b));
    }
    const reach = new Map();
    const reaches = (a, b) => {
      if (!reach.has(a)) {
        const seen = new Set();
        const stack = [a];
        while (stack.length) for (const n of out.get(stack.pop()) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
        reach.set(a, seen);
      }
      return reach.get(a).has(b);
    };
    return (src, dst) => {
      const a = slice.get(src);
      const b = slice.get(dst);
      return a !== undefined && b !== undefined && a !== b && reaches(b, a);
    };
  }
  // The first matching layer owns the endpoint when selectors overlap.
  const layer = assign(rule.layers, select);
  return (src, dst) => layer.get(src) > layer.get(dst);
}

/** The dependencies rules check, as `{edge, from, to}` between modules or packages. */
export function ruleDependencies(graph) {
  const modules = new Map();
  function endpoint(id) {
    const node = graph.node(id);
    if (node?.type === 'package') return id;
    return moduleOf(graph, id, modules) ?? (node?.path ? graph.node('module:' + node.path)?.id : null);
  }
  const deps = [];
  for (const type of DEPENDENCIES) {
    for (const edge of graph.edges(type)) {
      // Plain path and string mentions do not establish a dependency on the named module.
      if (type === 'REFERENCES' && edge.attrs.via !== 'scip') continue;
      const from = endpoint(edge.from);
      const to = endpoint(edge.to);
      if (from && to) deps.push({ edge, from, to });
    }
  }
  return deps;
}

/**
 * Divergences: each dependency a rule disallows, as `{id, edge, from, to}`. Absences (the
 * reflexion model): each `expected` dependency with no code behind it, as `{id, edge, absent: true}`,
 * where `edge` is `{type: 'ABSENT', from, to}` naming the rule's two selectors.
 */
export function architectureViolations(graph, rules = {}) {
  if (!Object.keys(rules).length) return [];
  const selections = new Map();
  function select(selector) {
    if (!selections.has(selector)) selections.set(selector, selected(graph, selector));
    return selections.get(selector);
  }
  const deps = ruleDependencies(graph);
  const entries = Object.entries(rules);
  const checks = entries.filter(([, rule]) => !rule.expected).map(([id, rule]) => [id, compileRule(rule, select, deps)]);
  const violations = [];
  for (const d of deps) for (const [id, violates] of checks) if (violates(d.from, d.to)) violations.push({ id, ...d });
  for (const [id, rule] of entries) {
    for (const want of rule.expected ?? []) {
      const from = select(want.from);
      const to = select(want.to);
      if (!deps.some((d) => d.from !== d.to && from.has(d.from) && to.has(d.to))) {
        violations.push({ id, absent: true, edge: { type: 'ABSENT', from: want.from, to: want.to } });
      }
    }
  }
  return violations;
}
