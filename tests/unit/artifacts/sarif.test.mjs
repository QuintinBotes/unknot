import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findingsSarif } from '../../../runtime/artifacts/sarif.mjs';

const path = 'src/bills #1.js';
const finding = {
  kind: 'code.long-function', title: 'Review the calculation', why_accidental: 'Several stages share a scope.',
  smallest_simplification: 'Extract the calculation.', scope: ['src'], fingerprint: 'sample',
  evidence: [{ label: 'inferred', summary: 'private evidence', source_ref: 'git log' }], severity: 'medium',
};

test('directory fallback, escaped URI, redacted messages and no evidence excerpts', () => {
  const { runs: [run] } = findingsSarif([{ ...finding, title: 'Review sensitive-example' }, finding], {
    paths: [path], prefix: 'payment svc/', redactPatterns: ['sensitive-example'],
  });
  const [r] = run.results;
  assert.equal(run.tool.driver.rules.length, 1);
  assert.equal(run.tool.driver.rules[0].shortDescription.text, 'long function');
  assert.equal(run.tool.driver.rules[0].fullDescription.text, finding.why_accidental);
  assert.equal(r.level, 'warning');
  assert.deepEqual(r.properties.evidenceLabels, ['inferred']);
  assert.deepEqual(r.locations[0].physicalLocation, { artifactLocation: { uri: 'payment%20svc/src/bills%20%231.js' }, region: { startLine: 1 } });
  assert.match(r.message.text, /scope/);
  assert.doesNotMatch(JSON.stringify(run), /sensitive-example|private evidence/);
});

test('a run reports its truncation and preserves rank at the platform limit', () => {
  const input = Array.from({ length: 5002 }, (_, i) => ({ ...finding, fingerprint: String(i) }));
  const [run] = findingsSarif(input, { paths: [path], limit: 10000 }).runs;
  assert.equal(run.results.length, 5000);
  assert.equal(run.results.at(-1).partialFingerprints['unknotFinding/v1'], '4999');
  assert.equal(run.properties.omittedResults, 2);
});

test('findings without a mapped file are counted separately and leave room for located results', () => {
  const missing = { ...finding, scope: ['absent'] };
  const [run] = findingsSarif([missing, finding, finding], { paths: [path], limit: 1 }).runs;
  assert.equal(run.results.length, 1);
  assert.equal(run.results[0].locations[0].physicalLocation.region.startLine, 1);
  assert.deepEqual(run.properties, { omittedResults: 2, unlocatedResults: 1 });
});
