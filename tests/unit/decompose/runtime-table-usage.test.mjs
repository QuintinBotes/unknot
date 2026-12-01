import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { analyse } from '../../golden/_harness.mjs';

const { parseImport, matchTableRows } = await import('../../../adapters/runtime/imports.mjs');
const { run } = await import('../../../runtime/cli/commands/import.mjs');
const { run: graphCli } = await import('../../../runtime/cli/commands/graph.mjs');
const { run: decomposeCli } = await import('../../../runtime/cli/commands/decompose.mjs');
const { parseArgs } = await import('../../../runtime/cli/util.mjs');
const { buildAffinity } = await import('../../../runtime/decompose/affinity.mjs');
const { decompose } = await import('../../../runtime/decompose/index.mjs');
const { mapRepository } = await import('../../../runtime/graph/builder.mjs');
const { edgeId } = await import('../../../runtime/graph/facts.mjs');
const { Graph } = await import('../../../runtime/graph/graph.mjs');

const CSV = 'table-usage.csv';
const JSON_FILE = 'table-usage.json';
const NOW = '2026-10-06T00:00:00.000Z';
const ORDERS = 'table:public.orders';
const INVENTORY = 'table:public.inventory';
const CATALOG = 'table:public.catalog';
const GET = 'endpoint:GET /orders/:id';
const POST = 'endpoint:POST /stock';
const usageEdge = (endpoint, table) => edgeId('RUNTIME_TABLE_ACCESS', endpoint, table);
const fixture = (name) => readFileSync(new URL(`../../fixtures/runtime/${name}`, import.meta.url), 'utf8');

function group(dir, route, table) {
  const files = ['api', 'model', 'rules', 'service', 'store'];
  return Object.fromEntries(files.map((file) => [
    `shop/${dir}/${file}.js`,
    files.filter((other) => other !== file).map((other) => `import './${other}.js';`).join('\n')
      + (file === 'api' ? `\nimport express from 'express';\nconst app = express();\n${route}\n` : '')
      + (file === 'store' ? `\nexport const query = 'SELECT * FROM ${table}';\n` : ''),
  ]));
}

async function importCli(dir, name, ...args) {
  return invoke(run, dir, 'runtime', `exports/${name}`, ...args);
}

async function invoke(command, dir, ...args) {
  const { positional, flags } = parseArgs([...args, '--cwd', dir]);
  const write = process.stdout.write;
  let out = '';
  process.stdout.write = (chunk) => { out += chunk; return true; };
  try {
    await command({ positional, flags });
  } finally {
    process.stdout.write = write;
  }
  return flags.json ? JSON.parse(out) : out;
}

test('table usage accepts either format and validates optional operation and window', () => {
  const csv = parseImport(fixture(CSV), { now: NOW });
  assert.equal(csv.format, 'table-usage');
  assert.equal(csv.invalid.length, 0);
  assert.equal(csv.rows[0].window.start, '2026-10-05T00:00:00.000Z');
  assert.deepEqual(csv.rows[2], {
    endpoint: null, table: 'catalog', operation: null, count: 50, window: { start: NOW, end: NOW }, line: 3,
  });
  assert.deepEqual(parseImport('[{"table":"inventory","count":0}]', { now: NOW }).invalid, []);
  const bad = parseImport('table,count,operation,window\nstock,-1,,\nstock,1,delete,\nstock,1,read,unknown\n,1,,\n', { now: NOW });
  assert.deepEqual(bad.invalid.map(({ row, error }) => [row, error.split(' ')[0]]), [[1, 'count'], [2, 'operation'], [3, 'window'], [4, 'table']]);
  assert.throws(() => parseImport('endpoint,table\nGET /stock,stock\n', { now: NOW }), /header lacks column\(s\) count/);
  const calls = parseImport('caller,callee,table,count,window\na,b,stock,3,1d\n', { now: NOW });
  assert.equal(calls.rows[0].caller, 'a');
});

test('an ambiguous table or method and route is reported, and a node id resolves the endpoint', () => {
  const graph = new Graph();
  graph.addNode('endpoint:first', 'endpoint', { name: 'GET /orders/{id}' });
  graph.addNode('endpoint:second', 'endpoint', { name: 'GET /orders/:name' });
  graph.addNode(ORDERS, 'table');
  graph.addNode('table:archive.orders', 'table');
  graph.addNode('table:public.Case', 'table');
  graph.addNode('table:public.case', 'table');
  graph.addNode('table:public.placeholder', 'table').fact_ids = [];
  graph.addNode('constant:route', 'constant', { name: 'GET /missing' });
  const { rows } = parseImport('endpoint,table,count\nGET /orders/:id,public.orders,5\nendpoint:first,orders,5\nendpoint:first,PUBLIC.ORDERS,7\nGET /missing,public.orders,1\n,public.Case,1\n,placeholder,1\n', { now: NOW });
  const { matched, unmatched } = matchTableRows(graph, rows);
  assert.deepEqual(matched.map(({ from, to }) => [from, to]), [['endpoint:first', ORDERS]]);
  assert.deepEqual(unmatched.map(({ row }) => row.line), [1, 2, 4, 5, 6]);
  assert.match(unmatched[0].why, /matches 2 endpoints/);
});

test('imported table hits and endpoint edges survive map and feed data affinity and treatment evidence', async () => {
  const r = await analyse('modular-monolith', {
    skipDiagnose: true,
    extra: {
      ...group('orders', "app.get('/orders/:id', (req, res) => res.send('orders'));", 'catalog'),
      ...group('stock', "app.post('/stock', (req, res) => res.send('stock'));", 'inventory'),
      'shop/schema.sql': ['orders', 'inventory', 'catalog'].map((name) => `CREATE TABLE public.${name} (id int PRIMARY KEY);`).join('\n'),
      [`exports/${CSV}`]: fixture(CSV),
      [`exports/${JSON_FILE}`]: fixture(JSON_FILE),
      'exports/replacement.csv': 'table,count\norders,3\n',
      'exports/invalid.csv': 'table,count\norders,-1\n',
    },
  });
  const csv = await importCli(r.dir, CSV, '--source', 'apm', '--json');
  assert.deepEqual([csv.status, csv.rows, csv.matched, csv.unmatched, csv.edges, csv.tables, csv.hits_matched], ['imported', 5, 3, 2, 1, 2, 74]);
  assert.deepEqual(csv.unmatched_rows.map(({ row }) => row), [4, 5]);
  assert.match(await importCli(r.dir, CSV, '--source', 'apm'), /74 table hits[\s\S]*Unmatched rows/);
  const json = await importCli(r.dir, JSON_FILE, '--source', 'logs', '--json');
  assert.deepEqual([json.status, json.matched, json.unmatched, json.edges, json.tables, json.hits_matched], ['imported', 3, 0, 2, 2, 28]);

  const graph = () => Graph.fromStore(r.ctx.store);
  let g = graph();
  assert.deepEqual(g.nodes('endpoint').map((n) => n.id), [GET, POST]);
  assert.deepEqual(g.nodes('table').map((n) => n.id), [CATALOG, INVENTORY, ORDERS]);
  assert.deepEqual(g.nodes('table').map((n) => n.attrs.runtime_hits), [50, 5, 47]);
  const edge = (from, to) => g.edgeMap.get(usageEdge(from, to));
  const access = edge(GET, ORDERS);
  assert.deepEqual([access.label, access.attrs.count, access.attrs.read_count, access.attrs.write_count, access.attrs.sources], ['observed', 24, 9, 15, ['apm']]);
  assert.equal(edge(POST, ORDERS).attrs.count, 12);
  assert.equal(edge(POST, INVENTORY).attrs.unknown_count, 5);
  assert.deepEqual(edge(POST, INVENTORY).attrs.observed_window, { start: json.imported_at, end: json.imported_at });
  assert.ok(access.attrs.observed_window.end < access.attrs.expires_at);
  const visible = await invoke(graphCli, r.dir, 'edges', 'RUNTIME_TABLE_ACCESS', '--evidence', '--json');
  const [{ source_type, source_ref, count }] = visible.find((e) => e.src === GET).evidence;
  assert.deepEqual({ source_type, source_ref, count }, { source_type: 'trace', source_ref: `import:apm#edge/${GET}->${ORDERS}`, count: 24 });

  const affinity = buildAffinity(g, {
    modules: ['module:shop/orders/api.js', 'module:shop/stock/api.js'],
    weights: { structural: 0, data: 1, evolutionary: 0, semantic: 0, runtime: 0 },
  });
  assert.equal(affinity.edges[0].parts.D, 1);
  const result = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], drivers: ['independent_deploy'], now: json.imported_at });
  const orders = result.details.find(({ candidate }) => candidate.modules.includes('module:shop/orders/api.js'));
  assert.equal(orders.candidate.metrics['boundary.shared_table_writers'], 1);
  for (const treatment of ['T3', 'T6']) {
    const readiness = orders.readiness_checks.find((row) => row.treatment === treatment && row.signal === 'boundary.shared_table_writers');
    assert.deepEqual([readiness.value, readiness.met, readiness.stale], [1, true, false]);
  }
  assert.deepEqual(orders.table_access_evidence.edges, [access.id]);
  assert.equal(orders.table_access_evidence.accesses, 24);
  assert.deepEqual(orders.table_access_evidence.tables.find(({ table }) => table === ORDERS), { table: ORDERS, hits: 47 });
  const saved = await invoke(decomposeCli, r.dir, 'show', orders.id, '--json');
  assert.deepEqual(saved.table_access_evidence, orders.table_access_evidence);
  const shown = await invoke(decomposeCli, r.dir, 'show', orders.id);
  assert.match(shown, /24 endpoint-attributed hits/);
  assert.ok(shown.includes(access.id));
  assert.equal(orders.runtime_evidence, undefined);
  assert.equal(orders.evidence_age['runtime.table_accesses'].stale, false);
  const later = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], now: '2099-01-01T00:00:00.000Z', dryRun: true });
  const stale = later.details.find(({ candidate }) => candidate.modules.includes('module:shop/orders/api.js'));
  assert.equal(stale.evidence_age['runtime.table_accesses'].stale, true);
  assert.deepEqual(stale.table_access_evidence.edges, [access.id]);

  const generation = r.ctx.store.meta('generation');
  assert.equal((await importCli(r.dir, JSON_FILE, '--source', 'logs', '--json')).status, 'unchanged');
  assert.equal(r.ctx.store.meta('generation'), generation);
  await assert.rejects(importCli(r.dir, 'invalid.csv', '--source', 'apm'), { code: 'UK_SCHEMA_INVALID' });
  assert.equal(r.ctx.store.meta('generation'), generation);
  await mapRepository(r.ctx, { config: r.config, configDigest: r.cfg.digest, full: true });
  assert.equal(graph().node(ORDERS).attrs.runtime_hits, 47);
  assert.equal((await importCli(r.dir, 'replacement.csv', '--source', 'apm', '--json')).status, 'replaced');
  g = graph();
  assert.equal(edge(GET, ORDERS), undefined);
  assert.equal(edge(POST, ORDERS).attrs.count, 12);
  assert.equal(g.node(ORDERS).attrs.runtime_hits, 26);
  assert.equal(g.node(CATALOG).attrs.runtime_hits, undefined);
});
