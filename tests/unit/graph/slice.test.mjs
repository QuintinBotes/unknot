// `graph slice` (#532): what an entry point reaches, the use-case × table matrix, and use-case
// affinity in decompose metrics.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../../helpers/tmp.mjs';

const home = mkTmp(join(tmpdir(), 'uk-slice-home-'));
process.env.UNKNOT_HOME = home;
const { Graph } = await import('../../../runtime/graph/graph.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');
const { slice, tableMatrix, useCases, HUB_FAN_IN } = await import('../../../runtime/graph/slice.mjs');
const { boundaryMetrics, ownersOfTables } = await import('../../../runtime/decompose/candidates.mjs');
const { openProject } = await import('../../../runtime/context.mjs');
const { project } = await import('../../../runtime/graph/builder.mjs');

const p = prov({ source_type: 'ast', source_ref: 'x:1', extractor: 'test' });
const mod = (path, attrs = {}) => nodeFact('module', path, { name: path, path, attrs }, p);
const fn = (path, name) => nodeFact('function', `${path}#${name}`, { name, path }, p);
const edge = (type, from, to) => edgeFact(type, from, to, {}, p);

// Two routes, each with its own handler and service, both reaching public.orders: A reads, B writes.
// The URL table exposes both, a test exposes A, and a hub logger is called by both and by many others.
const facts = [
  mod('src/urls.py'), mod('src/a/views.py'), mod('src/a/service.py'), mod('src/a/deep.py'), mod('src/a/deeper.py'),
  mod('src/b/views.py'), mod('src/b/service.py'), mod('src/log.py'), mod('src/log_sink.py'), mod('tests/test_a.py', { is_test: true }),
  fn('src/a/views.py', 'a_view'), fn('src/a/service.py', 'load'), fn('src/a/deep.py', 'step'), fn('src/a/deeper.py', 'past_depth'),
  fn('src/b/views.py', 'b_view'), fn('src/b/service.py', 'save'), fn('src/log.py', 'log'), fn('src/log_sink.py', 'sink'), fn('tests/test_a.py', 'test_a'),
  nodeFact('endpoint', 'GET /a', { name: 'GET /a', path: 'src/urls.py' }, p),
  nodeFact('endpoint', 'ANY /b', { name: 'ANY /b', path: 'src/urls.py' }, p),
  nodeFact('table', 'public.orders', { name: 'public.orders' }, p),
  edge('EXPOSES', 'module:src/urls.py', 'endpoint:GET /a'),
  edge('EXPOSES', 'module:src/urls.py', 'endpoint:ANY /b'),
  edge('EXPOSES', 'function:src/a/views.py#a_view', 'endpoint:GET /a'),
  edge('EXPOSES', 'function:tests/test_a.py#test_a', 'endpoint:GET /a'),
  edge('EXPOSES', 'function:src/b/views.py#b_view', 'endpoint:ANY /b'),
  edge('IMPORTS', 'module:src/urls.py', 'module:src/a/views.py'),
  edge('IMPORTS', 'module:src/urls.py', 'module:src/b/views.py'),
  edge('CALLS', 'function:src/a/views.py#a_view', 'function:src/a/service.py#load'),
  edge('CALLS', 'function:src/a/service.py#load', 'function:src/a/deep.py#step'),
  edge('CALLS', 'function:src/a/deep.py#step', 'function:src/a/deeper.py#past_depth'),
  edge('CALLS', 'function:src/b/views.py#b_view', 'function:src/b/service.py#save'),
  edge('CALLS', 'function:tests/test_a.py#test_a', 'function:src/b/service.py#save'),
  edge('QUERIES', 'module:src/a/service.py', 'table:public.orders'),
  edge('MUTATES', 'module:src/b/service.py', 'table:public.orders'),
  edge('CALLS', 'function:src/log.py#log', 'function:src/log_sink.py#sink'),
  ...Array.from({ length: HUB_FAN_IN + 1 }, (_, i) => [mod(`src/caller${i}.py`), fn(`src/caller${i}.py`, 'c'), edge('CALLS', `function:src/caller${i}.py#c`, 'function:src/log.py#log')]).flat(),
];
const g = Graph.fromFacts(facts);

test('each route reaches exactly its own modules and tables; hubs, tests and the URL table are not walked', () => {
  const a = slice(g, 'endpoint:GET /a', { depth: 2 });
  assert.deepEqual(a.handlers, ['function:src/a/views.py#a_view']);
  assert.deepEqual(a.modules.map((m) => [m.id, m.depth, m.via]), [['module:src/a/views.py', 0, 'handler'], ['module:src/a/service.py', 1, 'CALLS'], ['module:src/a/deep.py', 2, 'CALLS']]);
  assert.deepEqual(a.tables, [{ id: 'table:public.orders', access: ['read'], via: ['module:src/a/service.py'], label: 'observed' }]);
  // One hop deeper reaches the next module.
  assert.ok(slice(g, 'endpoint:GET /a', { depth: 3 }).modules.some((m) => m.id === 'module:src/a/deeper.py'));
  const b = slice(g, 'endpoint:ANY /b');
  assert.deepEqual(b.modules.map((m) => m.id), ['module:src/b/views.py', 'module:src/b/service.py']);
  assert.deepEqual(b.tables.map((t) => [t.id, t.access]), [['table:public.orders', ['write']]]);
  // A hub is listed but not walked through.
  const hub = slice(g, 'function:src/caller0.py#c');
  assert.deepEqual(hub.modules.map((m) => [m.id, Boolean(m.hub)]), [['module:src/caller0.py', false], ['module:src/log.py', true]]);
});

test('the matrix marks the shared table read for one route and written for the other', () => {
  const m = tableMatrix(useCases(g).filter((s) => s.entry.startsWith('endpoint:')));
  assert.deepEqual(m.tables, ['table:public.orders']);
  assert.deepEqual(m.rows, [
    { entry: 'endpoint:ANY /b', tables: { 'table:public.orders': 'W' } },
    { entry: 'endpoint:GET /a', tables: { 'table:public.orders': 'R' } },
  ]);
});

test('decompose reports use-case affinity: the share of each reaching use case inside the candidate', () => {
  const metrics = (ids) => {
    const members = new Set(ids.map((x) => `module:${x}`));
    return boundaryMetrics(g, members, { tableOwners: ownersOfTables(g, new Map()), sccs: [], candidateOf: () => 'other', self: 'self' });
  };
  const whole = metrics(['src/a/views.py', 'src/a/service.py', 'src/a/deep.py', 'src/a/deeper.py']).metrics;
  assert.equal(whole['boundary.use_cases'], 1);
  assert.equal(whole['boundary.use_case_affinity'], 1);
  const split = metrics(['src/a/views.py', 'src/b/views.py']).metrics;
  assert.equal(split['boundary.use_cases'], 2);
  assert.equal(split['boundary.use_case_affinity'], +((1 / 4 + 1 / 2) / 2).toFixed(3));
  const none = metrics(['src/log_sink.py']);
  assert.equal(none.metrics['boundary.use_case_affinity'], undefined);
  assert.ok(none.gaps.some((x) => /use_case_affinity unknown/.test(x)));
});

test('unknot graph slice: one entry point, a method any route serves, the --json matrix', () => {
  const proj = mkTmp(join(tmpdir(), 'uk-slice-proj-'));
  const ctx = openProject(proj, { create: true });
  project(ctx, facts, { commit: 'abc123', observedAt: '2026-01-01T00:00:00Z' });
  ctx.store.close();
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../../../bin/unknot', import.meta.url)), 'graph', 'slice', ...args, '--cwd', proj], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: home } });
  const a = JSON.parse(run('GET /a', '--depth', '2', '--json').stdout);
  assert.deepEqual(a.modules.map((m) => m.id), ['module:src/a/views.py', 'module:src/a/service.py', 'module:src/a/deep.py']);
  assert.deepEqual(a.tables.map((t) => t.id), ['table:public.orders']);
  // POST /b is served by the ANY /b route.
  assert.equal(JSON.parse(run('POST /b', '--json').stdout).entry, 'endpoint:ANY /b');
  assert.match(run('GET /a').stdout, /endpoint:GET \/a: 4 modules, 1 tables within 3 hops/);
  const m = JSON.parse(run('--json').stdout);
  assert.deepEqual(m.rows.filter((r) => r.entry.startsWith('endpoint:')).map((r) => r.tables['table:public.orders']), ['W', 'R']);
  const missing = run('GET /nope');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no entry point GET \/nope/);
});
