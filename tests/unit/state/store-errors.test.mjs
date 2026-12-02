import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => K.cleanup());
const unknot = (p, ...args) => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });

test('a damaged or read-only store is named, with what to do (#457)', () => {
  const p = K.makeProject({ files: { 'a.js': 'export const a = 1;\n' } });
  p.ctx.store.close();
  const db = p.ctx.paths.db;
  const good = readFileSync(db);
  if (process.getuid?.() !== 0) {
    chmodSync(db, 0o400);
    const ro = unknot(p, 'status');
    chmodSync(db, 0o600);
    assert.equal(ro.status, 1);
    assert.match(ro.stderr, /UK_TOOL_FAILED: .*unknot\.db cannot be written/);
  }
  writeFileSync(db, 'garbage '.repeat(2000));
  const bad = unknot(p, 'status');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /UK_INTEGRITY: .*unknot\.db is damaged .*move it aside/);
  writeFileSync(db, good);
});

test('a repository without commits has no mapped commit (#457)', async () => {
  const p = K.makeProject({ files: { 'a.js': 'export const a = 1;\n' } });
  K.git(p.dir, 'update-ref', '-d', 'HEAD');
  const r = await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  assert.equal(r.commit, null);
  assert.ok(r.files > 0);
  assert.match(unknot(p, 'map').stdout, /at working tree/);
});

test('a store another command is writing is busy, named with its run, and worth retrying (#484)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const p = K.makeProject({ files: { 'a.js': 'export const a = 1;\n' } });
  K.startTestRun(p, { command: 'map' });
  // A long map holds the write lock through a connection of its own.
  const holder = new DatabaseSync(p.ctx.paths.db);
  holder.exec('BEGIN IMMEDIATE');
  try {
    const busy = /the project state is busy: another Unknot command is writing it \(run run-[\w-]+, map\)\. Retry when it finishes/;
    // Writing through an open store.
    assert.throws(() => p.ctx.store.tx(() => p.ctx.store.run("UPDATE meta SET value = value WHERE key = 'x'")), (err) => err.code === 'UK_TOOL_FAILED' && err.retryable === true && busy.test(err.message));
    // Opening one, which migrates under the write lock: what `unknot plan` and `config accept` meet.
    const r = unknot(p, 'plan', 'x', '--json');
    assert.equal(r.status, 1);
    const { error } = JSON.parse(r.stdout);
    assert.equal(error.code, 'UK_TOOL_FAILED');
    assert.equal(error.retryable, true);
    assert.match(error.message, busy);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
});
