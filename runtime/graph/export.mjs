// `unknot graph export` (#534): the graph as GraphML, DOT or CSV for tools built to explore large
// graphs (Gephi, yEd, Graphviz, pandas). Module level streams every stored node and edge; component
// level folds modules into directories and sums edge weights, so it stays small for any repository.
// Repository strings are untrusted: every value is escaped for its format and output is redacted.

import { once } from 'node:events';
import { dirOf, moduleOf, tally, unitModel } from '../artifacts/model.mjs';
import { redact } from '../core/redact.mjs';
import { emptyScopeWarning, scopePredicate } from '../core/scope.mjs';
import { lookupGraph } from './derived.mjs';
import { Graph } from './graph.mjs';

export const FORMATS = ['graphml', 'dot', 'csv'];
export const LEVELS = ['module', 'component'];

// Columns per level: [name, GraphML type]. `label` is the display name Gephi and yEd show; `evidence` the evidence label.
const KEYS = {
  module: {
    node: [['type', 'string'], ['label', 'string'], ['path', 'string'], ['evidence', 'string']],
    edge: [['type', 'string'], ['evidence', 'string'], ['weight', 'double']],
  },
  component: {
    node: [['type', 'string'], ['label', 'string'], ['container', 'string'], ['modules', 'int'], ['evidence', 'string']],
    // `type` lists every edge type the folded edges carry, space-separated.
    edge: [['type', 'string'], ['evidence', 'string'], ['weight', 'double']],
  },
};

// XML 1.0 forbids most control characters and lone surrogates, even escaped.
const xml = (v) => String(v).replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
  .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const dot = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;
// A cell a spreadsheet would run as a formula starts with a quote instead.
const csv = (v) => {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const FORMAT = {
  graphml: ({ node, edge }) => ({
    head: [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<graphml xmlns="http://graphml.graphdrawing.org/xmlns" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://graphml.graphdrawing.org/xmlns http://graphml.graphdrawing.org/xmlns/1.0/graphml.xsd">',
      ...node.map(([k, t]) => `  <key id="n_${k}" for="node" attr.name="${k}" attr.type="${t}"/>`),
      ...edge.map(([k, t]) => `  <key id="e_${k}" for="edge" attr.name="${k}" attr.type="${t}"/>`),
      '  <graph id="unknot" edgedefault="directed">',
    ],
    node: (n) => `    <node id="${xml(n.id)}">${node.map(([k]) => (n[k] == null ? '' : `<data key="n_${k}">${xml(n[k])}</data>`)).join('')}</node>`,
    edge: (e) => `    <edge source="${xml(e.source)}" target="${xml(e.target)}">${edge.map(([k]) => (e[k] == null ? '' : `<data key="e_${k}">${xml(e[k])}</data>`)).join('')}</edge>`,
    tail: ['  </graph>', '</graphml>'],
  }),
  dot: ({ node, edge }) => {
    const attrs = (keys, r) => keys.filter(([k]) => r[k] != null).map(([k, t]) => `${k}=${t === 'string' ? dot(r[k]) : r[k]}`).join(', ');
    return {
      head: ['digraph unknot {'],
      node: (n) => `  ${dot(n.id)} [${attrs(node, n)}];`,
      edge: (e) => `  ${dot(e.source)} -> ${dot(e.target)} [${attrs(edge, e)}];`,
      tail: ['}'],
    };
  },
  // One table: node rows fill `id`, edge rows `source` and `target`; `kind` says which.
  csv: ({ node, edge }) => {
    const cols = ['kind', 'id', 'source', 'target', ...new Set([...node, ...edge].map(([k]) => k))];
    const row = (r) => cols.map((c) => csv(r[c])).join(',');
    return { head: [cols.join(',')], node: (n) => row({ kind: 'node', ...n }), edge: (e) => row({ kind: 'edge', ...e }), tail: [] };
  },
};

/** Lines buffered and written in chunks, waiting for the sink to drain; each chunk redacted whole lines at a time. */
function sink(stream) {
  let buf = '';
  const flush = async () => {
    if (!buf) return;
    const text = redact(buf).text;
    buf = '';
    if (!stream.write(text)) await once(stream, 'drain');
  };
  return { put: (line) => { buf += `${line}\n`; return buf.length > 1 << 16 ? flush() : null; }, flush };
}

const labels = (counts) => Object.entries(counts).filter(([, n]) => n).map(([l, n]) => `${l}:${n}`).join(' ') || null;

/** Every stored node and edge (or those in scope, edges of the given types), straight from the store. */
function* moduleRows(store, { edgeTypes, scope }, notes) {
  const pred = scope.length ? scopePredicate(lookupGraph(store), scope) : null;
  const warn = pred && emptyScopeWarning(pred.scope);
  if (warn) notes.push(warn);
  const kept = pred && new Set();
  for (const r of store.iterate('SELECT id, type, name, path, label FROM nodes ORDER BY id')) {
    if (pred && !pred(r)) continue;
    kept?.add(r.id);
    yield ['node', { id: r.id, type: r.type, label: r.name ?? r.path ?? r.id, path: r.path, evidence: r.label }];
  }
  const where = edgeTypes.length ? 'WHERE type IN (SELECT value FROM json_each(?))' : '';
  const sql = `SELECT type, src, dst, label, COALESCE(json_extract(attrs, '$.calls'), json_extract(attrs, '$.count'), 1) AS weight
    FROM edges ${where} ORDER BY src, dst, type`;
  for (const r of store.iterate(sql, ...(edgeTypes.length ? [JSON.stringify(edgeTypes)] : []))) {
    if (kept && !(kept.has(r.src) && kept.has(r.dst))) continue;
    yield ['edge', { source: r.src, target: r.dst, type: r.type, evidence: r.label, weight: r.weight }];
  }
}

// Directories deeper than this many components would not read as a map; a shallower level is used instead.
const MAX_COMPONENTS = 500;

/**
 * Components as the architecture component view groups them: a module's directory within its
 * container (unitModel), at most four levels below the container root, fewer when four would make
 * more than MAX_COMPONENTS. Code nodes count for their module. The edges from one component to
 * another fold into one edge weighted by the edges it stands for; edges inside a component drop.
 */
function componentRows(store, { edgeTypes, scope }, notes) {
  // Only CONTAINS in memory (containers and parents); every other edge streams from the store.
  const graph = Graph.fromStore(store, { edgeTypes: ['CONTAINS'] });
  const pred = scopePredicate(graph, scope);
  const warn = emptyScopeWarning(pred.scope);
  if (warn) notes.push(warn);
  const set = unitModel(graph).primary;
  const units = new Map(set.units.map((u) => [u.id, u]));
  const mods = graph.nodes('module').filter(pred).map((m) => {
    const u = units.get(set.moduleUnit.get(m.id));
    const p = m.path ?? m.id.replace(/^module:/, '');
    const under = Boolean(u?.root) && p.startsWith(`${u.root}/`);
    return { m, container: u?.name ?? null, base: under ? u.root : '', segs: dirOf(under ? p.slice(u.root.length + 1) : p).split('/').filter(Boolean) };
  });
  const keyAt = (x, d) => [x.base, ...x.segs.slice(0, d)].filter(Boolean).join('/') || '(root)';
  let depth = 4;
  while (depth > 1 && new Set(mods.map((x) => keyAt(x, depth))).size > MAX_COMPONENTS) depth--;
  if (depth < 4) notes.push(`component level: directories ${depth} level${depth === 1 ? '' : 's'} deep (deeper would make more than ${MAX_COMPONENTS} components)`);
  const comps = new Map();
  const compOf = new Map();
  for (const x of mods) {
    const id = keyAt(x, depth);
    if (!comps.has(id)) comps.set(id, { id, type: 'component', label: id, container: x.container, modules: [] });
    comps.get(id).modules.push(x.m);
    compOf.set(x.m.id, id);
  }
  const of = (id) => {
    // A node outside the CONTAINS tree (an endpoint, a migration) belongs to the module of its file.
    if (!compOf.has(id)) compOf.set(id, compOf.get(moduleOf(graph, id)?.id) ?? compOf.get(`module:${graph.node(id)?.path}`) ?? null);
    return compOf.get(id);
  };
  const agg = new Map();
  const where = edgeTypes.length ? 'WHERE type IN (SELECT value FROM json_each(?))' : '';
  const sql = `SELECT type, src, dst, label, COALESCE(json_extract(attrs, '$.calls'), json_extract(attrs, '$.count'), 1) AS weight FROM edges ${where}`;
  for (const e of store.iterate(sql, ...(edgeTypes.length ? [JSON.stringify(edgeTypes)] : []))) {
    const a = of(e.src);
    const b = of(e.dst);
    if (!a || !b || a === b) continue;
    const k = `${a}\0${b}`;
    let w = agg.get(k);
    if (!w) agg.set(k, (w = { source: a, target: b, types: new Set(), weight: 0, used: [] }));
    w.types.add(e.type);
    w.weight += e.weight;
    w.used.push({ label: e.label });
  }
  const outside = graph.nodes().filter((n) => !of(n.id)).length;
  if (outside) notes.push(`component level: ${outside} of ${graph.size.nodes} nodes belong to no in-scope module (tables, dependencies, deployables...) and are left out with their edges; export --level module to see them`);
  const nodes = [...comps.values()].sort((x, y) => (x.id < y.id ? -1 : 1))
    .map(({ modules, ...c }) => ({ ...c, modules: modules.length, evidence: labels(tally(modules)) }));
  const edges = [...agg.keys()].sort().map((k) => agg.get(k))
    .map(({ types, used, ...e }) => ({ ...e, type: [...types].sort().join(' '), evidence: labels(tally(used)) }));
  return [...nodes.map((n) => ['node', n]), ...edges.map((e) => ['edge', e])];
}

/**
 * Write the graph to `stream` in `format`.
 * @returns {Promise<{nodes: number, edges: number, notes: string[]}>}
 */
export async function exportGraph(store, stream, { format, level, edgeTypes = [], scope = [] }) {
  const notes = [];
  const f = FORMAT[format](KEYS[level]);
  const out = sink(stream);
  const count = { node: 0, edge: 0 };
  for (const line of f.head) await out.put(line);
  const rows = level === 'component' ? componentRows(store, { edgeTypes, scope }, notes) : moduleRows(store, { edgeTypes, scope }, notes);
  for (const [kind, r] of rows) {
    count[kind]++;
    await out.put(f[kind](r));
  }
  for (const line of f.tail) await out.put(line);
  await out.flush();
  return { nodes: count.node, edges: count.edge, notes };
}
