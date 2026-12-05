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
  const roots = new Set(['src', 'pkg/modules/billing/src']);
  assert.equal(featureOf('src/entities/index.ts', roots), null);
  assert.equal(featureOf('pkg/modules/billing/src/pages/Layout.tsx', roots), 'modules/billing');
  assert.equal(featureOf('src/entities/user/model.ts', roots), 'entities/user');
  assert.deepEqual(fsdOf('src/pages/__root.tsx', roots), { root: 'src', layer: 'pages', rank: 2, slice: null }, 'the layer still counts for upward imports');

  // `src/app` makes `src` an FSD root, so `entities` is a layer here.
  const facts = [mod('src/entities/index.ts', { language: 'typescript' }), mod('src/app/main.tsx', { language: 'typescript' })];
  for (let i = 0; i < 3; i++) {
    facts.push(mod(`src/features/cart/m${i}.tsx`, { language: 'typescript' }), edgeFact('IMPORTS', `module:src/features/cart/m${i}.tsx`, 'module:src/entities/index.ts', {}, p));
  }
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const r = await diagnose(ctx, { config: structuredClone(DEFAULT_CONFIG), graph: Graph.fromFacts(facts), only: ['frontend'] });
  assert.deepEqual(r.findings.filter((f) => f.kind === 'frontend.cross-feature-imports').map((f) => f.title), []);
});

const ts = (path) => mod(path, { language: 'typescript' });
const imports = (from, to) => edgeFact('IMPORTS', `module:${from}`, `module:${to}`, {}, p);

test('a folder is a Feature-Sliced Design layer only inside an FSD root', async () => {
  const { fsdRoots, fsdOf } = await import('../../../runtime/decompose/frontend.mjs');
  const roots = fsdRoots(['web/src/app/main.tsx', 'web/src/pages/home/ui.tsx', 'web/src/shared/ui/button.tsx', 'lib/pages/a.ts', 'lib/entities/b.ts', 'web/src/features.ts']);
  assert.deepEqual([...roots], ['web/src'], 'three layer folders make a root; two, or a file named like a layer, do not');
  assert.equal(fsdOf('lib/pages/a.ts', roots), null);
  assert.equal(fsdOf('web/src/pages/home/ui.tsx', roots).layer, 'pages');
});

test('layer-named folders across packages without an FSD root give no layer violation (#594)', async () => {
  const facts = [
    ts('packages/shell/src/modules/app/index.ts'),
    ts('packages/routes/src/pages/root.tsx'),
    ts('packages/ui/src/hooks/entities/useList.ts'),
    imports('packages/routes/src/pages/root.tsx', 'packages/shell/src/modules/app/index.ts'),
    imports('packages/ui/src/hooks/entities/useList.ts', 'packages/shell/src/modules/app/index.ts'),
  ];
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const r = await diagnose(ctx, { config: structuredClone(DEFAULT_CONFIG), graph: Graph.fromFacts(facts), only: ['frontend'] });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.findings.filter((f) => f.kind === 'frontend.layer-violation').map((f) => f.title), []);
});

test('an upward import inside one FSD root is a layer violation; across two roots it is not (#594)', async () => {
  const facts = [];
  for (const pkg of ['packages/a/src', 'packages/b/src']) {
    facts.push(ts(`${pkg}/app/main.tsx`), ts(`${pkg}/pages/home/ui.tsx`), ts(`${pkg}/features/cart/ui.tsx`), ts(`${pkg}/shared/ui/button.tsx`));
  }
  facts.push(imports('packages/a/src/shared/ui/button.tsx', 'packages/a/src/features/cart/ui.tsx'));
  facts.push(imports('packages/b/src/shared/ui/button.tsx', 'packages/a/src/pages/home/ui.tsx'));
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const r = await diagnose(ctx, { config: structuredClone(DEFAULT_CONFIG), graph: Graph.fromFacts(facts), only: ['frontend'] });
  const found = r.findings.filter((f) => f.kind === 'frontend.layer-violation');
  assert.equal(found.length, 1);
  assert.equal(found[0].title, '1 import(s) point upward across Feature-Sliced Design layers');
  assert.deepEqual(found[0].evidence.map((e) => e.summary), ['shared → features: packages/a/src/features/cart/ui.tsx']);
});
