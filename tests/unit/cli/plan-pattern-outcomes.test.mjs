// `unknot plan` shows each slice's pattern card with the success rate of past slices that
// applied it, once there are at least three (#529).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { createCampaign } from '../../../runtime/plan/campaign.mjs';
import { patternOutcomes } from '../../../runtime/learn/metrics.mjs';

after(() => K.cleanup());

const PATTERN = 'code.introduce-parameter-object';
const draft = { kind: 'code', objective: 'Group parameters', changes: [{ path: 'src/a.js', operation: 'modify', description: 'parameter object' }], scope: { include: ['src/a.js'] }, budgets: { max_diff_lines: 40 }, patterns: [PATTERN] };

test('plan output carries a pattern card success rate from three or more settled past slices', () => {
  const p = K.makeProject({ config: 'version: 1\nmode: plan\n' });
  const cfg = K.configMod.loadConfig(p.ctx).config;
  const { slices } = createCampaign(p.ctx, { config: cfg, actor: 'model:main', objective: 'Past work', proposal: { slices: Array.from({ length: 4 }, () => structuredClone(draft)) } });
  const to = (s, target) => K.ledger.appendEvent(p.ctx, { type: 'state.transition', actor: 'human:test', slice_id: s.id, payload: { to: target } });
  const proposal = join(p.dir, 'proposal.json');
  writeFileSync(proposal, JSON.stringify({ slices: [draft] }));
  const plan = () => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), 'plan', 'Group parameters', '--proposal', proposal, '--cwd', p.dir], { encoding: 'utf8' });

  to(slices[0], 'ACCEPTED');
  to(slices[1], 'ACCEPTED');
  let r = plan();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stdout, /Pattern success/, 'two settled slices are not enough');

  to(slices[2], 'NEEDS_REPLAN'); // replanned: settled, not a success
  assert.deepEqual(patternOutcomes(p.ctx).get(PATTERN), { slices: 3, succeeded: 2, rate: 0.667 }, 'the unsettled fourth slice does not count');
  r = plan();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, new RegExp(`Pattern success from past slices[^\\n]*\\n  \\S+ ${PATTERN.replaceAll('.', '\\.')}: 2 of 3 \\(0\\.667\\)`));
});
