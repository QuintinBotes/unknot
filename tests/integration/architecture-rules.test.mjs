import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { appendEvent, readEvents } from '../../runtime/state/ledger.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { createWorktree } from '../../runtime/apply/worktree.mjs';
import { finishApply } from '../../runtime/apply/apply.mjs';
import { BASELINE_PATH, baselineFor } from '../../runtime/graph/architecture-baseline.mjs';
import { assertArchitectureEvidence, verifySlice } from '../../runtime/verify/verify.mjs';
import { parseYAML } from '../../runtime/core/yaml.mjs';

after(() => K.cleanup());
const violation = (name) => ({ id: 'storage', edge: { type: 'IMPORTS', from: 'module:src/' + name + '.js', to: 'module:data/db.js' } });
const existing = ['a', 'b', 'c'].map(violation);
const source = "import '../data/db.js';\nexport const value = 1;\n";

for (const action of ['remove', 'add', 'enlarge baseline']) {
  test('architecture verification of a slice that attempts to ' + action, async () => {
    const config = K.cfg({ architecture: { rules: { storage: { forbid: { from: 'src', to: 'data' } } } },
      commands: { test_unit: [process.execPath, '--version'] } });
    const files = { 'data/db.js': 'export const db = 1;\n', [BASELINE_PATH]: JSON.stringify(baselineFor(existing), null, 2) + '\n' };
    for (const name of ['a', 'b', 'c']) files['src/' + name + '.js'] = source;
    const p = K.makeProject({ files });
    const cfg = { config, digest: K.canonical.digest(config) };
    const { slices: [s] } = createCampaign(p.ctx, { config, actor: 'model:main', objective: 'Simplify the storage dependency',
      proposal: { slices: [{ objective: 'Simplify the storage dependency', kind: 'code', scope: { include: ['src/**'] } }] } });
    const wt = createWorktree(p.ctx, s.id, p.commit).path;
    if (action === 'remove') writeFileSync(join(wt, 'src/a.js'), 'export const value = 1;\n');
    else writeFileSync(join(wt, 'src/d.js'), source);
    if (action === 'enlarge baseline') {
      writeFileSync(join(wt, BASELINE_PATH), JSON.stringify(baselineFor([...existing, violation('d')])));
    }
    // As apply start leaves it: the row and the ledger's apply.started baseline (#505 checks both against git).
    p.ctx.store.run("UPDATE slices SET state='PATCHING', worktree=?, branch=?, baseline_commit=? WHERE id=?", wt, 'unknot/' + s.id, p.commit, s.id);
    appendEvent(p.ctx, { type: 'apply.started', slice_id: s.id, actor: 'runtime:test', payload: { worktree: wt, baseline: p.commit } });
    const { run } = K.startTestRun(p, { command: 'verify', slice_id: s.id });
    await finishApply(p.ctx, { cfg, run, sliceId: s.id, actor: 'runtime:test' });
    const result = await verifySlice(p.ctx, { cfg, run, sliceId: s.id, actor: 'runtime:test' });
    const check = result.results.find((r) => r.kind === 'architecture-rules');
    assert.equal(check.verdict, action === 'remove' ? 'pass' : 'fail', JSON.stringify(result.results));
    if (action === 'remove') {
      const staged = JSON.parse(K.git(wt, 'show', ':' + BASELINE_PATH));
      assert.deepEqual(staged, baselineFor(existing.slice(1)));
      assert.deepEqual(JSON.parse(readFileSync(join(p.dir, BASELINE_PATH))), baselineFor(existing));
      assert.equal(result.results.find((r) => r.kind === 'scope-check').verdict, 'pass');
      const slice = K.loadSlice(p.ctx, s.id);
      assertArchitectureEvidence(p.ctx, slice, config);
      const changedPolicy = K.cfg({ architecture: { rules: { extra: { layers: ['data', 'src'] } } } });
      assert.throws(() => assertArchitectureEvidence(p.ctx, slice, changedPolicy), /current architecture rules/);
    } else {
      assert.match(check.detail, /storage: module:src\/d.js IMPORTS module:data\/db.js/);
      assert.equal(result.state, 'VERIFICATION_FAILED');
      if (action === 'enlarge baseline') assert.equal(result.results.find((r) => r.kind === 'scope-check').verdict, 'fail');
    }
  });
}

test('rules propose writes a levelized rule set to the proposal; frozen, it gates new upward dependencies and new cycles', () => {
  const imp = (path) => `import '../${path}';\nexport const v = 1;\n`;
  const p = K.makeProject({ files: {
    'util/a.js': 'export const a = 1;\n', 'util/b.js': 'export const b = 1;\n',
    'core/c.js': imp('util/a.js'), 'core/d.js': 'export const d = 1;\n',
    'web/e.js': imp('core/c.js'), 'web/f.js': 'export const f = 1;\n',
    'x/g.js': imp('y/h.js'), 'y/h.js': imp('x/g.js'),
  } });
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir, '--json'], { encoding: 'utf8' });
    assert.ok([0, 1].includes(r.status), r.stdout + r.stderr);
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  cli('map');
  const { out } = cli('architecture', 'rules', 'propose');
  assert.equal(out.basis, 'directories');
  assert.deepEqual(out.skipped, []);
  assert.equal(out.violations, 0);
  const [top, middle, bottom, ...rest] = out.rules['component-levels'].layers;
  assert.deepEqual([top, middle, bottom, rest], ['web', 'core', ['src', 'util', 'x', 'y'], []]);
  const slices = out.rules['component-cycles']['cycles-free'];
  assert.deepEqual(slices.filter((s) => !Array.isArray(s)).sort(), ['core', 'src', 'util', 'web']);
  assert.deepEqual(slices.filter(Array.isArray).map((s) => [...s].sort()), [['x', 'y']]);
  // Only the proposal is written; acceptance stays with a person.
  const proposal = parseYAML(readFileSync(join(p.ctx.paths.base, 'config.proposed.yaml'), 'utf8'));
  assert.deepEqual(proposal.architecture.rules, out.rules);
  assert.equal(proposal.version, 1);
  assert.ok(!existsSync(join(p.ctx.paths.base, 'config.yaml')));
  const [event, ...more] = readEvents(p.ctx.store, { type: 'config.proposed' });
  assert.deepEqual([event?.payload, more.length], [{ architecture: 'rules propose', rules: ['component-levels', 'component-cycles'], skipped: [] }, 0]);

  // The fixture stands in for `unknot config accept`, which only a person runs.
  const config = JSON.stringify({ version: 1, architecture: proposal.architecture });
  writeFileSync(join(p.ctx.paths.base, 'config.yaml'), config);
  K.configMod.recordAcceptedConfig(p.ctx, config, 'human:test');
  const gate = (ref) => cli('diagnose', '--only', 'architecture', '--baseline', ref, '--fail-on', 'new:medium');
  assert.deepEqual(cli('architecture', 'rules', 'freeze').out, { path: BASELINE_PATH, count: 0 });
  K.git(p.dir, 'add', '--', BASELINE_PATH);
  K.git(p.dir, 'commit', '-qm', 'freeze the proposed rules');
  const clean = gate(p.commit);
  assert.deepEqual([clean.status, clean.out.findings.length], [0, 0]);

  // util -> web is upward and closes util -> web -> core -> util: both rules catch it.
  writeFileSync(join(p.dir, 'util/b.js'), imp('web/f.js'));
  const drift = gate(p.commit);
  assert.equal(drift.status, 1);
  assert.deepEqual([...new Set(drift.out.findings.map((f) => f.measurements.rule))].sort(), ['component-cycles', 'component-levels']);
  const frozen = cli('architecture', 'rules', 'freeze').out.count;
  assert.ok(frozen >= 2, String(frozen));
  K.git(p.dir, 'add', '-A');
  K.git(p.dir, 'commit', '-qm', 'accept the drift');
  const refrozen = gate(p.commit);
  assert.equal(refrozen.status, 0);
  assert.ok(refrozen.out.findings.every((f) => f.baselined));
});
