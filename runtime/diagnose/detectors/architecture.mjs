import { architectureViolations } from '../../graph/architecture-rules.mjs';

function location(store, edge, path) {
  if (path && Number.isInteger(edge.attrs.line) && edge.attrs.line > 0) return path + ':' + edge.attrs.line;
  const refs = edge.provenance?.map((p) => p.source_ref) ?? store.all(
    'SELECT source_ref FROM facts WHERE id IN (SELECT value FROM json_each(?)) AND source_ref IS NOT NULL ORDER BY source_ref',
    JSON.stringify(edge.fact_ids ?? []),
  ).map((row) => row.source_ref);
  return refs.find((ref) => /:\d+$/.test(ref)) ?? refs.find(Boolean) ?? path;
}

export default {
  id: 'architecture.rule-violation',
  version: '1.0.0',
  category: 'module',
  kinds: ['architecture.rule-violation'],
  detect({ graph, config, store }) {
    return architectureViolations(graph, config.architecture?.rules).map(({ id, edge, from, to }) => {
      const paths = [from, to].map((node) => graph.node(node)?.path).filter(Boolean);
      const strong = ['observed', 'corroborated'].includes(edge.label);
      const summary = edge.from + ' ' + edge.type + ' ' + edge.to;
      return {
        kind: 'architecture.rule-violation',
        key: JSON.stringify([id, edge.type, edge.from, edge.to]),
        title: 'Architecture rule ' + id + ' disallows ' + summary,
        scope: paths,
        evidence: [{ ref: edge.id, label: edge.label, summary, source_ref: location(store, edge, graph.node(from)?.path) }],
        measurements: { rule: id, edge_type: edge.type, from: edge.from, to: edge.to },
        confidence: strong ? 'high' : 'low',
        uncertainties: strong ? [] : ['The graph labels this dependency ' + edge.label + '. Confirm the endpoints in source before changing the boundary.'],
        why_accidental: 'This dependency crosses a boundary declared by the repository.',
        smallest_simplification: 'Remove the dependency or route it through a permitted interface.',
        quality_impacts: { changeability: 'medium', reliability: 'low', security: 'low' },
        factors: { evidence: strong ? 0.9 : 0.4 },
      };
    });
  },
};
