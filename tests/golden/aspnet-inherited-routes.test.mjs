import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse } from './_harness.mjs';

const { Graph } = await import('../../runtime/graph/graph.mjs');

test('ASP.NET controllers inherit a route from a base controller in another file (#368)', async () => {
  const { ctx, mapped } = await analyse('aspnet-inherited-routes', { skipDiagnose: true });
  assert.equal(mapped.failure_count, 0, JSON.stringify(mapped.failures));
  const graph = Graph.fromStore(ctx.store);
  assert.deepEqual(graph.nodes('endpoint').map((n) => [n.id, n.attrs.method, n.attrs.path]).sort(), [
    ['endpoint:GET /api/v1/items/fetch/items/:id', 'GET', '/api/v1/items/fetch/items/:id'],
    ['endpoint:GET /orders/fetch', 'GET', '/orders/fetch'],
    ['endpoint:GET /status', 'GET', '/status'],
  ]);
  assert.deepEqual(graph.edges('EXPOSES').map((e) => [e.from, e.to]).sort(), [
    ['method:Controllers/ItemsController.cs#ItemsController.Fetch', 'endpoint:GET /api/v1/items/fetch/items/:id'],
    ['method:Controllers/ItemsController.cs#ItemsController.Status', 'endpoint:GET /status'],
    ['method:Controllers/OrdersController.cs#OrdersController.Fetch', 'endpoint:GET /orders/fetch'],
  ]);
});
