import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { diagnose } from '../../../runtime/diagnose/engine.mjs';
import { project } from '../../../runtime/graph/builder.mjs';
import { nodeFact, edgeFact, prov } from '../../../runtime/graph/facts.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { architectureViolations } from '../../../runtime/graph/architecture-rules.mjs';
import { baselineFor } from '../../../runtime/graph/architecture-baseline.mjs';

after(() => K.cleanup());
const rules = {
  direction: { layers: ['src/Web', 'src/App', 'src/Infra'] },
  storage: { forbid: { from: 'src/App/**', to: 'src/Infra' } },
};
const configText = (rules) => JSON.stringify({ version: 1, architecture: { rules } });

test('diagnose reports the same forbidden import as graph edges and permits a downward layer dependency', () => {
  const p = K.makeProject({ config: configText(rules), files: {
    'src/Web/start.js': "import { work } from '../App/work.js';\nexport default work;\n",
    'src/App/work.js': "// storage\nimport { save } from '../Infra/store.js';\nexport const work = save;\n",
    'src/Infra/store.js': 'export const save = 1;\n',
  } });
  const run = (...args) => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args,
    '--cwd', p.dir, '--json'], { encoding: 'utf8' });
  const cli = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  cli('map');
  const [edge] = cli('graph', 'edges', 'IMPORTS', '--from', 'src/App', '--to', 'src/Infra', '--evidence');
  assert.equal(edge.evidence[0].source_ref, 'src/App/work.js:2');
  const findings = cli('diagnose').findings.filter((f) => f.kind === 'architecture.rule-violation');
  assert.equal(findings.length, 1);
  const [f] = findings;
  const { rule, edge_type, from, to } = f.measurements;
  assert.deepEqual([rule, edge_type, from, to], ['storage', edge.type, edge.src, edge.dst]);
  assert.deepEqual([f.evidence[0].source_ref, f.evidence[0].label], [edge.evidence[0].source_ref, edge.label]);
  assert.equal(f.confidence, 'high');

  const gate = ['diagnose', '--only', 'architecture', '--baseline', p.commit, '--fail-on', 'new:medium'];
  assert.equal(cli(...gate).findings.length, 0);
  writeFileSync(join(p.dir, 'src/Infra/store.js'), "import '../Web/start.js';\nexport const save = 1;\n");
  const changed = run(...gate);
  assert.equal(changed.status, 1, changed.stdout + changed.stderr);
  const newFindings = JSON.parse(changed.stdout).findings;
  assert.deepEqual(newFindings.map((f) => [f.measurements.rule, f.location]), [['direction', 'src/Infra/store.js:1']]);

  const extra = { forbid: { from: 'src/Web', to: 'src/App' } };
  writeFileSync(join(p.ctx.paths.base, 'config.yaml'), configText({ storage: extra, second: extra }));
  const effective = K.configMod.loadConfig(p.ctx).config.architecture.rules;
  assert.deepEqual(effective, { ...rules, second: extra });
  writeFileSync(join(p.ctx.paths.base, 'config.yaml'), configText({ invalid: { layers: [] } }));
  assert.throws(() => K.configMod.loadConfig(p.ctx), /Invalid architecture rules/);
});

test('stored symbol edges lift to a build unit and namespace, with their original evidence and stable identity', async () => {
  const p = K.makeProject();
  const observed = prov({ source_type: 'ast', extractor: 'fixture', source_ref: 'infra/db.cs:1' });
  const inferred = prov({ source_type: 'inference', extractor: 'fixture', source_ref: 'infra/db.cs:12' });
  const facts = [
    nodeFact('package', 'infra/db.csproj', { path: 'infra/db.csproj' }, observed),
    nodeFact('module', 'infra/db.cs', { path: 'infra/db.cs' }, observed),
    nodeFact('module', 'core/base.cs', { path: 'core/base.cs', attrs: { namespace: 'App.Core' } }, observed),
    nodeFact('class', 'Db', { path: 'infra/db.cs' }, observed),
    nodeFact('class', 'Base', { path: 'core/base.cs' }, observed),
    edgeFact('CONTAINS', 'package:infra/db.csproj', 'module:infra/db.cs', {}, observed),
    edgeFact('CONTAINS', 'module:infra/db.cs', 'class:Db', {}, observed),
    edgeFact('CONTAINS', 'module:core/base.cs', 'class:Base', {}, observed),
    edgeFact('EXTENDS', 'class:Db', 'class:Base', {}, inferred),
  ];
  project(p.ctx, facts, { commit: p.commit, observedAt: new Date().toISOString() });
  const config = K.cfg({ architecture: { rules: { direction: { layers: ['ns:App', 'package:infra/db.csproj'] } } } });
  const run = () => diagnose(p.ctx, { config, only: ['architecture'] });
  const result = await run();
  assert.deepEqual(result.errors, []);
  assert.equal(result.findings.length, 1);
  const [f] = result.findings;
  assert.equal(f.confidence, 'low');
  assert.match(f.uncertainties.join(' '), /inferred/);
  assert.deepEqual([f.evidence[0].source_ref, f.evidence[0].label], ['infra/db.cs:12', 'inferred']);
  assert.equal((await run()).findings[0].fingerprint, f.fingerprint);
});

test('component rules allow internal dependencies and expose only the declared entry points to callers', async () => {
  const p = K.makeProject();
  const spec = {
    imports: { 'allow-only': { from: 'src/Web', to: 'ns:Orders' } },
    entry: { component: 'ns:Orders', accessible: ['ns:Orders.Api'] },
  };
  const observed = prov({ source_type: 'ast', extractor: 'fixture' });
  const nodes = Object.entries({
    'src/Web/start': 'UI', 'src/Web/other': 'UI', 'src/api': 'Orders.Api.Commands',
    'src/db': 'Orders.Internal', 'src/env': 'Environment',
  }).map(([path, namespace]) => nodeFact('module', path, { path, attrs: { namespace } }, observed));
  const pairs = [
    ['Web/start', 'Web/other'], ['Web/start', 'api'], ['Web/start', 'db'],
    ['Web/start', 'env'], ['api', 'db'], ['env', 'api'],
  ];
  const edges = pairs.map(([from, to]) => edgeFact('IMPORTS', 'module:src/' + from, 'module:src/' + to, { line: 1 }, observed));
  project(p.ctx, [...nodes, ...edges], { commit: p.commit, observedAt: new Date().toISOString() });
  const run = (rules) => diagnose(p.ctx, { config: K.cfg({ architecture: { rules } }), only: ['architecture'] });
  const result = await run(spec);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.findings.map((f) => [f.measurements.rule, f.measurements.to]).sort(),
    [['entry', 'module:src/db'], ['imports', 'module:src/env']]);
  const narrower = { entry: { component: 'ns:Orders', accessible: [] } };
  const tighten = (rules, edit) => K.merge.applyOrgPolicy(K.cfg({ architecture: { rules } }),
    { architecture: { rules: edit } }, { unruledKeys: 'ignore' }).config.architecture.rules;
  assert.deepEqual(tighten(spec, narrower).entry, narrower.entry);
  assert.deepEqual(tighten(narrower, spec).entry, narrower.entry);
  const allPrivate = await run({ entry: { component: 'ns:Orders', accessible: [] } });
  assert.equal(allPrivate.findings.length, 3);
});

test('freezing is deterministic and only committed fingerprints exempt matching edges from a baseline gate', () => {
  const p = K.makeProject({ config: configText({ private: { forbid: { from: 'src', to: 'storage' } } }),
    files: { 'storage/a.js': 'export const a = 1;\n', 'src/c.js': 'export const c = 3;\n' } });
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args,
      '--cwd', p.dir, '--json'], { encoding: 'utf8' });
    assert.ok([0, 1].includes(result.status), result.stderr);
    const output = JSON.parse(result.stdout);
    assert.ok(!output.error, result.stdout);
    return { status: result.status, output };
  };
  for (const file of ['a', 'b', 'c']) writeFileSync(join(p.dir, 'src', file + '.js'), "import '../storage/a.js';\n");
  const baseline = '.unknot/architecture-baseline.json';
  const freeze = () => cli('architecture', 'rules', 'freeze').output;
  assert.deepEqual(freeze(), { path: baseline, count: 3 });
  const frozen = readFileSync(join(p.dir, baseline), 'utf8');
  freeze();
  assert.equal(readFileSync(join(p.dir, baseline), 'utf8'), frozen);
  const gate = ['diagnose', '--only', 'architecture', '--baseline', p.commit, '--fail-on', 'new:medium'];
  assert.equal(cli(...gate).output.findings.length, 3);
  K.git(p.dir, 'add', '--', 'src', baseline);
  K.git(p.dir, 'commit', '-qm', 'freeze existing dependencies');
  const result = cli('diagnose', '--only', 'architecture').output;
  assert.equal(result.findings.length, 3);
  assert.ok(result.findings.every((f) => f.baselined && JSON.parse(frozen).violations[f.fingerprint]));
  assert.equal(cli(...gate).status, 0);
  writeFileSync(join(p.dir, 'src/new.js'), "import '../storage/a.js';\n");
  const added = cli(...gate);
  assert.equal(added.status, 1);
  assert.deepEqual(added.output.findings.map((f) => f.location), ['src/new.js:1']);
});

test('a cycles-free rule fires on the dependencies of a cycle between its slices and on nothing else', () => {
  const graph = (pairs) => {
    const g = new Graph();
    for (const p of ['a/one.js', 'a/two.js', 'b/one.js', 'c/one.js']) g.addNode('module:' + p, 'module', { path: p });
    for (const [from, to] of pairs) g.addEdge('IMPORTS', 'module:' + from, 'module:' + to);
    return g;
  };
  const found = (pairs, slices = ['a', 'b']) => architectureViolations(graph(pairs), { slices: { 'cycles-free': slices } })
    .map((v) => [v.id, v.edge.from, v.edge.to]).sort();
  // a -> b -> a is a cycle between the slices: both of its dependencies are reported.
  assert.deepEqual(found([['a/one.js', 'b/one.js'], ['b/one.js', 'a/two.js'], ['a/one.js', 'a/two.js']]),
    [['slices', 'module:a/one.js', 'module:b/one.js'], ['slices', 'module:b/one.js', 'module:a/two.js']]);
  // One direction only, a cycle inside a slice, a cycle with a module outside the slices: nothing.
  assert.deepEqual(found([['a/one.js', 'b/one.js'], ['a/one.js', 'a/two.js'], ['a/two.js', 'a/one.js'],
    ['b/one.js', 'c/one.js'], ['c/one.js', 'b/one.js']]), []);
  // A slice listed as several selectors is one slice: a cycle between them stays inside it.
  assert.deepEqual(found([['a/one.js', 'c/one.js'], ['c/one.js', 'a/one.js']], [['a', 'c'], 'b']), []);
  assert.equal(found([['a/one.js', 'b/one.js'], ['b/one.js', 'c/one.js'], ['c/one.js', 'a/one.js']], [['a', 'c'], 'b']).length, 2);
});

test('an expected dependency with no code behind it is reported as an absence, and a present one is not', async () => {
  const p = K.makeProject();
  const observed = prov({ source_type: 'ast', extractor: 'fixture' });
  const nodes = ['web/page.js', 'app/service.js', 'data/store.js'].map((path) => nodeFact('module', path, { path }, observed));
  const edges = [edgeFact('IMPORTS', 'module:web/page.js', 'module:app/service.js', { line: 1 }, observed)];
  project(p.ctx, [...nodes, ...edges], { commit: p.commit, observedAt: new Date().toISOString() });
  const rules = { model: { expected: [{ from: 'web', to: 'app' }, { from: 'app', to: 'data' }] } };
  const result = await diagnose(p.ctx, { config: K.cfg({ architecture: { rules } }), only: ['architecture'] });
  assert.deepEqual(result.errors, []);
  assert.equal(result.findings.length, 1);
  const [f] = result.findings;
  assert.equal(f.kind, 'architecture.rule-violation');
  assert.deepEqual([f.measurements.rule, f.measurements.edge_type, f.measurements.from, f.measurements.to], ['model', 'ABSENT', 'app', 'data']);
  assert.match(f.title, /expects app to depend on data; the code does not/);
  // An absence is fingerprinted like a violation, so a freeze can baseline it.
  const frozen = baselineFor(architectureViolations(Graph.fromStore(p.ctx.store), rules)).violations;
  assert.deepEqual(Object.keys(frozen), [f.fingerprint]);
});
