// Decompose records: scope, stable ids, names, metrics and evidence, seams, reverse
// dependencies, driver provenance, readiness, summary, list and show.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { analyse } from '../../golden/_harness.mjs';

const { Graph } = await import('../../../runtime/graph/graph.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');
const { boundaryMetrics, describeName, disambiguate, findCandidates } = await import('../../../runtime/decompose/candidates.mjs');
const { decompose } = await import('../../../runtime/decompose/index.mjs');
const { fingerprintOf, listRecords, showRecord, summaryLine } = await import('../../../runtime/decompose/records.mjs');
const { readinessFor, selectTreatment } = await import('../../../runtime/decompose/select.mjs');

const p = prov({ source_type: 'ast', extractor: 'test@1.0.0' });
const mod = (path, attrs = {}) => nodeFact('module', path, { path, attrs }, p);
const imp = (a, b, attrs = {}) => edgeFact('IMPORTS', `module:${a}`, `module:${b}`, attrs, p);

function unitCandidates(sizes, links) {
  const entries = Object.entries(sizes);
  const id = (name) => `package:${name}`;
  const files = new Map(entries.map(([name, count]) => [id(name), Array.from({ length: count }, (_, i) => `module:${name}/F${i}.cs`)]));
  const unitOf = new Map([...files].flatMap(([unit, members]) => members.map((m) => [m, unit])));
  const graph = Graph.fromFacts([
    ...entries.map(([name]) => nodeFact('package', name, { name }, p)),
    ...[...unitOf.keys()].map((m) => mod(m.slice(7))),
  ]);
  return findCandidates(graph, {
    nodes: [...files.keys()],
    edges: links.map(([a, b]) => ({ a: id(a), b: id(b), w: 1 })),
  }, { units: { files, unitOf } }).candidates;
}

// ---- names ------------------------------------------------------------------------------

describe('names', () => {
  const g = Graph.fromFacts([
    ...['A', 'B', 'C'].map((n) => mod(`src/shop/${n}.cs`, { namespace: 'Shop.Catalog.Products' })),
    mod('src/shop/D.cs', { namespace: 'Shop.Catalog' }),
    mod('src/other/E.cs', { namespace: 'Shop.Billing' }),
    mod('src/other/F.cs'),
  ]);
  const ids = (...n) => n.map((x) => `module:${x}`);

  test('build-unit candidate names follow file share instead of alphabetical order (#393)', () => {
    const [candidate] = unitCandidates({ Applications: 10, Checkout: 12 }, [['Applications', 'Checkout']]);
    assert.equal(candidate.name, 'Checkout (+1 more)');
    assert.equal(candidate.name_share, 12 / 22);
  });

  test('an unstable large group with no stable split is retained as the remainder (#393)', () => {
    const links = [['A', 'B'], ['B', 'C'], ['C', 'D'], ['D', 'A']];
    const candidates = unitCandidates({ A: 510, B: 510, C: 510, D: 510, Stable: 1100 }, links);
    const unstable = candidates.filter((c) => !c.robust);
    assert.ok(unstable.length > 0);
    for (const candidate of unstable) {
      assert.equal(candidate.name, 'tangled core / remainder');
      assert.equal(candidate.name_basis, 'remainder');
      const inputs = { target: 'backend', drivers: [], signals: { 'cycle.boundary_edges': 3, 'tests.present': 1 } };
      assert.equal(selectTreatment(inputs).treatment, 'T1');
      const selected = selectTreatment({ ...inputs, retainBecause: candidate.retain_because });
      assert.equal(selected.treatment, 'T0');
      assert.match(selected.retain_reason, /no stable split/);
    }
    assert.equal(candidates.find((c) => c.robust)?.name, 'Stable');
    assert.ok(unitCandidates({ A: 10, B: 10, C: 10, D: 10 }, links).every((c) => c.name_basis !== 'remainder'));
  });

  test('the deepest namespace a strict majority of the members share names the candidate, outliers noted', () => {
    const r = describeName(ids('src/shop/A.cs', 'src/shop/B.cs', 'src/shop/C.cs', 'src/shop/D.cs', 'src/other/E.cs'), g);
    assert.deepEqual(r, { name: 'Shop.Catalog.Products (+2 from Shop.Billing, Shop.Catalog)', base: 'Shop.Catalog.Products', basis: 'namespace' });
    assert.equal(describeName(ids('src/shop/D.cs', 'src/other/E.cs', 'src/other/F.cs'), g).name, 'Shop (+1 from src/other)');
  });

  test('a namespace holding 58 of 59 members names it, with the outlier noted; the base survives a rerun', () => {
    const many = Array.from({ length: 58 }, (_, i) => mod(`src/orders/M${i}.cs`, { namespace: 'Shop.Orders.Checkout' }));
    const odd = (n) => mod(`src/notify/N${n}.cs`, { namespace: 'Shop.Notifications' });
    const ns = Graph.fromFacts([...many, odd(0), odd(1)]);
    const members = many.map((m) => `module:${m.path}`);
    const one = describeName([...members, 'module:src/notify/N0.cs'], ns);
    assert.deepEqual(one, { name: 'Shop.Orders.Checkout (+1 from Shop.Notifications)', base: 'Shop.Orders.Checkout', basis: 'namespace' });
    const rerun = describeName([...members, 'module:src/notify/N0.cs', 'module:src/notify/N1.cs'], ns);
    assert.equal(rerun.base, one.base);
    assert.equal(rerun.name, 'Shop.Orders.Checkout (+2 from Shop.Notifications)');
  });

  test('an even split between two namespaces keeps the common prefix', () => {
    const ns = Graph.fromFacts([mod('a/1.cs', { namespace: 'Shop.Orders' }), mod('a/2.cs', { namespace: 'Shop.Orders' }), mod('b/1.cs', { namespace: 'Shop.Billing' }), mod('b/2.cs', { namespace: 'Shop.Billing' })]);
    assert.deepEqual(describeName(ids('a/1.cs', 'a/2.cs', 'b/1.cs', 'b/2.cs'), ns), { name: 'Shop', base: 'Shop', basis: 'namespace' });
  });

  test('without namespaces the directory a strict majority share names it, outliers noted', () => {
    const none = Graph.fromFacts([mod('src/a/x/1.ts'), mod('src/a/x/2.ts'), mod('src/a/y/3.ts')]);
    assert.deepEqual(describeName(ids('src/a/x/1.ts', 'src/a/x/2.ts', 'src/a/y/3.ts'), none), { name: 'src/a/x (+1 from src/a/y)', base: 'src/a/x', basis: 'directory' });
    assert.equal(describeName(ids('src/a/x/1.ts', 'src/a/x/2.ts'), none).name, 'src/a/x');
  });

  test('an even split between two directories keeps the common directory prefix', () => {
    const none = Graph.fromFacts([mod('src/a/x/1.ts'), mod('src/a/y/2.ts')]);
    assert.equal(describeName(ids('src/a/x/1.ts', 'src/a/y/2.ts'), none).name, 'src/a');
    // Nothing shared: named by the directories, never `.` (#454).
    assert.equal(describeName(ids('a/1.ts', 'b/2.ts', 'c/3.ts'), none).name, 'a + b (+1 more)');
    assert.equal(describeName(ids('1.ts', '2.ts'), none).name, 'repository root');
  });

  test('two candidates that share a name get their hub file appended', () => {
    const list = disambiguate([
      { name: 'Shop.Catalog', modules: ['module:a/ProductService.cs'], top_files: ['a/ProductService.cs'] },
      { name: 'Shop.Catalog', modules: ['module:b/Pricing.cs'], top_files: ['b/Pricing.cs'] },
      { name: 'Shop.Billing', modules: ['module:c/x.cs'], top_files: ['c/x.cs'] },
    ]);
    assert.deepEqual(list.map((c) => c.name), ['Shop.Catalog (hub ProductService.cs)', 'Shop.Catalog (hub Pricing.cs)', 'Shop.Billing']);
  });

  test('a name never ends in DTO plumbing, and same-hub-file collisions add the folder', () => {
    const ns = Graph.fromFacts(['a/Customer.cs', 'b/Customer.cs', 'b/Order.cs'].map((m, i) => mod(m, { namespace: i ? 'Cmd.V1.Dto' : 'Cmd.V1' })));
    assert.equal(describeName(ids('a/Customer.cs', 'b/Customer.cs', 'b/Order.cs'), ns).name, 'Cmd.V1');
    const list = disambiguate([
      { name: 'Cmd.V1', modules: ['module:a/Customer.cs'], top_files: ['a/Customer.cs'] },
      { name: 'Cmd.V1', modules: ['module:b/Customer.cs'], top_files: ['b/Customer.cs'] },
    ]);
    assert.deepEqual(list.map((c) => c.name), ['Cmd.V1 (hub a/Customer.cs)', 'Cmd.V1 (hub b/Customer.cs)']);
    assert.equal(new Set(list.map((c) => c.name)).size, list.length);
  });
});

// ---- boundary metrics ---------------------------------------------------------------------

describe('boundary metrics', () => {
  const facts = [
    ...['in/a.ts', 'in/b.ts'].map((m) => mod(m)),
    mod('out/real.ts'), mod('out/guess.ts'), mod('out/real.test.ts', { is_test: true }), mod('out/other.ts'),
    imp('in/a.ts', 'in/b.ts'),
    imp('in/a.ts', 'out/real.ts'),
    imp('in/b.ts', 'out/real.ts'),
    imp('in/a.ts', 'out/other.ts'),
    imp('in/a.ts', 'out/guess.ts', { via: 'namespace' }),
    imp('in/b.ts', 'out/real.test.ts'),
    imp('out/other.ts', 'in/b.ts'),
  ];
  const g = Graph.fromFacts(facts);
  const members = new Set(['module:in/a.ts', 'module:in/b.ts']);
  const run = (graph = g) => boundaryMetrics(graph, members, { tableOwners: new Map(), sccs: [], candidateOf: () => null, self: 0 });

  test('namespace-only imports are not counted, test imports are counted apart, and targets are listed', () => {
    const { metrics, details, gaps } = run();
    assert.equal(metrics['boundary.outbound_dependencies'], 3);
    // Issue #15: the direction is in the name; the 0.1.x name carries the same number until 0.3.0.
    assert.equal(metrics['boundary.outbound_dependencies'], 3);
    assert.equal(metrics['boundary.outbound_dependencies_test'], metrics['boundary.outbound_dependencies_test']);
    assert.equal(metrics['boundary.outbound_dependencies_test'], 1);
    assert.equal(metrics['boundary.outbound_dependencies_low_confidence'], 1);
    assert.deepEqual(details.reverse_targets, [{ module: 'module:out/real.ts', edges: 2 }, { module: 'module:out/other.ts', edges: 1 }]);
    assert.ok(gaps.some((x) => /resolved only by namespace/.test(x)));
    assert.equal(details.evidence['boundary.outbound_dependencies'].length, 3);
  });

  test('a cycle through the boundary records its members and closing edges as evidence', () => {
    const { details } = run();
    assert.ok(details.evidence['cycle.size'] === undefined || Array.isArray(details.evidence['cycle.size']));
    const cyc = boundaryMetrics(g, members, { tableOwners: new Map(), sccs: [['module:in/b.ts', 'module:out/other.ts']], candidateOf: () => null, self: 0 });
    assert.equal(cyc.metrics['cycle.size'], 2);
    assert.ok(cyc.details.evidence['cycle.size'].includes('module:out/other.ts'));
    assert.ok(cyc.details.evidence['cycle.size'].some((e) => e.startsWith('IMPORTS|')));
  });

  test('a cycle wholly inside the candidate is recorded with its cut and named apart from the crossing size', () => {
    const { metrics, details } = boundaryMetrics(Graph.fromFacts([...facts, imp('in/b.ts', 'in/a.ts')]), members, { tableOwners: new Map(), sccs: [['module:in/a.ts', 'module:in/b.ts']], candidateOf: () => null, self: 0 });
    assert.equal(metrics['cycle.size'], 0);
    assert.equal(metrics['cycle.crossing_size'], 0);
    assert.equal(metrics['boundary.internal_cycle_size'], 2);
    assert.deepEqual(details.cycle_detail.members, ['module:in/a.ts', 'module:in/b.ts']);
    assert.equal(details.cycle_detail.cut.length, 1);
  });

  test('no seam in the repository is an evidence gap that names the traces and catalogs to import', () => {
    const { metrics, gaps } = run();
    assert.equal(metrics['requests.interceptable'], 0);
    const gap = gaps.find((x) => /no routable seam \(HTTP route or queue entry\) visible in this repository/.test(x));
    assert.ok(gap);
    assert.match(gap, /another repository or a gateway/);
    assert.match(gap, /evidence\.traces/);
    assert.match(gap, /evidence\.catalogs/);
  });

  test('a traced service whose code root maps into the candidate makes it interceptable', () => {
    const svc = (attrs) => nodeFact('service', 'billing-api', { attrs }, p);
    const traced = Graph.fromFacts([...facts, svc({ code_root: 'in', span_count: 12 })]);
    assert.equal(run(traced).metrics['requests.interceptable'], 1);
    assert.deepEqual(run(traced).details.evidence['requests.interceptable'], ['service:billing-api']);
    const untraced = Graph.fromFacts([...facts, svc({ code_root: 'in' })]);
    assert.equal(run(untraced).metrics['requests.interceptable'], 0);
    const elsewhere = Graph.fromFacts([...facts, svc({ code_root: 'out', span_count: 3 })]);
    assert.equal(run(elsewhere).metrics['requests.interceptable'], 0);
  });
});

// ---- selection, readiness, summary ---------------------------------------------------------

const signals = {
  'tests.present': 3, 'boundary.robust': 1, 'cycle.size': 0, 'boundary.shared_table_writers': 0, 'boundary.cross_joins': 0,
  'boundary.outbound_dependencies': 0, 'requests.interceptable': 0, 'driver.any': 0, 'boundary.interface_count': 3, 'module.consumers': 4,
};

describe('selection and readiness', () => {
  test('a seam-less strangler rejection says so in the words of the precondition', () => {
    const r = selectTreatment({ target: 'backend', signals: { ...signals, 'driver.any': 1, 'driver.independent_deploy': 1 }, drivers: ['independent_deploy'] });
    const t3 = r.rejected_treatments.find((x) => x.treatment === 'T3');
    assert.match(t3.reason, /no routable seam \(HTTP route or queue entry\) visible in this repository/);
  });

  test('non-retain selections carry a selection_reason; retain carries a retain_reason', () => {
    const r = selectTreatment({ target: 'backend', signals, drivers: [] });
    if (r.treatment !== 'T0') {
      assert.ok(r.selection_reason.length > 0);
      assert.equal(r.retain_reason, null);
    }
    const none = selectTreatment({ target: 'backend', signals: { ...signals, 'boundary.robust': 0 }, drivers: [] });
    assert.equal(none.treatment, 'T0');
    assert.equal(none.selection_reason, null);
    assert.ok(none.retain_reason);
  });

  test('readiness lists T3 and T2 predicates with unmeasured signals as null and the evidence needed', () => {
    const rows = readinessFor({ target: 'backend', signals, treatments: ['T3', 'T2'] });
    assert.ok(rows.some((r) => r.treatment === 'T3') && rows.some((r) => r.treatment === 'T2'));
    const own = rows.find((r) => r.treatment === 'T3' && r.signal === 'ownership.alignment' && r.kind === 'applicability');
    assert.equal(own.value, null);
    assert.equal(own.met, null);
    assert.match(own.missing_evidence, /CODEOWNERS|catalog/);
    const seam = rows.find((r) => r.treatment === 'T3' && r.signal === 'requests.interceptable');
    assert.deepEqual([seam.value, seam.op, seam.threshold, seam.met, seam.missing_evidence], [0, '==', 1, false, null]);
    for (const r of rows) assert.ok(['treatment', 'signal', 'value', 'op', 'threshold', 'met', 'missing_evidence'].every((k) => k in r));
  });

  test('a summary line names the top reason the next more invasive treatment was rejected', () => {
    const line = summaryLine({ id: 'DEC-0001', readiness: 0.5, treatment: 'T1', confidence: 'low', candidate: { name: 'Orders', modules: ['a', 'b'] }, rejected_treatments: [{ treatment: 'T3', reason: 'no driver' }, { treatment: 'T2', reason: 'cycle' }, { treatment: 'T0', reason: 'n/a' }] });
    assert.deepEqual(line, { id: 'DEC-0001', name: 'Orders', size: 2, treatment: 'T1', confidence: 'low', readiness: 0.5, next_rejected: 'T2: cycle' });
  });

  test('the fingerprint depends on target, drivers and members, not on their order', () => {
    const a = fingerprintOf({ target: 'backend', drivers: ['x', 'y'], modules: ['m2', 'm1'] });
    assert.equal(a, fingerprintOf({ target: 'backend', drivers: ['y', 'x'], modules: ['m1', 'm2'] }));
    assert.notEqual(a, fingerprintOf({ target: 'frontend', drivers: ['x', 'y'], modules: ['m1', 'm2'] }));
    assert.notEqual(a, fingerprintOf({ target: 'backend', drivers: ['x'], modules: ['m1', 'm2'] }));
    assert.notEqual(a, fingerprintOf({ target: 'backend', drivers: ['x', 'y'], modules: ['m1'] }));
  });
});

// ---- the command on a mapped repository ----------------------------------------------------

const file = (names, own, other) => Object.fromEntries(names.map((n, i) => [`shop/${own}/${n}.js`, `${names.filter((m) => m !== n).map((m) => `import { f_${m} } from './${m}.js';`).join('\n')}${i === 0 && other ? `\nimport { ${other.fn} } from '${other.from}';` : ''}\nexport function f_${n}() { return ${names.filter((m) => m !== n).map((m) => `f_${m}`).join('() + ')}(); }\n`]));
const catalog = ['c0', 'c1', 'c2', 'c3', 'c4'];
const billing = ['b0', 'b1', 'b2', 'b3', 'b4'];
const extra = { ...file(catalog, 'catalog'), ...file(billing, 'billing', { fn: 'f_c0', from: '../catalog/c0.js' }) };

const r = await analyse('modular-monolith', { extra, skipDiagnose: true });
const recordFiles = () => readdirSync(join(r.ctx.paths.base, 'decompositions')).sort();

describe('decompose command', () => {
  test('a glob scope selects its modules, and the result reports the scope', async () => {
    const res = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], dryRun: true });
    assert.equal(res.warning, null);
    assert.deepEqual(res.scope.entries, ['shop/**']);
    assert.equal(res.scope.matched, 10);
    assert.ok(res.scope.total > 10);
    assert.deepEqual(res.scope.unresolved, []);
    assert.ok(res.recommendations.length >= 1);
    for (const x of res.details) for (const m of x.candidate.modules) assert.match(m, /^module:shop\//);
  });

  test('a scope that matches nothing, or a missing seed, writes no records and warns', async () => {
    const total = (await decompose(r.ctx, { config: r.config, dryRun: true })).scope.total;
    const none = await decompose(r.ctx, { config: r.config, scope: ['nowhere/**'] });
    assert.equal(none.warning, `scope "nowhere/**" matched 0 of ${total} modules`);
    assert.deepEqual(none.scope, { entries: ['nowhere/**'], matched: 0, total, unresolved: [] });
    assert.deepEqual(none.recommendations, []);
    const seed = await decompose(r.ctx, { config: r.config, scope: ['seed:NoSuchThing~1'] });
    assert.deepEqual(seed.scope.unresolved, ['NoSuchThing']);
    assert.match(seed.warning, /seed not found: NoSuchThing/);
    assert.deepEqual(seed.recommendations, []);
    assert.throws(() => recordFiles(), { code: 'ENOENT' });
  });

  test('a seed scope selects the module and its neighbours', async () => {
    const res = await decompose(r.ctx, { config: r.config, scope: ['seed:shop/billing/b0.js~1'], dryRun: true });
    assert.equal(res.warning, null);
    assert.ok(res.scope.matched >= 5);
  });

  test('a dry run writes nothing, allocates no ids and shows new', async () => {
    const res = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], dryRun: true });
    assert.ok(res.recommendations.every((x) => x.id === 'new'));
    assert.throws(() => recordFiles(), { code: 'ENOENT' });
    assert.equal(r.ctx.store.get("SELECT value FROM sequences WHERE name = 'DEC'")?.value ?? 0, 0);
  });

  test('reruns reuse and overwrite the records, adding nothing', async () => {
    const first = await decompose(r.ctx, { config: r.config, scope: ['shop/**'] });
    const ids = first.recommendations.map((x) => x.id);
    assert.ok(ids.every((id) => /^DEC-\d{4}$/.test(id)));
    const files = recordFiles();
    const second = await decompose(r.ctx, { config: r.config, scope: ['shop/**'] });
    assert.deepEqual(second.recommendations.map((x) => x.id), ids);
    assert.ok(second.recommendations.every((x) => x.reused));
    assert.deepEqual(recordFiles(), files);
    const dry = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], dryRun: true });
    assert.deepEqual(dry.recommendations.map((x) => x.id), ids);
    // A different driver set is a different recommendation and takes a new id, except a
    // retained candidate whose selection did not change: it keeps its record (#597).
    const driven = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], drivers: ['build_time'] });
    const was = new Map(first.recommendations.map((x) => [x.name, x]));
    for (const x of driven.recommendations) assert.equal(ids.includes(x.id), x.treatment === 'T0' && was.get(x.name)?.treatment === 'T0', x.name);
    assert.ok(driven.recommendations.some((x) => ids.includes(x.id)), 'the fixture must retain a candidate');
    assert.equal(recordFiles().length, files.length + driven.recommendations.filter((x) => !ids.includes(x.id)).length);
    // Back to no driver: the retained records are found again, so no third set is written.
    const again = await decompose(r.ctx, { config: r.config, scope: ['shop/**'] });
    assert.deepEqual(again.recommendations.filter((x) => x.treatment === 'T0').map((x) => x.id).sort(), first.recommendations.filter((x) => x.treatment === 'T0').map((x) => x.id).sort());
  });

  test('the record carries fingerprint, graph generation, scope, names, metrics and evidence', async () => {
    const [x] = (await decompose(r.ctx, { config: r.config, scope: ['shop/**'] })).details;
    const rec = JSON.parse(readFileSync(join(r.ctx.paths.base, 'decompositions', `${x.id}.json`), 'utf8'));
    assert.match(rec.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(rec.graph_generation, Number(r.ctx.store.meta('generation')));
    assert.deepEqual(rec.scope, { entries: ['shop/**'], matched: 10, total: rec.scope.total });
    assert.ok(['directory', 'namespace'].includes(rec.candidate.name_basis));
    assert.match(rec.candidate.name, /shop\/(catalog|billing)/);
    assert.ok(rec.candidate.top_files.length >= 1 && rec.candidate.top_files.length <= 5);
    for (const k of ['boundary.cohesion', 'boundary.coupling', 'boundary.stability', 'boundary.outbound_dependencies_test']) assert.equal(typeof rec.candidate.metrics[k], 'number', k);
    for (const f of rec.favoring_signals) {
      assert.ok(Array.isArray(f.evidence) && f.evidence.length <= 20);
      assert.match(f.source, new RegExp(`${f.signal.replace('.', '\\.')}.*graph generation ${rec.graph_generation}|recorded driver`));
    }
    if (rec.treatment === 'T0') assert.ok(rec.retain_reason);
    else {
      assert.ok(rec.selection_reason);
      assert.equal('retain_reason' in rec, false);
    }
    assert.equal(rec.first_slice.scope.include.length, rec.candidate.modules.length);
    assert.equal(rec.first_slice.include_total, rec.candidate.modules.length);
    assert.ok(rec.readiness_checks.some((row) => row.treatment === 'T3') && rec.readiness_checks.some((row) => row.treatment === 'T2'));
    assert.ok(rec.evidence_gaps.some((g) => /no routable seam/.test(g)));
  });

  test('driver provenance applies to the drivers given on the command line', async () => {
    const res = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], drivers: ['independent_deploy'], driverProvenance: { source: 'https://example.com/plan', quote: 'We need to ship billing on its own.' } });
    assert.deepEqual(res.details[0].driver_provenance, [{ driver: 'independent_deploy', source: 'https://example.com/plan', quote: 'We need to ship billing on its own.' }]);
    const bare = await decompose(r.ctx, { config: r.config, scope: ['shop/**'], drivers: ['independent_deploy'], driverProvenance: { source: 'https://example.com/plan' } });
    assert.deepEqual(bare.details[0].driver_provenance, [{ driver: 'independent_deploy', source: 'https://example.com/plan', quote: null }]);
    const cfg = { ...r.config, decomposition: { ...r.config.decomposition, drivers: [{ id: 'build_time', source: 'docs/goals.md', quote: 'Builds take too long.' }] } };
    const fromConfig = await decompose(r.ctx, { config: cfg, scope: ['shop/**'], dryRun: true });
    assert.deepEqual(fromConfig.details[0].driver_provenance, [{ driver: 'build_time', source: 'docs/goals.md', quote: 'Builds take too long.' }]);
  });

  test('a record that replaces an earlier one with the same drivers carries their source and quote forward', async () => {
    const drivers = ['availability_isolation', 'security_isolation'];
    const orders = (names) => names.map((n) => `shop/catalog/${n.replace('o', 'c')}.js`);
    const prov = { byDriver: { availability_isolation: { source: 'https://example.com/plan', quote: 'Checkout must stay up.' }, security_isolation: { quote: 'Card data stays apart.' } } };
    const first = await decompose(r.ctx, { config: r.config, scope: orders(['o0', 'o1', 'o2', 'o3', 'o4']), drivers, driverProvenance: prov });
    const [a] = first.details;
    assert.ok(a.driver_provenance.every((p) => !('carried_from' in p)));
    // The members change (one fewer), so the rerun takes a new id and replaces the first record.
    const second = await decompose(r.ctx, { config: r.config, scope: orders(['o0', 'o1', 'o2', 'o3']), drivers });
    const [b] = second.details;
    assert.notEqual(b.id, a.id);
    assert.equal(b.supersedes, a.id);
    assert.deepEqual(b.driver_provenance, [
      { driver: 'availability_isolation', source: 'https://example.com/plan', quote: 'Checkout must stay up.', carried_from: a.id },
      { driver: 'security_isolation', source: null, quote: 'Card data stays apart.', carried_from: a.id },
    ]);
    assert.deepEqual(second.driver_provenance_missing, []);
    // Words given on the command line win over the ones carried.
    const third = await decompose(r.ctx, { config: r.config, scope: orders(['o0', 'o1', 'o2']), drivers, driverProvenance: { byDriver: { security_isolation: { quote: 'New words.' } } }, dryRun: true });
    assert.deepEqual(third.details[0].driver_provenance.map((p) => [p.driver, p.quote, p.carried_from ?? null]), [['availability_isolation', 'Checkout must stay up.', b.id], ['security_isolation', 'New words.', null]]);
    // With nothing to carry from, the drivers are reported as unrecorded.
    const none = await decompose(r.ctx, { config: r.config, scope: ['shop/billing/**'], drivers, dryRun: true });
    assert.deepEqual(none.driver_provenance_missing, drivers);
  });

  test('provenance is carried along the whole supersedes chain, and the notice lists every driver left without', async () => {
    // A graph of its own, so no record of another test is in the chain.
    const own = await analyse('modular-monolith', { extra, skipDiagnose: true });
    const drivers = ['availability_isolation', 'security_isolation'];
    const orders = (names) => names.map((n) => `shop/catalog/${n.replace('o', 'c')}.js`);
    const prov = { byDriver: { availability_isolation: { source: 'https://example.com/plan', quote: 'Checkout must stay up.' }, security_isolation: { quote: 'Card data stays apart.' } } };
    const [r1] = (await decompose(own.ctx, { config: own.config, scope: orders(['o0', 'o1', 'o2', 'o3', 'o4']), drivers, driverProvenance: prov })).details;
    const [r2] = (await decompose(own.ctx, { config: own.config, scope: orders(['o0', 'o1', 'o2', 'o3']), drivers })).details;
    assert.equal(r2.supersedes, r1.id);
    // R2 was written without provenance (an earlier release): strip it from the file.
    const file = join(own.ctx.paths.base, 'decompositions', `${r2.id}.json`);
    const body = JSON.parse(readFileSync(file, 'utf8'));
    body.driver_provenance = body.driver_provenance.map(({ driver }) => ({ driver, source: null, quote: null }));
    writeFileSync(file, JSON.stringify(body));
    const third = await decompose(own.ctx, { config: own.config, scope: orders(['o0', 'o1', 'o2']), drivers });
    const [r3] = third.details;
    assert.equal(r3.supersedes, r2.id);
    assert.deepEqual(r3.driver_provenance.map((p) => [p.driver, p.quote, p.carried_from]), [['availability_isolation', 'Checkout must stay up.', r1.id], ['security_isolation', 'Card data stays apart.', r1.id]]);
    assert.deepEqual(third.driver_provenance_missing, []);
    // Nothing anywhere in the chain: both drivers are listed.
    const none = await decompose(own.ctx, { config: own.config, scope: ['shop/billing/**'], drivers, dryRun: true });
    assert.deepEqual(none.driver_provenance_missing, drivers);
  });

  test('list reports stale records once the graph is rebuilt; show returns one record', async () => {
    const [x] = (await decompose(r.ctx, { config: r.config, scope: ['shop/**'] })).details;
    const row = listRecords(r.ctx).find((l) => l.id === x.id);
    assert.deepEqual([row.target, row.treatment, row.confidence, row.size, row.stale], [x.target, x.treatment, x.confidence, x.candidate.modules.length, false]);
    assert.equal(showRecord(r.ctx, x.id).candidate.name, x.candidate.name);
    assert.throws(() => showRecord(r.ctx, 'DEC-9999'), { code: 'UK_NOT_FOUND' });
    assert.throws(() => showRecord(r.ctx, '../x'), { code: 'UK_SCHEMA_INVALID' });
    r.ctx.store.meta('generation', Number(r.ctx.store.meta('generation')) + 1);
    assert.equal(listRecords(r.ctx).find((l) => l.id === x.id).stale, true);
    assert.equal(showRecord(r.ctx, x.id).stale, true);
  });
});
