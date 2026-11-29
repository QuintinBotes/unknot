import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import { canonicalJSON, sha256 } from '../../../runtime/core/canonical.mjs';
import { projectShared, sharedRoster, signSharedEvent } from '../../../runtime/state/shared-events.mjs';
import { enrollShared, recordShared, sharedStatus, syncShared } from '../../../runtime/state/shared-ledger.mjs';
import { INCOMING_REF, LEDGER_REF, appendSharedFile, readSharedFiles, refTip } from '../../../runtime/state/shared-ref.mjs';
import { approvalStatus, loadSlice } from '../../../runtime/apply/apply.mjs';

after(() => K.cleanup());

const alice = generateKeyPairSync('ed25519'), bob = generateKeyPairSync('ed25519');
const roster = { repository: 'payments', actors: [
  { name: 'alice', role: 'human-resolver', public_key: alice.publicKey.export({ type: 'spki', format: 'pem' }) },
  { name: 'bob', role: 'writer', public_key: bob.publicKey.export({ type: 'spki', format: 'pem' }) },
] };
const trust = sharedRoster(roster);
const campaign = 'C-10', slice = 'UK-1';

function decision(ctx, id, from, to) {
  if (!ctx.store.get('SELECT id FROM slices WHERE id=?', id)) {
    K.insertSlice(ctx, { id, state: from });
    ctx.store.run('UPDATE slices SET campaign_id=? WHERE id=?', campaign, id);
  }
  K.machine.transitionSlice(ctx, { slice: K.loadSlice(ctx, id), to, actor: 'human:test', reason: 'fixture', guards: [() => ({ ok: true, id: 'test' })] });
  return ctx.store.get('SELECT hash FROM events ORDER BY seq DESC LIMIT 1').hash;
}

test('two clones publish, fetch, merge, hold decisions and resolve every competing head', () => {
  const { ctx: a, dir } = K.makeProject();
  const remote = join(dir, 'remote.git'), clone = join(dir, 'peer');
  K.git(dir, 'clone', '--bare', '--no-local', dir, remote);
  K.git(dir, 'clone', '--no-local', remote, clone);
  mkdirSync(join(clone, '.unknot'));
  const b = K.context.openProject(clone, { create: true });
  assert.notEqual(a.root, b.root);
  const push = (ctx) => K.git(ctx.root, 'push', remote, LEDGER_REF + ':' + LEDGER_REF);
  const fetch = (ctx) => K.git(ctx.root, 'fetch', remote, '+' + LEDGER_REF + ':' + INCOMING_REF);
  const receipt = (ctx, actor, id, from, to) => recordShared(ctx, { actor, privateKey: actor === 'alice' ? alice.privateKey : bob.privateKey,
    campaign, slice: id, source: decision(ctx, id, from, to) });
  const { anchor } = enrollShared(a, roster, 'new');
  const start = receipt(a, 'alice', slice, 'VERIFYING', 'REVIEW_READY');
  push(a);
  fetch(b);
  enrollShared(b, roster, anchor);
  syncShared(b);
  receipt(a, 'alice', 'UK-a', 'PLANNED', 'AWAITING_APPROVAL');
  receipt(b, 'bob', 'UK-b', 'PLANNED', 'AWAITING_APPROVAL');
  push(a);
  assert.throws(() => push(b));
  fetch(b);
  syncShared(b);
  push(b);
  fetch(a);
  assert.deepEqual(syncShared(a).slices, sharedStatus(b).slices);
  assert.equal(sharedStatus(a).slices.length, 3);

  const approve = receipt(a, 'alice', slice, 'REVIEW_READY', 'ACCEPTED');
  const abandon = receipt(b, 'bob', slice, 'REVIEW_READY', 'ABANDONED');
  push(b);
  fetch(a);
  const conflict = syncShared(a).slices.find((s) => s.slice === slice);
  assert.equal(conflict.state, 'conflict');
  assert.deepEqual(conflict.heads.map((h) => h.actor).sort(), ['alice', 'bob']);
  push(a);
  fetch(b);
  assert.deepEqual(syncShared(b).slices, sharedStatus(a).slices);
  for (const ctx of [a, b]) {
    assert.equal(K.loadSlice(ctx, slice).state, 'BLOCKED_SHARED_CONFLICT');
    assert.throws(() => ctx.store.run("UPDATE slices SET state='ACCEPTED' WHERE id=?", slice), /unresolved shared ledger/);
    assert.throws(() => loadSlice(ctx, slice), /resolve the competing/);
    assert.throws(() => approvalStatus(ctx, K.loadSlice(ctx, slice), 'change', {}), /resolve the competing/);
  }
  const heads = [approve.id, abandon.id];
  const resolution = { campaign, slice, actor: 'alice', privateKey: alice.privateKey, choice: approve.id, heads };
  assert.throws(() => recordShared(a, { ...resolution, heads: [approve.id] }), /every current competing head/);
  assert.throws(() => recordShared(a, { ...resolution, actor: 'bob', privateKey: bob.privateKey }), /human resolver/);
  recordShared(a, resolution);
  push(a);
  fetch(b);
  const final = syncShared(b);
  assert.equal(final.slices.find((s) => s.slice === slice).state, 'ACCEPTED');
  assert.equal(K.loadSlice(a, slice).state, 'ACCEPTED');
  assert.notEqual(K.loadSlice(b, slice).state, 'ACCEPTED', 'remote decision cannot create a local approval');
  assert.equal(JSON.stringify(final.slices), JSON.stringify(sharedStatus(a).slices));
  const cli = JSON.parse(execFileSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), 'audit', 'shared', 'status', '--json'], { cwd: clone, encoding: 'utf8' }));
  assert.deepEqual(cli.slices, final.slices);

  // A fast-forward commit can still delete an old file. Restoring it in a
  // further commit does not make the intervening history append-only.
  const good = refTip(b.root, LEDGER_REF);
  const commit = (tree, parent) => K.git(b.root, 'commit-tree', tree, '-p', parent, '-m', 'test history');
  const empty = K.git(b.root, 'rev-parse', anchor + '^{tree}');
  const removed = commit(empty, good);
  const restored = commit(K.git(b.root, 'rev-parse', good + '^{tree}'), removed);
  for (const bad of [removed, restored, start.tip]) {
    K.git(b.root, 'update-ref', INCOMING_REF, bad);
    assert.throws(() => syncShared(b), /changes or drops|rewrote/);
    assert.equal(refTip(b.root, LEDGER_REF), good);
  }
  const nextFiles = readSharedFiles(b.root, good);
  const text = nextFiles.get(approve.id);
  const badName = '1'.repeat(64);
  const badTip = appendSharedFile(b.root, good, badName, text);
  K.git(b.root, 'update-ref', INCOMING_REF, badTip);
  assert.throws(() => syncShared(b), (err) => err.details?.rejected?.some((r) => r.id === badName));
  assert.equal(refTip(b.root, LEDGER_REF), good);
});

test('signature, filename, repository, ancestry and actor role are checked before replay', () => {
  const data = { kind: 'transition', actor: 'bob', campaign, slice, from: 'REVIEW_READY', to: 'ABANDONED', source: 'sha256:' + 'a'.repeat(64), parents: [] };
  const valid = signSharedEvent(trust, data, bob.privateKey);
  assert.throws(() => signSharedEvent(trust, data, alice.privateKey), /signing key/);
  const envelope = JSON.parse(valid.text);
  envelope.event.actor = 'alice';
  const forged = canonicalJSON(envelope);
  const missing = signSharedEvent(trust, { ...data, parents: ['0'.repeat(64)] }, bob.privateKey);
  const entries = new Map([[valid.id, valid.text], [sha256(forged), forged], [missing.id, missing.text], ['b'.repeat(64), valid.text]]);
  const result = projectShared(trust, entries);
  assert.deepEqual(projectShared(trust, new Map([...entries].reverse())), result);
  assert.deepEqual(result.slices[0].heads.map((h) => h.id), [valid.id]);
  assert.equal(result.rejected.length, 3);
  assert.equal(projectShared(sharedRoster({ ...roster, repository: 'other' }), entries).slices.length, 0);
});

test('a concurrent third head survives a resolution of the two visible branches', () => {
  const data = { kind: 'transition', campaign, slice, actor: 'alice', from: 'REVIEW_READY', to: 'ACCEPTED', parents: [] };
  const branches = ['a', 'b', 'c'].map((ch) => signSharedEvent(trust, { ...data, source: 'sha256:' + ch.repeat(64) }, alice.privateKey));
  const resolve = (parents) => signSharedEvent(trust, { campaign, slice, kind: 'resolve', actor: 'alice', parents: parents.slice().sort(), choice: parents[0] }, alice.privateKey);
  const partial = resolve([branches[0].id, branches[1].id]);
  const bad = resolve([partial.id, branches[0].id]);
  const files = new Map([...branches, partial, bad].map(({ id, text }) => [id, text]));
  const pending = projectShared(trust, files);
  assert.equal(pending.slices[0].state, 'conflict');
  assert.deepEqual(pending.slices[0].heads.map((h) => h.id), [partial.id, branches[2].id].sort());
  assert.deepEqual(pending.rejected.map((r) => r.id), [bad.id]);
  const complete = resolve([partial.id, branches[2].id]);
  files.set(complete.id, complete.text);
  assert.equal(projectShared(trust, files).slices[0].state, 'ACCEPTED');
});

test('a pending projection recovers on sync and an older database cursor cannot bless a rewind', () => {
  const { ctx } = K.makeProject();
  const { anchor } = enrollShared(ctx, roster, 'new');
  const source = decision(ctx, slice, 'REVIEW_READY', 'ACCEPTED');
  const record = { campaign, slice, actor: 'alice', privateKey: alice.privateKey, source };
  assert.throws(() => ctx.store.tx(() => {
    recordShared(ctx, record);
    throw Error('interrupted before SQLite commit');
  }), /interrupted/);
  const advanced = refTip(ctx.root, LEDGER_REF);
  assert.notEqual(advanced, anchor);
  assert.throws(() => K.context.openProject(ctx.root), /projection is behind/);
  syncShared(ctx);
  assert.equal(recordShared(ctx, record).tip, advanced);
  assert.doesNotThrow(() => K.context.openProject(ctx.root));
  ctx.store.meta('shared_ledger_cursor_v1', anchor);
  K.git(ctx.root, 'update-ref', LEDGER_REF, anchor);
  assert.throws(() => syncShared(ctx), /rewrote/);
});
