import { emptyScopeWarning, scopePredicate } from '../core/scope.mjs';
import { rankHubs } from './algorithms.mjs';
import { storeGraph } from './derived.mjs';

const CACHE_VERSION = 1;
const MAX_HUBS = 200;

/** Rank module degrees without loading the graph's unrelated nodes, edges or provenance. */
export function storedHubs(store, { edgeTypes, scope, limit, within, noTests }) {
  return store.tx(() => {
    const generation = store.meta('generation');
    const key = !scope.length && edgeTypes.length === 1 && edgeTypes[0] === 'IMPORTS'
      ? `graph:hubs:${noTests ? 'source' : 'all'}` : null;
    const cached = key && JSON.parse(store.meta(key) ?? 'null');
    const limited = (hubs) => ({ ...hubs, fan_in: hubs.fan_in.slice(0, limit), fan_out: hubs.fan_out.slice(0, limit) });
    if (cached?.version === CACHE_VERSION && cached.generation === generation) return { hubs: limited(cached.hubs) };

    const graph = storeGraph(store);
    const modules = store.all("SELECT id, path, attrs FROM nodes WHERE type = 'module' ORDER BY id")
      .map((row) => ({ ...row, type: 'module', attrs: JSON.parse(row.attrs) }));
    graph.nodes = (type) => type === 'module' ? modules : store.all(`SELECT id, name, json_extract(attrs, '$.files') AS files
      FROM nodes WHERE type = ? AND json_extract(attrs, '$.partial') = 1 AND json_array_length(attrs, '$.files') > 1`, type)
      .map((r) => ({ ...r, attrs: { partial: true, files: JSON.parse(r.files) } }));
    graph.edges = function* (type) {
      for (const row of store.iterate(`SELECT src, dst, json_extract(attrs, '$.package_level') AS package_level
        FROM edges WHERE type = ?`, type)) {
        yield { from: row.src, to: row.dst, attrs: row };
      }
    };
    const pred = scopePredicate(graph, scope, { edgeTypes });
    const hubs = rankHubs(graph, { edgeTypes, noTests, limit: key ? MAX_HUBS : limit, within, nodeFilter: pred.scope.all ? undefined : pred });
    if (key && generation !== null) store.meta(key, JSON.stringify({ version: CACHE_VERSION, generation, hubs }));
    return { hubs: limited(hubs), warning: emptyScopeWarning(pred.scope) };
  }, { deferred: scope.length > 0 || edgeTypes.length !== 1 || edgeTypes[0] !== 'IMPORTS' });
}
