import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyse } from '../../golden/_harness.mjs';

const { decompose } = await import('../../../runtime/decompose/index.mjs');
const { typeAffinity } = await import('../../../runtime/decompose/drill-down.mjs');
const { readEvents } = await import('../../../runtime/state/ledger.mjs');
const { Graph } = await import('../../../runtime/graph/graph.mjs');
const { storedHubs } = await import('../../../runtime/graph/hubs.mjs');
const { TOOLS } = await import('../../../runtime/mcp/tools.mjs');

const cli = (dir, ...args) => execFileSync(process.execPath, ['bin/unknot', ...args, '--cwd', dir], { encoding: 'utf8' });
const id = (path) => `module:${path}`;

test('#394: shared-kernel selectors remove affinity and hub edges and summaries suggest remaining hub findings', async () => {
  const kernel = ['probe/kernel.js', 'probe/support/guard.js', 'probe/ns/Platform.cs'].map(id).sort();
  const hub = id('probe/hub.js');
  const r = await analyse('shared-entities', {
    only: ['module'],
    config: {
      detectors: { 'module.hub-module': { fan_in: 1, fan_out: 1 } },
      decomposition: { shared_kernel: [kernel[0], 'probe/support/**', 'ns:Shop.Platform'] },
    },
    extra: {
      'probe/kernel.js': "import './hub.js';\nexport const flag = 1;\n",
      'probe/support/guard.js': "import '../hub.js';\nexport const guard = 1;\n",
      'probe/hub.js': "import './kernel.js';\nimport './support/guard.js';\nimport './main.js';\nexport const hub = 1;\n",
      'probe/main.js': "import './hub.js';\nexport const main = 1;\n",
      'probe/ns/Platform.cs': 'namespace Shop.Platform.Core { public class Platform {} }\n',
      'probe/ns/Platformish.cs': 'namespace Shop.Platformish { public class Platformish {} }\n',
    },
  });
  const findings = r.findings.filter((f) => f.kind === 'module.hub-module');
  assert.ok(findings.some((f) => f.scope.includes('probe/hub.js')));
  assert.ok(findings.some((f) => f.scope.includes('probe/kernel.js')));

  const unfiltered = storedHubs(r.ctx.store, { edgeTypes: ['IMPORTS'], scope: [], limit: 50, noTests: false });
  assert.equal(unfiltered.hubs.fan_in.find((row) => row.id === hub).n, 3);
  const filtered = JSON.parse(cli(r.dir, 'graph', 'hubs', '--json'));
  assert.equal(filtered.shared_kernel_excluded, 3);
  for (const ranking of [filtered.fan_in, filtered.fan_out]) {
    assert.equal(ranking.find((row) => row.id === hub).n, 1);
    assert.ok(ranking.every((row) => !kernel.includes(row.id)));
  }
  assert.match(cli(r.dir, 'graph', 'hubs'), /Excluded 3 shared-kernel module/);
  assert.deepEqual(TOOLS.graph_hubs.run(r.ctx, { limit: 50 }), filtered);
  const scoped = JSON.parse(cli(r.dir, 'graph', 'hubs', 'probe/hub.js', '--json'));
  assert.equal(scoped.shared_kernel_excluded, 0);
  const within = JSON.parse(cli(r.dir, 'graph', 'hubs', 'probe/hub.js', '--within', '--json'));
  assert.equal(within.shared_kernel_excluded, 0);
  assert.deepEqual(within.fan_in, []);
  const scopedKernel = JSON.parse(cli(r.dir, 'graph', 'hubs', 'probe/support', '--json'));
  assert.equal(scopedKernel.shared_kernel_excluded, 1);
  assert.deepEqual(scoped.fan_in, [{ id: hub, n: 1 }]);

  const result = JSON.parse(cli(r.dir, 'decompose', 'probe', '--dry-run', '--json', '--full'));
  assert.deepEqual(result.shared_kernel, { selectors: r.config.decomposition.shared_kernel, count: 3, ids: kernel });
  assert.equal(result.analyses.backend.modules, 3);
  assert.equal(result.analyses.backend.components.structural, 1);
  assert.ok(result.details.some((d) => d.candidate.modules.includes(hub)));
  assert.ok(result.details.every((d) => d.candidate.modules.every((m) => !kernel.includes(m))));
  assert.ok(result.candidate_shared_kernel.includes(hub));
  const summary = cli(r.dir, 'decompose', 'probe', '--summary', '--dry-run');
  assert.match(summary, /Shared kernel \(3 modules excluded\)/);
  assert.match(summary, /Candidate shared kernel: module:probe\/hub\.js/);
  assert.doesNotMatch(summary, /Candidate shared kernel: module:probe\/(?:kernel|support\/guard)\.js/);
});

test('#405: a single Entities project at the file threshold yields two robust type sub-candidates', async () => {
  const tables = [['BillingInvoice', 'invoices'], ['BillingPayment', 'payments'], ['ReservationBooking', 'bookings'], ['ReservationStay', 'stays']];
  const extra = Object.fromEntries(tables.map(([type, table]) => [`${type}.cs`,
    `using System.ComponentModel.DataAnnotations.Schema;\nnamespace Shop.Entities { [Table("${table}")] public class ${type} {} }\n`]));
  extra['schema.sql'] = [
    'CREATE TABLE invoices (id int PRIMARY KEY);',
    'CREATE TABLE payments (id int PRIMARY KEY, invoice_id int REFERENCES invoices(id));',
    'CREATE TABLE bookings (id int PRIMARY KEY);',
    'CREATE TABLE stays (id int PRIMARY KEY, booking_id int REFERENCES bookings(id));',
  ].join('\n');
  const r = await analyse('shared-entities', { config: { decomposition: { drill_down_files: 4, weights: { semantic: 0 } } }, extra, skipDiagnose: true });
  const result = JSON.parse(cli(r.dir, 'decompose', '--json', '--full'));
  const unit = 'package:Entities.csproj';
  const drill = result.drill_down.find((d) => d.unit === unit);
  assert.equal(drill.level, 'type');
  assert.equal(drill.files, 4);
  assert.equal(drill.candidates, 2);
  assert.equal(drill.unassigned_files, 0);
  assert.equal(result.analyses.backend.robust_candidates, 0);
  const records = result.details.filter((d) => d.drill_down_of === unit);
  assert.deepEqual(records.map((d) => d.candidate.modules).sort(), [
    ['BillingInvoice.cs', 'BillingPayment.cs'].map(id),
    ['ReservationBooking.cs', 'ReservationStay.cs'].map(id),
  ]);
  assert.equal(new Set(result.details.map((d) => d.fingerprint)).size, result.details.length);
  assert.ok(result.recommendations.every((d) => d.shared_layer_share === 0.5));
  assert.deepEqual(result.sequence, []);
  writeFileSync(join(r.dir, 'contexts.json'), JSON.stringify({ contexts: { Billing: ['Billing*.cs'] } }));
  const comparison = JSON.parse(cli(r.dir, 'decompose', 'compare', '--context-map', 'contexts.json', '--json'));
  assert.equal(comparison.top_level.contexts[0].best_match, null);
  const billing = records.find((d) => d.candidate.modules.includes(id('BillingInvoice.cs')));
  assert.deepEqual(comparison.drill_down.contexts, [{ name: 'Billing', files: 2, best_match: billing.id, jaccard: 1, purity: 1, coverage: 1 }]);
  for (const record of records) {
    assert.equal(record.candidate.robust, true);
    assert.equal(record.candidate.metrics['boundary.stability'], 1);
    assert.equal(record.shared_layer_share, 0.5);
    assert.equal(JSON.parse(cli(r.dir, 'decompose', 'show', record.id, '--json')).shared_layer_share, 0.5);
  }
  const listed = JSON.parse(cli(r.dir, 'decompose', 'list', '--json'));
  assert.equal(listed.filter((row) => row.shared_layer_share === 0.5).length, 2);
  assert.ok(listed.every((row) => row.superseded === null));
  assert.deepEqual(JSON.parse(cli(r.dir, 'decompose', 'prune', '--dry-run', '--json')).removed, []);
  assert.equal(JSON.parse(cli(r.dir, 'decompose', '--summary', '--dry-run', '--json')).filter((l) => l.shared_layer_share === 0.5).length, 2);
  const under = await decompose(r.ctx, { config: { ...r.config, decomposition: { ...r.config.decomposition, drill_down_files: 5 } }, dryRun: true });
  assert.equal(under.drill_down, undefined);
});

test('#405: a robust file-level partition in one project produces no drill-down', async () => {
  const r = await analyse('shared-entities', { config: { decomposition: { drill_down_files: 4 } }, skipDiagnose: true });
  const result = JSON.parse(cli(r.dir, 'decompose', '--json', '--full'));
  assert.equal(result.drill_down, undefined);
  assert.equal(result.analyses.backend.robust_candidates, 2);
  assert.deepEqual(result.details.map((d) => d.candidate.modules).sort(), [
    ['BillingInvoice.cs', 'BillingPayment.cs'].map(id),
    ['ReservationBooking.cs', 'ReservationStay.cs'].map(id),
  ]);
  assert.ok(result.details.every((d) => !d.drill_down_of && !d.supersedes));
});

test('#405: an oversized unit in a non-robust build-unit candidate is carved and shares count the full layer', async () => {
  const unit = 'package:Entities.csproj';
  const r = await analyse('shared-entities', {
    skipDiagnose: true,
    config: { decomposition: {
      drill_down_files: 7,
      shared_kernel: ['module:Guard.cs'],
      weights: { structural: 1, data: 0, evolutionary: 0, semantic: 0, runtime: 0 },
    } },
    extra: {
      'BillingInvoice.cs': 'namespace Shop.Entities { public class BillingInvoice { public BillingPayment Payment; public BillingState State; } }\n',
      'BillingState.cs': 'namespace Shop.Entities { public enum BillingState { Draft } }\n',
      'Orphan.cs': 'namespace Shop.Entities { public struct Orphan {} }\n',
      'Guard.cs': 'namespace Shop.Entities { public class Guard {} }\n',
      'Reports/Reports.csproj': '<Project><ItemGroup><ProjectReference Include="../Entities.csproj" /></ItemGroup></Project>\n',
      'Reports/Report.cs': 'using Shop.Entities;\nnamespace Shop.Reports { public class Report { public BillingInvoice Invoice { get; set; } } }\n',
      'Tools/Tools.csproj': '<Project />\n',
      'Tools/Tool.cs': 'namespace Shop.Tools { public class Tool {} }\n',
    },
  });
  const result = await decompose(r.ctx, { config: r.config, dryRun: true });
  const parent = result.details.find((d) => d.candidate.units?.some((u) => u.id === unit));
  assert.equal(parent?.candidate.robust, false);
  const records = result.details.filter((d) => d.drill_down_of === unit);
  assert.equal(records.length, 2);
  const drill = result.drill_down.find((d) => d.unit === unit);
  assert.equal(drill.files, 7);
  assert.equal(drill.unassigned_files, 1);
  assert.deepEqual(records.map((d) => d.candidate.modules).sort(), [
    ['BillingInvoice.cs', 'BillingPayment.cs', 'BillingState.cs'].map(id),
    ['ReservationBooking.cs', 'ReservationStay.cs'].map(id),
  ]);
  assert.deepEqual(records.map((d) => d.shared_layer_share).sort(), [2 / 7, 3 / 7]);
});

test('#405: type affinity uses calls, references, imports, file co-change and ORM foreign keys', () => {
  const graph = new Graph();
  const files = 'ABCDEF'.split('').map((name) => id(`${name}.cs`));
  const types = files.map((file) => file.replace('module:', 'class:'));
  for (const [i, file] of files.entries()) {
    graph.addNode(file, 'module');
    graph.addNode(types[i], i === 1 ? 'interface' : 'class');
    graph.addEdge('CONTAINS', file, types[i]);
  }
  graph.addNode('method:A', 'method');
  graph.addEdge('CONTAINS', types[0], 'method:A');
  graph.addEdge('CALLS', 'method:A', types[1]);
  graph.addEdge('REFERENCES', types[1], types[2]);
  graph.addEdge('IMPORTS', files[2], files[3]);
  graph.addEdge('IMPORTS', files[0], files[5], { package_level: true });
  graph.addEdge('CO_CHANGES', files[3], files[4], { degree: 0.5 });
  graph.addNode('table:e', 'table');
  graph.addNode('table:f', 'table');
  graph.addEdge('OWNS_DATA', files[4], 'table:e', { orm: 'efcore' });
  graph.addEdge('OWNS_DATA', files[5], 'table:f', { orm: 'efcore' });
  graph.addEdge('REFERENCES', 'table:e', 'table:f', { columns: ['entity_id'] });
  const result = typeAffinity(graph, files, { structural: 0.3, evolutionary: 0.2, data: 0.5 });
  assert.deepEqual(result.affinity.nodes, types);
  assert.deepEqual(result.affinity.edges, [0.3, 0.3, 0.3, 0.2, 0.5].map((w, i) => ({ a: types[i], b: types[i + 1], w })));
});

test('#394: selector notices identify unmatched entries and the ledger caps sampled IDs', async () => {
  const missing = ['probe/typo/**', 'seed:BillingInvoice', 'class:BillingInvoice.cs#BillingInvoice', 'ns:Shop.Typo', 'package:Typo.csproj'];
  const selectors = ['probe/**', 'package:Entities.csproj', ...missing];
  const probes = Array.from({ length: 60 }, (_, i) => `probe/p${String(i).padStart(2, '0')}.js`);
  const r = await analyse('shared-entities', {
    config: { decomposition: { shared_kernel: selectors } },
    extra: Object.fromEntries(probes.map((path) => [path, 'export const platform = 1;'])),
    skipDiagnose: true,
  });
  const result = JSON.parse(cli(r.dir, 'decompose', '--json'));
  const hubs = JSON.parse(cli(r.dir, 'graph', 'hubs', '--json'));
  const doctor = JSON.parse(cli(r.dir, 'doctor', '--json'));
  const event = readEvents(r.ctx.store, { type: 'decomposition.recommended' }).at(-1);
  const files = ['BillingInvoice.cs', 'BillingPayment.cs', 'ReservationBooking.cs', 'ReservationStay.cs', ...probes];
  const expected = { selectors, count: files.length, ids: files.slice(0, 50).map(id) };
  assert.deepEqual(result.shared_kernel, expected);
  assert.deepEqual(event.payload.shared_kernel, expected);
  assert.equal(hubs.shared_kernel_excluded, files.length);
  assert.equal(result.shared_kernel_notices.length, missing.length);
  assert.deepEqual(hubs.shared_kernel_notices, result.shared_kernel_notices);
  assert.deepEqual(doctor.checks.filter((c) => c.name === 'shared kernel').map((c) => c.detail), result.shared_kernel_notices);
  for (const [i, selector] of missing.entries()) assert.ok(result.shared_kernel_notices[i].includes(JSON.stringify(selector)));
  const summary = cli(r.dir, 'decompose', '--summary', '--dry-run');
  assert.match(summary, /Shared kernel \(64 modules excluded\)/);
  assert.doesNotMatch(summary, /module:probe\/p00\.js/);
});

test('#405: foreign keys skip a table with over 40 mapped or accessing types on either side', () => {
  const graph = new Graph();
  const files = Array.from({ length: 42 }, (_, i) => id(`Entity${i}.cs`));
  for (const file of files) {
    graph.addNode(file, 'module');
    const type = file.replace('module:', 'class:');
    graph.addNode(type, 'class');
    graph.addEdge('CONTAINS', file, type);
  }
  const weights = { data: 1 };
  for (const side of ['source', 'target']) {
    const wide = `table:${side}-wide`;
    const narrow = `table:${side}-narrow`;
    graph.addNode(wide, 'table');
    graph.addNode(narrow, 'table');
    if (side === 'source') graph.addEdge('REFERENCES', wide, narrow);
    else graph.addEdge('REFERENCES', narrow, wide);
    graph.addEdge('OWNS_DATA', files[1], narrow, { orm: 'efcore' });
    for (const file of [files[0], ...files.slice(2, 41)]) graph.addEdge('OWNS_DATA', file, wide, { orm: 'efcore' });
    assert.equal(typeAffinity(graph, files, weights).affinity.edges.length, 40);
    graph.addEdge('QUERIES', files[41], wide);
    assert.deepEqual(typeAffinity(graph, files, weights).affinity.edges, []);
  }
});

test('structural affinity skips a type that over 40 other types use, such as an entity base class', () => {
  const graph = new Graph();
  const files = Array.from({ length: 43 }, (_, i) => id(i ? `Entity${i}.cs` : 'Base.cs'));
  for (const file of files) {
    graph.addNode(file, 'module');
    graph.addNode(file.replace('module:', 'class:'), 'class');
    graph.addEdge('CONTAINS', file, file.replace('module:', 'class:'));
  }
  const base = 'class:Base.cs';
  graph.addEdge('IMPORTS', files[1], files[2]);
  for (const file of files.slice(1, 41)) graph.addEdge('IMPORTS', file, files[0]);
  const edges = () => typeAffinity(graph, files, { structural: 1 }).affinity.edges;
  assert.equal(edges().filter((e) => e.a === base || e.b === base).length, 40, '40 users are not yet a hub');
  graph.addEdge('IMPORTS', files[41], files[0]);
  assert.deepEqual(edges(), [{ a: 'class:Entity1.cs', b: 'class:Entity2.cs', w: 1 }]);
});

test('in a unit of 500 or more used types the hub bar is 1.25 times its 99th percentile, so a central entity keeps its links (#635)', () => {
  const graph = new Graph();
  const files = Array.from({ length: 700 }, (_, i) => id(`T${i}.cs`));
  const cls = (i) => files[i].replace('module:', 'class:');
  for (const file of files) {
    graph.addNode(file, 'module');
    graph.addNode(file.replace('module:', 'class:'), 'class');
    graph.addEdge('CONTAINS', file, file.replace('module:', 'class:'));
  }
  const use = (user, target) => graph.addEdge('IMPORTS', files[user], files[target]);
  // 600 used types: T0 has 45 users, T1 51, T2-T7 40 each, the rest one each, so the 99th percentile is 40 and the bar 50.
  for (let u = 600; u < 645; u++) use(u, 0);
  for (let u = 600; u < 651; u++) use(u, 1);
  for (let t = 2; t < 8; t++) for (let u = 600; u < 640; u++) use(u, t);
  for (let t = 8; t < 600; t++) use(600 + (t % 100), t);
  const edges = typeAffinity(graph, files, { structural: 1 }).affinity.edges;
  const touching = (c) => edges.filter((e) => e.a === c || e.b === c).length;
  assert.equal(touching(cls(0)), 45, 'the central entity, at 45 users, is under the bar');
  assert.equal(touching(cls(1)), 0, 'a type over the bar is still a hub');
  assert.equal(touching(cls(2)), 40);
});
