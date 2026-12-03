// `unknot graph export` (#534): GraphML, DOT and CSV at module and component level, read back by
// standard parsers (Python's xml.etree and csv; Graphviz `dot` where installed).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../../helpers/tmp.mjs';

const BIN = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));
const home = mkTmp(join(tmpdir(), 'uk-export-home-'));
const proj = mkTmp(join(tmpdir(), 'uk-export-proj-'));
process.env.UNKNOT_HOME = home;

const { openProject } = await import('../../../runtime/context.mjs');
const { project } = await import('../../../runtime/graph/builder.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');

const p = prov({ source_type: 'ast', source_ref: 'x:1', extractor: 'test' });
// Characters every format must escape: XML specials, a DOT quote and backslash, a CSV comma, a formula lead.
const ODD = 'src/odd/we"ird&<x>,y\\=1.py';
const mod = (path, extra = {}) => nodeFact('module', path, { name: path.split('/').pop(), path, attrs: extra }, p);
const imp = (a, b, attrs = {}) => edgeFact('IMPORTS', `module:${a}`, `module:${b}`, attrs, p);

before(() => {
  const ctx = openProject(proj, { create: true });
  project(ctx, [
    mod('src/cat/A.py'), mod('src/cat/B.py'), mod('src/ord/X.py'), mod('src/ord/Y.py'), mod(ODD), mod('tests/test_a.py', { is_test: true }),
    nodeFact('function', 'src/ord/Y.py#place', { name: 'place', path: 'src/ord/Y.py' }, p),
    nodeFact('table', 'orders', { name: '=orders' }, p),
    edgeFact('CONTAINS', 'module:src/ord/Y.py', 'function:src/ord/Y.py#place', {}, p),
    imp('src/cat/A.py', 'src/cat/B.py'),
    imp('src/ord/X.py', 'src/ord/Y.py'),
    imp('src/ord/X.py', 'src/cat/A.py', { count: 3 }),
    imp(ODD, 'src/cat/A.py'),
    edgeFact('CALLS', 'function:src/ord/Y.py#place', 'module:src/cat/B.py', {}, p),
    edgeFact('TESTS', 'module:tests/test_a.py', 'module:src/cat/A.py', {}, p),
    edgeFact('MUTATES', 'function:src/ord/Y.py#place', 'table:orders', {}, p),
  ], { commit: 'abc123', observedAt: '2026-01-01T00:00:00Z' });
  ctx.store.close();
});

const unknot = (...args) => spawnSync(process.execPath, [BIN, ...args, '--cwd', proj], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: home } });
const exportOf = (...args) => {
  const r = unknot('graph', 'export', ...args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const python = spawnSync('python3', ['-c', 'import xml.etree.ElementTree, csv'], { encoding: 'utf8' }).status === 0;
const hasDot = spawnSync('dot', ['-V'], { encoding: 'utf8' }).status === 0;

// Node and edge counts, attribute names, and edge endpoints that are all declared nodes, as Python reads them.
const READ = `
import csv, io, json, sys, xml.etree.ElementTree as ET
fmt, text = sys.argv[1], sys.stdin.read()
if fmt == 'graphml':
    NS = '{http://graphml.graphdrawing.org/xmlns}'
    root = ET.fromstring(text.encode())
    keys = {k.get('id'): k.get('for') + ':' + k.get('attr.name') for k in root.iter(NS + 'key')}
    nodes = {n.get('id'): {keys[d.get('key')].split(':')[1]: d.text for d in n} for n in root.iter(NS + 'node')}
    edges = [dict(source=e.get('source'), target=e.get('target'), **{keys[d.get('key')].split(':')[1]: d.text for d in e}) for e in root.iter(NS + 'edge')]
    print(json.dumps(dict(keys=sorted(keys.values()), nodes=nodes, edges=edges)))
else:
    rows = list(csv.DictReader(io.StringIO(text)))
    print(json.dumps(dict(keys=list(rows[0].keys()) if rows else [], nodes={r['id']: r for r in rows if r['kind'] == 'node'}, edges=[r for r in rows if r['kind'] == 'edge'])))
`;
const parse = (fmt, text) => {
  const r = spawnSync('python3', ['-I', '-c', READ, fmt], { input: text, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const stats = () => {
  const s = JSON.parse(unknot('graph', 'stats').stdout);
  const sum = (rows) => rows.reduce((a, r) => a + r.n, 0);
  return { nodes: sum(s.nodes), edges: sum(s.edges) };
};

test('module-level GraphML round-trips through a standard XML parser with the counts of graph stats', { skip: !python && 'python3 not installed' }, () => {
  const g = parse('graphml', exportOf('--format', 'graphml'));
  const { nodes, edges } = stats();
  assert.equal(Object.keys(g.nodes).length, nodes);
  assert.equal(g.edges.length, edges);
  assert.deepEqual(g.keys, ['edge:evidence', 'edge:type', 'edge:weight', 'node:evidence', 'node:label', 'node:path', 'node:type']);
  assert.ok(g.edges.every((e) => g.nodes[e.source] && g.nodes[e.target]), 'every edge joins declared nodes');
  assert.equal(g.nodes[`module:${ODD}`].path, ODD, 'escaped values come back unchanged');
  assert.equal(g.edges.find((e) => e.source === 'module:src/ord/X.py' && e.target === 'module:src/cat/A.py').weight, '3');
});

test('module-level CSV holds the same rows; a formula-like cell is defused', { skip: !python && 'python3 not installed' }, () => {
  const c = parse('csv', exportOf('--format', 'csv'));
  const { nodes, edges } = stats();
  assert.equal(Object.keys(c.nodes).length, nodes);
  assert.equal(c.edges.length, edges);
  assert.deepEqual(c.keys, ['kind', 'id', 'source', 'target', 'type', 'label', 'path', 'evidence', 'weight']);
  assert.equal(c.nodes[`module:${ODD}`].path, ODD);
  assert.equal(c.nodes['table:orders'].label, "'=orders");
});

test('DOT has one statement per node and edge, and Graphviz renders it where installed', () => {
  const text = exportOf('--format', 'dot');
  const { nodes, edges } = stats();
  const lines = text.trim().split('\n');
  assert.equal(lines[0], 'digraph unknot {');
  assert.equal(lines.at(-1), '}');
  assert.equal(lines.filter((l) => / -> /.test(l)).length, edges);
  assert.equal(lines.length - 2, nodes + edges);
  assert.ok(text.includes(String.raw`"module:src/odd/we\"ird&<x>,y\\=1.py"`));
  if (hasDot) assert.equal(spawnSync('dot', ['-Tsvg'], { input: text, encoding: 'utf8' }).status, 0);
});

test('component level folds modules into directories and sums the edges between them', { skip: !python && 'python3 not installed' }, () => {
  const r = unknot('graph', 'export', '--format', 'graphml', '--level', 'component');
  assert.equal(r.status, 0, r.stderr);
  const g = parse('graphml', r.stdout);
  assert.deepEqual(Object.keys(g.nodes).sort(), ['src/cat', 'src/odd', 'src/ord', 'tests']);
  assert.equal(g.nodes['src/cat'].modules, '2');
  // X→A (count 3) and place()→B (a call from code inside Y) fold into one edge; X→Y stays inside src/ord.
  const ordCat = g.edges.find((e) => e.source === 'src/ord' && e.target === 'src/cat');
  assert.deepEqual([ordCat.type, ordCat.weight], ['CALLS IMPORTS', '4']);
  assert.ok(!g.edges.some((e) => e.source === e.target));
  assert.equal(g.edges.length, 3);
  // The table belongs to no module: left out with its edge, and said so.
  assert.match(r.stderr, /1 of 8 nodes belong to no in-scope module/);
});

test('--type and a scope select edges and nodes; bad values are usage errors', { skip: !python && 'python3 not installed' }, () => {
  const c = parse('csv', exportOf('--format', 'csv', '--type', 'IMPORTS', 'src/ord'));
  assert.deepEqual(Object.keys(c.nodes).sort(), ['function:src/ord/Y.py#place', 'module:src/ord/X.py', 'module:src/ord/Y.py']);
  assert.deepEqual(c.edges.map((e) => `${e.source}>${e.target}`), ['module:src/ord/X.py>module:src/ord/Y.py']);
  for (const args of [['--format', 'svg'], ['--level', 'file'], ['--type', 'NOPE'], ['--out']]) assert.notEqual(unknot('graph', 'export', ...args).status, 0, args.join(' '));
});

test('--out writes the file and leaves stdout empty', () => {
  const out = join(proj, 'g.dot');
  const r = unknot('graph', 'export', '--format', 'dot', '--level', 'component', '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(readFileSync(out, 'utf8'), /^digraph unknot \{\n/);
  assert.match(r.stderr, /exported 4 nodes and 3 edges \(component level, dot\)/);
});
