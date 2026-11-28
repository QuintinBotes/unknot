import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeProject, REPO_ROOT } from '../../helpers/kernel.mjs';
import { workflowReport } from '../../../runtime/decompose/workflows.mjs';

const input = readFileSync(new URL('../../fixtures/runtime/workflows.json', import.meta.url), 'utf8');
function project(ext = 'js') {
  const p = makeProject();
  const dir = join(p.ctx.paths.base, 'decompositions');
  mkdirSync(dir, { recursive: true });
  p.ctx.store.meta('generation', 7);
  for (const [i, name] of ['orders', 'billing'].entries()) {
    const path = name + '.' + ext;
    const id = 'DEC-000' + (i + 1);
    const members = ['module:' + path];
    for (const [type, node] of [['module', members[0]], ['function', 'function:' + path + '#refund']]) {
      p.ctx.store.run("INSERT INTO nodes (id,type,path,attrs,label,fact_ids) VALUES (?,?,?,'{}','observed','[]')", node, type, path);
    }
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, fingerprint: id, graph_generation: 7, target: 'backend', candidate: { modules: members } }));
  }
  return p;
}
const lookup = (r, id) => r.workflows.find((w) => w.id === id);

test('CLI counts only observed transitions and language-neutral graph membership gives identical reports', () => {
  const p = project();
  writeFileSync(join(p.dir, 'flows.json'), input);
  const report = JSON.parse(execFileSync(process.execPath, [join(REPO_ROOT, 'bin/unknot'), 'decompose', 'workflows', 'flows.json', '--json'], { cwd: p.dir }));
  const sample = lookup(report, 'checkout').samples[0];
  assert.deepEqual(sample.crossings, [{ index: 2, from: 'DEC-0001', to: 'DEC-0002' }, { index: 3, from: 'DEC-0002', to: 'DEC-0001' }]);
  assert.deepEqual(lookup(report, 'refund').samples[0].crossings, []);
  assert.equal(lookup(report, 'cancel').status, 'unobserved');
  assert.deepEqual(lookup(report, 'dispatch').samples[0].gaps, [{ index: 1, reason: 'unknown_handoff' }]);
  assert.deepEqual(lookup(report, 'dispatch').samples[0].crossings, []);
  assert.deepEqual(workflowReport(project('go').ctx, JSON.parse(input.replaceAll('.js', '.go'))), report);
});

test('gaps break ordering, stale samples have no measurement and conflicting duplicate ids are rejected', () => {
  const p = project();
  const file = JSON.parse(input);
  const samples = file.workflows[0].samples;
  const s = samples[0];
  s.steps = [s.steps[0], { node: 'unknown' }, s.steps[2]];
  samples.push(structuredClone(s), { ...s, id: 'old', graph_generation: 6 }, { ...s, id: 'late', observed_at: file.window.end });
  const flow = lookup(workflowReport(p.ctx, file), 'checkout');
  assert.equal(flow.sample_count, 3);
  assert.deepEqual(flow.samples[0].gaps, [{ index: 1, reason: 'unmatched_step' }]);
  assert.deepEqual(flow.samples[0].crossings, []);
  assert.equal(flow.samples[0].status, 'partial');
  for (const stale of flow.samples.slice(1)) {
    assert.equal(stale.status, 'stale');
    assert.equal(stale.crossings, null);
  }
  samples[1].steps.pop();
  assert.throws(() => workflowReport(p.ctx, file), /conflicting observations/);
  p.ctx.store.meta('generation', 8);
  assert.throws(() => workflowReport(p.ctx, file), /select current groups/);
});
