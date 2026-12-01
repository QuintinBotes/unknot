import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());

const maxFiles = 5;
const mapArgs = ['map', '--full', '--no-history', '--adapter', 'javascript'];
const project = () => K.makeProject({ config: `version: 1\nmode: observe\nlimits:\n  max_files_read: ${maxFiles}\n` });
const environment = (p) => ({ ...process.env, UNKNOT_HOME: p.home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'test-session' });

function cli(p, ...args) {
  const result = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), ...args, '--json'], {
    cwd: p.dir, env: environment(p), encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  return { status: result.status, body: JSON.parse(result.stdout) };
}

async function holdMap(t, p, { persist = false } = {}) {
  // Hold a real command run open after mapping, so the owner can be tested without timing
  // signals around extraction or publication. Subsequent invocations use the CLI binary.
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { open } from './runtime/cli/commands/_shared.mjs';
    import { withRun } from './runtime/cli/util.mjs';
    import { mapRepository } from './runtime/graph/builder.mjs';
    const { ctx, cfg, config, actor } = open({ cwd: process.argv[1] });
    await withRun(ctx, cfg, 'map', { actor, persist: process.argv[2] === 'persist' }, async (run) => {
      await mapRepository(ctx, { config, configDigest: cfg.digest, run, full: true, history: false, only: ['javascript'] });
      await new Promise((resolve) => {
        process.once('message', resolve);
        process.send(run.id);
      });
    });
    process.disconnect();
  `, p.dir, ...(persist ? ['persist'] : [])], { cwd: K.REPO_ROOT, env: environment(p), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  const [id] = await Promise.race([once(child, 'message'), closed.then(() => assert.fail(stderr))]);
  return { child, closed, id };
}

test('full maps each get a fresh budget after a killed map is abandoned', { timeout: 30_000 }, async (t) => {
  const p = project();
  const { child, closed, id } = await holdMap(t, p);
  const previousFiles = p.ctx.store.counters(id).files_read;
  assert.ok(previousFiles > 0);
  assert.equal(K.runs.getRun(p.ctx.store, id).session_id, 'test-session');
  assert.ok(child.kill('SIGKILL'));
  assert.deepEqual(await closed, [null, 'SIGKILL']);

  const status = cli(p, 'status', '--read-only');
  assert.equal(status.status, 0);
  assert.equal(status.body.active_run.id, id);
  assert.equal(status.body.active_run.stale, true);
  assert.equal(status.body.active_run.end_command, `unknot run end ${id}`);
  assert.equal(K.runs.getRun(p.ctx.store, id).ended_at, null);

  for (let i = 0; i < 3; i++) {
    const result = cli(p, ...mapArgs);
    assert.equal(result.status, 0, JSON.stringify(result.body));
  }
  const maps = p.ctx.store.all('SELECT id, outcome, usage FROM runs WHERE id <> ?', id);
  assert.equal(maps.length, 3);
  const reads = maps.map((run) => {
    const { files_read } = JSON.parse(run.usage);
    assert.equal(run.outcome, 'completed');
    assert.ok(files_read > 0 && files_read <= maxFiles);
    return files_read;
  });
  assert.ok(reads.reduce((sum, files) => sum + files, 0) > maxFiles);
  const abandoned = K.runs.getRun(p.ctx.store, id);
  assert.equal(abandoned.outcome, 'abandoned');
  assert.equal(abandoned.usage.files_read, previousFiles);
  const events = K.ledger.readEvents(p.ctx.store, { runId: id, type: 'run.ended' });
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'runtime:unknot');
  assert.equal(events[0].payload.outcome, 'abandoned');
  assert.equal(events[0].payload.reason, 'owner_exited');
});

test('a map cannot join or end a live concurrent command run', { timeout: 30_000 }, async (t) => {
  const p = project();
  const { child, closed, id } = await holdMap(t, p);
  const previousFiles = p.ctx.store.counters(id).files_read;
  const result = cli(p, ...mapArgs);
  assert.equal(result.status, 1);
  assert.equal(result.body.error.code, 'UK_STATE_CONFLICT');
  assert.equal(result.body.error.run_id, id);
  assert.equal(cli(p, 'run', 'end', id).body.error.code, 'UK_POLICY_DENIED');
  assert.equal(cli(p, 'run', 'start', 'map', '--supersede').body.error.code, 'UK_POLICY_DENIED');
  assert.equal(K.runs.activeRun(p.ctx.store).id, id);
  assert.equal(p.ctx.store.counters(id).files_read, previousFiles);
  child.send('finish');
  assert.deepEqual(await closed, [0, null]);
  assert.equal(K.runs.getRun(p.ctx.store, id).outcome, 'completed');
});

test('a run started explicitly still accumulates the budget across maps', () => {
  const p = project();
  const started = cli(p, 'run', 'start', 'map');
  assert.equal(started.status, 0);
  const { id } = started.body;
  for (let i = 0; i < 2; i++) {
    const result = cli(p, ...mapArgs);
    assert.equal(result.status, 0, JSON.stringify(result.body));
    assert.equal(p.ctx.store.counters(id).files_read, (i + 1) * 2);
  }
  const exceeded = cli(p, ...mapArgs);
  assert.equal(exceeded.body.error.code, 'UK_BUDGET_EXCEEDED');
  assert.equal(exceeded.body.error.run_id, id);
  assert.equal(K.runs.activeRun(p.ctx.store).id, id);
});

test('a command can deliberately keep its run open after its process exits', { timeout: 30_000 }, async (t) => {
  const p = project();
  const { child, closed, id } = await holdMap(t, p, { persist: true });
  const previousFiles = p.ctx.store.counters(id).files_read;
  child.send('finish');
  assert.deepEqual(await closed, [0, null]);

  const result = cli(p, ...mapArgs);
  assert.equal(result.status, 0, JSON.stringify(result.body));
  assert.equal(K.runs.activeRun(p.ctx.store).id, id);
  assert.equal(p.ctx.store.counters(id).files_read, previousFiles * 2);
});

test('doctor reports the stale run it recovered', { timeout: 30_000 }, async (t) => {
  const p = project();
  const { child, closed, id } = await holdMap(t, p);
  assert.ok(child.kill('SIGKILL'));
  await closed;
  const result = cli(p, 'doctor');
  assert.equal(result.status, 0, JSON.stringify(result.body));
  const warning = result.body.checks.find((check) => check.name === 'active run');
  assert.equal(warning.level, 'warn');
  assert.match(warning.detail, new RegExp(`Stale active run ${id} .* was ended as abandoned`));
  assert.equal(K.runs.activeRun(p.ctx.store), null);
});

test('a map run left open from before owners were recorded is superseded, not charged', () => {
  const p = project();
  const legacy = cli(p, 'run', 'start', 'map').body.id;
  p.ctx.store.run('UPDATE runs SET owner = NULL WHERE id = ?', legacy); // as migration 21 leaves pre-existing runs
  for (let i = 0; i < 3; i++) assert.equal(cli(p, ...mapArgs).status, 0); // 3 maps x 2 files > max_files_read 5
  const ended = p.ctx.store.get('SELECT ended_at, outcome FROM runs WHERE id = ?', legacy);
  assert.ok(ended.ended_at);
  assert.equal(ended.outcome, 'superseded');
});
