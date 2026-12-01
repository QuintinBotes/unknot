import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanup, git, makeProject, REPO_ROOT } from '../../helpers/kernel.mjs';
import { compareMove } from '../../../runtime/decompose/move.mjs';

after(cleanup);
const weights = { structural: 1, data: 0, evolutionary: 0, semantic: 0 };
const groups = ['DEC-0001', 'DEC-0002'];

function fixture(ext, tables = true) {
  const p = makeProject();
  const { store } = p.ctx;
  store.meta('generation', 4);
  const dir = join(p.ctx.paths.base, 'decompositions');
  mkdirSync(dir, { recursive: true });
  const nodes = ['orders', 'invoice', 'billing'].map((name) => 'module:' + name + '.' + ext);
  for (const id of nodes) store.run("INSERT INTO nodes(id,type,path,attrs,label,fact_ids) VALUES (?,'module',?,'{}','observed','[]')", id, id.slice(7));
  function edge(src, type, dst) {
    store.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES (?,?,?,'{}','observed','[]')", src, type, dst);
  }
  const [a, m, b] = nodes;
  edge(a, 'IMPORTS', m);
  edge(b, 'IMPORTS', m);
  if (tables) {
    edge(b, 'WRITES', 'table:transactions');
    edge(m, 'WRITES', 'table:transactions');
  }
  function partition(left, right) {
    for (const [i, modules] of [left, right].entries()) {
      const id = groups[i];
      const units = ext === 'cs' ? modules.map((f) => ({ id: 'package:' + f.slice(7), kind: 'build_unit', manifest: f + 'proj', files: [f] })) : null;
      writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, fingerprint: id, graph_generation: 4, run_id: 'run-1', target: 'backend', candidate: { modules, ...(units && { units }) } }));
    }
  }
  partition([a, m], [b]);
  const scenario = { version: 1, graph_generation: 4, run_id: 'run-1', from: groups[0], to: groups[1], member: ext === 'cs' ? 'package:invoice.cs' : m };
  return { p, nodes, scenario, partition, dir };
}

test('move compares both groups, exposes evidence, and its inverse restores the original measurements', () => {
  const reports = [];
  for (const ext of ['js', 'cs']) {
    const { p, nodes: [a, m, b], scenario, partition } = fixture(ext);
    const report = compareMove(p.ctx, scenario, weights);
    reports.push(report.groups.map(({ delta }) => delta));
    const [orders, billing] = report.groups;
    assert.deepEqual(orders.delta, { inbound: -1, outbound: 1, shared_writers: -1, cohesion: -0.5 });
    assert.deepEqual(billing.delta, { inbound: 1, outbound: -1, shared_writers: -1, cohesion: 0.5 });
    assert.deepEqual(orders.before.evidence.inbound, [{ from: b, to: m }]);
    assert.deepEqual(orders.after.evidence.outbound, [{ from: a, to: m }]);
    assert.deepEqual(orders.before.evidence.shared_tables, [{ table: 'table:transactions', modules: [b, m].sort() }]);
    partition([a], [b, m]);
    const inverse = compareMove(p.ctx, { ...scenario, from: scenario.to, to: scenario.from }, weights);
    assert.deepEqual(inverse.groups[1].after, orders.before);
    assert.deepEqual(inverse.groups[0].after, billing.before);
  }
  assert.deepEqual(reports[0], reports[1]);
});

test('read-only CLI preserves the tree and ledger, reports missing data and rejects stale or ambiguous moves', () => {
  const { p, scenario, partition, dir, nodes: [a, m, b] } = fixture('js', false);
  writeFileSync(join(p.dir, 'scenario.json'), JSON.stringify(scenario));
  const snapshot = () => [git(p.dir, 'status', '--porcelain'), ...groups.map((id) => readFileSync(join(dir, id + '.json'), 'utf8')),
    ...['events', 'campaigns', 'slices'].map((table) => p.ctx.store.all('SELECT * FROM ' + table))];
  const before = snapshot();
  const cli = () => execFileSync(process.execPath, [join(REPO_ROOT, 'bin/unknot'), 'decompose', 'compare', 'scenario.json', '--json'], { cwd: p.dir, encoding: 'utf8' });
  const output = cli();
  assert.equal(cli(), output);
  assert.deepEqual(snapshot(), before);
  for (const g of JSON.parse(output).groups) assert.deepEqual([g.before.shared_writers, g.after.shared_writers, g.delta.shared_writers], [null, null, null]);
  for (const [change, msg] of [[{ member: 'module:missing' }, /absent/], [{ graph_generation: 2 }, /current graph/], [{ run_id: 'other' }, /same decompose run/]]) {
    assert.throws(() => compareMove(p.ctx, { ...scenario, ...change }, weights), msg);
  }
  partition([a, m], [m, b]);
  assert.throws(() => compareMove(p.ctx, scenario, weights), /ambiguous/);
});

test('move accepts a barrel in a saved group and measures the resolved imports', () => {
  const { p, nodes: [a, barrel, b], scenario } = fixture('js', false);
  p.ctx.store.run('UPDATE nodes SET attrs = ? WHERE id = ?', '{"barrel":true}', barrel);
  p.ctx.store.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES (?,'IMPORTS',?,?,'observed','[]')",
    barrel, b, '{"barrel_exports":[["*","*"]]}');
  const report = compareMove(p.ctx, scenario, weights);
  assert.deepEqual(report.moved, [barrel]);
  assert.deepEqual(report.groups[0].before.evidence.outbound, [{ from: a, to: b }]);
  assert.deepEqual(report.groups[0].after.evidence.outbound, [{ from: a, to: b }]);
});
