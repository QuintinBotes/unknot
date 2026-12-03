import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { mutateRanges, readMutants, touchedMutation } from '../../runtime/verify/touched-mutation.mjs';
import { applyOrgPolicy } from '../../runtime/policy/merge.mjs';
import { createWorktree, stagePatch } from '../../runtime/apply/worktree.mjs';
import { detectSandbox } from '../../runtime/broker/sandbox.mjs';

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

// A fake mutation tool: refuses unless the runtime passed exactly `ranges`, then writes `mutants` for src/p.js.
const tool = (ranges, mutants) => [process.execPath, '-e', `const fs = require('node:fs');
if (process.argv[1] !== ${JSON.stringify(ranges)}) { console.error('mutate ' + process.argv[1]); process.exit(3); }
fs.mkdirSync('reports/mutation', { recursive: true });
fs.writeFileSync('reports/mutation/mutation.json', ${JSON.stringify(JSON.stringify({ files: { 'src/p.js': { mutants } } }))});`, '{touched}'];
const mut = (line, status) => ({ mutatorName: 'ConditionalExpression', status, location: { start: { line, column: 3 } } });
const p5 = 'export function price(p) {\n  const base = p * 2;\n  return base + 1;\n}\nexport const label = "x";\n';
const sandboxed = { skip: detectSandbox() === 'none' };
const project = () => K.makeProject({ files: { 'src/p.js': p5, '.gitignore': 'reports/\n' } });

test('deleting dead code (every touched mutant NoCoverage) goes to a person, not a machine fail', sandboxed, async () => {
  const p = project();
  const config = K.cfg({ commands: { test_mutation: tool('src/p.js:1-4', [mut(2, 'NoCoverage'), mut(3, 'NoCoverage')]) } });
  const r = await touchedMutation({ ctx: p.ctx, config, ...staged(p, { 'src/p.js': 'export const label = "x";\n' }) });
  assert.deepEqual([r.verdict, r.needsHuman, r.data.no_coverage], ['inconclusive', true, 2], r.detail);
  assert.match(r.detail, /No test covers any of the 2 mutants/);
});

test('a pure deletion below the floor goes to a person; NoCoverage beside a full kill does too', sandboxed, async () => {
  const p = project();
  const del = K.cfg({ commands: { test_mutation: tool('src/p.js:1-4', [mut(2, 'Survived'), mut(3, 'Killed')]) } });
  const r = await touchedMutation({ ctx: p.ctx, config: del, ...staged(p, { 'src/p.js': 'export const label = "x";\n' }) });
  assert.deepEqual([r.verdict, r.needsHuman], ['inconclusive', true], r.detail);
  assert.match(r.detail, /only deletes code.*Surviving: src\/p\.js:2:3/);
  const q = project();
  const mixed = K.cfg({ commands: { test_mutation: tool('src/p.js:3-3', [mut(3, 'Killed'), mut(3, 'NoCoverage')]) } });
  const s = await touchedMutation({ ctx: q.ctx, config: mixed, ...staged(q, { 'src/p.js': p5.replace('base + 1', '1 + base') }) });
  assert.deepEqual([s.verdict, s.needsHuman, s.data.score], ['inconclusive', true, 1], s.detail);
});

test('an inserted branch is scored on the baseline lines around it, not hidden behind a cosmetic edit', sandboxed, async () => {
  // The reviewer's PoC: insert `if (p === 42) return 0;` after line 1, plus a cosmetic edit on well-tested line 5.
  const p = project();
  const changed = p5.replace('{\n  const base', '{\n  if (p === 42) return 0;\n  const base').replace('"x"', "'x'");
  const config = K.cfg({ commands: { test_mutation: tool('src/p.js:1-2,src/p.js:5-5', [mut(1, 'Survived'), mut(2, 'Survived'), mut(5, 'Killed')]) } });
  const r = await touchedMutation({ ctx: p.ctx, config, ...staged(p, { 'src/p.js': changed }) });
  assert.equal(r.verdict, 'fail', r.detail);
  assert.match(r.detail, /killed 1 of 3 covered mutants/);
});
