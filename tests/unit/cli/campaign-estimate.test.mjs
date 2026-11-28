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

test('only settled slices outside the estimated campaign calibrate a held-out range', () => {
  const p = K.makeProject();
  const cfg = K.configMod.loadConfig(p.ctx).config;
  const draft = { kind: 'code', objective: 'Simplify a computation', changes: [{ path: 'src/a.js', operation: 'modify', description: 'simplify' }], scope: { include: ['src/a.js'] }, budgets: { max_diff_lines: 40 } };
  const { campaign, slices } = createCampaign(p.ctx, { config: cfg, actor: 'model:main', objective: 'Simplify code', proposal: { slices: Array.from({ length: 4 }, () => structuredClone(draft)) } });
  const risk = slices[0].risk;
  function record(id, type, payload, hour) {
    K.ledger.appendEvent(p.ctx, { type, actor: 'human:test', slice_id: id, at: new Date(Date.UTC(2026, 0, 1, hour)).toISOString(), payload });
  }
  function settle(id, elapsed, create = true) {
    if (create) record(id, 'slice.created', { risk }, 0);
    record(id, 'apply.started', {}, 1);
    record(id, 'apply.finished', { stat: { files: 1, lines: 40 } }, 2);
    record(id, 'state.transition', { to: 'REVIEW_READY' }, 3);
    record(id, 'state.transition', { to: 'ACCEPTED' }, 1 + elapsed);
  }
  const cli = () => JSON.parse(spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), 'status', campaign.id, '--estimate', '--json'], { cwd: p.dir, encoding: 'utf8' }).stdout);
  for (let i = 0; i < 4; i++) settle('old-' + i, 6);
  settle(slices[0].id, 6, false);
  settle('withdrawn', 20);
  record('withdrawn', 'state.transition', { to: 'ROLLED_BACK' }, 23);
  record('incomplete', 'slice.created', { risk }, 0);
  record('incomplete', 'state.transition', { to: 'ACCEPTED' }, 3);
  assert.equal(cli().basis, 'default heuristic');
  for (let i = 4; i < 10; i++) settle('old-' + i, i === 9 ? 18 : 6);
  const result = cli();
  assert.equal(result.basis, 'calibrated from 10 settled slices');
  assert.equal(result.slices.length, 4);
  assert.equal(result.slices[0].basis, result.basis);
  assert.match(result.caveat, /includes waiting/);
  assert.deepEqual(result.slices.map((s) => [s.low, s.high]), Array(4).fill([3, 9]));
  assert.deepEqual(result.total, { low: 12, high: 36 });
});
