import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse } from '../../golden/_harness.mjs';
import { toolingPackages } from '../../../runtime/decompose/tooling.mjs';
import { testSet } from '../../../runtime/graph/derived.mjs';
import { decompose } from '../../../runtime/decompose/index.mjs';
import detectors from '../../../runtime/diagnose/detectors/module.mjs';
import { rankHubs } from '../../../runtime/graph/algorithms.mjs';
import { collapseBarrels, importWeight } from '../../../runtime/graph/barrels.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

const bin = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));
const orders = 'module:packages/orders/src/';
const app = 'module:packages/app/src/';
let fixture;

before(async () => {
  fixture = await analyse('typescript-barrels', { skipDiagnose: true });
});
after(() => fixture?.ctx.store.close());

function cli(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args, '--cwd', fixture.dir], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  return stdout;
}

test('hubs attribute named, aliased and namespace imports through barrels to real modules', () => {
  const raw = Graph.fromStore(fixture.ctx.store);
  const index = `${orders}index.ts`;
  const get = `${orders}get-order.ts`;
  const format = `${orders}format-order.ts`;
  assert.equal(raw.node(index).attrs.barrel, true);
  assert.equal(raw.node(`${orders}public.ts`).attrs.barrel, true);
  assert.equal(raw.node(`${app}orders-page.ts`).attrs.barrel, undefined);
  assert.ok(raw.out(`${app}orders-report.ts`, 'IMPORTS').some((e) => e.to === index));
  assert.ok(raw.out(index, 'IMPORTS').some((e) => e.to === `${orders}public.ts`));

  const imports = collapseBarrels(raw);
  assert.deepEqual(imports.out(`${app}orders-report.ts`, 'IMPORTS').map((e) => e.to), [get]);
  assert.deepEqual(imports.out(`${app}orders-page.ts`, 'IMPORTS').map((e) => e.to), [get]);
  const namespaceImports = imports.out(`${app}namespace.ts`, 'IMPORTS');
  assert.deepEqual(namespaceImports.map((e) => e.to).sort(), [format, get]);
  assert.deepEqual(namespaceImports.map(importWeight), [0.5, 0.5]);
  assert.equal(new Set(namespaceImports.map((e) => e.id)).size, 2);
  const hubs = JSON.parse(cli('graph', 'hubs', '--json'));
  assert.equal(hubs.barrels_collapsed, 2);
  assert.deepEqual(hubs.fan_in.slice(0, 2), [{ id: get, n: 4 }, { id: format, n: 2 }]);
  assert.ok([...hubs.fan_in, ...hubs.fan_out].every(({ id }) => !raw.node(id).attrs.barrel));
  assert.match(cli('graph', 'hubs'), /Collapsed 2 re-export barrels\./);

  const source = JSON.parse(cli('graph', 'hubs', '--no-tests', '--json'));
  assert.equal(source.barrels_collapsed, 2);
  assert.equal(source.fan_in[0].n, 3);
  const within = JSON.parse(cli('graph', 'hubs', 'packages/orders', '--within', '--no-tests', '--json'));
  assert.equal(within.barrels_collapsed, 2);
  assert.deepEqual(within.fan_in, [{ id: format, n: 1 }]);

  const detector = detectors.find((d) => d.id === 'module.hub-module');
  const findings = detector.detect({ graph: raw, options: { fan_in: 3, fan_out: 1 } });
  assert.deepEqual(findings.map((f) => f.scope), [['packages/orders/src/get-order.ts']]);
});

test('stored hubs replace old same-generation cache entries and reuse the collapsed ranking', () => {
  const store = fixture.ctx.store;
  const key = 'graph:hubs:all';
  const generation = store.meta('generation');
  store.meta(key, JSON.stringify({ version: 1, generation, hubs: { fan_in: [], fan_out: [] } }));
  const hubs = JSON.parse(cli('graph', 'hubs', '--json'));
  assert.equal(hubs.barrels_collapsed, 2);
  assert.deepEqual(hubs.fan_in[0], { id: `${orders}get-order.ts`, n: 4 });
  const cached = store.meta(key);
  assert.deepEqual(JSON.parse(cached).hubs, hubs);
  assert.deepEqual(JSON.parse(cli('graph', 'hubs', '--limit', '1', '--json')).fan_in, hubs.fan_in.slice(0, 1));
  assert.equal(store.meta(key), cached);
});

test('decompose reports excluded workspace tooling and keeps the application candidates', () => {
  const out = JSON.parse(cli('decompose', '--dry-run', '--json', '--full'));
  assert.deepEqual(out.excluded_tooling, ['packages/tooling']);
  const ordersRecord = out.details.find((r) => r.candidate.modules.includes(`${orders}get-order.ts`));
  assert.equal(ordersRecord.candidate.metrics['module.consumers'], 4);
  for (const id of [`${orders}index.ts`, `${orders}public.ts`]) {
    assert.ok(ordersRecord.candidate.modules.includes(id));
    assert.ok(ordersRecord.first_slice.scope.include.includes(id.slice(7)));
    assert.equal(out.details.filter((r) => r.candidate.modules.includes(id)).length, 1);
  }
  const modules = out.details.flatMap((r) => r.candidate.modules);
  assert.ok(modules.includes(`${orders}get-order.ts`));
  assert.ok(modules.some((id) => id.startsWith(app)));
  assert.ok(modules.every((id) => !id.startsWith('module:packages/tooling/')));
  const scoped = JSON.parse(cli('decompose', 'packages/tooling', '--dry-run', '--json'));
  assert.deepEqual(scoped.excluded_tooling, ['packages/tooling']);
  assert.deepEqual(scoped.recommendations, []);
  assert.match(cli('decompose', '--dry-run', '--summary'), /Excluded tooling packages: packages\/tooling/);
});

test('public barrels preserve module counts, package candidates and cross-package coupling', async () => {
  const { ctx, config } = await analyse('modular-monolith', { skipDiagnose: true });
  try {
    const raw = Graph.fromStore(ctx.store);
    const invoice = 'module:packages/billing/src/invoice.ts';
    const [barrelImport] = raw.out(invoice, 'IMPORTS').filter((e) => e.to === `${orders}index.ts`);
    const resolved = collapseBarrels(raw).out(invoice, 'IMPORTS').filter((e) => e.to.startsWith(orders));
    assert.deepEqual(resolved.map((e) => [e.to, importWeight(e)]), [
      [`${orders}model.ts`, 1], [`${orders}total.ts`, 1],
    ]);
    assert.equal(resolved.reduce((sum, e) => sum + importWeight(e), 0), importWeight(barrelImport));

    const out = await decompose(ctx, { config, dryRun: true });
    assert.equal(out.analyses.backend.modules, 8);
    assert.equal(out.analyses.backend.top_coupling.length, 3);
    assert.deepEqual(out.details.map((r) => r.candidate.modules).sort(), [
      ['module:packages/billing/src/index.ts', invoice],
      ['create.ts', 'index.ts', 'model.ts', 'total.ts'].map((file) => orders + file),
      ['module:packages/shared/src/index.ts', 'module:packages/shared/src/money.ts'],
    ]);
    for (const record of out.details) {
      assert.equal(record.confidence, 'medium');
      assert.ok(record.candidate.metrics['boundary.coupling'] > 0);
      assert.ok(record.heuristics_used.some((h) => h.endsWith('(derived from 8 modules)')));
    }
  } finally {
    ctx.store.close();
  }
});

test('pnpm excludes entry points used by devDependencies, test and config files, and preserves production imports', async () => {
  const { ctx, config } = await analyse('typescript-barrels', { skipDiagnose: true, extra: {
    'package.json': '{"private":true}',
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/tooling/package.json': '{"name":"@fixture/tooling","private":true,"main":"./index.ts","exports":"./index.ts"}',
    'packages/app/package.json': '{"name":"@fixture/app","private":true,"devDependencies":{"@fixture/tooling":"workspace:*"}}',
    'packages/app/eslint.config.ts': "export { rules } from '@fixture/tooling';",
    'packages/app/src/tooling.test.ts': "import { rules } from '@fixture/tooling'; export const check = () => rules;",
    'packages/tooling/index.ts': "export * from './eslint.config';",
    'packages/tooling/setupTests.ts': 'export const setupTests = () => {};',
    'packages/ts-settings/package.json': '{"name":"@fixture/ts-settings","private":true}',
    'packages/ts-settings/tsconfig.json': '{"compilerOptions":{"strict":true}}',
    'packages/settings/package.json': '{"name":"@fixture/settings","private":true,"exports":"./index.ts"}',
    'packages/settings/index.ts': "export { flags } from './flags.config';",
    'packages/settings/flags.config.ts': 'export const flags = { enabled: true };',
    'packages/app/src/settings.ts': "import { flags } from '@fixture/settings';\nexport const appSettings = flags;",
  } });
  try {
    const graph = Graph.fromStore(ctx.store);
    const toolingEntry = 'module:packages/tooling/index.ts';
    for (const from of ['module:packages/app/eslint.config.ts', `${app}tooling.test.ts`]) {
      assert.ok(graph.out(from, 'IMPORTS').some((e) => e.to === toolingEntry));
    }
    const excluded = toolingPackages(graph, testSet(graph));
    assert.deepEqual(excluded.packages.map((p) => p.attrs.dir), ['packages/tooling', 'packages/ts-settings']);
    assert.ok(!excluded.modules.has('module:packages/settings/flags.config.ts'));
    const scoped = await decompose(ctx, { config, scope: ['packages/ts-settings'], dryRun: true });
    assert.deepEqual(scoped.excluded_tooling, ['packages/ts-settings']);
    assert.deepEqual(scoped.recommendations, []);
  } finally {
    ctx.store.close();
  }
});

test('a private test-helper package imported only from e2e config and tests is tooling (#463)', async () => {
  const extra = (production) => ({
    'package.json': '{"private":true,"workspaces":["packages/*"]}',
    'packages/test-tools/package.json': '{"name":"@fixture/test-tools","private":true,"exports":{"./vitest":"./vitest/index.ts"}}',
    'packages/test-tools/vitest/index.ts': "export { render } from './render';",
    'packages/test-tools/vitest/render.ts': 'export const render = () => null;',
    // Declared a runtime dependency by mistake, as monorepos often do: only an import protects it.
    'packages/app/package.json': '{"name":"@fixture/app","private":true,"dependencies":{"@fixture/test-tools":"*","@fixture/cli":"*"},"devDependencies":{"@fixture/dev-cli":"*"}}',
    'packages/dev-cli/package.json': '{"name":"@fixture/dev-cli","private":true}',
    'packages/dev-cli/src/report.ts': "import { render } from '@fixture/test-tools/vitest'; export const report = render;",
    'packages/app/e2e/config.ts': "import { render } from '@fixture/test-tools/vitest'; export const config = { render };",
    'packages/app/src/page.test.ts': "import { render } from '@fixture/test-tools/vitest'; export const t = render;",
    ...(production && { 'packages/app/src/page.ts': "import { render } from '@fixture/test-tools/vitest'; export const page = render;" }),
  });
  for (const production of [false, true]) {
    const { ctx } = await analyse('typescript-barrels', { skipDiagnose: true, extra: extra(production) });
    try {
      const graph = Graph.fromStore(ctx.store);
      const dirs = toolingPackages(graph, testSet(graph)).packages.map((p) => p.attrs.dir);
      assert.equal(dirs.includes('packages/test-tools'), !production, `production importer: ${production}`);
    } finally {
      ctx.store.close();
    }
  }
});

test('a test package used through a build CLI that only a package script runs is tooling (#474)', async () => {
  const extra = ({ production = false, start = false } = {}) => ({
    // The workspace root declares the CLI as a runtime dependency; the root is never shipped.
    'package.json': '{"private":true,"workspaces":["packages/*"],"dependencies":{"@fixture/builder":"*"}}',
    'packages/test-tools/package.json': '{"name":"@fixture/test-tools","private":true,"exports":{"./vitest":"./vitest/index.ts"}}',
    'packages/test-tools/vitest/index.ts': 'export const render = () => null;',
    'packages/builder/package.json': '{"name":"@fixture/builder","private":true}',
    'packages/builder/src/coverage.ts': "import { render } from '@fixture/test-tools/vitest'; export const coverage = render;",
    'packages/metrics/package.json': `{"name":"@fixture/metrics","private":true,"dependencies":{"@fixture/builder":"*"},"scripts":{"${start ? 'start' : 'gen:routes'}":"yarn tsx ./src/gen.ts"}}`,
    'packages/metrics/src/gen.ts': "import { coverage } from '@fixture/builder/src/coverage'; export const gen = coverage;",
    'packages/metrics/src/index.ts': 'export const metrics = 1;',
    ...(production && { 'packages/metrics/src/report.ts': "import { coverage } from '@fixture/builder/src/coverage'; export const report = coverage;" }),
  });
  for (const [options, excluded] of [[{}, true], [{ production: true }, false], [{ start: true }, false]]) {
    const { ctx } = await analyse('typescript-barrels', { skipDiagnose: true, extra: extra(options) });
    try {
      const graph = Graph.fromStore(ctx.store);
      assert.ok(graph.out('module:packages/metrics/src/gen.ts', 'IMPORTS').length, 'the script entry imports the CLI');
      const dirs = toolingPackages(graph, testSet(graph)).packages.map((p) => p.attrs.dir);
      assert.equal(dirs.includes('packages/test-tools'), excluded, JSON.stringify(options));
      assert.equal(dirs.includes('packages/builder'), excluded, `the CLI is a development tool: ${JSON.stringify(options)}`);
      assert.ok(!dirs.includes('packages/metrics'), 'a package with production code stays a candidate');
    } finally {
      ctx.store.close();
    }
  }
});

test('production path aliases, relative imports and runtime dependencies protect entryless packages', async () => {
  const { ctx } = await analyse('typescript-barrels', { skipDiagnose: true, extra: {
    'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@rules":["packages/alias-rules/eslint.config.ts"]}}}',
    'packages/alias-rules/package.json': '{"name":"@fixture/alias-rules","private":true}',
    'packages/alias-rules/eslint.config.ts': 'export const rules = { enabled: true };',
    'packages/relative-rules/package.json': '{"name":"@fixture/relative-rules","private":true}',
    'packages/relative-rules/vitest.config.ts': 'export const settings = { enabled: true };',
    'packages/runtime-rules/package.json': '{"name":"@fixture/runtime-rules","private":true}',
    'packages/runtime-rules/eslint.config.ts': 'export const settings = { enabled: true };',
    'packages/named-rules/package.json': '{"name":"@fixture/named-rules","private":true}',
    'packages/named-rules/tsconfig.json': '{"compilerOptions":{"strict":true}}',
    'packages/app/package.json': '{"name":"@fixture/app","dependencies":{"@fixture/orders":"workspace:*","@fixture/runtime-rules":"workspace:*"}}',
    'packages/app/src/rules.ts': "import { rules } from '@rules';\nimport { settings } from '../../relative-rules/vitest.config';\nimport config from '@fixture/named-rules/tsconfig.json';\nexport const combined = [rules, settings, config];",
  } });
  try {
    const graph = Graph.fromStore(ctx.store);
    assert.deepEqual(graph.out(`${app}rules.ts`, 'IMPORTS').map((e) => e.to).sort(), [
      'dependency:@fixture/named-rules', 'module:packages/alias-rules/eslint.config.ts', 'module:packages/relative-rules/vitest.config.ts',
    ]);
    const excluded = toolingPackages(graph, testSet(graph));
    assert.deepEqual(excluded.packages.map((p) => p.attrs.dir), ['packages/tooling']);
  } finally {
    ctx.store.close();
  }
});

test('a config directory and config-loader name can belong to a production candidate', async () => {
  const { ctx, config } = await analyse('typescript-barrels', { skipDiagnose: true, extra: {
    'packages/app-config/package.json': '{"name":"@fixture/app-config","private":true}',
    'packages/app-config/config/config-loader.ts': "import { defaults } from './config-defaults';\nexport const load = () => defaults;",
    'packages/app-config/config/config-defaults.ts': 'export const defaults = { enabled: true };',
    'packages/app/src/app-settings.ts': "import { load } from '../../app-config/config/config-loader';\nexport const settings = load();",
    'packages/local-settings/package.json': '{"name":"@fixture/local-settings","private":true}',
    'packages/local-settings/config/config-loader.ts': "import { defaults } from './config-defaults';\nexport const load = () => defaults;",
    'packages/local-settings/config/config-defaults.ts': 'export const defaults = { enabled: true };',
  } });
  try {
    const packages = ['packages/app-config', 'packages/local-settings'];
    const out = await decompose(ctx, { config, scope: packages, dryRun: true });
    for (const dir of packages) {
      assert.ok(!out.excluded_tooling?.includes(dir));
      assert.ok(out.details.some((r) => r.candidate.modules.includes(`module:${dir}/config/config-loader.ts`)));
    }
  } finally {
    ctx.store.close();
  }
});

test('a two-barrel cycle preserves the importer edge when it has no terminal target', async () => {
  const { ctx } = await analyse('typescript-barrels', { skipDiagnose: true, extra: {
    'packages/orders/src/cycle-a.ts': "export * from './cycle-b';",
    'packages/orders/src/cycle-b.ts': "export * from './cycle-a';",
    'packages/app/src/cycle.ts': "import * as cycle from '../../orders/src/cycle-a';\nexport const cyclic = () => cycle;",
  } });
  try {
    const raw = Graph.fromStore(ctx.store);
    const a = `${orders}cycle-a.ts`;
    const b = `${orders}cycle-b.ts`;
    const importer = `${app}cycle.ts`;
    assert.equal(raw.node(a).attrs.barrel, true);
    assert.equal(raw.node(b).attrs.barrel, true);
    assert.equal(raw.out(a, 'IMPORTS')[0].to, b);
    assert.equal(raw.out(b, 'IMPORTS')[0].to, a);
    const [edge] = raw.out(importer, 'IMPORTS');
    assert.equal(edge.to, a);
    assert.deepEqual(collapseBarrels(raw).out(importer, 'IMPORTS'), [edge]);
    const hubs = rankHubs(raw);
    assert.deepEqual(hubs.fan_out.find((row) => row.id === importer), { id: importer, n: 1 });
    assert.ok([...hubs.fan_in, ...hubs.fan_out].every(({ id }) => id !== a && id !== b));
  } finally {
    ctx.store.close();
  }
});
