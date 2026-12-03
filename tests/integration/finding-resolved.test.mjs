// A slice planned from a finding must resolve it (#525): verify re-runs the finding's detector
// on the patched graph. Renaming a variable leaves the long function long and fails, naming the
// measurement before and after; splitting the function passes.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../helpers/tmp.mjs';

const home = mkTmp(join(tmpdir(), 'uk-home-'));
process.env.UNKNOT_HOME = home;
delete process.env.CLAUDECODE;

const BIN = fileURLToPath(new URL('../../bin/unknot', import.meta.url));
const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { mapRepository } = await import('../../runtime/graph/builder.mjs');
const { diagnose } = await import('../../runtime/diagnose/engine.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { generateApproverKey, loadApproverKey } = await import('../../runtime/core/keys.mjs');
const { recordApproval } = await import('../../runtime/policy/approvals.mjs');
const { currentBinding, finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { verifySlice } = await import('../../runtime/verify/verify.mjs');
const { startRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');
const { head } = await import('../../runtime/apply/git.mjs');

const steps = (v, from, n) => Array.from({ length: n }, (_, i) => `  ${v} += ${from + i};`).join('\n');
const LONG = (v) => `export function total(xs) {\n  let ${v} = 0;\n${steps(v, 0, 90)}\n  return ${v} + xs.length;\n}\n`;
const SPLIT = `function first() {\n  let acc = 0;\n${steps('acc', 0, 45)}\n  return acc;\n}\n\nfunction second(acc) {\n${steps('acc', 45, 45)}\n  return acc;\n}\n\nexport function total(xs) {\n  return second(first()) + xs.length;\n}\n`;

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

test('finding-resolved: a rename fails with the measurement before and after; a split passes', { timeout: 180_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-proj-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/total.mjs'), LONG('acc'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey('alice', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({
    version: 1, mode: 'assist', protected_paths: [], commands: {},
    approvers: { alice: { roles: ['code-owner', 'affected-owner'], public_key: pub } },
  }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'unknot config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const config = cfg.config;
  await mapRepository(ctx, { config, configDigest: cfg.digest });
  const finding = (await diagnose(ctx, { config, only: ['local'] })).findings.find((f) => f.kind === 'code.long-function');
  assert.ok(finding, 'the 94-line function is reported as long');

  const { slices } = createCampaign(ctx, { config, actor: 'model:main', objective: 'Shorten total', findings: [finding.id] });
  const sliceId = slices[0].id;
  let slice = loadSlice(ctx, sliceId);
  const planned = ctx.store.all('SELECT body FROM proof_obligations WHERE slice_id = ?', sliceId).map((o) => JSON.parse(o.body));
  assert.ok(planned.some((o) => o.kind === 'finding-resolved' && o.builtin === 'finding-resolved' && o.description.includes(finding.id)), 'planning adds the obligation');
  const key = loadApproverKey('alice', 'correct horse battery');
  for (const role of slice.body.approvals) recordApproval(ctx, { config, slice, binding: currentBinding(ctx, slice, 'plan', { cfg, commit: head(dir) }), role, approver: 'alice', privateKey: key });

  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: sliceId, config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  slice = loadSlice(ctx, sliceId);

  // Only a variable renamed: every other obligation passes, the finding still fires.
  writeFileSync(join(slice.worktree, 'src/total.mjs'), LONG('sum'));
  await finishApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  const cli = spawnSync(process.execPath, [BIN, 'verify', sliceId, '--cwd', dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: home } });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stdout, new RegExp(`${sliceId} → VERIFICATION_FAILED`));
  assert.match(cli.stdout, /--- PO-\d+ finding-resolved ---\nF-\d+ code\.long-function still fires: function\.lines 94 → 94/, cli.stdout);
  assert.match(cli.stdout, /threshold lines 80/);
  const evidence = ctx.store.all('SELECT o.kind, e.verdict, e.record FROM evidence e JOIN proof_obligations o ON o.id = e.obligation_id WHERE o.slice_id = ?', sliceId);
  assert.deepEqual(evidence.filter((e) => e.verdict !== 'pass').map((e) => [e.kind, e.verdict, JSON.parse(e.record).kind]), [['finding-resolved', 'fail', 'builtin']], 'only the new obligation fails, by a machine verdict');

  // The function renamed: a new fingerprint, but the same long function in the same file.
  await startApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  writeFileSync(join(slice.worktree, 'src/total.mjs'), LONG('acc').replace('function total', 'function sum'));
  await finishApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  const moved = (await verifySlice(ctx, { cfg, run, sliceId, actor: 'model:main' })).results.find((x) => x.kind === 'finding-resolved');
  assert.equal(moved.verdict, 'fail');
  assert.match(moved.detail, /still fires \(moved: sum is 94 lines long/);

  // The function split in two helpers: the finding no longer fires.
  await startApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  writeFileSync(join(slice.worktree, 'src/total.mjs'), SPLIT);
  await finishApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  const v = await verifySlice(ctx, { cfg, run, sliceId, actor: 'model:main' });
  const r = v.results.find((x) => x.kind === 'finding-resolved');
  assert.equal(r.verdict, 'pass', r.detail);
  assert.match(r.detail, /code\.long-function no longer fires: function\.lines 94 → 3/);
  assert.notEqual(v.state, 'VERIFICATION_FAILED', JSON.stringify(v.results, null, 1));
});
