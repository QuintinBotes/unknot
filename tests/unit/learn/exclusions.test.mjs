// Scoped exclusions from repeated `wrong` rejections (#529): rejections that share a structural
// trait propose one detector + trait rule for a person to accept; an accepted rule stops the
// detector on matching subjects.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
const { Graph } = await import('../../../runtime/graph/graph.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');
const { openProject } = await import('../../../runtime/context.mjs');
const { diagnose, recordDecision } = await import('../../../runtime/diagnose/engine.mjs');
const { DEFAULT_CONFIG } = await import('../../../runtime/policy/defaults.mjs');
const { validateArtifact } = await import('../../../runtime/core/schema.mjs');
const { detectorFeedback, exclusionProposals } = await import('../../../runtime/learn/calibration.mjs');

const p = prov({ source_type: 'ast', extractor: 'test@1.0.0' });
const DETECTOR = 'local.long-parameter-list';

// Six services with an eight-parameter constructor, each resolved by the container from its
// interface (as the DI adapter links them), and four unregistered classes with an
// eight-parameter method.
function graph() {
  const facts = [];
  const cls = (name, member, registered) => {
    const path = `src/${name}.cs`;
    facts.push(nodeFact('module', path, { path, attrs: { language: 'csharp' } }, p));
    facts.push(nodeFact('class', `${path}#${name}`, { name, path, attrs: { type_kind: 'class', language: 'csharp' } }, p));
    facts.push(nodeFact('method', `${path}#${name}.${member}`, { name: member, path, attrs: { params: 8, lines: 10, cyclomatic: 1, owner: name, exported: true, language: 'csharp' } }, p));
    facts.push(edgeFact('CONTAINS', `module:${path}`, `class:${path}#${name}`, {}, p));
    facts.push(edgeFact('CONTAINS', `class:${path}#${name}`, `method:${path}#${name}.${member}`, {}, p));
    if (registered) {
      facts.push(nodeFact('interface', `src/I${name}.cs#I${name}`, { name: `I${name}`, path: `src/I${name}.cs`, attrs: {} }, p));
      facts.push(edgeFact('RESOLVES_TO', `interface:src/I${name}.cs#I${name}`, `class:${path}#${name}`, { via: 'container' }, p));
    }
  };
  for (const n of ['Orders', 'Customers', 'Catalog', 'Shipping', 'Payments', 'Taxes']) cls(`${n}Service`, `${n}Service`, true);
  for (const n of ['Report', 'Export', 'Import', 'Mailer']) cls(n, 'Run', false);
  return Graph.fromFacts(facts);
}

async function setup() {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const config = structuredClone(DEFAULT_CONFIG);
  const g = graph();
  const { findings } = await diagnose(ctx, { config, graph: g, only: ['local'] });
  const long = findings.filter((f) => f.detector.id === DETECTOR);
  assert.equal(long.length, 10, long.map((f) => f.title).join('\n'));
  const reject = (fs) => fs.forEach((f) => recordDecision(ctx, { finding: f, decision: 'reject', reason: 'wrong', rationale: 'DI constructor, the container passes these', actor: 'human:test', days: 90 }));
  const open = () => ctx.store.all("SELECT body FROM findings WHERE status = 'open'").map((r) => JSON.parse(r.body));
  return { ctx, config, g, long, reject, open, ctors: long.filter((f) => /Service\.\w+Service/.test(f.key)), methods: long.filter((f) => f.key.endsWith('.Run')) };
}

test('five wrong rejections on DI-registered constructors propose one rule scoped to the detector and that trait', async () => {
  const { ctx, config, g, ctors, reject, open } = await setup();
  reject(ctors.slice(0, 5));
  const proposals = exclusionProposals(detectorFeedback(ctx), g, config, open());
  assert.equal(proposals.length, 1, JSON.stringify(proposals));
  assert.equal(proposals[0].detector, DETECTOR);
  assert.deepEqual(proposals[0].exclude, { member_kind: 'constructor', di_registered: true });
  assert.equal(proposals[0].rejections, 5);
  assert.equal(proposals[0].hides, 1, 'the sixth DI constructor, still open');
  assert.match(proposals[0].reason, /5 of 5 .* a constructor, on a class the DI container registers/);
});

test('three wrong rejections without a shared trait propose nothing', async () => {
  const { ctx, config, g, methods, reject, open } = await setup();
  reject(methods.slice(0, 3));
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, config, open()), []);
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, config, open(), { minRejections: 3 }), [], 'not for want of rejections: they share no trait');
});

test('no rule an accepted finding matches, and none already in the configuration', async () => {
  const { ctx, config, g, ctors, reject, open } = await setup();
  reject(ctors.slice(0, 5));
  recordDecision(ctx, { finding: ctors[5], decision: 'accept', rationale: 'this one really takes too many', actor: 'human:test', days: 90 });
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, config, open()), []);
  const accepted = { ...config, detectors: { [DETECTOR]: { exclude: [{ member_kind: 'constructor', di_registered: true }] } } };
  ctx.store.run('DELETE FROM decisions WHERE decision = ?', 'accept');
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, accepted, open()), []);
});

test('an accepted rule stops the detector on matching subjects only, and the schema checks its shape', async () => {
  const { ctx, config, g } = await setup();
  const rule = { member_kind: 'constructor', di_registered: true };
  const scoped = { ...config, detectors: { [DETECTOR]: { exclude: [rule] } } };
  const res = await diagnose(ctx, { config: scoped, graph: g, only: ['local'] });
  const left = res.findings.filter((f) => f.detector.id === DETECTOR);
  assert.deepEqual(left.map((f) => f.key.split('#')[1]).sort(), ['Export.Run', 'Import.Run', 'Mailer.Run', 'Report.Run']);
  assert.equal(res.stats.excluded, 6);
  assert.ok(validateArtifact('config', { version: 1, detectors: { [DETECTOR]: { params: 7, exclude: [rule, { decorators: ['Inject'] }] } } }).valid);
  assert.ok(!validateArtifact('config', { version: 1, detectors: { [DETECTOR]: { exclude: [{ path: 'src/**' }] } } }).valid, 'an unknown trait is refused');
  assert.ok(!validateArtifact('config', { version: 1, detectors: { [DETECTOR]: { exclude: [{}] } } }).valid, 'an empty rule would exclude everything');
});
