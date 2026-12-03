import { resolveScope } from '../core/scope.mjs';

/** Resolve selectors independently so a valid one cannot hide a typo in another. */
export function sharedKernelModules(graph, selectors = []) {
  const ids = new Set();
  const notices = [];
  for (const raw of selectors) {
    const entry = raw.trim();
    let matches;
    if (entry.startsWith('module:')) {
      matches = graph.node(entry)?.type === 'module' ? [entry] : [];
    } else if (entry.startsWith('package:')) {
      matches = graph.node(entry)?.type === 'package'
        ? graph.out(entry, 'CONTAINS').map((e) => e.to).filter((id) => graph.node(id)?.type === 'module')
        : [];
    } else if (entry && !entry.startsWith('seed:')) {
      const resolved = resolveScope(graph, [entry]);
      matches = resolved.all ? [] : resolved.ids;
    } else {
      matches = [];
    }
    let matched = false;
    for (const id of matches) { ids.add(id); matched = true; }
    if (!matched) notices.push(`Shared kernel selector ${JSON.stringify(raw)} matched no modules. Use paths, globs, ns: prefixes, module: IDs or package: IDs.`);
  }
  return { ids, notices };
}

/** Suggest current modules from open hub findings: stable bases and interfaces first (#558; they rank lowest as findings), then by priority. */
export function sharedKernelSuggestions(store, eligible) {
  const suggestions = new Set();
  for (const { body } of store.iterate(`SELECT body FROM findings WHERE kind = ? AND status = 'open'
    ORDER BY coalesce(json_extract(body, '$.measurements."module.stable_abstraction"'), 0) DESC, priority DESC, id`, 'module.hub-module')) {
    for (const path of JSON.parse(body).scope ?? []) {
      const id = `module:${path}`;
      if (eligible.has(id)) suggestions.add(id);
      if (suggestions.size === 5) return [...suggestions];
    }
  }
  return [...suggestions];
}
