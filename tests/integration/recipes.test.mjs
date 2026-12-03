// Built-in transform recipes and the non-refactoring-edit check (#530), driven end to end through
// plan, approval (recorded directly, as a person would at a terminal), apply, finish and verify.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { approvalStatus, currentBinding, finishApply, loadSlice, startApply } from '../../runtime/apply/apply.mjs';
import { card } from '../../runtime/patterns/engine.mjs';
import { transformCommand } from '../../runtime/broker/broker.mjs';
import { obligationsOf, verifySlice } from '../../runtime/verify/verify.mjs';

after(K.cleanup);
const actor = 'model:planner';
const hasSandbox = K.sandbox.detectSandbox() !== 'none';
const fixture = (p) => readFileSync(new URL(`../fixtures/${p}`, import.meta.url), 'utf8');

let approvers = 0;
async function approved(p, config, draft) {
  const pass = 'recipe test passphrase';
  const alice = `alice${++approvers}`;
  config.approvers = { [alice]: { roles: ['code-owner', 'affected-owner'], public_key: K.keys.generateApproverKey(alice, pass) } };
  const cfg = { config, digest: K.canonical.digest(config) };
  const { slices } = createCampaign(p.ctx, { config, actor, objective: draft.objective, proposal: { slices: [draft] } });
  const slice = loadSlice(p.ctx, slices[0].id);
  const run = K.runs.startRun(p.ctx, { command: 'apply', actor, config, configDigest: cfg.digest, slice_id: slice.id });
  const binding = currentBinding(p.ctx, slice, 'plan', { cfg, commit: p.commit });
  for (const role of slice.body.approvals) K.approvals.recordApproval(p.ctx, { config, slice, binding, role, approver: alice, privateKey: K.keys.loadApproverKey(alice, pass) });
  assert.ok(approvalStatus(p.ctx, slice, 'plan', { cfg, commit: p.commit }).satisfied);
  return { cfg, run, sliceId: slice.id, actor };
}

test('every recipe a pattern card names is a built-in transform command', () => {
  const { recipes } = card('code.remove-dead-code');
  assert.ok(recipes.length);
  for (const r of recipes) assert.ok(transformCommand({}, r.command), r.command);
});

test('a dead-code slice on the fixture, applied through the shipped recipe, gives the expected diff, replays and verifies', { skip: !hasSandbox, timeout: 120_000 }, async () => {
  const source = fixture('js/tricky/comments.js');
  const p = K.makeProject({ files: { 'src/comments.js': source } });
  const config = K.cfg({ mode: 'assist', protected_paths: [], commands: { test_unit: [process.execPath, '--check', 'src/comments.js'] } });
  const opts = await approved(p, config, { objective: 'Remove the uncalled real and sentinel', scope: { include: ['src/**'] },
    transform: { command: 'recipe_remove_dead_code', args: ['src/comments.js', 'real', 'sentinel'], scope: 'src/comments.js' } });
  const started = await startApply(p.ctx, opts);
  assert.equal(started.transform.verdict, 'pass');
  const produced = readFileSync(join(started.worktree.path, 'src/comments.js'), 'utf8');
  // Both functions go, with the doc comment directly above `real`; every other line stays.
  assert.equal(produced, source.split('\n').slice(0, 5).join('\n') + '\n');
  const finished = await finishApply(p.ctx, opts);
  assert.equal(finished.produced_by, 'transform');
  assert.equal(finished.non_refactoring_edits, undefined);
  const verified = await verifySlice(p.ctx, opts);
  assert.equal(verified.state, 'REVIEW_READY', JSON.stringify(verified.results));
  const proof = JSON.parse(readFileSync(join(p.ctx.paths.runs, opts.run.id, 'transform.json')));
  assert.equal(proof.reproducibility.verdict, 'pass');
  assert.equal(proof.reproducibility.replayed_diff_hash, finished.diff_hash);
  assert.equal(readFileSync(join(p.dir, 'src/comments.js'), 'utf8'), source, 'the main checkout is untouched');
});

test('the recipe refuses a name the file still uses, so the transform fails and nothing is patched', { skip: !hasSandbox, timeout: 120_000 }, async () => {
  const p = K.makeProject({ files: { 'src/lib.js': 'function helper() { return 1; }\nexport const value = helper();\n' } });
  const opts = await approved(p, K.cfg({ mode: 'assist', protected_paths: [] }), { objective: 'Remove helper', scope: { include: ['src/**'] },
    transform: { command: 'recipe_remove_dead_code', args: ['src/lib.js', 'helper'], scope: 'src/lib.js' } });
  await assert.rejects(startApply(p.ctx, opts), (e) => e.code === 'UK_TOOL_FAILED' && /helper is still referenced/.test(e.message));
});

const UTIL = `const LIMIT = 10;
function total(items) {
  let sum = 0;
  for (const i of items) if (i.price < LIMIT) sum += i.price;
  return sum;
}
export const report = (items) => total(items);
`;

const RENAME = `import { readFileSync, writeFileSync } from 'node:fs';
const [path, bump] = process.argv.slice(2);
const text = readFileSync(path, 'utf8').replaceAll('total', 'sumPrices');
writeFileSync(path, bump ? text.replace('= 10', '= 20') : text);
`;
const flaggedOf = (p, id) => obligationsOf(p.ctx, id).filter((o) => o.body.builtin === 'non-refactoring-edit');

async function renameByTransform(args) {
  const p = K.makeProject({ files: { 'src/util.js': UTIL, 'rename.mjs': RENAME } });
  const config = K.cfg({ mode: 'assist', protected_paths: [], commands: { transform_rename: [process.execPath, 'rename.mjs'] } });
  const opts = await approved(p, config, { objective: 'Rename total to sumPrices', scope: { include: ['src/**'] },
    transform: { command: 'transform_rename', args: ['src/util.js', ...args], scope: 'src/util.js' } });
  await startApply(p.ctx, opts);
  const finished = await finishApply(p.ctx, opts);
  return { p, opts, finished, flagged: flaggedOf(p, opts.sliceId) };
}

test('a pure rename by a transform gets no non-refactoring-edit obligation', { skip: !hasSandbox, timeout: 120_000 }, async () => {
  const { finished, flagged } = await renameByTransform([]);
  assert.equal(finished.produced_by, 'transform');
  assert.equal(finished.non_refactoring_edits, undefined);
  assert.deepEqual(flagged, []);
});

test('a rename that also changes a constant gets a human-review obligation naming the edit', { skip: !hasSandbox, timeout: 120_000 }, async () => {
  const { p, opts, finished, flagged } = await renameByTransform(['bump']);
  assert.deepEqual(finished.non_refactoring_edits, ['literals changed (-"10" +"20")']);
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].kind, 'human-review');
  assert.equal(flagged[0].requires_human, 1);
  assert.match(flagged[0].body.description, /-"10" \+"20"/);
  // It waits for a person: never passed by a machine, never failed outright.
  const verified = await verifySlice(p.ctx, opts);
  assert.notEqual(verified.state, 'VERIFICATION_FAILED', JSON.stringify(verified.results));
  assert.ok(verified.waiting_for_human.some((o) => o.id === flagged[0].id));
});

test('a hand-made diff is judged only when its plan claims a refactoring card', { timeout: 120_000 }, async () => {
  const edited = UTIL.replaceAll('total', 'sumPrices').replace('= 10', '= 20');
  for (const [patterns, expected] of [[[], 0], [['code.inline-function'], 1]]) {
    const p = K.makeProject({ files: { 'src/util.js': UTIL } });
    const opts = await approved(p, K.cfg({ mode: 'assist', protected_paths: [] }), { objective: 'Tidy totals', scope: { include: ['src/**'] }, patterns });
    const { worktree } = await startApply(p.ctx, opts);
    writeFileSync(join(worktree.path, 'src/util.js'), edited);
    await finishApply(p.ctx, opts);
    assert.equal(flaggedOf(p, opts.sliceId).length, expected, JSON.stringify(patterns));
  }
});
