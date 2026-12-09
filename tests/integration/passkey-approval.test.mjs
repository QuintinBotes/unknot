// Approving in the agent harness with a passkey (#647): `unknot approve --passkey` runs with no
// terminal, as an agent's shell runs it; the person's passkey answers the local page; the approval is
// recorded and counts. A forged answer records nothing, and no approval is recorded without one.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../helpers/tmp.mjs';
import { makePasskey } from '../helpers/passkey.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
delete process.env.CLAUDECODE;

const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { mapRepository } = await import('../../runtime/graph/builder.mjs');
const { diagnose } = await import('../../runtime/diagnose/engine.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { approvalStatus, currentBinding, loadSlice } = await import('../../runtime/apply/apply.mjs');
const { head } = await import('../../runtime/apply/git.mjs');
const { parseYAML, stringifyYAML } = await import('../../runtime/core/yaml.mjs');
const { humanAnchorProblems } = await import('../../runtime/state/ledger.mjs');

const BRANCHY = `export function classify(o) {\n  let l = 'u';\n  if (o) {\n    if (o.t > 1000) {\n      if (o.v) { l = 'a'; } else { l = 'b'; }\n    } else if (o.t > 100) {\n      if (o.v) { l = 'c'; } else { l = 'd'; }\n    } else {\n      if (o.v) { l = 'e'; } else { l = 'f'; }\n    }\n  }\n  return l;\n}\n`;
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
const CLI = join(import.meta.dirname, '../../bin/unknot');

async function project(pk) {
  const dir = mkTmp(join(tmpdir(), 'uk-proj-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/classify.mjs'), BRANCHY);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({
    version: 1, mode: 'assist', protected_paths: [],
    detectors: { 'local.complex-function': { cyclomatic: 5, cognitive: 5 } },
    approvers: { alice: { roles: ['code-owner'], passkey: pk.passkey } },
  }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  await mapRepository(ctx, { config: cfg.config, configDigest: cfg.digest });
  const diag = await diagnose(ctx, { config: cfg.config, only: ['local'] });
  const finding = diag.findings.find((f) => f.scope.includes('src/classify.mjs'));
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Flatten classify', findings: [finding.id] });
  return { dir, ctx, cfg, sliceId: slices[0].id };
}

/** Run `unknot approve --passkey` with no terminal, as an agent's shell does; `answer(url)` plays the person's browser. */
const approveWithPasskey = (dir, sliceId, answer) => withPasskey(dir, ['approve', sliceId, '--role', 'code-owner', '--as', 'alice'], answer);

function withPasskey(dir, args, answer) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args, '--passkey', '--timeout', '1'], { cwd: dir, env: { ...process.env, UNKNOT_NO_BROWSER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let answered = false;
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => {
      err += d;
      const m = /(http:\/\/localhost:\d+\/\S+)/.exec(err);
      if (m && !answered) {
        answered = true;
        answer(m[1]).then((r) => { if (r === 'kill') p.kill(); });
      }
    });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

function post(url, body) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers: { host: `localhost:${u.port}`, 'content-type': 'application/json' } }, (res) => {
      let t = '';
      res.on('data', (d) => (t += d));
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function get(url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { host: `localhost:${u.port}` } }, (res) => {
      let t = '';
      res.on('data', (d) => (t += d));
      res.on('end', () => resolve(t));
    }).on('error', reject).end();
  });
}

/** The person's browser: it loads the page and signs the challenge the page carries, as WebAuthn does. */
async function browser(pk, url) {
  const html = await get(url);
  const opts = JSON.parse(/const opts = (\{.*?\});\n/.exec(html)[1]);
  assert.match(html, /Signed statements?/);
  const f = pk.fields('', { challenge: opts.challenge, origin: `http://localhost:${new URL(url).port}` });
  return post(url, { authenticatorData: f.a, clientDataJSON: f.c, signature: f.s });
}

test('a passkey approval from a shell with no terminal is recorded and counts; a forged one records nothing', { timeout: 120_000 }, async () => {
  const pk = makePasskey();
  const { dir, ctx, cfg, sliceId } = await project(pk);
  // A virtual authenticator's key: refused on the page; the command waits, then times out with nothing recorded.
  const forged = await approveWithPasskey(dir, sliceId, async (url) => {
    const r = await browser(makePasskey(), url);
    assert.equal(r.status, 400);
    return 'kill';
  });
  assert.notEqual(forged.code, 0);
  assert.equal(ctx.store.all('SELECT * FROM approvals WHERE slice_id = ?', sliceId).length, 0, 'nothing recorded');

  // The person's passkey: recorded as theirs, and the plan approval is satisfied.
  const ok = await approveWithPasskey(dir, sliceId, async (url) => {
    const r = await browser(pk, url);
    assert.equal(r.status, 200, r.text);
  });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /Recorded AP-\w+\. All required approvals are present\./);
  const rows = ctx.store.all('SELECT * FROM approvals WHERE slice_id = ?', sliceId);
  assert.equal(rows.length, 1);
  assert.match(rows[0].signature, /^webauthn:/);
  const status = approvalStatus(ctx, loadSlice(ctx, sliceId), 'plan', { cfg, commit: head(dir) });
  assert.equal(status.satisfied, true, JSON.stringify(status.stale));
  assert.deepEqual(humanAnchorProblems(ctx.store, cfg.config), [], 'the passkey approval anchors the ledger head');
  const ev = ctx.store.get("SELECT actor FROM events WHERE type = 'approval.recorded' ORDER BY seq DESC LIMIT 1");
  assert.equal(ev.actor, 'human:alice');
});

test('a delegation signed with a passkey from a shell with no terminal is recorded and anchors the ledger', { timeout: 120_000 }, async () => {
  const pk = makePasskey();
  const { dir, ctx, cfg } = await project(pk);
  const r = await withPasskey(dir, ['delegate', 'approve', '--scope', 'src/**', '--as', 'alice'], async (url) => {
    const res = await browser(pk, url);
    assert.equal(res.status, 200, res.text);
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Recorded DG-\w+/);
  const { allDelegations, delegationValidity } = await import('../../runtime/policy/delegations.mjs');
  const [dg] = allDelegations(ctx);
  assert.match(dg.signature, /^webauthn:/);
  assert.deepEqual(delegationValidity(dg, cfg, ctx), []);
  assert.deepEqual(humanAnchorProblems(ctx.store, cfg.config), []);
  assert.equal(ctx.store.get("SELECT count(*) AS n FROM events WHERE type = 'ledger.checkpoint'").n, 0, 'no separate checkpoint signature');
});

test('config accept --passkey: only an approver of the configuration already accepted, never a change to approvers, and the page diffs against what is accepted', { timeout: 120_000 }, async () => {
  const pk = makePasskey();
  const mallory = makePasskey();
  const { dir, ctx } = await project(pk);
  const base = parseYAML(readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'));
  const noPage = async () => assert.fail('no page may open');
  // A proposal that brings its own passkey cannot use it, and an accepted approver cannot accept an approver change by passkey.
  writeFileSync(join(dir, '.unknot/config.proposed.yaml'), stringifyYAML({ ...base, approvers: { ...base.approvers, mallory: { roles: ['code-owner'], passkey: mallory.passkey } } }));
  const byMallory = await withPasskey(dir, ['config', 'accept', '--as', 'mallory'], noPage);
  assert.match(byMallory.err, /no passkey in the configuration already accepted/);
  const swapped = { ...base, approvers: { alice: { roles: ['code-owner'], passkey: mallory.passkey } } };
  writeFileSync(join(dir, '.unknot/config.proposed.yaml'), stringifyYAML(swapped));
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML(swapped)); // the agent makes the file on disk match, so a diff against it shows nothing
  const swap = await withPasskey(dir, ['config', 'accept', '--as', 'alice'], noPage);
  assert.notEqual(swap.code, 0);
  assert.match(swap.err, /changes approvers/);
  assert.equal(ctx.store.get("SELECT count(*) AS n FROM events WHERE type = 'config.accepted'").n, 0);

  // A mode change, with config.yaml on disk already rewritten to match: the page still shows it against the accepted config.
  const governed = { ...base, mode: 'governed' };
  writeFileSync(join(dir, '.unknot/config.proposed.yaml'), stringifyYAML(governed));
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML(governed));
  const ok = await withPasskey(dir, ['config', 'accept', '--as', 'alice'], async (url) => {
    const html = await get(url);
    assert.match(html, /Changes against the configuration accepted now \(mode assist\)/);
    assert.match(html, /\+ mode: &quot;governed&quot;/);
    const res = await browser(pk, url);
    assert.equal(res.status, 200, res.text);
  });
  assert.equal(ok.code, 0, ok.err);
  const { loadConfig: load } = await import('../../runtime/policy/config.mjs');
  const after = load(ctx);
  assert.equal(after.acceptance, 'accepted');
  assert.equal(after.config.mode, 'governed');
  const ev = ctx.store.get("SELECT actor, payload FROM events WHERE type = 'config.accepted' ORDER BY seq DESC LIMIT 1");
  assert.equal(ev.actor, 'human:alice');
  assert.match(JSON.parse(ev.payload).passkey.signature, /^webauthn:/);
});

test('approve --through-change --passkey signs a delegation for that slice alone (#647)', { timeout: 120_000 }, async () => {
  const pk = makePasskey();
  const { dir, ctx, cfg, sliceId } = await project(pk);
  const r = await withPasskey(dir, ['approve', sliceId, '--role', 'code-owner', '--as', 'alice', '--through-change'], async (url) => {
    const html = await get(url);
    assert.match(html, /Through to the change/);
    assert.match(html, /Base branch: \S+/);
    assert.doesNotMatch(html, /Baseline commit:/, 'the delegation binds a base branch, not the plan commit');
    const res = await browser(pk, url);
    assert.equal(res.status, 200, res.text);
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Recorded DG-\w+: .* approved through to its change/);
  const { allDelegations, delegationFor } = await import('../../runtime/policy/delegations.mjs');
  const [dg] = allDelegations(ctx);
  assert.deepEqual(Object.keys(dg.body.slices), [sliceId]);
  assert.equal(delegationFor(ctx, { cfg, slice: loadSlice(ctx, sliceId) }).delegation?.id, dg.id);
  assert.equal(ctx.store.get('SELECT count(*) AS n FROM approvals').n, 0, 'no separate plan approval');
});

test('without --passkey an agent shell still cannot approve', async () => {
  const pk = makePasskey();
  const { dir, sliceId } = await project(pk);
  let err = null;
  try {
    execFileSync(process.execPath, [CLI, 'approve', sliceId, '--role', 'code-owner', '--as', 'alice'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    err = String(e.stderr);
  }
  assert.match(err ?? 'approved', /UK_POLICY_DENIED/);
});
