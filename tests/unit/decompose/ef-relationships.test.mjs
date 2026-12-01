import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse, mapRepository } from '../../golden/_harness.mjs';
import { buildAffinity } from '../../../runtime/decompose/affinity.mjs';
import { boundaryMetrics, ownersOfTables } from '../../../runtime/decompose/candidates.mjs';
import { decompose } from '../../../runtime/decompose/index.mjs';
import { requiresDataFirst, selectTreatment } from '../../../runtime/decompose/select.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

const bin = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));
const classId = (name, dir = 'Sales') => `class:${dir}/${name}.cs#${name}`;
const order = classId('Order');
const line = classId('Line');
const customer = classId('Customer', 'Contacts');
const address = classId('Address', 'Contacts');
const dataWeights = { structural: 0, data: 1, evolutionary: 0, semantic: 0 };
const boundary = (graph, members) => boundaryMetrics(graph, members, {
  tableOwners: ownersOfTables(graph, new Map()), sccs: [], candidateOf: (m) => members.has(m) ? 'sales' : 'contacts', self: 'sales',
});

test('EF Core relationships reach the persisted graph, affinity, cycle explanations and decomposition records', async () => {
  const { ctx, dir, config, findings, errors } = await analyse('ef-relationships', { only: ['module'] });
  try {
    assert.deepEqual(errors, []);
    const graph = Graph.fromStore(ctx.store);
    const edge = (from, to) => graph.out(from, 'REFERENCES').find((e) => e.to === to);
    const names = (e, key) => e.attrs[key].map((p) => p.member);
    assert.deepEqual(names(edge(order, customer), 'navigations'), ['Customer']);
    assert.deepEqual(names(edge(order, customer), 'foreign_keys'), ['CustomerId', 'LegacyCustomerId']);
    assert.deepEqual(names(edge(customer, order), 'navigations'), ['Orders']);
    assert.deepEqual(names(edge(line, address), 'foreign_keys'), ['AddressKey']);
    assert.deepEqual(names(edge(address, customer), 'foreign_keys'), ['OwnerKey']);
    assert.deepEqual(names(edge(address, order), 'foreign_keys'), ['OrderId']);
    assert.equal(edge(order, address), undefined, '[NotMapped] is excluded');
    assert.ok(!graph.out('module:Sales/SalesContext.cs', 'OWNS_DATA').some((e) => graph.node(e.to).name === 'orders'));
    for (const [entity, table] of [[order, 'sales_orders'], [line, 'lines'], [customer, 'customers'], [address, 'postal_addresses']]) {
      const maps = graph.out(entity, 'REFERENCES').filter((e) => e.attrs.relation === 'table_mapping');
      assert.deepEqual(maps.map((e) => graph.node(e.to).name), [table]);
      assert.ok(graph.in(maps[0].to, 'OWNS_DATA').length, table);
    }

    const modules = graph.nodes('module').map((m) => m.id);
    const affinity = buildAffinity(graph, { modules, weights: dataWeights });
    const dataBetween = (a, b) => affinity.edges.find((e) => e.a === a && e.b === b)?.parts.D;
    const orderCustomer = dataBetween('module:Contacts/Customer.cs', 'module:Sales/Order.cs');
    assert.ok(orderCustomer > 0);
    assert.equal(orderCustomer, dataBetween('module:Contacts/Address.cs', 'module:Sales/Line.cs'));
    const sales = new Set(modules.filter((m) => m.startsWith('module:Sales/')));
    const { metrics, details } = boundary(graph, sales);
    assert.equal(metrics['boundary.cross_joins'], 3);
    assert.equal(metrics['boundary.orm_relationships'], 3);
    assert.equal(metrics['boundary.orm_foreign_keys'], 3);
    assert.ok(details.evidence['boundary.cross_joins'].includes(edge(order, customer).id));
    const tableOf = (id) => graph.out(id, 'REFERENCES').find((e) => e.attrs.relation === 'table_mapping').to;
    const join = graph.addEdge('JOINS_WITH', tableOf(order), tableOf(customer));
    const withJoin = boundary(graph, sales);
    assert.equal(withJoin.metrics['boundary.cross_joins'], 3);
    assert.ok(withJoin.details.evidence['boundary.cross_joins'].includes(join.id));

    const cycle = findings.find((f) => f.kind === 'module.dependency-cycle' && f.scope.includes('Sales/Order.cs'));
    assert.ok(cycle);
    const explanation = execFileSync(process.execPath, [bin, 'explain', cycle.id, '--cwd', dir], { encoding: 'utf8' });
    assert.match(explanation, /Sales\/Order.cs:12.*EF Core navigation property Order.Customer/);
    assert.match(explanation, /EF Core navigation property Customer.Orders/);

    const { details: records } = await decompose(ctx, { config, drivers: ['independent_deploy'] });
    const salesRecord = records.find((r) => r.candidate.modules.includes('module:Sales/Order.cs'));
    assert.ok(salesRecord, JSON.stringify(records.map((r) => r.candidate.modules)));
    const t6 = salesRecord.readiness_checks.find((r) => r.treatment === 'T6' && r.signal === 'boundary.orm_foreign_keys');
    assert.equal(t6.met, true);
    assert.ok(t6.evidence.length);
    assert.ok(salesRecord.first_slice.sequence.includes('expose-events'));
    assert.equal(salesRecord.first_slice.pattern, 'migration.expose-events');
    assert.ok(salesRecord.favoring_signals.some((r) => r.signal === 'boundary.orm_relationships' && r.evidence.includes(t6.evidence[0])));

    const cli = (...args) => execFileSync(process.execPath, [bin, ...args, '--cwd', dir], { encoding: 'utf8' });
    assert.match(cli('decompose', 'show', salesRecord.id), /Expose events first/);
    const { slices } = JSON.parse(cli('plan', 'Decouple the order model', '--from', salesRecord.id, '--json'));
    const outbox = slices.find((s) => s.patterns.includes('migration.expose-events'));
    assert.equal(outbox.objective, salesRecord.first_slice.objective);
    assert.ok(outbox.patterns.includes('distributed.transactional-outbox'));
    assert.ok(ctx.store.all('SELECT kind FROM proof_obligations WHERE slice_id = ?', outbox.id).some(({ kind }) => kind === 'contract'));
  } finally {
    ctx.store.close();
  }
});

test('staged and incremental mapping retain EF relationships and detect event evidence at the candidate', async () => {
  const { ctx, dir, config, cfg, mapped } = await analyse('ef-relationships', { config: { map: { staged: true } }, skipDiagnose: true });
  try {
    assert.equal(mapped.staged, true);
    appendFileSync(join(dir, 'Sales/Order.cs'), '\npublic record OrderPlaced : INotification;\n');
    await mapRepository(ctx, { config, configDigest: cfg.digest });
    const graph = Graph.fromStore(ctx.store);
    const members = new Set(['module:Sales/Order.cs', 'module:Sales/Line.cs']);
    const { metrics } = boundary(graph, members);
    assert.equal(metrics['boundary.events_present'], 1);
    assert.equal(metrics['boundary.orm_relationships'], 3);
    const select = (events) => selectTreatment({
      target: 'backend', drivers: [],
      signals: { ...metrics, 'boundary.events_present': events, 'layer.violations': 2, 'tests.present': 1 },
    });
    assert.deepEqual(select(1).sequence, ['T1']);
    assert.deepEqual(select(0).sequence, ['expose-events', 'T1']);
  } finally {
    ctx.store.close();
  }
});

test('topic publishes and nested queue consumers count as candidate event evidence', () => {
  const graph = new Graph();
  const mod = 'module:orders.cs';
  const method = 'method:orders.cs#Listen';
  graph.addNode(mod, 'module');
  graph.addNode(method, 'method');
  graph.addEdge('CONTAINS', mod, method);
  graph.addNode('topic:orders', 'topic');
  graph.addNode('queue:orders', 'queue');
  const publishes = graph.addEdge('PUBLISHES', mod, 'topic:orders');
  const consumes = graph.addEdge('CONSUMES', method, 'queue:orders');
  for (const edge of [publishes, consumes]) {
    const isolated = new Graph();
    for (const node of graph.nodes()) isolated.addNode(node.id, node.type);
    isolated.addEdge('CONTAINS', mod, method);
    isolated.addEdge(edge.type, edge.from, edge.to);
    const { metrics, details } = boundary(isolated, new Set([mod]));
    assert.equal(metrics['boundary.events_present'], 1);
    assert.deepEqual(details.evidence['boundary.events_present'], [edge.id]);
  }
});

test('EF relationship hubs stop contributing after 40 distinct module users', () => {
  const graph = new Graph();
  const entity = (n) => {
    const mod = `module:Model${n}.cs`;
    const type = `class:Model${n}.cs#Model${n}`;
    graph.addNode(mod, 'module');
    graph.addNode(type, 'class');
    graph.addEdge('CONTAINS', mod, type);
    return type;
  };
  const center = entity(0);
  const members = new Set(['module:Model0.cs']);
  const addUser = (n) => graph.addEdge('REFERENCES', entity(n), center, { orm: 'efcore', navigations: [{ member: 'Owner' }] });
  for (let i = 1; i <= 40; i++) addUser(i);
  const affinity = () => buildAffinity(graph, { modules: graph.nodes('module').map((m) => m.id), weights: dataWeights });
  assert.equal(affinity().edges.length, 40);
  assert.equal(boundary(graph, members).metrics['boundary.orm_relationships'], 40);
  addUser(41);
  assert.equal(affinity().edges.length, 0);
  assert.equal(boundary(graph, members).metrics['boundary.orm_relationships'], 0);
});

test('fresh FK evidence puts T6 before extraction; navigation alone supports event exposure', () => {
  const select = (overrides = {}, options = {}) => selectTreatment({
    target: 'backend', drivers: ['independent_deploy'], ...options,
    signals: {
      'driver.any': 1, 'driver.independent_deploy': 1, 'boundary.robust': 1, 'boundary.cross_transactions': 0,
      'boundary.shared_table_writers': 0, 'boundary.cross_joins': 0, 'boundary.orm_relationships': 1,
      'boundary.outbound_dependencies': 1, 'boundary.calls_per_request_p95': 1, 'ownership.alignment': 1,
      'requests.interceptable': 1, 'traces.available': 1, 'ci.per_unit_pipeline': 1, 'tests.present': 1,
      'boundary.events_present': 0, ...overrides,
    },
  });
  assert.deepEqual(select().sequence, ['expose-events', 'T3']);
  const fk = { 'boundary.orm_foreign_keys': 1 };
  const result = select(fk);
  assert.equal(result.treatment, 'T6');
  assert.deepEqual(result.sequence, ['expose-events', 'T6', 'T3']);
  assert.ok(result.favoring_signals.some((f) => f.signal === 'boundary.orm_foreign_keys'));
  assert.ok(result.favoring_signals.some((f) => f.signal === 'boundary.orm_relationships'));
  assert.deepEqual(select({ ...fk, 'boundary.events_present': 1 }).sequence, ['T6', 'T3']);
  assert.deepEqual(select(fk, { stale: new Set(['boundary.orm_foreign_keys']) }).sequence, ['expose-events', 'T3']);
  const onlyShared = select({ 'boundary.orm_relationships': 0, 'boundary.shared_table_writers': 1, 'cycle.boundary_edges': 3 });
  assert.equal(onlyShared.sequence[0], 'expose-events');
  assert.ok(!onlyShared.sequence.includes('T3'));
  assert.equal(requiresDataFirst('T2', fk, new Set()), false);
  assert.equal(requiresDataFirst('T3', fk, new Set()), true);
  const retain = select({ ...fk, 'requests.interceptable': 0, 'traces.available': undefined, 'ownership.alignment': undefined });
  assert.equal(retain.treatment, 'T0');
  assert.deepEqual(retain.sequence, ['contracts', 'observability', 'ownership']);
  assert.deepEqual(select(fk, { retainBecause: 'unstable boundary' }).sequence, ['T0']);
});
