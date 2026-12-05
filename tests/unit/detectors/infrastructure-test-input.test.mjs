// Infrastructure and supply-chain findings on test input (#595): manifests, charts and Dockerfiles
// under test paths and fixture directories are skipped; examples/ and samples/ rank below deployed configuration.

import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkTmp } from '../../helpers/tmp.mjs';

const { Graph } = await import('../../../runtime/graph/graph.mjs');
const { nodeFact, prov } = await import('../../../runtime/graph/facts.mjs');
const { openProject } = await import('../../../runtime/context.mjs');
const { loadConfig } = await import('../../../runtime/policy/config.mjs');
const { diagnose } = await import('../../../runtime/diagnose/engine.mjs');
const { isTestInput } = await import('../../../runtime/graph/census.mjs');

const P = prov({ source_type: 'config', source_ref: 'test:1', extractor: 'test@0', confidence: 'high' });
const deployment = (path) => nodeFact('workload', `${path}/Deployment/web`, { name: 'web', path, attrs: { kind: 'Deployment', replicas: 3 } }, P);
const dockerfile = (path) => nodeFact('image', path, { name: path, path, attrs: { kind: 'Dockerfile', unpinned_bases: 1, latest_bases: ['node:latest'] } }, P);

const FIXTURES = ['hack/testdata/deployment.yaml', 'test/fixtures/pkg/kubectl/expose.yaml', 'test/e2e/testing-manifests/statefulset.yaml', 'pkg/fixtures/deployment.yaml', 'pkg/services/ngalert/api/test-data/prom/main.tf', 'tools/test_data/deployment.yaml'];

test('isTestInput: test paths and fixture directories, not deployed configuration', () => {
  for (const p of [...FIXTURES, 'test/images/agnhost/Dockerfile', 'e2e/manifests/web.yaml']) assert.ok(isTestInput(p), p);
  for (const p of ['deploy/web.yaml', 'charts/web/templates/deployment.yaml', 'examples/web.yaml', 'Dockerfile', 'testing/web.yaml']) assert.ok(!isTestInput(p), p);
});

test('diagnose: infrastructure and unpinned-image findings on test input are skipped and counted; examples rank last', async () => {
  const dir = mkTmp(join(tmpdir(), 'unknot-infra-input-'));
  const ctx = openProject(dir, { create: true });
  const { config } = loadConfig(ctx);
  const paths = ['a/examples/deployment.yaml', 'charts/web/templates/deployment.yaml', 'deploy/web.yaml', ...FIXTURES];
  const graph = Graph.fromFacts([...paths.map(deployment), dockerfile('test/images/agnhost/Dockerfile'), dockerfile('build/Dockerfile')]);
  const res = await diagnose(ctx, { config, graph, only: ['infrastructure', 'security'] });
  ctx.store.close?.();
  assert.deepEqual(res.errors, []);
  const pdb = res.findings.filter((f) => f.kind === 'infrastructure.missing-disruption-budget').map((f) => f.scope[0]);
  assert.deepEqual([...pdb].sort(), ['a/examples/deployment.yaml', 'charts/web/templates/deployment.yaml', 'deploy/web.yaml']);
  assert.equal(pdb.at(-1), 'a/examples/deployment.yaml', 'the example ranks below deployed configuration');
  const touched = res.findings.flatMap((f) => f.scope);
  for (const p of [...FIXTURES, 'test/images/agnhost/Dockerfile']) assert.ok(!touched.includes(p), `no finding on ${p}`);
  assert.ok(res.findings.some((f) => f.kind === 'security.unpinned-build-inputs' && f.scope[0] === 'build/Dockerfile'));
  assert.equal(res.stats.test_input_skipped, FIXTURES.length + 1);
});
