import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { validateArtifact } from '../../../runtime/core/schema.mjs';
import { compareReadiness, extractionReadiness } from '../../../runtime/decompose/readiness.mjs';
import { relativeLimits, readinessFor, selectTreatment } from '../../../runtime/decompose/select.mjs';
import { sequenceCandidates, valueTierMatcher } from '../../../runtime/decompose/sequence.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { createCampaign } from '../../../runtime/plan/campaign.mjs';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());

test('readiness averages all six terms and normalizes outbound dependencies by file count', () => {
  const metrics = {
    'boundary.cohesion': 0.8, 'cycle.boundary_edges': 3, 'boundary.outbound_dependencies': 4,
    'module.co_change_leak': 0.75, 'boundary.stability': 0.4, 'boundary.shared_table_writers': 0,
  };
  assert.equal(extractionReadiness(metrics, 4, true), 0.533);
  assert.equal(extractionReadiness(metrics, 2, true), 0.506);
  assert.equal(extractionReadiness({}, 4), 0.5);
  assert.equal(extractionReadiness({}, 4, true), 0.583);
  assert.equal(extractionReadiness({}, 4, false), 0.417);
});

test('rank puts higher readiness first and breaks ties by DEC id', () => {
  const rows = [
    { id: 'DEC-0001', readiness: 0.1 },
    { id: 'DEC-0003', readiness: 0.9 },
    { id: 'DEC-0002', readiness: 0.9 },
  ];
  assert.deepEqual(rows.sort(compareReadiness).map((r) => r.id), ['DEC-0002', 'DEC-0003', 'DEC-0001']);
});

test('relative T2 and T3 thresholds use the lower quartile with absolute floors', () => {
  const candidates = [18, 7, 11, 23, 9].map((n) => ({
    metrics: { 'boundary.interface_count': n, 'boundary.outbound_dependencies': n - 2 },
  }));
  assert.deepEqual(relativeLimits(candidates.slice(0, 3)), {});
  const relative = relativeLimits(candidates);
  assert.deepEqual(relative, { 'boundary.interface_count': 9, 'boundary.outbound_dependencies': 7 });
  assert.deepEqual(relativeLimits(Array(4).fill({ metrics: { 'boundary.interface_count': 1, 'boundary.outbound_dependencies': 0 } })),
    { 'boundary.interface_count': 5, 'boundary.outbound_dependencies': 3 });

  const base = {
    'boundary.interface_count': 9, 'boundary.outbound_dependencies': 7, 'cycle.boundary_edges': 0,
    'module.co_change_leak': 0.5, 'module.consumers': 1, 'tests.present': 1, 'boundary.shared_table_writers': 0,
    'boundary.robust': 1, 'ownership.alignment': 1, 'boundary.cross_transactions': 0, 'boundary.cross_joins': 0,
    'boundary.calls_per_request_p95': 1, 'requests.interceptable': 1, 'traces.available': 1, 'ci.per_unit_pipeline': 1,
  };
  const t2 = { target: 'backend', signals: base, drivers: [] };
  const fit = (input) => selectTreatment(input).evaluations.find((e) => e.treatment === 'T2').fit;
  assert.equal(fit(t2), 'not_applicable');
  // The interface predicate now passes, but the card's hard shared-state checklist still applies.
  assert.equal(fit({ ...t2, relative }), 'insufficient_evidence');
  const narrow = (relative) => readinessFor({ ...t2, relative, treatments: ['T2'] }).find((r) => r.id === 'narrow-surface');
  assert.equal(narrow().met, false);
  assert.equal(narrow(relative).met, true);
  const t3 = { ...t2, drivers: ['independent_deploy'], signals: { ...base, 'driver.any': 1, 'driver.independent_deploy': 1 } };
  assert.notEqual(selectTreatment(t3).treatment, 'T3');
  assert.equal(selectTreatment({ ...t3, relative }).treatment, 'T3');
  assert.notEqual(selectTreatment({ ...t3, relative, signals: { ...t3.signals, 'boundary.cross_transactions': 1 } }).treatment, 'T3');
  const rows = readinessFor({ ...t3, relative, treatments: ['T2', 'T3'] });
  for (const [signal, threshold] of Object.entries(relative)) {
    const row = rows.find((r) => r.signal === signal);
    assert.deepEqual([row.value, row.threshold], [threshold, threshold]);
  }
});

test('value tiers require an unambiguous strict majority and retain declaration provenance', () => {
  const graph = new Graph();
  const ids = ['orders/a.cs', 'orders/b.cs', 'elsewhere/c.cs', 'elsewhere/d.cs'].map((path) => `module:${path}`);
  for (const [i, id] of ids.entries()) graph.addNode(id, 'module', { attrs: { namespace: i < 3 ? 'Shop.Orders.Sub' : 'Shop.OrdersExtra' } });
  const declarations = [
    { tier: 'core', match: ['orders/**'], source: 'ADR 12' },
    { tier: 'core', match: ['ns:Shop.Orders'], quote: 'Order orchestration differentiates us.' },
    { tier: 'generic', match: ['elsewhere/**'] },
  ];
  assert.equal(validateArtifact('config', { version: 1, decomposition: { relative_thresholds: true, value_tiers: declarations } }).valid, true);
  assert.equal(validateArtifact('config', { version: 1, decomposition: { value_tiers: [{ tier: 'generic', match: ['seed:x'] }] } }).valid, false);
  const match = valueTierMatcher(graph, declarations);
  assert.deepEqual(match(ids), {
    tier: 'core', matched: 3,
    provenance: [
      { match: ['orders/**'], source: 'ADR 12', quote: null },
      { match: ['ns:Shop.Orders'], source: null, quote: 'Order orchestration differentiates us.' },
    ],
    treatment_note: 'Rethink/redesign the core capability as part of the selected treatment.',
  });
  assert.equal(match([ids[0], ids[3]]), null);
  const conflicts = valueTierMatcher(graph, [...declarations, { tier: 'generic', match: ['orders/**'] }]);
  assert.equal(conflicts(ids), null);
  assert.match(match([ids[3]]).treatment_note, /buy-and-wrap or lift-and-shift/);
});

test('the sequence schedules callees first, prioritizes pain, defers shared and generic candidates and enables before treatment', () => {
  const graph = new Graph();
  const records = Array.from({ length: 10 }, (_, i) => {
    const id = `DEC-${String(i + 1).padStart(4, '0')}`;
    const module = `module:${i}`;
    graph.addNode(module, 'module');
    return { id, treatment: 'T2', candidate: { name: id, modules: [module], metrics: {} } };
  });
  const [caller, callee, high, low, shared, generic, cycleA, cycleB, drill, consumer] = records;
  const member = (r) => r.candidate.modules[0];
  const edge = (from, to, type = 'IMPORTS', attrs = {}) => graph.addEdge(type, member(from), member(to), attrs);
  edge(caller, callee, 'CALLS');
  edge(caller, shared);
  edge(consumer, shared);
  edge(cycleA, cycleB);
  edge(cycleB, cycleA);
  edge(low, generic, 'IMPORTS', { confidence: 'low' });
  drill.drill_down_of = 'package:drill';
  edge(drill, high);
  high.candidate.metrics = { 'boundary.coupling': 0.8, 'module.co_change_leak': 0.5, 'boundary.shared_table_writers': 1 };
  low.candidate.metrics = { 'boundary.coupling': 0.5, 'module.co_change_leak': 0.4 };
  generic.candidate.metrics = { 'boundary.coupling': 1, 'module.co_change_leak': 0.9 };
  generic.value_tier = { tier: 'generic' };
  const steps = sequenceCandidates(graph, records);
  assert.deepEqual(steps.filter((s) => s.step === 'enable').map((s) => [s.id, s.wave, s.enable]), [
    [high.id, 0, ['data']], [callee.id, 0, ['contracts']], [caller.id, 0, ['contracts']],
  ]);
  assert.equal(steps.findIndex((s) => s.step === 'treatment'), 3);
  assert.equal(high.sequencing.pain, 0.4);
  assert.ok(high.sequencing.order < low.sequencing.order);
  assert.ok(low.wave < shared.wave && shared.wave < consumer.wave && consumer.wave < generic.wave);
  assert.ok(callee.wave < caller.wave && shared.wave < caller.wave);
  assert.deepEqual(caller.sequencing.depends_on, [callee.id, shared.id]);
  assert.deepEqual(low.sequencing.depends_on, []);
  assert.equal(cycleA.wave, cycleB.wave);
  assert.deepEqual(cycleA.sequencing.cycle, [cycleA.id, cycleB.id]);
  assert.equal(drill.wave, undefined);
});

test('plan from a saved recommendation carries wave and tier advice and puts enablement before extraction', () => {
  const p = K.makeProject();
  const dir = join(p.ctx.paths.base, 'decompositions');
  mkdirSync(dir, { recursive: true });
  const id = 'DEC-0002';
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, candidate: { name: 'Checkout', modules: ['module:src/a.js'] }, treatment: 'T2',
    first_slice: { sequence: ['T2'], scope: { include: ['src/a.js'] }, objective: 'Put a facade in front of Checkout' },
    driver: [], favoring_signals: [], rejected_treatments: [], wave: 2,
    sequencing: { ref: id, order: 2, pain: 0.4, depends_on: ['DEC-0001'], enable: ['data', 'contracts'] },
    value_tier: { tier: 'core', treatment_note: 'Rethink/redesign Checkout.' },
  }));
  const { campaign, slices: [data, calls, extraction] } = createCampaign(p.ctx, { config: K.cfg(), actor: 'model:main', objective: 'Extract checkout', decomposition: id });
  assert.match(campaign.rationale, /Wave 2, pain 0.4, depends on DEC-0001. Rethink\/redesign Checkout/);
  assert.match(data.objective, /ownership and write contracts/);
  assert.match(calls.objective, /contract tests and document any event prerequisites/);
  assert.deepEqual(calls.preconditions, [data.id]);
  assert.deepEqual(extraction.preconditions, [calls.id]);
  assert.equal(extraction.treatment, 'T2');
});

test('top-level candidates are listed before drill-down fragments, then by readiness (#390)', async () => {
  const { compareReadiness } = await import('../../../runtime/decompose/readiness.mjs');
  const rows = [
    { id: 'DEC-3', readiness: 0.9, drill_down_of: 'DEC-1' },
    { id: 'DEC-2', readiness: 0.4 },
    { id: 'DEC-1', readiness: 0.6 },
  ];
  assert.deepEqual(rows.sort(compareReadiness).map((r) => r.id), ['DEC-1', 'DEC-2', 'DEC-3']);
});
