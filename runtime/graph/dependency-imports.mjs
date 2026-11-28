// Dependency manifests describe partial module graphs. Only this reader chooses graph fact types.
import { fields, label, list, requireField } from '../core/observation-format.mjs';
import { UnknotError } from '../core/errors.mjs';
import { edgeFact, nodeFact, prov } from './facts.mjs';

export const DEPENDENCY_KEY = 'dependency_imports';

export function dependencyManifest(value, file, digest) {
  fields(value, ['version', 'producer', 'revision', 'modules', 'edges'], 'dependency manifest');
  requireField(value.version === 1 && label(value.producer), 'expected dependency manifest version 1 and a producer label');
  requireField(typeof value.revision === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.revision), 'revision must be a full lowercase Git commit id');
  const modules = list(value.modules, 'modules');
  const edges = list(value.edges, 'edges');
  requireField(modules.length <= 10000 && edges.length <= 50000, 'maximum 10000 modules and 50000 edges per producer');
  const paths = new Set();
  for (const path of modules) {
    requireField(typeof path === 'string' && path.length <= 1024 && !/[\\:|\x00-\x1f\x7f]/u.test(path) &&
      path.split('/').every((p) => p && p !== '.' && p !== '..' && p !== '.git' && p !== '.unknot'), 'expected a normalized repository-relative module path');
    requireField(!paths.has(path), 'duplicate module path');
    paths.add(path);
  }
  const seen = new Set();
  for (const edge of edges) {
    fields(edge, ['from', 'to', 'line', 'evidence'], 'dependency edge');
    requireField(paths.has(edge.from) && paths.has(edge.to), 'both dependency endpoints must be declared modules');
    requireField(Number.isSafeInteger(edge.line) && edge.line >= 1, 'line must be a positive source line in the importing module');
    requireField(['import', 'reference', 'build'].includes(edge.evidence), 'edge evidence must be import, reference or build');
    const key = [edge.from, edge.to, edge.line, edge.evidence].join('|');
    requireField(!seen.has(key), 'duplicate dependency observation');
    seen.add(key);
  }
  return { producer: value.producer, revision: value.revision, modules, edges, file, digest };
}

/** Capture one consistent producer set. A concurrent replacement must be re-read before projecting. */
export function dependencySnapshot(store, replacement) {
  const raw = store.meta(DEPENDENCY_KEY);
  const previous = raw ? JSON.parse(raw) : [];
  const entries = replacement ? [...previous.filter((e) => e.producer !== replacement.producer), replacement].sort((a, b) => a.producer.localeCompare(b.producer, 'en')) : previous;
  return {
    entries,
    commit() {
      if (store.meta(DEPENDENCY_KEY) !== raw) throw new UnknotError('UK_STATE_CONFLICT', 'dependency evidence changed during the map, retry');
      if (replacement) store.meta(DEPENDENCY_KEY, JSON.stringify(entries));
    },
  };
}

export const eligibleDependencyFile = (f) => f && !f.context && !f.too_large && ['source', 'test', 'other', 'config', 'doc'].includes(f.kind);

export function projectDependencies(entries, { files, native, commit, dirty }) {
  const facts = [];
  const reports = [];
  for (const entry of entries) {
    const included = new Set(entry.modules.filter((path) => eligibleDependencyFile(files.get(path))));
    const stale = entry.revision !== commit || [...included].some((path) => !files.get(path).blob || dirty.has(path));
    const provenance = (source_ref) => prov({ source_type: 'catalog', source_ref, extractor: 'dependencies/' + entry.producer, confidence: 'medium' });
    for (const path of included) {
      const attrs = { external_dependencies_partial: true };
      if (!native.has('module:' + path)) Object.assign(attrs, { parse_quality: 'external', is_test: files.get(path).is_test });
      facts.push(nodeFact('module', path, { path, attrs }, provenance(entry.file)));
    }
    let observations = 0;
    if (!stale) for (const edge of entry.edges) {
      if (!included.has(edge.from) || !included.has(edge.to)) continue;
      const attrs = { producer: entry.producer, revision: entry.revision, manifest: entry.file, input_digest: entry.digest, evidence: edge.evidence };
      facts.push(edgeFact('IMPORTS', 'module:' + edge.from, 'module:' + edge.to, { external_dependency: attrs }, provenance(edge.from + ':' + edge.line)));
      observations++;
    }
    reports.push({ producer: entry.producer, revision: entry.revision, digest: entry.digest, file: entry.file,
      status: stale ? 'stale' : 'partial', mapped_modules: included.size, declared_modules: entry.modules.length, observations, declared_observations: entry.edges.length });
  }
  return { facts, reports };
}
