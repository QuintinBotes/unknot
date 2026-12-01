import { edgeId } from './facts.mjs';
import { Graph } from './graph.mjs';
import { LANGUAGE_IDS } from './languages.mjs';

const isStar = ([exported]) => exported === '*';

function suppliesStarExport(attrs, isBarrel, name) {
  if (attrs?.language === LANGUAGE_IDS.PYTHON) {
    return attrs.python_star_exports?.includes(name) ?? (isBarrel && !name.startsWith('_'));
  }
  return name !== 'default' && (isBarrel || attrs?.exports?.some((e) => e.name === name));
}

export const importWeight = (edge) => edge.importWeight ?? Math.max(1, edge.attrs.names?.length ?? 0);

/** Resolve names through barrels, caching each starting barrel and export name. */
function barrelTargets(graph, barrelIds) {
  const barrels = new Map([...barrelIds].map((id) => [id, graph.out(id, 'IMPORTS').flatMap((e) =>
    (e.attrs.barrel_exports ?? []).map(([exported, imported]) => [exported, imported, e.to]))]));

  const cache = new Map();
  return (root, name = '*') => {
    const key = `${root}\0${name}`;
    if (cache.has(key)) return cache.get(key);
    const found = new Set();
    const seen = new Set();
    const queue = [[root, name]];
    while (queue.length) {
      const [id, requested] = queue.pop();
      const state = `${id}\0${requested}`;
      if (seen.has(state)) continue;
      seen.add(state);
      const routes = barrels.get(id);
      if (!routes) {
        found.add(id);
        continue;
      }
      if (requested === '*') {
        for (const [, , to] of routes) queue.push([to, '*']);
        continue;
      }
      const named = routes.filter(([exported]) => exported === requested);
      if (named.length) {
        for (const [, imported, to] of named) queue.push([to, imported]);
      } else {
        for (const [, , to] of routes.filter(isStar)) {
          if (suppliesStarExport(graph.node(to)?.attrs, barrels.has(to), requested)) queue.push([to, requested]);
        }
      }
    }
    cache.set(key, found);
    return found;
  };
}

/** Stream effective imports, reading the forwarding routes before the main edge scan. */
export function* collapsedImports(graph, barrels) {
  const targets = barrelTargets(graph, barrels);
  for (const e of graph.edges('IMPORTS')) {
    if (barrels.has(e.from)) continue;
    if (!barrels.has(e.to)) {
      yield e;
      continue;
    }
    const names = e.attrs.names?.length ? e.attrs.names : ['*'];
    const byTarget = new Map();
    for (const name of names) {
      const traced = targets(e.to, name);
      const routes = traced.size ? traced : targets(e.to, '*');
      const destinations = routes.size ? routes : [e.to];
      const share = 1 / (routes.size || 1);
      for (const to of destinations) {
        if (!byTarget.has(to)) byTarget.set(to, { names: [], weight: 0 });
        const target = byTarget.get(to);
        target.names.push(name);
        target.weight += share;
      }
    }
    for (const [to, { names, weight }] of byTarget) {
      if (to === e.to) yield e;
      else if (to !== e.from) yield { ...e, id: `${e.id}#${to}`, to, importWeight: weight, attrs: { ...e.attrs, names } };
    }
  }
}

/** An indexed coupling view of IMPORTS. The projected graph holds the original evidence. */
export function collapseBarrels(graph) {
  const barrels = new Set(graph.nodes('module').filter((n) => n.attrs?.barrel).map((n) => n.id));
  if (!barrels.size) return graph;

  const attributed = new Graph();
  for (const e of collapsedImports(graph, barrels)) {
    const key = edgeId(e.type, e.from, e.to);
    const existing = attributed.edgeMap.get(key);
    if (existing) {
      const names = [...new Set([...(existing.attrs.names ?? []), ...(e.attrs.names ?? [])])].sort();
      const weight = importWeight(existing) + importWeight(e);
      if (e.id === key) Object.assign(existing, e);
      existing.attrs = { ...existing.attrs, names };
      existing.importWeight = weight;
    } else {
      const edge = { ...e };
      attributed.edgeMap.set(key, edge);
      attributed.indexEdge(edge);
    }
  }
  const view = Object.create(graph);
  const otherEdges = (edges) => edges.filter((e) => e.type !== 'IMPORTS');
  view.edges = (type) => {
    if (type === 'IMPORTS') return attributed.edges(type);
    return type ? graph.edges(type) : [...otherEdges(graph.edges()), ...attributed.edges('IMPORTS')];
  };
  for (const dir of ['in', 'out']) {
    view[dir] = (id, type) => {
      if (type === 'IMPORTS') return attributed[dir](id, type);
      if (type && !(Array.isArray(type) && type.includes('IMPORTS'))) return graph[dir](id, type);
      return [...otherEdges(graph[dir](id, type)), ...attributed[dir](id, 'IMPORTS')];
    };
  }
  return view;
}
