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
const { findingResolved } = await import('../../runtime/verify/finding-resolved.mjs');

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

// Review fixes (#548): each scenario plans one slice from one finding of a fresh project, patches it once, and verifies.
const SHORT = (name) => `export function ${name}(xs) {\n  return xs.length;\n}\n`;
const LONG_AS = (name) => LONG('acc').replace('function total', `function ${name}`);
const DEAD = (name) => `function ${name}() {\n  return '${name}';\n}\n`;

async function scenario({ files, kind, edit, afterApproval = () => {} }) {
  const who = `bob${++scenario.n}`;
  const dir = mkTmp(join(tmpdir(), 'uk-proj-'));
  mkdirSync(join(dir, 'src'));
  for (const [p, text] of Object.entries(files)) writeFileSync(join(dir, p), text);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const pub = generateApproverKey(who, 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', protected_paths: [], commands: {}, approvers: { [who]: { roles: ['code-owner', 'affected-owner'], public_key: pub } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'unknot config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const config = cfg.config;
  await mapRepository(ctx, { config, configDigest: cfg.digest });
  const findings = (await diagnose(ctx, { config, only: ['local'] })).findings;
  const finding = findings.find((f) => f.kind === kind);
  assert.ok(finding, `${kind} is reported`);
  const { slices } = createCampaign(ctx, { config, actor: 'model:main', objective: 'Resolve the finding', findings: [finding.id] });
  const sliceId = slices[0].id;
  let slice = loadSlice(ctx, sliceId);
  const key = loadApproverKey(who, 'correct horse battery');
  for (const role of slice.body.approvals) recordApproval(ctx, { config, slice, binding: currentBinding(ctx, slice, 'plan', { cfg, commit: head(dir) }), role, approver: who, privateKey: key });
  afterApproval(ctx, finding, findings);
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: sliceId, config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  slice = loadSlice(ctx, sliceId);
  edit(slice.worktree);
  await finishApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  const v = await verifySlice(ctx, { cfg, run, sliceId, actor: 'model:main' });
  return { slice, finding, v, result: v.results.find((x) => x.kind === 'finding-resolved') };
}
scenario.n = 0;

test('finding-resolved: the long function renamed to the name of an existing short one still fires', { timeout: 180_000 }, async () => {
  const { result } = await scenario({
    files: { 'src/total.mjs': `${LONG_AS('total')}\n${SHORT('count')}` },
    kind: 'code.long-function',
    edit: (wt) => writeFileSync(join(wt, 'src/total.mjs'), `${SHORT('total')}\n${LONG_AS('count')}`),
  });
  assert.equal(result.verdict, 'fail', result.detail);
  assert.match(result.detail, /still fires \(moved: count is 94 lines long/);
});

test('finding-resolved: the long function moved unchanged to a new file still fires', { timeout: 180_000 }, async () => {
  const { result } = await scenario({
    files: { 'src/total.mjs': `${LONG_AS('total')}\n${SHORT('count')}` },
    kind: 'code.long-function',
    edit: (wt) => {
      writeFileSync(join(wt, 'src/total.mjs'), `export { total } from './moved.mjs';\n\n${SHORT('count')}`);
      writeFileSync(join(wt, 'src/moved.mjs'), LONG_AS('total'));
    },
  });
  assert.equal(result.verdict, 'fail', result.detail);
  assert.match(result.detail, /still fires \(moved: total is 94 lines long/);
});

test('finding-resolved: what to look for comes from the approved plan, not the findings row', { timeout: 180_000 }, async () => {
  const { slice, finding, result } = await scenario({
    files: { 'src/total.mjs': `${LONG_AS('total')}\n${DEAD('deadHelper')}` },
    kind: 'code.long-function',
    // After approval the long-function row is rewritten to point at the dead-code finding the patch then removes.
    afterApproval: (ctx, f, findings) => {
      const dead = findings.find((x) => x.kind === 'code.dead-code');
      ctx.store.run('UPDATE findings SET body = ? WHERE id = ?', JSON.stringify({ ...f, kind: dead.kind, fingerprint: dead.fingerprint, scope: dead.scope }), f.id);
    },
    edit: (wt) => writeFileSync(join(wt, 'src/total.mjs'), LONG_AS('total')),
  });
  assert.deepEqual(slice.body.source_findings, [{ id: finding.id, kind: 'code.long-function', fingerprint: finding.fingerprint, scope: finding.scope }]);
  assert.equal(result.verdict, 'fail', result.detail);
  assert.match(result.detail, /code\.long-function still fires: function\.lines 94 → 94/);
});

test('finding-resolved: a dead-code slice that removes some members and keeps the rest goes to a person; one that adds a member fails', { timeout: 300_000 }, async () => {
  const files = { 'src/util.mjs': `export const x = 1;\n\n${DEAD('alpha')}\n${DEAD('beta')}\n${DEAD('gamma')}` };
  const kept = await scenario({ files, kind: 'code.dead-code', edit: (wt) => writeFileSync(join(wt, 'src/util.mjs'), `export const x = 1;\n\n${DEAD('gamma')}`) });
  assert.equal(kept.result.verdict, 'inconclusive', kept.result.detail);
  assert.ok(kept.v.waiting_for_human.some((o) => o.kind === 'finding-resolved'), 'the obligation waits for a person');
  assert.match(kept.result.detail, /2 of 3 removed, still reported for gamma; a person confirms/);
  const swapped = await scenario({ files, kind: 'code.dead-code', edit: (wt) => writeFileSync(join(wt, 'src/util.mjs'), `export const x = 1;\n\n${DEAD('gamma')}\n${DEAD('delta')}`) });
  assert.equal(swapped.result.verdict, 'fail', swapped.result.detail);
  assert.match(swapped.result.detail, /code\.dead-code still fires/);
});

test('finding-resolved: a slice planned before its plan recorded the finding goes to a person', async () => {
  const r = await findingResolved({ ctx: null, slice: { body: { sources: ['F-0001'] } }, config: {}, pair: null, changes: [] });
  assert.equal(r.verdict, 'inconclusive');
  assert.equal(r.needsHuman, true);
  assert.match(r.detail, /F-0001 finding: the approved plan does not record what it measured; a person confirms/);
});
