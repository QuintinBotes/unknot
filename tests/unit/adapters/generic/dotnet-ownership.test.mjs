import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { digest } from '../../../../runtime/core/canonical.mjs';
import { validateArtifact } from '../../../../runtime/core/schema.mjs';
import { boundaryMetrics } from '../../../../runtime/decompose/candidates.mjs';
import { mapRepository } from '../../../../runtime/graph/builder.mjs';
import { Graph } from '../../../../runtime/graph/graph.mjs';
import * as K from '../../../helpers/kernel.mjs';

after(() => K.cleanup());

const ownership_attributes = [
  { name: 'Acme.TeamAttribute', argument: 1, teams: { 'Teams.Orders': '@acme/orders' } },
  { name: 'OwnedBy', argument: 'team' },
  { name: 'Team' },
];
const configWith = (rules) => K.cfg({ mode: 'plan', adapters: { generic: { ownership_attributes: rules } } });

async function map(project, config) {
  const result = await mapRepository(project.ctx, { config, configDigest: digest(config), history: false });
  assert.deepEqual(result.failures, []);
  return Graph.fromStore(project.ctx.store);
}

const teams = (g, id) => g.out(id, 'OWNED_BY').map((e) => e.to).sort();

test('configured controller and action attributes provide endpoint and decomposition ownership', async () => {
  const orders = 'OrdersController.cs';
  const admin = 'AdminController.cs';
  const p = K.makeProject({ files: {
    CODEOWNERS: '/OrdersController.cs @acme/platform\n/AdminController.cs @acme/platform\n',
    [orders]: `namespace Shop;
[Route("/shop")]
public abstract class ShopController : ControllerBase { }
[global::Acme.Team("service label", Teams.Orders)]
public class OrdersController : ShopController
{
    [HttpGet("orders")]
    public int List() { return 1; }
}`,
    [admin]: `namespace Shop;
[Route("/admin"), OwnedBy(team: "support")]
public class AdminController : ControllerBase
{
    [HttpGet("health")]
    public int Health() { return 1; }
    [HttpGet("billing"), Team("billing")]
    public int Billing() { return 1; }
}`,
    'UnownedController.cs': `namespace Shop;
// [Team("comment")]
[Route("/unowned"), Team(ComputeTeam())]
public class UnownedController : ControllerBase
{
    [HttpGet("find")]
    public int Find([Team("parameter")] string value) { return 1; }
}`,
  } });
  const config = configWith(ownership_attributes);
  const g = await map(p, config);
  assert.deepEqual(teams(g, `class:${orders}#OrdersController`), ['team:@acme/orders']);
  assert.deepEqual(teams(g, 'endpoint:GET /shop/orders'), ['team:@acme/orders']);
  assert.equal(p.ctx.store.get("SELECT source_ref FROM facts WHERE subject = ? AND predicate = ? AND object = ?",
    'endpoint:GET /shop/orders', 'OWNED_BY', 'team:@acme/orders').source_ref, 'OrdersController.cs:4');
  assert.deepEqual(teams(g, 'endpoint:GET /admin/health'), ['team:support']);
  assert.deepEqual(teams(g, 'endpoint:GET /admin/billing'), ['team:billing']);
  assert.deepEqual(teams(g, `method:${admin}#AdminController.Billing`), ['team:billing']);
  assert.deepEqual(teams(g, 'endpoint:GET /unowned/find'), []);
  assert.deepEqual(teams(g, `module:${admin}`), ['team:@acme/platform']);
  assert.deepEqual(teams(g, `module:${orders}`), ['team:@acme/orders', 'team:@acme/platform']);
  const { metrics, details } = boundaryMetrics(g, new Set([`module:${orders}`]), { tableOwners: new Map(), sccs: [], candidateOf: () => null, self: 0 });
  assert.equal(metrics['ownership.alignment'], 1);
  assert.deepEqual(details.owners, [{ owner: '@acme/orders', modules: 1, share: 1 }]);

  const disabled = await map(p, configWith([]));
  assert.deepEqual(teams(disabled, 'endpoint:GET /shop/orders'), []);
  assert.deepEqual(teams(disabled, `module:${orders}`), ['team:@acme/platform']);
});

test('Minimal API metadata follows linked route prefixes and updates on remap', async () => {
  const routes = 'Routes.cs';
  const source = (team) => `public static class Routes
{
    public static void MapOrders(this IEndpointRouteBuilder app)
    {
        app.MapGet("/summary", () => 1)
           .WithName("Summary")
           .WithMetadata(new Wrapper(0, new TeamAttribute("nested")), new TeamAttribute("${team}"));
    }
}`;
  const p = K.makeProject({ files: {
    'Program.cs': 'var app = builder.Build();\napp.MapGroup("/v1").MapOrders();\napp.MapGroup("/v2").MapOrders();\n',
    [routes]: source('orders'),
  } });
  const config = configWith(ownership_attributes);
  let g = await map(p, config);
  for (const prefix of ['/v1', '/v2']) assert.deepEqual(teams(g, `endpoint:GET ${prefix}/summary`), ['team:orders']);
  assert.deepEqual(teams(g, 'endpoint:GET /summary'), []);
  assert.deepEqual(teams(g, `module:${routes}`), ['team:orders']);
  assert.equal(g.node('team:nested'), null);

  writeFileSync(join(p.dir, routes), source('fulfillment'));
  g = await map(p, config);
  for (const prefix of ['/v1', '/v2']) assert.deepEqual(teams(g, `endpoint:GET ${prefix}/summary`), ['team:fulfillment']);
  assert.deepEqual(teams(g, `module:${routes}`), ['team:fulfillment']);
});

test('the config schema validates rule names, argument selectors and team slugs', () => {
  const validate = (rules) => validateArtifact('config', configWith(rules)).valid;
  assert.equal(validate(ownership_attributes), true);
  for (const bad of [{ name: '' }, { argument: 0 }, { name: 'Team', argument: -1 }, { name: 'Team', teams: { orders: 'me@example.com' } }]) {
    assert.equal(validate([bad]), false, JSON.stringify(bad));
  }
});

test('a qualified rule matches the short attribute written under a using, not another namespace', async () => {
  const { teamReader } = await import('../../../../adapters/language/generic/dotnet-ownership.mjs');
  const read = teamReader([{ name: 'Acme.Attributes.Team' }]);
  const marker = (name) => [{ name, args: { positional: ['"payments"'], named: {} }, line: 3 }];
  assert.deepEqual([...read(marker('Team')).keys()], ['payments']);
  assert.deepEqual([...read(marker('Acme.Attributes.TeamAttribute')).keys()], ['payments']);
  assert.deepEqual([...read(marker('Other.Team')).keys()], []);
});

test('without a team map, an enum member names the team', async () => {
  const { teamReader } = await import('../../../../adapters/language/generic/dotnet-ownership.mjs');
  const read = teamReader([{ name: 'Team' }]);
  assert.deepEqual([...read([{ name: 'Team', args: { positional: ['PlatformTeam.HqCore'], named: {} }, line: 1 }]).keys()], ['HqCore']);
  assert.deepEqual([...read([{ name: 'Team', args: { positional: ['Owners()'], named: {} }, line: 1 }]).keys()], []);
});
