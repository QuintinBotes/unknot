import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { mutateRanges, readMutants, touchedMutation } from '../../runtime/verify/touched-mutation.mjs';
import { applyOrgPolicy } from '../../runtime/policy/merge.mjs';
import { createWorktree, stagePatch } from '../../runtime/apply/worktree.mjs';

after(() => K.cleanup());

const staged = (p, files = { 'src/a.js': 'export const a = 7;\n' }) => {
  const tree = createWorktree(p.ctx, 'UK-0001', p.commit);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(tree.path, path), text);
  const s = stagePatch(tree.path, p.commit);
  return { slice: { id: 'UK-0001', worktree: tree.path, baseline_commit: p.commit, diff_hash: s.diff_hash }, patch: s.patch };
};

test('a committed mutation report cannot substitute for a fresh run', async () => {
  const p = K.makeProject({ files: { 'reports/mutation/mutation.json': '{"files":{}}' } });
  const config = K.cfg({ commands: { test_mutation: [process.execPath, '--version'] } });
  await assert.rejects(touchedMutation({ ctx: p.ctx, config, ...staged(p) }), /already exists/);
});

test('a pure addition has no baseline line to mutate: a person confirms, nothing passes', async () => {
  const p = K.makeProject();
  const config = K.cfg({ commands: { test_mutation: [process.execPath, '-e', 'process.exit(9)'] } });
  const r = await touchedMutation({ ctx: p.ctx, config, ...staged(p, { 'src/new.js': 'export const n = 1;\n' }) });
  assert.deepEqual([r.verdict, r.needsHuman, r.data.measured], ['inconclusive', true, false]);
});

test('an unaccepted setting can raise the mutation floor but cannot lower it or redirect the report', () => {
  const c = K.cfg({ verify: { mutation_floor: 0.8 } });
  const proposed = (floor) => applyOrgPolicy(c, { verify: { mutation_floor: floor, mutation_report: 'fabricated.json' } }, { unruledKeys: 'ignore' }).config.verify;
  assert.equal(proposed(0).mutation_floor, 0.8);
  assert.equal(proposed(0.95).mutation_floor, 0.95);
  assert.equal(proposed(0).mutation_report, c.verify.mutation_report);
});

test('report paths resolve inside the worktree only; ranges use the --mutate syntax', () => {
  const root = '/tmp/uk-wt';
  const m = readMutants(JSON.stringify({ projectRoot: root, files: {
    'src/a.js': { mutants: [{ status: 'Killed', location: { start: { line: 3, column: 1 } } }] },
    [`${root}/src/b.cs`]: { mutants: [] },
    'src\\c.cs': { mutants: [] },
    '../outside.js': { mutants: [{ status: 'Killed', location: { start: { line: 1, column: 1 } } }] },
  } }), root);
  assert.deepEqual([...m.keys()], ['src/a.js', 'src/b.cs', 'src/c.cs']);
  assert.throws(() => readMutants('{"schemaVersion":"1"}', root), /no `files` object/);
  assert.equal(mutateRanges(new Map([['src/a.js', [2, 3, 4, 9]], ['src/new.js', []], ['b.js', [1]]])), 'src/a.js:2-4,src/a.js:9-9,b.js:1-1');
});
