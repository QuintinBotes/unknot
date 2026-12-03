import { architectureKey } from '../../graph/architecture-baseline.mjs';
import { architectureViolations } from '../../graph/architecture-rules.mjs';

function location(sourceRefs, edge, path) {
  if (path && Number.isInteger(edge.attrs.line) && edge.attrs.line > 0) return path + ':' + edge.attrs.line;
  const refs = sourceRefs(edge);
  return refs.find((ref) => /:\d+$/.test(ref)) ?? refs.find(Boolean) ?? path;
}

// Reflexion model: a dependency the declared architecture expects and the graph does not have.
function absence(id, edge) {
  const summary = edge.from + ' has no dependency on ' + edge.to;
  return {
    kind: 'architecture.rule-violation',
    key: architectureKey(id, edge),
    title: 'Architecture rule ' + id + ' expects ' + edge.from + ' to depend on ' + edge.to + '; the code does not',
    scope: [],
    evidence: [{ ref: 'architecture.rules.' + id, label: 'inferred', summary, source_ref: '.unknot/config.yaml' }],
    measurements: { rule: id, edge_type: edge.type, from: edge.from, to: edge.to },
    confidence: 'medium',
    uncertainties: ['The graph has no dependency between the selectors. A dependency the adapters do not extract (reflection, configuration, dynamic import) would not show.'],
    why_accidental: 'The declared architecture and the code disagree: the intended dependency is missing.',
    essential_considerations: ['The dependency may have been removed on purpose, and the expectation is out of date.'],
    invariants: ['Preserve current behaviour.'],
    risks: ['Adding a dependency only to satisfy the rule couples the components without a need.'],
    verification: ['Map again and check that the dependency is present, or remove the expectation.'],
    recovery: { type: 'revert' },
    alternatives: [{ id: 'retain', summary: 'Drop the expected dependency from the rule if the design changed.' }],
    smallest_simplification: 'Update the expected dependency list to match the intended design.',
    quality_impacts: { changeability: 'low', reliability: 'low', security: 'low' },
    factors: { evidence: 0.5 },
  };
}

export default {
  id: 'module.architecture-rule-violation',
  version: '1.0.0',
  category: 'module',
  kinds: ['architecture.rule-violation'],
  detect({ graph, config, sourceRefs }) {
    return architectureViolations(graph, config.architecture?.rules).map(({ id, edge, from, to, absent }) => {
      if (absent) return absence(id, edge);
      const paths = [from, to].map((node) => graph.node(node)?.path).filter(Boolean);
      const strong = ['observed', 'corroborated'].includes(edge.label);
      const summary = edge.from + ' ' + edge.type + ' ' + edge.to;
      return {
        kind: 'architecture.rule-violation',
        key: architectureKey(id, edge),
        title: 'Architecture rule ' + id + ' disallows ' + summary,
        scope: paths,
        evidence: [{ ref: edge.id, label: edge.label, summary, source_ref: location(sourceRefs, edge, graph.node(from)?.path) }],
        measurements: { rule: id, edge_type: edge.type, from: edge.from, to: edge.to },
        confidence: strong ? 'high' : 'low',
        uncertainties: strong ? ['The graph records the dependency. Whether the design needs an exception requires review.'] : ['The graph labels this dependency ' + edge.label + '. Confirm the endpoints in source before changing the boundary.'],
        why_accidental: 'This dependency crosses a boundary declared by the repository.',
        essential_considerations: ['A shared contract or a temporary migration path can require a deliberate exception.'],
        invariants: ['Preserve the behaviour of callers that depend on this interface.'],
        risks: ['Changing the boundary can affect dependency resolution and initialization order.'],
        verification: ['Run the affected tests and map again to check that the offending edge is gone.'],
        recovery: { type: 'revert' },
        alternatives: [{ id: 'retain', summary: 'Keep the dependency and have the architecture owner review its rule.' }],
        smallest_simplification: 'Remove the dependency or route it through a permitted interface.',
        quality_impacts: { changeability: 'medium', reliability: 'low', security: 'low' },
        factors: { evidence: strong ? 0.9 : 0.4 },
      };
    });
  },
};
