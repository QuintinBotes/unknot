// The build unit is the default module for compiled languages (#74): a .NET project, a Maven or
// Gradle module or a crate is one module of the decomposition, and its files are the drill-down.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { analyse } from '../../golden/_harness.mjs';

const { decompose } = await import('../../../runtime/decompose/index.mjs');
const { sizeBandFor } = await import('../../../runtime/decompose/candidates.mjs');
const { run: graphCli } = await import('../../../runtime/cli/commands/graph.mjs');
const { parseArgs } = await import('../../../runtime/cli/util.mjs');

async function run(name, { config = {}, extra = {} } = {}) {
  const r = await analyse(name, { config, extra, skipDiagnose: true });
  return { ...r, out: await decompose(r.ctx, { config: r.config, dryRun: true }) };
}

const NAMES = ['Shop.Catalog', 'Shop.Orders', 'Shop.Web'];
const UNITS = NAMES.map((n) => `package:src/${n}/${n}.csproj`);
const shop = await run('dotnet-projects');

test('scenario 1: a C# repository of three projects has exactly three modules, one per project', () => {
  assert.equal(shop.out.analyses.backend.modules, 3);
  assert.deepEqual(shop.out.analyses.backend.units, UNITS);
  assert.equal(shop.out.analyses.backend.files, 12);
});

test('scenario 2: each candidate is named after the projects it contains', () => {
  assert.ok(shop.out.details.length >= 1);
  for (const d of shop.out.details) {
    assert.equal(d.candidate.name_basis, 'build_unit');
    const names = d.candidate.units.map((u) => u.name);
    assert.ok(names.every((n) => NAMES.includes(n)), JSON.stringify(d.candidate.units));
    assert.equal(d.candidate.name, names.join(' + '));
  }
});

test('scenario 3: a module lists its member files, in the record and in graph node', async () => {
  const d = shop.out.details[0];
  for (const u of d.candidate.units) {
    assert.equal(u.kind, 'build_unit');
    assert.ok(u.files.length === 4 && u.files.every((f) => f.startsWith(`module:src/${u.name}/`)), JSON.stringify(u));
    for (const f of u.files) assert.ok(d.candidate.modules.includes(f));
  }
  const { positional, flags } = parseArgs(['node', 'package:src/Shop.Orders/Shop.Orders.csproj', '--cwd', shop.dir]);
  let out = '';
  const w = process.stdout.write;
  process.stdout.write = (c) => { out += c; return true; };
  try { await graphCli({ positional, flags }); } finally { process.stdout.write = w; }
  const files = JSON.parse(out).out.filter((e) => e.type === 'CONTAINS').map((e) => e.dst).sort();
  assert.deepEqual(files, [0, 1, 2, 3].map((i) => `module:src/Shop.Orders/Order${i}.cs`));
});

test('scenario 4: without a configured size band the band is derived from the number of modules and printed', () => {
  assert.deepEqual(sizeBandFor(100), [5, 20]);
  assert.deepEqual(sizeBandFor(30000), [87, 346]);
  assert.ok(shop.out.details[0].heuristics_used.includes('size_band=2-3 (derived from 3 modules)'), JSON.stringify(shop.out.details[0].heuristics_used));
});

test('scenario 5: a configured size band is used unchanged', async () => {
  const r = await run('dotnet-projects', { config: { decomposition: { size_band: [3, 9] } } });
  assert.ok(r.out.details[0].heuristics_used.includes('size_band=3-9'), JSON.stringify(r.out.details[0].heuristics_used));
});

test('scenario 6: a JavaScript repository keeps one module per file', async () => {
  const r = await run('modular-monolith');
  assert.equal(r.out.analyses.backend.units, undefined);
  for (const d of r.out.details) {
    assert.equal(d.candidate.units, undefined);
    assert.notEqual(d.candidate.name_basis, 'build_unit');
  }
});

test('a repository of one or two projects keeps one module per file', async () => {
  const r = await run('equivalent-csharp');
  assert.equal(r.out.analyses.backend.units, undefined);
});

test('a file in no project stays its own module, and the record says which', async () => {
  const seed = 'using Shop.Orders;\nnamespace Shop.Tools\n{\n    public class Seed\n    {\n        Order0 o;\n    }\n}\n';
  const r = await run('dotnet-projects', { extra: { 'tools/Seed.cs': seed } });
  assert.deepEqual(r.out.analyses.backend.units, ['module:tools/Seed.cs', ...UNITS]);
  const loose = r.out.details.flatMap((d) => d.candidate.units).find((u) => u.id === 'module:tools/Seed.cs');
  assert.deepEqual(loose, { id: 'module:tools/Seed.cs', name: 'tools/Seed.cs', kind: 'file', files: ['module:tools/Seed.cs'] });
});

test('two projects leave no groups to choose between, so their files stay the modules', async () => {
  const { buildUnits } = await import('../../../runtime/decompose/affinity.mjs');
  const node = (id, attrs = {}) => ({ id, type: id.split(':')[0], attrs });
  const nodes = new Map([['module:a/A.cs', node('module:a/A.cs', { language: 'csharp' })], ['module:b/B.cs', node('module:b/B.cs', { language: 'csharp' })], ['package:A', node('package:A')], ['package:B', node('package:B')]]);
  const graph = { node: (id) => nodes.get(id), in: (id) => [{ from: id === 'module:a/A.cs' ? 'package:A' : 'package:B' }] };
  assert.equal(buildUnits(graph, ['module:a/A.cs', 'module:b/B.cs']), null);
  nodes.set('module:c/C.cs', node('module:c/C.cs', { language: 'csharp' }));
  nodes.set('package:C', node('package:C'));
  const three = { node: graph.node, in: (id) => [{ from: `package:${id.slice(-4, -3)}` }] };
  assert.deepEqual([...buildUnits(three, ['module:a/A.cs', 'module:b/B.cs', 'module:c/C.cs']).files.keys()], ['package:A', 'package:B', 'package:C']);
});

test('a file-module record of a target now decomposed by build unit is reported as replaced', async () => {
  const { supersededBy } = await import('../../../runtime/decompose/records.mjs');
  const old = { id: 'DEC-0001', target: 'backend', fingerprint: 'f1', graph_generation: 2, candidate: { modules: ['module:src/Shop.Orders/Order0.cs'] } };
  const now = { id: 'DEC-0002', target: 'backend', fingerprint: 'f2', graph_generation: 2, candidate: { modules: [], units: [{ id: 'package:Shop.Orders' }] } };
  assert.match(supersededBy(old, [old, now], 2), /now decomposed by build unit \(as in DEC-0002\)/);
  assert.equal(supersededBy(old, [old], 2), null);
  const scoped = { ...old, scope: { entries: ['src/Shop.Orders/**'], matched: 1, total: 12 } };
  assert.equal(supersededBy(scoped, [scoped, now], 2), null);
});

test('a project alone in its community is a candidate, and its own weight counts as cohesion', async () => {
  const admin = (i) => `namespace Shop.Admin\n{\n    public class Screen${i}\n    {\n        ${i ? `Screen${i - 1} s;` : ''}\n    }\n}\n`;
  const r = await run('dotnet-projects', { extra: { 'src/Shop.Admin/Shop.Admin.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', ...Object.fromEntries([0, 1, 2, 3].map((i) => [`src/Shop.Admin/Screen${i}.cs`, admin(i)])) } });
  const alone = r.out.details.find((d) => d.candidate.units.some((u) => u.id === 'package:src/Shop.Admin/Shop.Admin.csproj'));
  assert.ok(alone, JSON.stringify(r.out.details.map((d) => d.candidate.name)));
  assert.deepEqual(alone.candidate.units.map((u) => u.id), ['package:src/Shop.Admin/Shop.Admin.csproj']);
  assert.equal(alone.candidate.metrics['boundary.cohesion'], 1);
});

test('drill-downs match a scoped partition and survive list and prune with correct counts (#338, #388, #404)', async () => {
  const cls = (ns, name, i) => `namespace Shop.Web.${ns}\n{\n    public class ${name}${i}\n    {\n        ${i ? `${name}${i - 1} s;` : ''}\n    }\n}\n`;
  const extra = Object.fromEntries([0, 1, 2, 3].flatMap((i) => [[`src/Shop.Web/Admin/Screen${i}.cs`, cls('Admin', 'Screen', i)], [`src/Shop.Web/Store/Cart${i}.cs`, cls('Store', 'Cart', i)]]));
  extra['ambient/Detached.cs'] = 'namespace Detached { public class Detached {} }\n';
  const big = await run('dotnet-projects', { extra, config: { decomposition: { drill_down_files: 10 } } });
  const web = 'package:src/Shop.Web/Shop.Web.csproj';
  assert.deepEqual(big.out.drill_down.map(({ candidates, ...x }) => x), [{ unit: web, files: 12, command: "unknot decompose 'src/Shop.Web/**'" }]);
  const inner = big.out.details.filter((d) => d.drill_down_of);
  assert.ok(inner.length >= 1 && inner.length === big.out.drill_down[0].candidates, JSON.stringify(big.out.drill_down));
  for (const d of inner) {
    assert.equal(d.drill_down_of, web);
    assert.ok(d.candidate.modules.length < 12 && d.candidate.modules.every((m) => m.startsWith('module:src/Shop.Web/')), JSON.stringify(d.candidate.modules));
  }
  // The same boundaries, with the same fingerprints, as the scoped run the notice names.
  const scoped = await decompose(big.ctx, { config: big.config, scope: ['src/Shop.Web/**'], dryRun: true });
  const fps = (ds) => ds.map((d) => d.fingerprint).sort();
  assert.deepEqual(fps(inner), fps(scoped.details.filter((d) => d.candidate.modules.length < 12)));
  // Under the threshold (the default), the records are the run's own and nothing is drilled into.
  const plain = await decompose(big.ctx, { config: { ...big.config, decomposition: { ...big.config.decomposition, drill_down_files: 1000 } }, dryRun: true });
  assert.equal(plain.drill_down, undefined);
  assert.ok(plain.details.every((d) => !d.drill_down_of));
  assert.deepEqual(fps(plain.details), fps(big.out.details.filter((d) => !d.drill_down_of)));

  const cli = (...args) => execFileSync(process.execPath, ['bin/unknot', 'decompose', ...args, '--cwd', big.dir], { encoding: 'utf8' });
  const summary = cli();
  const listed = JSON.parse(cli('list', '--json'));
  const top = big.out.details.filter((d) => !d.drill_down_of);
  assert.equal(listed.length, top.length + inner.length);
  assert.ok(listed.every((r) => r.superseded === null));
  assert.deepEqual(JSON.parse(cli('prune', '--dry-run', '--json')).removed, []);
  const robust = top.filter((d) => d.candidate.robust).length;
  const backend = big.out.analyses.backend;
  assert.ok(backend.robustness.communities > top.length, 'the fixture must contain an unrecorded singleton community');
  assert.equal(backend.candidates, top.length);
  assert.ok(summary.includes(`backend: 3 build units + 1 standalone file (21 files total), modularity Q=${backend.modularity}, ${robust}/${top.length} top-level candidates robust`));
  const records = listed.map(({ id }) => JSON.parse(cli('show', id, '--json')));
  const webRecord = records.find((r) => r.candidate.units?.some((u) => u.id === web));
  const shown = cli('show', webRecord.id);
  const { modules, units } = webRecord.candidate;
  assert.ok(shown.includes(`(backend, ${modules.length} files across ${units.length} build unit${units.length === 1 ? '' : 's'},`));
  assert.ok(shown.includes(`Scope: everything (${webRecord.scope.matched} of ${webRecord.scope.total} files)`));
  assert.ok(shown.includes(`Candidate name represents ${Math.round(webRecord.candidate.name_share * 100)}% of its files.`));
  assert.ok(cli('--summary', '--dry-run').includes(`  ${modules.length} files  `));
});

test('census test projects do not count as table writers for findings or T2/T3 (#389)', async () => {
  const orders = 'src/Shop.Orders';
  const tests = 'verification/Fixtures';
  const productionFile = `module:${orders}/Writer.cs`;
  const testFile = `module:${tests}/Seeder.cs`;
  const sql = (name, field = '') => `public class ${name} {${field} string Sql = "INSERT INTO writer_probe (id) VALUES (1)"; }\n`;
  const kinds = ['decomposition.shared-table-writers', 'database.multiple-writers'];
  const r = await analyse('dotnet-projects', { only: kinds, extra: {
    [`${orders}/Writer.cs`]: `namespace Shop.Orders { ${sql('Writer', ' Order0 order;')} }\n`,
    [`${tests}/Fixtures.UnitTests.csproj`]: '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
    [`${tests}/Seeder.cs`]: sql('Seeder'),
  } });
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const { default: DB } = await import('../../../runtime/diagnose/detectors/database.mjs');
  const graph = Graph.fromStore(r.ctx.store);
  const table = graph.nodes('table').find((n) => n.name === 'writer_probe').id;
  assert.equal(graph.node(testFile).attrs.is_test, true);
  assert.deepEqual(graph.in(table, 'MUTATES').map((e) => e.from).sort(), [productionFile, testFile].sort());
  assert.deepEqual(r.errors, []);
  assert.ok(r.findings.every((f) => !kinds.includes(f.kind)));

  graph.addNode('function:seed', 'function', { path: graph.node(testFile).path });
  graph.addEdge('CONTAINS', testFile, 'function:seed');
  graph.addEdge('MUTATES', 'function:seed', table);
  const detect = DB.find((d) => d.id === 'database.multiple-writers').detect;
  assert.ok(detect({ graph }).every((f) => f.key !== table));
  graph.node(testFile).attrs.is_test = false;
  assert.ok(detect({ graph }).some((f) => f.key === table));

  const out = await decompose(r.ctx, { config: r.config, scope: [`${orders}/**`], dryRun: true });
  const candidate = out.details.find((d) => d.candidate.modules.includes(productionFile));
  assert.ok(candidate);
  assert.equal(candidate.candidate.metrics['boundary.shared_table_writers'], 0);
  const checks = candidate.readiness.filter((x) => ['T2', 'T3'].includes(x.treatment) && x.kind === 'contraindication' && x.signal === 'boundary.shared_table_writers');
  assert.deepEqual(checks.map(({ treatment, met }) => [treatment, met]), [['T2', false], ['T3', false]]);
});
