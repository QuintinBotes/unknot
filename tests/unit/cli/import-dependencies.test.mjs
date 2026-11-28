import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanup, git, makeProject, REPO_ROOT } from '../../helpers/kernel.mjs';
import { weakEvidence } from '../../../runtime/policy/evidence.mjs';
import { dependencySnapshot } from '../../../runtime/graph/dependency-imports.mjs';

after(cleanup);
const bin = join(REPO_ROOT, 'bin/unknot');
function invoke(p, ...args) {
  return spawnSync(process.execPath, [bin, ...args, '--json'], { cwd: p.dir, encoding: 'utf8' });
}
function json(p, ...args) {
  const r = invoke(p, ...args);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
}
function save(p, manifest) {
  writeFileSync(join(p.dir, 'deps.json'), JSON.stringify(manifest));
}
const apply = (p) => json(p, 'import', 'dependencies', 'deps.json');
const edges = (p) => json(p, 'graph', 'edges', 'IMPORTS', '--evidence');
const names = ['orders/a', 'orders/b', 'orders/c', 'billing/d', 'billing/e', 'billing/f'];
function fixture(ext) {
  const paths = names.map((n) => 'backend/' + n + '.' + ext);
  const targets = [[1, 2, 3], [0, 2], [0, 1], [4, 5], [3, 5], [3, 4]];
  const files = {};
  const deps = [];
  for (const [i, from] of paths.entries()) {
    const imports = [];
    for (const [n, j] of targets[i].entries()) {
      const name = names[j].split('/')[1];
      const to = paths[j];
      const path = i === 0 && j === 3 ? '../billing/d.js' : './' + name + '.js';
      imports.push(`import { ${name} } from '${path}';`);
      deps.push({ from, to, evidence: 'import', line: n + 1 });
    }
    files[from] = ext === 'js' ? imports.join('\n') + '\nexport const ' + names[i].split('/')[1] + ' = 0;\n' : 'module\nreference\nreference\n';
  }
  const project = makeProject({ files });
  return { project, manifest: { version: 1, producer: 'compiler', revision: project.commit, modules: paths, edges: deps } };
}

test('opaque dependency evidence drives the same cycle and candidate queries as native imports', () => {
  const results = [];
  for (const ext of ['js', 'opaque']) {
    const { project: p, manifest } = fixture(ext);
    if (ext === 'js') json(p, 'map');
    else {
      save(p, manifest);
      const imported = apply(p);
      assert.equal(imported.status, 'partial');
      assert.equal(imported.observations, 13);
      const edge = edges(p)[0];
      assert.equal(edge.evidence.length, 1);
      assert.equal(edge.evidence[0].input_digest, imported.digest);
      assert.equal(edge.evidence[0].revision, p.commit);
      assert.match(edge.evidence[0].source_ref, /\.opaque:\d+$/);
      assert.ok(weakEvidence(p.ctx, { body: { scope: { include: ['backend/**'] } } }, {}));
    }
    const normalize = (s) => s.replace(/\.(js|opaque)$/, '');
    const components = json(p, 'graph', 'cycles').map((c) => c.members.map(normalize).sort()).sort();
    assert.equal(components.length, 2);
    const { details } = json(p, 'decompose', 'backend/**', '--target', 'backend', '--full', '--dry-run');
    assert.equal(details.length, 2);
    if (ext === 'opaque') assert.ok(details.every((r) => r.evidence_gaps.some((g) => g.includes('External dependency'))));
    const groups = details.map(({ candidate: c }) => ({ modules: c.modules.map(normalize).sort(), crossings: c.metrics['boundary.outbound_dependencies'] }))
      .sort((a, b) => a.modules[0].localeCompare(b.modules[0]));
    assert.deepEqual(groups.map((g) => g.crossings), [0, 1]);
    results.push({ components, groups });
  }
  assert.deepEqual(results[0], results[1]);
});

test('retry, replacement, invalid input, partial scopes and revisions preserve producer ownership', () => {
  const { project: p, manifest: m } = fixture('opaque');
  save(p, m);
  const first = apply(p);
  assert.equal(apply(p).generation, first.generation);
  const original = edges(p);
  for (const invalid of [{ ...m, version: 2 }, { ...m, modules: ['../outside'] }, { ...m, modules: [] }, { ...m, modules: [...m.modules, 'absent'] },
    { ...m, edges: [{ ...m.edges[0], semantic: true }] }, { ...m, approvals: ['passed'] }]) {
    save(p, invalid);
    assert.notEqual(invoke(p, 'import', 'dependencies', 'deps.json').status, 0);
  }
  writeFileSync(join(p.dir, 'deps.json'), Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.notEqual(invoke(p, 'import', 'dependencies', 'deps.json').status, 0);
  assert.equal(Number(p.ctx.store.meta('generation')), first.generation);
  assert.deepEqual(edges(p), original);
  const previous = dependencySnapshot(p.ctx.store);
  save(p, { ...m, producer: 'second', edges: m.edges.slice(0, 1) });
  apply(p);
  assert.throws(() => previous.commit(), /evidence changed/);
  const shared = edges(p).find((e) => e.evidence.length === 2);
  assert.deepEqual(shared.evidence.map((e) => e.producer), ['compiler', 'second']);
  save(p, { ...m, edges: m.edges.slice(2) });
  apply(p);
  const kept = edges(p);
  assert.equal(kept.length, original.length - 1);
  assert.deepEqual(kept.find((e) => e.src === shared.src && e.dst === shared.dst).evidence.map((e) => e.producer), ['second']);
  json(p, 'map', 'backend/billing/**', '--replace');
  assert.ok(edges(p).every((e) => e.src.includes('billing') && e.dst.includes('billing')));
  writeFileSync(join(p.dir, m.modules[0]), 'edited\n');
  git(p.dir, 'add', m.modules[0]);
  const dirty = json(p, 'map');
  assert.ok(dirty.dependencies.every((r) => r.status === 'stale'));
  assert.equal(edges(p).length, 0);
  git(p.dir, 'commit', '-qm', 'change');
  const stale = json(p, 'map');
  assert.ok(stale.dependencies.every((r) => r.status === 'stale'));
  assert.equal(edges(p).length, 0);
});
