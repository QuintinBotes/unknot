import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { createCampaign } from '../../../runtime/plan/campaign.mjs';

after(() => K.cleanup());

test('status estimates only the named campaign and shows the configured heuristic and range', () => {
  const p = K.makeProject({ config: 'version: 1\nmode: plan\nestimates:\n  lines_per_hour: 100\n' });
  const cfg = K.configMod.loadConfig(p.ctx).config;
  const proposal = { slices: [{ kind: 'code', objective: 'Simplify a calculation', changes: [{ path: 'src/a.js', operation: 'modify', description: 'simplify' }], scope: { include: ['src/a.js'] }, budgets: { max_diff_lines: 40 } }] };
  const make = () => createCampaign(p.ctx, { config: cfg, actor: 'model:main', objective: 'Simplify calculation', proposal });
  const { campaign, slices } = make();
  make();
  const cli = (...args) => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), 'status', ...args, '--cwd', p.dir], { encoding: 'utf8' });
  const r = cli('--estimate', campaign.id, '--json');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.basis, 'default heuristic');
  assert.equal(out.factors.lines_per_hour, 100);
  assert.deepEqual(out.slices.map((s) => s.id), slices.map((s) => s.id));
  assert.equal(out.slices[0].planned_files, 1);
  assert.ok(out.total.high > out.total.low && out.total.low > 0);
  assert.equal(out.total.high, out.slices[0].high);
  assert.match(cli(campaign.id, '--estimate').stdout, /default heuristic.*reviewer-hours/);
  assert.equal(cli('CMP-no-such', '--estimate').status, 1);
});
