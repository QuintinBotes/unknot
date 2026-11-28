import { architectureKey } from '../../graph/architecture-baseline.mjs';
import { architectureViolations } from '../../graph/architecture-rules.mjs';

function location(sourceRefs, edge, path) {
  if (path && Number.isInteger(edge.attrs.line) && edge.attrs.line > 0) return path + ':' + edge.attrs.line;
  const refs = sourceRefs(edge);
  return refs.find((ref) => /:\d+$/.test(ref)) ?? refs.find(Boolean) ?? path;
}

export default {
  id: 'module.architecture-rule-violation',
  version: '1.0.0',
  category: 'module',
  kinds: ['architecture.rule-violation'],
  detect({ graph, config, sourceRefs }) {
    return architectureViolations(graph, config.architecture?.rules).map(({ id, edge, from, to }) => {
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
