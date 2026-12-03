// The published pattern card schema stands alone (#565): a consumer that vendors only
// `pattern-card.schema.json` can validate every shipped card, and the enums it copies
// from sibling schemas cannot drift. Optional references, aliases and evidence pass
// through the card loader unchanged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYAML } from '../../../runtime/core/yaml.mjs';
import { loadSchemas, validateArtifact } from '../../../runtime/core/schema.mjs';
import { loadCatalog } from '../../../runtime/patterns/engine.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCHEMAS = join(ROOT, 'schemas');
const PATTERNS = join(ROOT, 'patterns');
const schemaOf = (name) => JSON.parse(readFileSync(join(SCHEMAS, `${name}.schema.json`), 'utf8'));

function cardFiles(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) cardFiles(p, out);
    else if (n.endsWith('.yaml')) out.push(p);
  }
  return out;
}

function refs(node, out = []) {
  if (node && typeof node === 'object') {
    if (typeof node.$ref === 'string') out.push(node.$ref);
    for (const v of Object.values(node)) refs(v, out);
  }
  return out;
}

test('the card schema has no external $ref', () => {
  const external = refs(schemaOf('pattern-card')).filter((r) => !r.startsWith('#'));
  assert.deepEqual(external, []);
});

test('every shipped card validates against the vendored card schema alone', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-card-schema-'));
  copyFileSync(join(SCHEMAS, 'pattern-card.schema.json'), join(dir, 'pattern-card.schema.json'));
  const registry = loadSchemas(dir);
  assert.equal(registry.size, 1);
  const files = cardFiles(PATTERNS);
  assert.ok(files.length > 200);
  for (const f of files) {
    const r = validateArtifact('pattern-card', parseYAML(readFileSync(f, 'utf8')), { registry });
    assert.ok(r.valid, `${f}: ${JSON.stringify(r.errors?.slice(0, 3))}`);
  }
  // The copied enums still reject what the sibling schemas reject.
  const bad = { ...parseYAML(readFileSync(join(PATTERNS, 'distributed', 'cqrs.yaml'), 'utf8')), treatment: 'T11' };
  assert.equal(validateArtifact('pattern-card', bad, { registry }).valid, false);
});

test('the copied enums match the sibling schemas they come from', () => {
  const defs = schemaOf('pattern-card').$defs;
  assert.deepEqual(defs.treatment, schemaOf('decomposition-recommendation').$defs.treatment);
  assert.deepEqual(defs.proof_obligation_kind, schemaOf('proof-obligation').$defs.kind);
  assert.deepEqual(defs.recovery_type, schemaOf('slice').$defs.recovery_type);
});

test('the card loader passes references, sourced aliases and evidence through unchanged', () => {
  const root = mkTmp(join(tmpdir(), 'uk-card-loader-'));
  const base = readFileSync(join(PATTERNS, 'distributed', 'cqrs.yaml'), 'utf8').replace(/^aliases:.*\n/m, '');
  const extra = `aliases:
  - CQRS
  - name: Command Query Responsibility Segregation
    source: Greg Young
references:
  - title: CQRS
    url: https://martinfowler.com/bliki/CQRS.html
    note: overview
evidence:
  fixtures:
    positive: [fixtures/cqrs/positive]
    misleading_negative: [fixtures/cqrs/neg]
  held_out:
    - capability: detect
      set: held-out-1
      true_positives: 7
      predicted: 8
      precision: 0.875
`;
  mkdirSync(join(root, 'distributed'));
  writeFileSync(join(root, 'distributed', 'cqrs.yaml'), base + extra);
  const { cards, invalid } = loadCatalog(root);
  assert.deepEqual(invalid, []);
  const c = cards.get('distributed.cqrs');
  assert.deepEqual(c.aliases, ['CQRS', { name: 'Command Query Responsibility Segregation', source: 'Greg Young' }]);
  assert.deepEqual(c.references, [{ title: 'CQRS', url: 'https://martinfowler.com/bliki/CQRS.html', note: 'overview' }]);
  assert.deepEqual(c.evidence, {
    fixtures: { positive: ['fixtures/cqrs/positive'], misleading_negative: ['fixtures/cqrs/neg'] },
    held_out: [{ capability: 'detect', set: 'held-out-1', true_positives: 7, predicted: 8, precision: 0.875 }],
  });
});
