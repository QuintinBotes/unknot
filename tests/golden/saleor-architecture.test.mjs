import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse } from './_harness.mjs';

const { architectureViews } = await import('../../runtime/artifacts/architecture.mjs');
const { Graph } = await import('../../runtime/graph/graph.mjs');
const r = await analyse('saleor-shaped', { skipDiagnose: true });
const graph = Graph.fromStore(r.ctx.store);
const report = architectureViews(graph);

test('#384: a Saleor-shaped Compose stack has one deployable and its dependencies', () => {
  assert.equal(r.mapped.status, 'complete');
  assert.ok(report.styles.some((s) => s.style === 'monolith'));
  assert.ok(!report.styles.some((s) => ['microservices', 'service-based'].includes(s.style)));
  assert.match(report.views.landscape.notes[0], /^1 deployable unit,/);
  const containers = report.views.containers.containers;
  assert.deepEqual(containers.filter((c) => c.external).map((c) => c.name).sort(), ['cache', 'dashboard', 'db', 'mailpit']);
  assert.deepEqual(containers.find((c) => c.name === 'saleor').modules, ['saleor/settings.py']);
  for (const name of ['db', 'cache', 'mailpit']) {
    assert.ok(graph.out('service:compose/saleor', 'DEPENDS_ON').some((e) => e.to === `service:compose/${name}`));
  }
});

test('#385: Semgrep rules and their examples contribute no jobs beside the beat schedule', () => {
  assert.deepEqual(graph.nodes('job').map((j) => [j.path, j.name, j.attrs.task]), [
    ['saleor/settings.py', 'expire-checkouts', 'saleor.checkout.tasks.expire'],
  ]);
  assert.match(report.styles.find((s) => s.style === 'pipes-and-filters/batch').evidence[0].summary, /^1 job node/);
});

test('#385: batch styles ignore tooling jobs from older graphs', () => {
  const g = new Graph();
  for (const path of ['.semgrep/celery.py', 'config/semgrep.celery.yaml', 'lint/codeql/queries/check.ql', 'lint/eslint/rules/check.js']) {
    g.addNode(`job:${path}`, 'job', { path });
  }
  assert.ok(!architectureViews(g).styles.some((s) => s.style === 'pipes-and-filters/batch'));
});

test('#384: a published local image is a deployable and off-repository builds are dependencies', async () => {
  const published = await analyse('saleor-shaped', { skipDiagnose: true, extra: {
    'docker-compose.yml': `services:
  saleor:
    image: ghcr.io/example/saleor:v1
  remote:
    build: https://example.org/other.git
  escape:
    build: ../elsewhere
  absolute:
    build: /elsewhere
  dashboard:
    image: ghcr.io/third-party/saleor:v1
`,
    '.github/workflows/publish.yml': `on: push
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: docker/build-push-action@v6
        with:
          context: ./saleor
          push: true
          tags: ghcr.io/example/saleor:v1
`,
  } });
  const g = Graph.fromStore(published.ctx.store);
  const views = architectureViews(g).views;
  assert.match(views.landscape.notes[0], /^1 deployable unit,/);
  assert.equal(g.node('service:compose/saleor').attrs.deployable, true);
  assert.deepEqual(views.containers.containers.filter((c) => c.external).map((c) => c.name).sort(), ['absolute', 'dashboard', 'escape', 'remote']);
  assert.deepEqual(views.containers.containers.find((c) => c.name === 'saleor').modules, ['saleor/settings.py']);
});
