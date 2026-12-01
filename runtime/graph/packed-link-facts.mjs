// A kept edge as a row: what prov() and edgeFact always set (the extractor, empty scope and
// contradictions, the file's own module as source, the file's own path in `path:line`) is left out.
const lineOf = (ref, path) => (ref?.startsWith(`${path}:`) && /^\d+$/.test(ref.slice(path.length + 1)) ? Number(ref.slice(path.length + 1)) : ref);
export const packFact = (f, path, extractor) => (f.kind === 'edge' && f.provenance.extractor === extractor && !f.provenance.scope.length && !f.provenance.contradicts.length
  ? [f.type, f.from === `module:${path}` ? 0 : f.from, f.to, f.attrs, f.provenance.source_type, lineOf(f.provenance.source_ref, path), f.provenance.confidence]
  : f);
export const unpackFact = (e, path, extractor) => (Array.isArray(e)
  ? { kind: 'edge', type: e[0], from: e[1] === 0 ? `module:${path}` : e[1], to: e[2], attrs: e[3], provenance: { source_type: e[4], source_ref: typeof e[5] === 'number' ? `${path}:${e[5]}` : e[5], extractor, confidence: e[6], scope: [], contradicts: [] } }
  : e);
