import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { appendEvent } from '../../runtime/state/ledger.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { createWorktree, stagePatch } from '../../runtime/apply/worktree.mjs';
import { detectSandbox } from '../../runtime/broker/sandbox.mjs';
import { verifySlice } from '../../runtime/verify/verify.mjs';
import { ciPlan } from '../../runtime/verify/ci.mjs';

after(() => K.cleanup());

const source = 'export function used(n) {\n  return n + 1;\n}\nexport function quiet(n) {\n  return n + 2;\n}\n';
const testFile = "import assert from 'node:assert/strict';\nimport { used } from '../src/math.mjs';\nassert.equal(used(1), 2);\n";

for (const covered of [true, false]) {
  test(`characterization ${covered ? 'passes' : 'requires a person'} for ${covered ? 'executed' : 'unexecuted'} baseline lines`, { skip: detectSandbox() === 'none' }, async () => {
    const p = K.makeProject({ files: { 'src/math.mjs': source, 'test/math.test.mjs': testFile, '.gitignore': 'hits.info\n' } });
    const config = K.cfg({ commands: { test_unit: [process.execPath, '--test', 'test/math.test.mjs'],
      test_coverage: [process.execPath, '--experimental-test-coverage', '--test', '--test-reporter=lcov', '--test-reporter-destination=hits.info', 'test/math.test.mjs'] },
      quality: { coverage_report: 'hits.info' } });
    const { slices: [s] } = createCampaign(p.ctx, { config, actor: 'model:main', objective: 'Simplify math',
      proposal: { slices: [{ objective: 'Simplify math', kind: 'code', scope: { include: ['src/math.mjs', 'test/math.test.mjs'] } }] } });
    const wt = createWorktree(p.ctx, s.id, p.commit).path;
    writeFileSync(join(wt, 'src/math.mjs'), source.replace(covered ? 'n + 1' : 'n + 2', covered ? '1 + n' : '2 + n'));
    // The changed tests now exercise the quiet function, but only the baseline can prove
    // that its old behavior was pinned before the refactor.
    if (!covered) writeFileSync(join(wt, 'test/math.test.mjs'), testFile + "import { quiet } from '../src/math.mjs';\nassert.equal(quiet(1), 3);\n");
    // Untracked ignored output and an imported record are both outside the runtime-run baseline.
    writeFileSync(join(wt, 'hits.info'), 'SF:src/math.mjs\nDA:5,99\nend_of_record\n');
    p.ctx.store.meta('coverage_report', JSON.stringify({ files: [{ path: 'src/math.mjs', executable: [5], covered: [5] }] }));
    const { diff_hash } = stagePatch(wt, p.commit);
    // As apply start and finish leave it: the row and the ledger's apply.started baseline (#505 checks both against git).
    p.ctx.store.run("UPDATE slices SET state='VERIFYING', worktree=?, branch=?, baseline_commit=?, diff_hash=? WHERE id=?", wt, 'unknot/' + s.id, p.commit, diff_hash, s.id);
    appendEvent(p.ctx, { type: 'apply.started', slice_id: s.id, actor: 'runtime:test', payload: { worktree: wt, baseline: p.commit } });
    const row = K.loadSlice(p.ctx, s.id);
    assert.match(ciPlan(p.ctx, row).find((o) => o.kind === 'characterization').not_run, /built-in/);
    const { run } = K.startTestRun(p, { command: 'verify', slice_id: s.id });
    const v = await verifySlice(p.ctx, { cfg: { config, digest: K.canonical.digest(config) }, sliceId: s.id, actor: 'runtime:test', run });
    const result = v.results.find((o) => o.kind === 'characterization');
    assert.equal(result.verdict, covered ? 'pass' : 'inconclusive', JSON.stringify(v.results));
    if (covered) {
      assert.equal(v.state, 'REVIEW_READY', JSON.stringify(v));
      const summary = JSON.parse(readFileSync(join(p.dir, v.bundle, 'verification.json'), 'utf8'));
      assert.deepEqual(summary.touched_coverage.files, [{ path: 'src/math.mjs', touched: 1, covered: 1, share: 1, uncovered: [] }]);
      assert.ok(summary.touched_coverage.runs.baseline.execution);
      assert.ok(summary.touched_coverage.runs.changed.execution);
    } else {
      assert.notEqual(v.state, 'REVIEW_READY');
      assert.match(v.waiting_for_human.find((o) => o.kind === 'characterization').description, /Touched lines not executed by any test: src\/math.mjs: 5/);
    }
  });
}
