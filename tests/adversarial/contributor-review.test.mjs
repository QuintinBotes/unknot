import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { mapRepository } from '../../runtime/graph/builder.mjs';
import { classifyRisk } from '../../runtime/policy/risk.mjs';
import { neededApprovals } from '../../runtime/apply/apply.mjs';
import { laneProblems, sliceStanding } from '../../runtime/policy/lanes.mjs';

after(() => K.cleanup());

test('stored module evidence raises older slices even if their proposed surfaces omit it', async () => {
  const { ctx } = K.makeProject();
  const config = K.cfg({ decomposition: { min_shared_commits: 1 }, detectors: { 'module.knowledge-concentration': { min_commits: 1 } } });
  await mapRepository(ctx, { config, configDigest: K.canonical.digest(config) });
  const body = { kind: 'code', objective: 'Simplify module', scope: { include: ['src/{a,b}.js'], exclude: [] }, surfaces: { knowledge_concentration: false } };
  const slice = { state: 'AWAITING_APPROVAL', risk: 'low', body };
  assert.deepEqual(neededApprovals(slice, config, ctx).roles, ['affected-owner', 'code-owner']);
  assert.ok(laneProblems(slice, config, ctx).some((p) => p.includes('affected-owner')));
  const singleRole = { ...config, approvals: { ...config.approvals, medium: ['code-owner'] } };
  assert.ok(laneProblems(slice, singleRole, ctx).includes('medium risk'));
  assert.equal(sliceStanding(slice, singleRole, ctx).risk, 'medium');
  const risk = (s) => classifyRisk(s, { ctx, config, proven: { qualifies: true } }).risk;
  assert.equal(risk(body), 'medium');
  assert.equal(risk({ ...body, declared_risk: 'critical' }), 'critical');
  const exclude = { ...body, scope: { include: ['src/**'], exclude: ['src/**'] } };
  assert.equal(risk(exclude), 'low');
  assert.equal(risk({ ...exclude, changes: [{ path: 'src/a.js' }] }), 'medium');
});
