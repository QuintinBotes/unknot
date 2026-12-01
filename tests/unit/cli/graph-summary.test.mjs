import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as K from '../../helpers/kernel.mjs';
import { project } from '../../../runtime/graph/builder.mjs';
import { writeDerived } from '../../../runtime/graph/derived.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { storedHubs } from '../../../runtime/graph/hubs.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

const bin = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));
const p = prov({ source_type: 'ast', source_ref: 'fixture:1', extractor: 'test' });
const id = (file) => `module:${file}`;
const mod = (path, is_test = false) => nodeFact('module', path, { path, attrs: { is_test } }, p);
const edge = (from, to) => edgeFact('IMPORTS', id(from), id(to), {}, p);
const publish = (ctx, facts) => project(ctx, facts, { commit: 'abc123', observedAt: '2026-01-01T00:00:00Z' });
const graph = (dir, ...args) => {
  const cmd = spawnSync(process.execPath, [bin, 'graph', ...args, '--json', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(cmd.status, 0, cmd.stderr);
  return JSON.parse(cmd.stdout);
};

test('stored and scoped cycles list the largest component first and --no-tests removes test-only paths', () => {
  const { dir, ctx } = K.makeProject();
  const a = 'src/a.cs', b = 'src/b.cs', x = 'src/x.cs', y = 'src/y.cs', t = 'src/z.test.cs';
  publish(ctx, [mod(a), mod(b), mod(x), mod(y), mod(t, true),
    edge(a, b), edge(b, a), edge(x, y), edge(y, t), edge(t, x)]);
  writeDerived(ctx, Graph.fromStore(ctx.store));
  assert.deepEqual(graph(dir, 'cycles', '--limit', '1')[0].members, [x, y, t].map(id));
  assert.deepEqual(graph(dir, 'cycles', 'src', '--limit', '1')[0].members, [x, y, t].map(id));
  for (const scope of [[], ['src']]) {
    const cycles = graph(dir, 'cycles', '--no-tests', ...scope);
    assert.deepEqual(cycles.map((c) => c.members), [[a, b].map(id)]);
  }
});

test('hubs group partial files, filter test neighbours and reuse generation-bound ranks across limits', () => {
  const { dir, ctx } = K.makeProject();
  const a = 'src/Order.cs', b = 'src/OrderPart.cs', t = 'test/OrderTests.cs';
  const src = 'src/ZConsumer.cs', dest = 'src/ZDependency.cs';
  const facts = [mod(a), mod(b), mod(src), mod(dest), mod(t, true),
    nodeFact('class', 'Shop.Order', { name: 'Order', attrs: { partial: true, files: [a, b] } }, p),
    edge(a, b), edge(src, a), edge(src, b), edge(t, a), edge(t, b),
    edge(a, dest), edge(b, dest), edge(b, t)];
  publish(ctx, facts);
  const all = graph(dir, 'hubs', '--limit', '1');
  assert.deepEqual(all.fan_in, [{ id: id(a), name: 'Order', members: [a, b].map(id), n: 2 }]);
  assert.deepEqual(all.fan_out, all.fan_in);
  const cache = ctx.store.meta('graph:hubs:all');
  assert.equal(JSON.parse(cache).generation, ctx.store.meta('generation'));
  assert.ok(graph(dir, 'hubs').fan_in.length > 1);
  assert.equal(ctx.store.meta('graph:hubs:all'), cache);
  const warm = storedHubs({
    tx: (read) => read(),
    meta: (key) => ctx.store.meta(key),
  }, { edgeTypes: ['IMPORTS'], scope: [], limit: 1 });
  assert.deepEqual(warm.hubs, all, 'warm ranks need only cache and generation metadata');
  const source = graph(dir, 'hubs', '--no-tests');
  assert.deepEqual(source.fan_in.find((row) => row.id === id(a)), { ...all.fan_in[0], n: 1 });
  assert.deepEqual(source.fan_out.find((row) => row.id === id(a)), { ...all.fan_out[0], n: 1 });
  for (const row of [...source.fan_in, ...source.fan_out]) assert.ok(row.id !== id(b) && row.id !== id(t));
  assert.equal(graph(dir, 'hubs', '--no-tests', '--within', 'src').fan_in.find((row) => row.id === id(a)).n, 1);
  publish(ctx, [...facts, edge(dest, a)]);
  assert.equal(graph(dir, 'hubs').fan_in[0].n, 3);
  assert.notEqual(ctx.store.meta('graph:hubs:all'), cache);
  assert.equal(graph(dir, 'hubs', '--no-tests').fan_in[0].n, 2);
});
