// A slice planned from a finding must prove that finding resolved (#525); other sources add nothing.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import * as K from '../../helpers/kernel.mjs';
import { generateObligations } from '../../../runtime/plan/obligations.mjs';

after(() => K.cleanup());

const config = K.cfg();
const risk = { risk: 'low', specialists: [] };
const slice = (sources, include = ['src/**']) => ({ kind: 'code', budgets: { max_changed_files: 5, max_diff_lines: 100 }, scope: { include }, changes: [], sources });
const resolved = (s) => generateObligations(s, { config, risk }).filter((o) => o.kind === 'finding-resolved');

test('one finding-resolved obligation for the finding sources, a machine check', () => {
  const [o, ...rest] = resolved(slice(['F-0007', 'DEC-0001', 'F-0012']));
  assert.deepEqual(rest, []);
  assert.equal(o.builtin, 'finding-resolved');
  assert.equal(o.requires_human, false);
  assert.match(o.description, /F-0007, F-0012/);
});

test('no obligation without a finding source, or for a documentation-only slice', () => {
  assert.deepEqual(resolved(slice(['DEC-0001'])), []);
  assert.deepEqual(resolved(slice([])), []);
  assert.deepEqual(resolved(slice(['F-0007'], ['docs/**/*.md'])), []);
});
