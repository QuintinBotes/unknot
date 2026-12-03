// Mutation testing on the slice's touched lines (#528), with a fake mutation command that writes a
// fixed mutation-testing-elements report: the obligation passes above verify.mutation_floor and fails
// below it, naming the surviving mutants. A mutant on an untouched line never counts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { appendEvent } from '../../runtime/state/ledger.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { createWorktree, stagePatch } from '../../runtime/apply/worktree.mjs';
import { detectSandbox } from '../../runtime/broker/sandbox.mjs';
import { obligationsOf, verifySlice } from '../../runtime/verify/verify.mjs';
import { evidenceValid } from '../../runtime/verify/evidence-valid.mjs';
import { generateObligations } from '../../runtime/plan/obligations.mjs';

after(() => K.cleanup());

const source = 'export function used(n) {\n  return n + 1;\n}\nexport function quiet(n) {\n  return n + 2;\n}\n';
const mutant = (line, status) => ({ id: `${line}-${status}`, mutatorName: 'ArithmeticOperator', replacement: 'n - 1', status, location: { start: { line, column: 12 }, end: { line, column: 17 } } });
// Line 2 is the touched line; line 5 survives in every report and is never touched.
const reports = {
  above: [mutant(2, 'Killed'), mutant(2, 'Timeout'), mutant(2, 'Killed'), mutant(2, 'Killed'), mutant(2, 'CompileError'), mutant(5, 'Survived')],
  below: [mutant(2, 'Killed'), mutant(2, 'Survived'), mutant(2, 'NoCoverage'), mutant(5, 'Survived')],
};

// The fake tool refuses to report unless the runtime passed it exactly the touched baseline lines.
const fake = (mutants) => [process.execPath, '-e', `const fs = require('node:fs');
if (process.argv[1] !== 'src/math.mjs:2-2') { console.error('mutate ' + process.argv[1]); process.exit(3); }
fs.mkdirSync('reports/mutation', { recursive: true });
fs.writeFileSync('reports/mutation/mutation.json', ${JSON.stringify(JSON.stringify({ schemaVersion: '1', thresholds: { high: 80, low: 60 }, files: { 'src/math.mjs': { language: 'javascript', source, mutants } } }))});`, '{touched}'];

for (const level of ['above', 'below']) {
  test(`mutation obligation ${level === 'above' ? 'passes above' : 'fails below'} verify.mutation_floor`, { skip: detectSandbox() === 'none' }, async () => {
    const p = K.makeProject({ files: { 'src/math.mjs': source, '.gitignore': 'reports/\n' } });
    const config = K.cfg({ commands: { test_unit: [process.execPath, '-e', ''], test_mutation: fake(reports[level]) }, verify: { mutation_floor: 0.8 } });
    const { slices: [s] } = createCampaign(p.ctx, { config, actor: 'model:main', objective: 'Simplify math',
      proposal: { slices: [{ objective: 'Simplify math', kind: 'code', scope: { include: ['src/math.mjs'] } }] } });
    const wt = createWorktree(p.ctx, s.id, p.commit).path;
    writeFileSync(join(wt, 'src/math.mjs'), source.replace('n + 1', '1 + n'));
    const { diff_hash } = stagePatch(wt, p.commit);
    p.ctx.store.run("UPDATE slices SET state='VERIFYING', worktree=?, branch=?, baseline_commit=?, diff_hash=? WHERE id=?", wt, 'unknot/' + s.id, p.commit, diff_hash, s.id);
    appendEvent(p.ctx, { type: 'apply.started', slice_id: s.id, actor: 'runtime:test', payload: { worktree: wt, baseline: p.commit } });
    const { run } = K.startTestRun(p, { command: 'verify', slice_id: s.id });
    const v = await verifySlice(p.ctx, { cfg: { config, digest: K.canonical.digest(config) }, sliceId: s.id, actor: 'runtime:test', run });
    const result = v.results.find((o) => o.kind === 'mutation');
    assert.equal(result.check, 'touched-mutation');
    if (level === 'above') {
      assert.equal(result.verdict, 'pass', JSON.stringify(v.results));
      assert.match(result.detail, /killed 4 of 4 covered mutants on touched lines \(100%; verify\.mutation_floor 80%\)/);
      assert.equal(v.state, 'REVIEW_READY', JSON.stringify(v));
      const summary = JSON.parse(readFileSync(join(p.dir, v.bundle, 'verification.json'), 'utf8'));
      assert.equal(summary.touched_mutation.score, 1);
      assert.ok(summary.touched_mutation.run.execution);
      const o = obligationsOf(p.ctx, s.id).find((x) => x.kind === 'mutation');
      // A stricter floor in the accepted config voids the recorded pass.
      assert.equal(evidenceValid(p.ctx, K.loadSlice(p.ctx, s.id), o, config), true);
      assert.equal(evidenceValid(p.ctx, K.loadSlice(p.ctx, s.id), o, { ...config, verify: { mutation_floor: 0.9 } }), false);
    } else {
      assert.equal(result.verdict, 'fail', JSON.stringify(v.results));
      assert.match(result.detail, /killed 1 of 2 covered mutants on touched lines \(50%; verify\.mutation_floor 80%\)\. 1 mutant\(s\) had no covering test: src\/math\.mjs:2:12 ArithmeticOperator \(NoCoverage\)\./);
      assert.match(result.detail, /Surviving: src\/math\.mjs:2:12 ArithmeticOperator \(Survived\)$/);
      assert.equal(v.state, 'VERIFICATION_FAILED');
    }
  });
}

test('the mutation obligation is added only when a mutation command is configured', () => {
  const slice = { kind: 'code', budgets: { max_changed_files: 5, max_diff_lines: 100 }, scope: { include: ['src/a.js'] }, changes: [{ path: 'src/a.js' }] };
  const risk = { risk: 'low', specialists: [] };
  assert.equal(generateObligations(slice, { config: K.cfg(), risk }).filter((o) => o.kind === 'mutation').length, 0);
  const [o] = generateObligations(slice, { config: K.cfg({ commands: { test_mutation: ['npx', 'stryker', 'run'] } }), risk }).filter((x) => x.kind === 'mutation');
  assert.deepEqual([o.builtin, o.command_name, o.requires_human], ['touched-mutation', 'test_mutation', false]);
});
