// One approval per slice (#647): `approve --through-change` signs a delegation that names only that
// slice, as planned. The agent applies it and the machine-proven change is accepted with no second
// approval; a sibling slice with the same scope, or the slice after a replan, is not covered.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
delete process.env.CLAUDECODE;
delete process.env.CLAUDE_CODE_ENTRYPOINT;

const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { generateApproverKey, loadApproverKey } = await import('../../runtime/core/keys.mjs');
const { sliceDigest } = await import('../../runtime/policy/approvals.mjs');
const D = await import('../../runtime/policy/delegations.mjs');
const { finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { verifySlice } = await import('../../runtime/verify/verify.mjs');
const { startRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');

const UTIL = 'export function total(items) {\n  let sum = 0;\n  for (const i of items) sum += i.price;\n  return sum;\n}\n';
const TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../src/util.mjs';\ntest('total', () => assert.equal(total([{ price: 2 }, { price: 3 }]), 5));\n";
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

test('a one-slice delegation approves that slice through to its machine-proven change, and nothing else', { timeout: 180_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-through-'));
  for (const d of ['src', 'test']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'src/util.mjs'), UTIL);
  writeFileSync(join(dir, 'test/util.test.mjs'), TEST);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/' } }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey('alice', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', commands: { test_unit: ['node', '--test'] }, approvers: { alice: { roles: ['code-owner'], public_key: pub } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'unknot config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const { campaign, slices } = createCampaign(ctx, {
    config: cfg.config, actor: 'model:main', objective: 'Simplify totals',
    proposal: { slices: [
      { objective: 'Use reduce in total', kind: 'code', scope: { include: ['src/util.mjs'] } },
      { objective: 'Rename total to sum', kind: 'code', scope: { include: ['src/util.mjs'] } },
    ] },
  });
  const [mine, sibling] = slices.map((s) => loadSlice(ctx, s.id));

  const delegation = D.draftDelegation(ctx, { cfg, scope: ['src/util.mjs'], role: 'code-owner', campaignId: campaign.id, slices: { [mine.id]: sliceDigest(mine.body) } });
  const row = D.recordDelegation(ctx, { config: cfg.config, delegation, approver: 'alice', privateKey: loadApproverKey('alice', 'correct horse battery') });
  assert.equal(D.delegationFor(ctx, { cfg, slice: mine }).delegation?.id, row.id);
  assert.match(D.delegationFor(ctx, { cfg, slice: sibling }).reasons.join(' '), new RegExp(`${sibling.id} is not a slice ${mine.id} names`));
  assert.match(D.coverageProblems(ctx, { body: delegation }, { ...mine, body: { ...mine.body, objective: 'something else' } }, cfg.config).join(' '), /changed since it was approved/);

  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: mine.id, config: cfg.config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId: mine.id, actor: 'model:main' });
  const s = loadSlice(ctx, mine.id);
  writeFileSync(join(s.worktree, 'src/util.mjs'), 'export function total(items) {\n  return items.reduce((sum, i) => sum + i.price, 0);\n}\n');
  await finishApply(ctx, { cfg, run, sliceId: mine.id, actor: 'model:main' });
  const v = await verifySlice(ctx, { cfg, run, sliceId: mine.id, actor: 'model:main' });
  assert.equal(v.state, 'ACCEPTED', JSON.stringify({ results: v.results, delegation: v.delegation }, null, 1));
  assert.equal(v.delegation.id, row.id);
  await assert.rejects(startApply(ctx, { cfg, run, sliceId: sibling.id, actor: 'model:main' }), (e) => e.code === 'UK_APPROVAL_REQUIRED');
});
