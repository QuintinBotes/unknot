import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
const { Graph } = await import('../../../runtime/graph/graph.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');
const { openProject } = await import('../../../runtime/context.mjs');
const { diagnose } = await import('../../../runtime/diagnose/engine.mjs');
const { DEFAULT_CONFIG } = await import('../../../runtime/policy/defaults.mjs');

const p = prov({ source_type: 'ast', extractor: 'test@1.0.0' });
const mod = (path, attrs = {}) => nodeFact('module', path, { path, attrs }, p);

function fixture({ coupled = true } = {}) {
  const facts = [nodeFact('table', 'public.orders', {}, p)];
  for (const m of ['app/orders/a.ts', 'app/orders/c.ts', ...(coupled ? ['app/billing/b.ts'] : [])]) {
    facts.push(mod(m), edgeFact('MUTATES', `module:${m}`, 'table:public.orders', {}, p));
  }
  for (let i = 0; i < 5; i++) {
    facts.push(mod(`app/billing/x${i}.ts`));
    if (coupled) facts.push(edgeFact('IMPORTS', `module:app/billing/x${i}.ts`, 'module:app/orders/c.ts', {}, p));
  }
  facts.push(mod('src/features/cart/ui.tsx', { language: 'typescript' }));
  for (let i = 0; i < 3; i++) {
    facts.push(mod(`src/features/checkout/m${i}.tsx`, { language: 'typescript' }));
    if (coupled) facts.push(edgeFact('IMPORTS', 'module:src/features/cart/ui.tsx', `module:src/features/checkout/m${i}.tsx`, {}, p));
  }
  return Graph.fromFacts(facts);
}

test('decomposition and frontend detectors fire on coupling and stay quiet without it', async () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const config = structuredClone(DEFAULT_CONFIG);
  const hot = await diagnose(ctx, { config, graph: fixture(), only: ['decomposition', 'frontend'] });
  assert.deepEqual(hot.errors, []);
  const kinds = hot.findings.map((f) => f.kind).sort();
  assert.ok(kinds.includes('decomposition.shared-table-writers'), kinds.join());
  assert.ok(kinds.includes('decomposition.misplaced-module'), kinds.join());
  assert.ok(kinds.includes('frontend.cross-feature-imports'), kinds.join());
  for (const f of hot.findings) assert.ok(f.alternatives.some((a) => a.id === 'retain'));

  const ctx2 = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const cold = await diagnose(ctx2, { config, graph: fixture({ coupled: false }), only: ['decomposition', 'frontend'] });
  assert.deepEqual(cold.errors, []);
  assert.deepEqual(cold.findings.map((f) => f.kind), [], 'expected non-findings (spec 26.3)');
});

test('a file directly in a Feature-Sliced Design layer folder is no slice, so a barrel is not a feature', async () => {
  const { featureOf, fsdOf } = await import('../../../runtime/decompose/frontend.mjs');
  assert.equal(featureOf('src/entities/index.ts'), null);
  assert.equal(featureOf('pkg/modules/billing/src/pages/Layout.tsx'), 'modules/billing');
  assert.equal(featureOf('src/entities/user/model.ts'), 'entities/user');
  assert.deepEqual(fsdOf('src/pages/__root.tsx'), { layer: 'pages', rank: 2, slice: null }, 'the layer still counts for upward imports');

  const facts = [mod('src/entities/index.ts', { language: 'typescript' })];
  for (let i = 0; i < 3; i++) {
    facts.push(mod(`src/features/cart/m${i}.tsx`, { language: 'typescript' }), edgeFact('IMPORTS', `module:src/features/cart/m${i}.tsx`, 'module:src/entities/index.ts', {}, p));
  }
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const r = await diagnose(ctx, { config: structuredClone(DEFAULT_CONFIG), graph: Graph.fromFacts(facts), only: ['frontend'] });
  assert.deepEqual(r.findings.filter((f) => f.kind === 'frontend.cross-feature-imports').map((f) => f.title), []);
});
