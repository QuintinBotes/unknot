import { emptyScopeWarning, scopePredicate } from '../core/scope.mjs';
import { rankHubs } from './algorithms.mjs';
import { storeGraph } from './derived.mjs';
import { sharedKernelModules } from './shared-kernel.mjs';

const CACHE_VERSION = 3;
const MAX_HUBS = 200;

/** Rank module degrees without loading the graph's unrelated nodes, edges or provenance. */
export function storedHubs(store, { edgeTypes, scope, limit, within, noTests, sharedKernel = [] }) {
  const cacheable = !scope.length && !sharedKernel.length && edgeTypes.length === 1 && edgeTypes[0] === 'IMPORTS';
  return store.tx(() => {
    const generation = store.meta('generation');
    const key = cacheable ? `graph:hubs:${noTests ? 'source' : 'all'}` : null;
    const cached = key && JSON.parse(store.meta(key) ?? 'null');
    const limited = (hubs) => ({ ...hubs, fan_in: hubs.fan_in.slice(0, limit), fan_out: hubs.fan_out.slice(0, limit) });
    if (cached?.version === CACHE_VERSION && cached.generation === generation) return { hubs: limited(cached.hubs) };

    const graph = storeGraph(store);
    const modules = store.all("SELECT id, path, attrs FROM nodes WHERE type = 'module' ORDER BY id")
      .map((row) => ({ ...row, type: 'module', attrs: JSON.parse(row.attrs) }));
    const byId = new Map(modules.map((n) => [n.id, n]));
    const node = graph.node;
    graph.node = (id) => byId.get(id) ?? node(id);
    const hasBarrels = modules.some((n) => n.attrs.barrel);
    graph.nodes = (type) => type === 'module' ? modules : store.all(`SELECT id, name, json_extract(attrs, '$.files') AS files
      FROM nodes WHERE type = ? AND json_extract(attrs, '$.partial') = 1 AND json_array_length(attrs, '$.files') > 1`, type)
      .map((r) => ({ ...r, attrs: { partial: true, files: JSON.parse(r.files) } }));
    graph.edges = function* (type) {
      const names = type === 'IMPORTS' && hasBarrels ? ", id, json_extract(attrs, '$.names') AS names" : '';
      for (const row of store.iterate(`SELECT src, dst, json_extract(attrs, '$.package_level') AS package_level${names}
        FROM edges WHERE type = ?`, type)) {
        yield { id: row.id, type, from: row.src, to: row.dst, attrs: {
          package_level: row.package_level,
          ...(row.names && byId.get(row.dst)?.attrs.barrel && { names: JSON.parse(row.names) }),
        } };
      }
    };
    const pred = scopePredicate(graph, scope, { edgeTypes });
    const { ids: excluded, notices } = sharedKernelModules(graph, sharedKernel);
    const hubs = rankHubs(graph, { edgeTypes, noTests, limit: key ? MAX_HUBS : limit, within, excluded, nodeFilter: pred.scope.all ? undefined : pred });
    // A read-only store (the MCP server's) is not written: the ranking is recomputed next time.
    if (key && generation !== null && !store.readOnly) store.meta(key, JSON.stringify({ version: CACHE_VERSION, generation, hubs }));
    return {
      hubs: { ...limited(hubs), ...(notices.length && { shared_kernel_notices: notices }) },
      warning: emptyScopeWarning(pred.scope),
      ...(!pred.scope.all && { scope: { matched: pred.scope.matched, total: pred.scope.total } }),
    };
  }, { deferred: !cacheable || store.readOnly });
}
