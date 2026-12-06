import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectTreatment } from '../../../runtime/decompose/select.mjs';

const base = {
  'tests.present': 3, 'boundary.robust': 1, 'cycle.size': 0, 'boundary.shared_table_writers': 0, 'boundary.cross_joins': 0,
  'boundary.cross_transactions': 0, 'ownership.alignment': 0.95, 'module.co_change_leak': 0.05, 'boundary.outbound_dependencies': 0,
  'boundary.calls_per_request_p95': 1, 'requests.interceptable': 1, 'traces.available': 1, 'layer.violations': 2,
  'boundary.interface_count': 3, 'boundary.size': 8, 'owners.count': 1, 'contracts.present': 1,
};

test('without a driver, service extraction is never chosen', () => {
  const r = selectTreatment({ target: 'backend', signals: { ...base, 'driver.any': 0 }, drivers: [] });
  assert.notEqual(r.treatment, 'T3');
  assert.ok(r.rejected_treatments.some((x) => x.treatment === 'T3'));
});

test('with a driver and clean data boundaries, the least invasive treatment that serves it wins', () => {
  const r = selectTreatment({ target: 'backend', signals: { ...base, 'driver.any': 1, 'driver.independent_deploy': 1 }, drivers: ['independent_deploy'] });
  assert.ok(['T3', 'T6'].includes(r.treatment) || r.treatment === 'T0', r.treatment);
  for (const t of r.rejected_treatments) assert.ok(t.reason.length > 0);
});

test('shared tables put database decomposition before service extraction', () => {
  const r = selectTreatment({ target: 'backend', signals: { ...base, 'boundary.shared_table_writers': 0, 'boundary.cross_joins': 2, 'driver.any': 1, 'driver.independent_deploy': 1 }, drivers: ['independent_deploy'] });
  if (r.sequence.includes('T3')) assert.deepEqual(r.sequence.slice(-2), ['T6', 'T3']);
});

test('hard contraindications reject treatments with reasons', () => {
  const r = selectTreatment({ target: 'backend', signals: { ...base, 'boundary.cross_transactions': 3, 'ownership.alignment': 0.4, 'driver.any': 1, 'driver.independent_deploy': 1 }, drivers: ['independent_deploy'] });
  assert.notEqual(r.treatment, 'T3');
  assert.match(r.rejected_treatments.find((x) => x.treatment === 'T3').reason, /contraindicated|precondition/);
});

test('missing tests make characterization a prerequisite, not a rejection', () => {
  const r = selectTreatment({ target: 'backend', signals: { ...base, 'tests.present': 0, 'tests.characterization': 0, 'driver.any': 0 }, drivers: [] });
  if (r.treatment !== 'T0') assert.equal(r.sequence[0], 'characterization');
});

test('frontend without a driver prefers the modular monolith over micro-frontends', () => {
  const r = selectTreatment({ target: 'frontend', signals: { ...base, 'frontend.routes': 30, 'frontend.cross_feature_imports': 12, 'frontend.teams': 1, 'driver.any': 0 }, drivers: [] });
  assert.notEqual(r.treatment, 'T7');
});

test('a treatment favoured only by stale signals is not chosen, and the rejection says why (#239)', () => {
  const signals = { ...base, 'driver.any': 0 };
  const fresh = selectTreatment({ target: 'backend', signals, drivers: [] });
  assert.equal(fresh.treatment, 'T1');
  assert.deepEqual(fresh.favoring_signals.map((f) => f.signal), ['layer.violations']);
  const stale = selectTreatment({ target: 'backend', signals, drivers: [], stale: new Set(['layer.violations']) });
  assert.notEqual(stale.treatment, 'T1');
  assert.match(stale.rejected_treatments.find((x) => x.treatment === 'T1').reason, /favoured only by expired evidence: layer.violations/);
  // Beside a fresh favouring signal a stale one still counts, marked stale.
  const mixed = selectTreatment({ target: 'backend', signals: { ...signals, 'cycle.boundary_edges': 2 }, drivers: [], stale: new Set(['layer.violations']) });
  assert.equal(mixed.treatment, 'T1');
  assert.deepEqual(mixed.favoring_signals.map((f) => [f.signal, f.stale ?? false]), [['cycle.boundary_edges', false], ['layer.violations', true]]);
});

test('a co-change leak measured on too few files does not by itself select T1 over T0 (#597)', () => {
  const signals = { ...base, 'driver.any': 0, 'layer.violations': 0, 'module.co_change_leak': 0.5 };
  assert.equal(selectTreatment({ target: 'backend', signals, drivers: [] }).treatment, 'T1');
  const lowSupport = new Set(['module.co_change_leak']);
  const small = selectTreatment({ target: 'backend', signals, drivers: [], lowSupport });
  assert.equal(small.treatment, 'T0');
  assert.match(small.rejected_treatments.find((x) => x.treatment === 'T1').reason, /low-support.*min_candidate_files.*module\.co_change_leak/);
  // Beside a counted signal it still counts, marked low-support.
  const mixed = selectTreatment({ target: 'backend', signals: { ...signals, 'cycle.boundary_edges': 2 }, drivers: [], lowSupport });
  assert.equal(mixed.treatment, 'T1');
  assert.deepEqual(mixed.favoring_signals.map((f) => [f.signal, f.low_support ?? false]), [['cycle.boundary_edges', false], ['module.co_change_leak', true]]);
});
