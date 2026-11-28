import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { touchedCoverage } from '../../runtime/verify/touched-coverage.mjs';
import { applyOrgPolicy } from '../../runtime/policy/merge.mjs';
import { createWorktree, stagePatch } from '../../runtime/apply/worktree.mjs';

after(() => K.cleanup());

test('a committed report cannot substitute for a fresh execution, even with an accepted passing command', async () => {
  const p = K.makeProject({ files: { 'prebuilt.info': 'SF:src/a.js\nDA:1,10\nend_of_record\n' } });
  const config = K.cfg({ commands: { test_coverage: [process.execPath, '--version'] }, quality: { coverage_report: 'prebuilt.info' } });
  const tree = createWorktree(p.ctx, 'UK-0001', p.commit);
  writeFileSync(join(tree.path, 'src/a.js'), 'export const a = 7;\n');
  const staged = stagePatch(tree.path, p.commit);
  const slice = { id: 'UK-0001', worktree: tree.path, baseline_commit: p.commit, diff_hash: staged.diff_hash };
  await assert.rejects(touchedCoverage({ ctx: p.ctx, config, slice, patch: staged.patch }), /already exists/);
});

test('an unaccepted coverage setting can raise the minimum but cannot lower it or redirect the report', () => {
  const c = K.cfg({ quality: { min_touched_coverage: 0.8 } });
  const proposed = (min) => applyOrgPolicy(c, { quality: { min_touched_coverage: min, coverage_report: 'fabricated.xml' } }, { unruledKeys: 'ignore' }).config.quality;
  assert.equal(proposed(0).min_touched_coverage, 0.8);
  assert.equal(proposed(0.95).min_touched_coverage, 0.95);
  assert.equal(proposed(0).coverage_report, c.quality.coverage_report);
});
