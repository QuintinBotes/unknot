import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());

const config = 'version: 1\nmode: observe\n';

function cli(project, ...args) {
  const res = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), ...args, '--json'], {
    cwd: project.dir,
    env: { ...process.env, UNKNOT_HOME: project.home },
    encoding: 'utf8',
  });
  return { status: res.status, body: JSON.parse(res.stdout), stderr: res.stderr };
}

function change(project) {
  writeFileSync(join(project.dir, 'src/b.js'), "import { a } from './a.js';\nexport const b = a + 1;\n");
  K.git(project.dir, 'add', 'src/b.js');
  K.git(project.dir, 'commit', '-qm', 'add dependency');
}

test('a budget breach leaves the old graph readable and a later map can publish', () => {
  const p = K.makeProject({ config });
  const initial = cli(p, 'map');
  assert.equal(initial.status, 0, initial.stderr);
  const old = cli(p, 'graph', 'edges').body;
  assert.ok(initial.body.memory.sample_interval_ms > 0);
  for (const phase of ['census', 'extraction', 'link', 'quality', 'discovery', 'history', 'projection', 'derived']) {
    assert.ok(initial.body.memory.phases[phase].peak_rss_mb > 0, phase);
  }
  change(p);

  const setBudget = (limit) => {
    const yaml = config + `limits:\n  max_map_rss_mb: ${limit}\n`;
    writeFileSync(join(p.ctx.paths.base, 'config.yaml'), yaml);
    K.configMod.recordAcceptedConfig(p.ctx, yaml, 'human:test');
  };
  setBudget(1);
  const denied = cli(p, 'map');
  assert.equal(denied.status, 1);
  const { error } = denied.body;
  assert.equal(error.code, 'UK_BUDGET_EXCEEDED', error.message);
  assert.equal(error.details.limit_mb, 1);
  assert.ok(error.details.sampled_rss_mb > 1);
  assert.ok(error.message.includes(error.details.phase));
  assert.match(error.message, /limits\.max_map_rss_mb \(1 MiB\)/);
  const status = cli(p, 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.equal(Number(status.body.graph.generation), initial.body.generation);
  assert.equal(status.body.graph.mapped_commit, initial.body.commit);
  assert.deepEqual(cli(p, 'graph', 'edges').body, old);

  K.git(p.dir, 'revert', '--no-edit', 'HEAD');
  setBudget(1024);
  const resumed = cli(p, 'map');
  assert.equal(resumed.status, 0, resumed.body.error?.message ?? resumed.stderr);
  assert.ok(resumed.body.memory.mapper_samples > 0);
  assert.deepEqual(cli(p, 'graph', 'edges').body, old);
  change(p);
  const published = cli(p, 'map');
  assert.equal(published.status, 0, published.stderr);
  assert.ok(published.body.generation > resumed.body.generation);
});

test('a rejection after projection and derivation rolls back the complete publication', async () => {
  const p = K.makeProject();
  const opts = { config: K.cfg({ mode: 'observe' }), configDigest: 'test', history: false };
  const initial = await mapRepository(p.ctx, opts);
  const reader = K.store.openStore(p.ctx.store.file, { readOnly: true });
  const snapshot = () => ({
    generation: reader.meta('generation'),
    commit: reader.meta('mapped_commit'),
    facts: reader.all('SELECT id FROM facts ORDER BY id'),
    edges: reader.all('SELECT id FROM edges ORDER BY id'),
    nodes: reader.all('SELECT id FROM nodes ORDER BY id'),
    derived: reader.all('SELECT * FROM derived ORDER BY generation, kind, key'),
  });
  const old = snapshot();
  const rejection = new Error('test rejection before commit');
  change(p);
  try {
    await assert.rejects(mapRepository(p.ctx, {
      ...opts,
      async beforePublish() {
        assert.ok(Number(p.ctx.store.meta('generation')) > initial.generation);
        assert.deepEqual(snapshot(), old);
        throw rejection;
      },
    }), (err) => err === rejection);
    assert.deepEqual(snapshot(), old);
    const resumed = await mapRepository(p.ctx, opts);
    assert.ok(resumed.generation > initial.generation);
  } finally {
    reader.close();
  }
});

test('the map worker gets a heap sized to the machine, unless the caller chose one', async () => {
  const { workerExecArgv } = await import('../../../runtime/graph/map-supervisor.mjs');
  const GB = 1024 ** 3;
  assert.deepEqual(workerExecArgv([], '', 32 * GB), ['--max-old-space-size=16384']);
  assert.deepEqual(workerExecArgv([], '', 4 * GB), ['--max-old-space-size=4096']);
  assert.deepEqual(workerExecArgv(['--max-old-space-size=2048'], '', 32 * GB), ['--max-old-space-size=2048']);
  assert.deepEqual(workerExecArgv([], '--max-old-space-size=8192', 32 * GB), []);
});
