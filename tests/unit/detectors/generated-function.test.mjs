// A trained decision tree emitted as code is generated, not a complexity finding (#599).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse } from '../../golden/_harness.mjs';

const adapter = (await import('../../../adapters/language/javascript/index.mjs')).default;

/** A complete binary tree of `if (input[i] > c)` `depth` deep, with `leaf(k)` at the k-th leaf. */
function tree(depth, leaf, pad = '  ', k = { n: 0 }) {
  if (depth === 0) return [`${pad}${leaf(k.n++)}`];
  return [`${pad}if (input[${depth}] > ${depth % 2 ? '1e-35' : '-0.5'}) {`, ...tree(depth - 1, leaf, `${pad}  `, k), `${pad}} else {`, ...tree(depth - 1, leaf, `${pad}  `, k), `${pad}}`];
}
const model = (leaf, name = 'predict') => `// Copyright (c) Example. All rights reserved.\nexport function ${name}(input: number[]): number {\n  let var0: number;\n${tree(9, leaf).join('\n')}\n  return var0;\n}\n`;
const GENERATED = model((k) => `var0 = ${(k / 7).toFixed(4)};`);
const generated = (text) => adapter.extract({ path: 'src/m.ts' }, text, {}).find((f) => f.type === 'function')?.attrs.generated === true;

test('a decision tree over 1,000 lines with literal leaves is generated; a call at the leaves or a computed condition is not', () => {
  assert.equal(generated(GENERATED), true);
  assert.equal(generated(model((k) => `return score(input, ${k});`)), false, 'real calls at the leaves');
  assert.equal(generated(GENERATED.replace('if (input[3] > 1e-35)', 'if (input[3] > threshold(input))')), false, 'one condition is not a literal comparison');
  assert.equal(generated(GENERATED.replace('if (input[3] > 1e-35)', 'if (input.length > 3)')), false, 'one condition does not index the input');
  // Under 1,000 lines it is left to the detectors.
  const small = `export function predict(input: number[]): number {\n  let var0: number;\n${tree(6, (k) => `var0 = ${k};`).join('\n')}\n  return var0;\n}\n`;
  assert.equal(generated(small), false);
});

test('diagnose skips a generated decision tree and says so; a long hand-written function is still reported', async () => {
  const { findings, diag } = await analyse('essential-and-accidental', {
    extra: {
      'src/model/weights.ts': GENERATED,
      'src/model/route.ts': model((k) => `return score(input, ${k});`, 'route'),
    },
  });
  const on = (path) => findings.filter((f) => f.scope.includes(path) && /^code\.(long-function|complex-function|deep-nesting)$/.test(f.kind));
  assert.deepEqual(on('src/model/weights.ts'), []);
  assert.ok(on('src/model/route.ts').length > 0, 'the hand-written tree is reported');
  assert.equal(diag.analysis.generated_functions, 1);
});
