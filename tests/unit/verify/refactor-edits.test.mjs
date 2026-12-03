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

const F = 'export function f(a, b, items) {\n  if (a < b) return a - b;\n  const ok = true, bad = false;\n  return items.map((i) => i.price);\n}\n';
const inF = (after, opts) => nonRefactoringEdits([{ path: 'a.js', before: F, after }], opts);

test('edits that keep every count are caught in order (#559 review)', () => {
  assert.deepEqual(inF(F.replace('a < b', 'b < a')), ['f: a became b, not a consistent rename']);
  assert.deepEqual(inF(F.replace('a - b', 'a - a')), ['f: b became a, not a consistent rename']);
  assert.deepEqual(inF(F.replace('ok = true, bad = false', 'ok = false, bad = true')), ['f: true became false']);
  assert.deepEqual(inF(F.replace('i.price', 'i.cost')), ['f: .price became .cost, not a declared rename']);
  assert.deepEqual(inF(F.replace('items.map', 'items.filter')), ['f: .map became .filter, not a declared rename']);
  const swapped = 'export function g() { return x < y; }\n';
  assert.deepEqual(nonRefactoringEdits([{ path: 'a.js', before: swapped, after: 'export function g() { return y < x; }\n' }]), ['g: x became y, a name it already used']);
});

test('consistent renames of locals and declared members are refactorings', () => {
  assert.deepEqual(inF(F.replaceAll('items', 'rows').replaceAll('(i)', '(row)').replace('i.price', 'row.price')), []);
  const typed = 'const p = { price: 1 };\nexport function f(i) { return i.price; }\n';
  assert.deepEqual(nonRefactoringEdits([{ path: 'a.js', before: typed, after: typed.replaceAll('price', 'cost') }]), []);
});

test('a deletion-only patch is judged on the functions it keeps', () => {
  const two = `${F}function dead() { return 1; }\n`;
  assert.deepEqual(nonRefactoringEdits([{ path: 'a.js', before: two, after: F }], { deletionOnly: true }), []);
  assert.deepEqual(nonRefactoringEdits([{ path: 'a.js', before: two, after: two.replace('  const ok = true, bad = false;\n', '') }], { deletionOnly: true }), ['f: body changed']);
});
