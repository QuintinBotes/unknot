import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../helpers/kernel.mjs';
import { appendEvent } from '../../runtime/state/ledger.mjs';
import { createCampaign } from '../../runtime/plan/campaign.mjs';
import { createWorktree } from '../../runtime/apply/worktree.mjs';
import { finishApply } from '../../runtime/apply/apply.mjs';
import { BASELINE_PATH, baselineFor } from '../../runtime/graph/architecture-baseline.mjs';
import { assertArchitectureEvidence, verifySlice } from '../../runtime/verify/verify.mjs';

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
