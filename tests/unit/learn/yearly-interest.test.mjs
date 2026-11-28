import assert from 'node:assert/strict';
import { test } from 'node:test';
import { yearlyInterest } from '../../../runtime/learn/estimate.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { DEFAULT_CONFIG } from '../../../runtime/policy/defaults.mjs';

test('annualizes measured file size and change frequency once per path, including quiet files', () => {
  const graph = new Graph();
  graph.addNode('module:x', 'module', { attrs: { loc: 100, window_commits: 4 } });
  graph.addNode('module:y', 'module', { attrs: { loc: 300 } });
  const history = { window_measured: true, window_days: 365 };
  const estimate = (scope, h = history) => yearlyInterest({ scope }, graph, h, DEFAULT_CONFIG.estimates);
  const r = estimate(['x', 'x', 'y']);
  assert.deepEqual([r.low, r.high, r.lines_times_commits], [1, 3, 400]);
  assert.deepEqual([estimate(['y']).low, estimate(['y']).high], [0, 0]);
  assert.equal(estimate(['missing']).low, null);
  assert.equal(estimate(['x'], { window_measured: true, window: 'extended' }).low, null);
  assert.equal(estimate(['x'], { window_measured: false, window_days: 365 }).low, null);
});
