// Architecture rules operate on projected dependencies, independently of the adapter that emitted them.
import { digest } from '../core/canonical.mjs';
import { resolveScope } from '../core/scope.mjs';
import { moduleOf } from '../decompose/affinity.mjs';

const DEPENDENCIES = ['IMPORTS', 'CALLS', 'EXTENDS', 'IMPLEMENTS', 'INSTANTIATES', 'REFERENCES', 'DEPENDS_ON'];

export function architecturePolicyDigest(config) {
  return digest({ architecture: config.architecture, scope: config.scope, adapters: config.adapters,
    evidence: config.evidence, limits: config.limits, generated_paths: config.generated_paths });
}

function selected(graph, selector) {
  const unit = graph.node(selector);
  if (unit?.type === 'package') return new Set([unit.id, ...graph.children(unit.id, 'module').map((n) => n.id)]);
  if (unit?.type === 'module') return new Set([unit.id]);
  const result = resolveScope(graph, [selector]);
  return result.all ? new Set() : result.ids;
}

function compileRule(rule, select) {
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
  // The first matching layer owns the endpoint when selectors overlap.
  const layer = new Map();
  for (const [index, selector] of rule.layers.entries()) {
    for (const id of select(selector)) if (!layer.has(id)) layer.set(id, index);
  }
  return (src, dst) => layer.get(src) > layer.get(dst);
}

export function architectureViolations(graph, rules = {}) {
  const selections = new Map();
  function select(selector) {
    if (!selections.has(selector)) selections.set(selector, selected(graph, selector));
    return selections.get(selector);
  }
  const checks = Object.entries(rules).map(([id, rule]) => [id, compileRule(rule, select)]);
  if (!checks.length) return [];
  const modules = new Map();
  function endpoint(id) {
    const node = graph.node(id);
    if (node?.type === 'package') return id;
    return moduleOf(graph, id, modules) ?? (node?.path ? graph.node('module:' + node.path)?.id : null);
  }
  const violations = [];
  for (const type of DEPENDENCIES) {
    for (const edge of graph.edges(type)) {
      // Plain path and string mentions do not establish a dependency on the named module.
      if (type === 'REFERENCES' && edge.attrs.via !== 'scip') continue;
      const from = endpoint(edge.from);
      const to = endpoint(edge.to);
      if (!from || !to) continue;
      for (const [id, violates] of checks) {
        if (violates(from, to)) violations.push({ id, edge, from, to });
      }
    }
  }
  return violations;
}
