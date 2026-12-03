import assert from 'node:assert/strict';
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { architectureViews, renderViewPage } from '../../../runtime/artifacts/architecture.mjs';
import { edge, mod, node } from '../../fixtures/artifacts/systems.mjs';

after(() => K.cleanup());

const files = {
  'billing/invoice.js': 'export const invoice = 1;\n',
  'billing/tax.js': 'export const tax = 1;\n',
  'shipping/label.js': 'export const label = 1;\n',
  'catalog/item.js': 'export const item = 1;\n',
  '.github/CODEOWNERS': 'billing/ @acme/payments\nshipping/ @acme/logistics\n',
};

/** Four commits change billing and shipping together; catalog changes alone, by one author. */
function history(dir) {
  const edit = (paths, email) => {
    for (const p of paths) appendFileSync(join(dir, p), '// change\n');
    K.git(dir, '-c', `user.email=${email}`, 'commit', '-qm', 'edit', '--', ...paths);
  };
  for (let i = 0; i < 4; i++) {
    edit(['billing/invoice.js', 'shipping/label.js'], `dev${i}@example.test`);
    edit(['catalog/item.js'], 'solo@example.test');
  }
}

async function viewOf(p) {
  const config = K.cfg({ decomposition: { min_shared_commits: 2, history_min_commits: 0 } });
  await mapRepository(p.ctx, { config, configDigest: K.canonical.digest(config) });
  return architectureViews(Graph.fromStore(p.ctx.store)).views.team_ownership;
}

test('team view: CODEOWNERS owners per component, the cross-team co-change pair, history fallback without e-mails', async () => {
  const p = K.makeProject({ files });
  history(p.dir);
  const v = await viewOf(p);
  const owner = Object.fromEntries(v.components.map((c) => [c.component, [c.owner, c.owner_source]]));
  assert.deepEqual(owner.billing, ['@acme/payments', 'declared']);
  assert.deepEqual(owner.shipping, ['@acme/logistics', 'declared']);
  // No CODEOWNERS rule covers catalog: its top window author owns it, as a pseudonym.
  assert.equal(owner.catalog[1], 'history');
  assert.match(owner.catalog[0], /^email:[0-9a-f]{16}$/);
  assert.deepEqual(v.cross_team_pairs.map(({ a, a_owner, b, b_owner }) => [a, a_owner, b, b_owner]),
    [['billing', '@acme/payments', 'shipping', '@acme/logistics']]);
  assert.ok(v.cross_team_pairs[0].weight >= 4);
  const page = renderViewPage('team_ownership', v);
  assert.match(page, /Cross-team: billing owned by @acme\/payments changes with shipping owned by @acme\/logistics/);
  assert.match(v.mermaid, /-\.->\|"co-change \d+"\|/);
  assert.ok(v.components.every((c) => c.knowledge_loss && c.knowledge_loss.files === 0));
  const out = JSON.stringify(v) + page;
  for (let i = 0; i < 4; i++) assert.ok(!out.includes(`dev${i}@example.test`));
  assert.ok(!out.includes('solo@example.test'));
});

test('team view: without CODEOWNERS every component falls back to its top window author', async () => {
  const p = K.makeProject({ files });
  rmSync(join(p.dir, '.github/CODEOWNERS'));
  K.git(p.dir, 'commit', '-qam', 'drop owners');
  history(p.dir);
  const v = await viewOf(p);
  const dirs = v.components.filter((c) => c.component !== '(root)');
  assert.deepEqual(dirs.map((c) => c.component).sort(), ['billing', 'catalog', 'shipping', 'src']);
  assert.ok(dirs.every((c) => c.owner_source === 'history' && /^email:[0-9a-f]{16}$/.test(c.owner)));
});

test('team view: a catalog entity owns the modules under its code root; in-component tests co-change for it; inactive authors are knowledge loss', () => {
  const g = Graph.fromFacts([
    mod('svc/orders/a.ts', { inactive_contributors: 2 }), mod('svc/orders/b.ts', { effective_contributors: 1 }), mod('svc/users/c.ts'),
    node('service', 'orders', { name: 'orders', attrs: { code_root: 'svc/orders' } }),
    node('team', 'sales', { name: 'sales' }), node('team', 'identity', { name: 'identity' }),
    edge('OWNED_BY', 'service:orders', 'team:sales'), edge('OWNED_BY', 'module:svc/users/c.ts', 'team:identity'),
    edge('CO_CHANGES', 'module:svc/orders/a.ts', 'module:svc/users/c.ts', { shared: 12, degree: 0.5 }),
    // A test inside a component counts for it; a top-level test directory is no component.
    mod('svc/users/c.test.ts', { is_test: true }), mod('tests/e2e.ts', { is_test: true }),
    edge('CO_CHANGES', 'module:svc/orders/b.ts', 'module:svc/users/c.test.ts', { shared: 3, degree: 0.5 }),
    edge('CO_CHANGES', 'module:svc/orders/b.ts', 'module:tests/e2e.ts', { shared: 7, degree: 0.5 }),
  ]);
  const v = architectureViews(g).views.team_ownership;
  assert.deepEqual(v.components.map((c) => [c.component, c.owner, c.knowledge_loss.files]), [['svc/orders', 'sales', 1], ['svc/users', 'identity', 0]]);
  assert.deepEqual(v.cross_team_pairs, [{ a: 'svc/orders', a_owner: 'sales', b: 'svc/users', b_owner: 'identity', weight: 15 }]);
});
