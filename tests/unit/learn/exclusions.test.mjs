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
const OVER = 'local.constructor-over-injection';
const LONG = 'local.long-parameter-list';
const CTOR = { member_kind: 'constructor', di_registered: true };

// Six services the container resolves from their interface (as the DI adapter links them), each
// with an eight-dependency constructor (constructor-over-injection) and an eight-parameter Handle
// method (long-parameter-list on a registered class); and four unregistered classes with an
// eight-parameter Run method (long-parameter-list, no trait).
function graph() {
  const facts = [];
  const method = (path, cls, member) => {
    facts.push(nodeFact('method', `${path}#${cls}.${member}`, { name: `${cls}.${member}`, path, attrs: { params: 8, lines: 10, cyclomatic: 1, owner: cls, exported: true, language: 'csharp' } }, p));
    facts.push(edgeFact('CONTAINS', `class:${path}#${cls}`, `method:${path}#${cls}.${member}`, {}, p));
  };
  const cls = (name, members, registered) => {
    const path = `src/${name}.cs`;
    facts.push(nodeFact('module', path, { path, attrs: { language: 'csharp' } }, p));
    facts.push(nodeFact('class', `${path}#${name}`, { name, path, attrs: { type_kind: 'class', language: 'csharp' } }, p));
    facts.push(edgeFact('CONTAINS', `module:${path}`, `class:${path}#${name}`, {}, p));
    for (const m of members) method(path, name, m);
    if (registered) {
      facts.push(nodeFact('interface', `src/I${name}.cs#I${name}`, { name: `I${name}`, path: `src/I${name}.cs`, attrs: {} }, p));
      facts.push(edgeFact('RESOLVES_TO', `interface:src/I${name}.cs#I${name}`, `class:${path}#${name}`, { via: 'container', registered_in: 'src/Startup.cs', line: 1 }, p));
    }
  };
  for (const n of ['Orders', 'Customers', 'Catalog', 'Shipping', 'Payments', 'Taxes']) cls(`${n}Service`, [`${n}Service`, 'Handle'], true);
  for (const n of ['Report', 'Export', 'Import', 'Mailer']) cls(n, ['Run'], false);
  return Graph.fromFacts(facts);
}

const openRows = (ctx) => ctx.store.all("SELECT body FROM findings WHERE status = 'open'").map((r) => JSON.parse(r.body));

async function setup() {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-proj-')), { create: true });
  const config = structuredClone(DEFAULT_CONFIG);
  const g = graph();
  const { findings } = await diagnose(ctx, { config, graph: g, only: ['local'] });
  const of = (id) => findings.filter((f) => f.detector.id === id);
  const ctors = of(OVER);
  assert.equal(ctors.length, 6, ctors.map((f) => f.title).join('\n'));
  assert.equal(of(LONG).length, 10, 'Handle and Run, never a DI constructor');
  const reject = (fs) => fs.forEach((f) => recordDecision(ctx, { finding: f, decision: 'reject', reason: 'wrong', rationale: 'an orchestrator; it needs every collaborator', actor: 'human:test', days: 90 }));
  return { ctx, config, g, reject, open: () => openRows(ctx), ctors, handles: of(LONG).filter((f) => f.key.endsWith('.Handle')), runs: of(LONG).filter((f) => f.key.endsWith('.Run')) };
}

test('five wrong rejections of constructor over-injection propose one rule scoped to the detector and the constructor traits', async () => {
  const { ctx, config, g, ctors, reject, open } = await setup();
  reject(ctors.slice(0, 5));
  const proposals = exclusionProposals(detectorFeedback(ctx), g, config, open());
  assert.equal(proposals.length, 1, JSON.stringify(proposals));
  assert.equal(proposals[0].detector, OVER);
  assert.deepEqual(proposals[0].exclude, CTOR);
  assert.equal(proposals[0].rejections, 5);
  assert.equal(proposals[0].hides, 1, 'the sixth constructor, still open');
  assert.match(proposals[0].reason, /5 of 5 .* a constructor, on a class the DI container registers/);
});

test('wrong rejections of methods on registered classes propose di_registered alone, which leaves unregistered classes reported', async () => {
  const { ctx, config, g, handles, runs, reject, open } = await setup();
  reject(handles.slice(0, 5));
  const proposals = exclusionProposals(detectorFeedback(ctx), g, config, open());
  assert.deepEqual(proposals.map((x) => [x.detector, x.exclude, x.hides]), [[LONG, { di_registered: true }, 1]], 'not a constructor, so no member_kind; the four Run methods are not hidden');
  const res = await diagnose(ctx, { config: { ...config, detectors: { [LONG]: { exclude: [proposals[0].exclude] } } }, graph: g, only: ['local'] });
  assert.deepEqual(res.findings.filter((f) => f.detector.id === LONG).map((f) => f.key).sort(), runs.map((f) => f.key).sort());
});

test('three wrong rejections without a shared trait propose nothing', async () => {
  const { ctx, config, g, runs, reject, open } = await setup();
  reject(runs.slice(0, 3));
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, config, open()), []);
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, config, open(), { minRejections: 3 }), [], 'not for want of rejections: they share no trait');
});

test('no rule an accepted finding matches, and none already in the configuration', async () => {
  const { ctx, config, g, ctors, reject, open } = await setup();
  reject(ctors.slice(0, 5));
  recordDecision(ctx, { finding: ctors[5], decision: 'accept', rationale: 'this one really does too much', actor: 'human:test', days: 90 });
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, config, open()), []);
  const accepted = { ...config, detectors: { [OVER]: { exclude: [CTOR] } } };
  ctx.store.run('DELETE FROM decisions WHERE decision = ?', 'accept');
  assert.deepEqual(exclusionProposals(detectorFeedback(ctx), g, accepted, open()), []);
});

test('an accepted rule stops the detector on matching subjects only, and the schema checks its shape', async () => {
  const { ctx, config, g } = await setup();
  const scoped = { ...config, detectors: { [OVER]: { exclude: [CTOR] }, [LONG]: { exclude: [CTOR] } } };
  const res = await diagnose(ctx, { config: scoped, graph: g, only: ['local'] });
  assert.equal(res.findings.filter((f) => f.detector.id === OVER).length, 0);
  assert.equal(res.findings.filter((f) => f.detector.id === LONG).length, 10, 'the constructor rule leaves methods reported');
  assert.equal(res.stats.excluded, 6);
  assert.ok(validateArtifact('config', { version: 1, detectors: { [LONG]: { params: 7, exclude: [CTOR, { decorators: ['Inject'] }] } } }).valid);
  assert.ok(!validateArtifact('config', { version: 1, detectors: { [LONG]: { exclude: [{ path: 'src/**' }] } } }).valid, 'an unknown trait is refused');
  assert.ok(!validateArtifact('config', { version: 1, detectors: { [LONG]: { exclude: [{}] } } }).valid, 'an empty rule would exclude everything');
});

for (const only of [['local'], null]) {
  test(`findings already open that a newly accepted rule matches are closed by the next diagnose (only: ${only})`, async () => {
    const { ctx, config, g, ctors } = await setup();
    const fps = new Set(ctors.map((f) => f.fingerprint));
    const res = await diagnose(ctx, { config: { ...config, detectors: { [OVER]: { exclude: [CTOR] } } }, graph: g, only });
    assert.equal(res.stats.excluded, 6);
    assert.deepEqual(openRows(ctx).filter((f) => fps.has(f.fingerprint)).map((f) => f.title), [], 'none left open');
    assert.equal(openRows(ctx).filter((f) => f.detector.id === LONG).length, 10, 'other findings stay open');
  });
}
