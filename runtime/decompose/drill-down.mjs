import { partialModuleGroups } from '../graph/algorithms.mjs';
import { MAX_TABLE_AFFINITY_USERS, moduleOf } from './affinity.mjs';

const tableEdges = ['QUERIES', 'MUTATES', 'OWNS_DATA', 'READS', 'WRITES'];
const codeEdges = ['CALLS', 'REFERENCES', 'IMPORTS', 'CO_CHANGES', ...tableEdges];
const pair = (a, b) => [a, b].sort().join('\0');
const HUB_SAMPLE = 500;
const HUB_FACTOR = 1.25;
const add = (component, key, w) => component.set(key, (component.get(key) ?? 0) + w);

function isType(node) {
  return node.type === 'interface' || node.type === 'class' && !['enum', 'struct', 'delegate'].includes(node.attrs.type_kind);
}

/** Project code and ORM dependencies onto the types declared inside one build unit. */
export function typeAffinity(graph, modules, weights) {
  const partials = partialModuleGroups(graph, new Set(modules));
  const unitOf = new Map();
  const files = new Map();
  const contents = new Map();
  const types = new Map();
  for (const id of modules) {
    const nodes = [graph.node(id)];
    for (let i = 0; i < nodes.length; i++) nodes.push(...graph.children(nodes[i].id));
    contents.set(id, nodes);
    const type = nodes.find(isType);
    if (type) types.set(id, type.id);
  }
  // Keep co-located declarations and partial types together so every file has one boundary.
  for (const id of modules) {
    const group = partials.get(id);
    const type = group ? group.files.map((file) => types.get(file)).find(Boolean) : types.get(id);
    if (!type) continue;
    unitOf.set(id, type);
    if (!files.has(type)) files.set(type, []);
    files.get(type).push(id);
  }

  const structural = new Set();
  const structuralDirected = [];
  const evolution = new Map();
  const mapped = new Map();
  const users = new Map();
  const cache = new Map();
  const representative = (id) => unitOf.get(id) ?? id;
  for (const [id, nodes] of contents) for (const node of nodes) {
    for (const e of graph.out(node.id, codeEdges)) {
      if (tableEdges.includes(e.type)) {
        if (graph.node(e.to)?.type !== 'table') continue;
        if (!users.has(e.to)) users.set(e.to, new Set());
        users.get(e.to).add(representative(id));
        if (e.type === 'OWNS_DATA' && e.attrs.orm) {
          if (!mapped.has(e.to)) mapped.set(e.to, new Set());
          mapped.get(e.to).add(representative(id));
        }
        continue;
      }
      const other = moduleOf(graph, e.to, cache);
      if (!contents.has(other) || representative(id) === representative(other)) continue;
      const key = pair(id, other);
      if (e.type === 'CO_CHANGES') evolution.set(key, Math.max(evolution.get(key) ?? 0, e.attrs.degree ?? 0));
      else if (!e.attrs.package_level) {
        structural.add(key);
        structuralDirected.push([representative(id), representative(other)]);
      }
    }
  }

  const components = { structural: new Map(), evolutionary: new Map(), data: new Map() };
  const lift = (key) => pair(...key.split('\0').map(representative));
  // A type nearly everything uses (an entity base class) links unrelated types; skip it, as crowded tables are.
  const fanIn = new Map();
  for (const [a, b] of structuralDirected) {
    if (!fanIn.has(b)) fanIn.set(b, new Set());
    fanIn.get(b).add(a);
  }
  // Compiler-resolved references see more users of every type, and a fixed 40 then cuts a unit's central
  // entities out of their contexts (#635): over 500 used types, the bar is 1.25 times the 99th percentile.
  const counts = [...fanIn.values()].map((users) => users.size).sort((a, b) => a - b);
  const cap = counts.length >= HUB_SAMPLE ? Math.max(MAX_TABLE_AFFINITY_USERS, HUB_FACTOR * counts[Math.floor(0.99 * counts.length)]) : MAX_TABLE_AFFINITY_USERS;
  const hub = (id) => (fanIn.get(representative(id))?.size ?? 0) > cap;
  for (const key of structural) if (!key.split('\0').some(hub)) add(components.structural, lift(key), 1);
  for (const [key, w] of evolution) add(components.evolutionary, lift(key), w);
  for (const [table, owners] of mapped) {
    if (users.get(table).size > MAX_TABLE_AFFINITY_USERS) continue;
    for (const e of graph.out(table, 'REFERENCES')) {
      const targets = mapped.get(e.to);
      if (!targets || users.get(e.to).size > MAX_TABLE_AFFINITY_USERS) continue;
      for (const a of owners) for (const b of targets) {
        if (a !== b) add(components.data, pair(a, b), 1);
      }
    }
  }

  const edges = new Map();
  const attachmentEdges = new Map();
  for (const [kind, component] of Object.entries(components)) {
    const weight = weights[kind];
    if (!weight) continue;
    let max = 0;
    let attachmentMax = 0;
    const pending = [];
    for (const [key, w] of component) {
      const [a, b] = key.split('\0');
      if (files.has(a) && files.has(b)) max = Math.max(max, w);
      else if (files.has(a) || files.has(b)) {
        pending.push([key, w]);
        attachmentMax = Math.max(attachmentMax, w);
      }
    }
    if (max) for (const [key, w] of component) {
      const [a, b] = key.split('\0');
      if (files.has(a) && files.has(b)) add(edges, key, weight * w / max);
    }
    if (attachmentMax) for (const [key, w] of pending) add(attachmentEdges, key, weight * w / attachmentMax);
  }

  const attachmentOptions = new Map();
  for (const [key, w] of attachmentEdges) {
    const [a, b] = key.split('\0');
    const [file, type] = files.has(a) ? [b, a] : [a, b];
    if (!attachmentOptions.has(file)) attachmentOptions.set(file, []);
    if (w > 0) attachmentOptions.get(file).push([type, w]);
  }
  const attachFiles = (eligible) => {
    for (const [file, options] of attachmentOptions) {
      const best = options.filter(([type]) => eligible.has(type))
        .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0]?.[0];
      if (!best) continue;
      files.get(best).push(file);
      unitOf.set(file, best);
    }
  };

  return {
    affinity: { nodes: [...files.keys()].sort(), edges: [...edges].sort().flatMap(([key, w]) => {
      const [a, b] = key.split('\0');
      return w > 0 ? [{ a, b, w }] : [];
    }) },
    units: { unitOf, files },
    attachFiles,
  };
}
