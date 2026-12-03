import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nonRefactoringEdits } from '../../../runtime/verify/refactor-edits.mjs';

const BEFORE = `import { x } from './x.js';
const LIMIT = 10;
export function total(items) {
  let s = 0;
  for (const i of items) if (i < LIMIT) s += helper(i);
  return s;
}
function helper(v) { return v * 2; }
`;
const one = (after, path = 'a.js') => nonRefactoringEdits([{ path, before: BEFORE, after }]);

test('renames, moves and extractions are refactorings', () => {
  assert.deepEqual(one(BEFORE.replaceAll('total', 'sum').replaceAll('helper', 'double')), []);
  assert.deepEqual(one(BEFORE.replace("'./x.js'", "'../lib/x.js'")), [], 'a moved import specifier');
  assert.deepEqual(nonRefactoringEdits([{ path: 'a.js', before: BEFORE, after: '' }, { path: 'lib/a.ts', before: '', after: BEFORE }]), [], 'a file moved');
  const extracted = BEFORE.replace('s += helper(i);', 's += step(i);').replace('function helper', 'function step(i) { return helper(i); }\nfunction helper');
  assert.deepEqual(one(extracted), []);
  const typed = BEFORE.replace('function helper(v)', 'function helper(v?: number | string & {})');
  assert.deepEqual(nonRefactoringEdits([{ path: 'a.ts', before: BEFORE, after: typed }]), [], 'TypeScript type syntax');
});

test('changed literals, operators and new calls are not', () => {
  assert.deepEqual(one(BEFORE.replace('= 10', '= 20')), ['literals changed (-"10" +"20")']);
  assert.deepEqual(one(BEFORE.replace('i < LIMIT', 'i <= LIMIT')), ['operators or control flow changed (-< +<=)']);
  assert.deepEqual(one(BEFORE.replace('return s;', 'console.log(s);\n  return s;')), ['+1 call sites with 0 functions']);
});
