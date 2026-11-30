// GitLab forge approvals (#243): merge request approvals count toward a slice's change approval
// behind the same checks as GitHub reviews (forge-reviews.test.mjs). The glab the accepted config
// names is a fake answering from recorded API shapes (tests/fixtures/gitlab/api.json); the real API
// is never called. GitLab records no commit per approval and can keep approvals across a push, so
// the fixtures cover what that allows: an approval before a content push, an approval kept across a
// same-patch push, and approvals GitLab is still syncing. Each must not count.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { glFixture, installFakeGlab } from '../helpers/fake-glab.mjs';
import { mkTmp } from '../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
delete process.env.CLAUDECODE;
delete process.env.CLAUDE_CODE_ENTRYPOINT;
const HOST = 'gitlab.example.com';
const glab = installFakeGlab(mkTmp(join(tmpdir(), 'uk-glab-')), HOST);

const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { mapRepository } = await import('../../runtime/graph/builder.mjs');
const { diagnose } = await import('../../runtime/diagnose/engine.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { generateApproverKey, loadApproverKey } = await import('../../runtime/core/keys.mjs');
const { recordApproval } = await import('../../runtime/policy/approvals.mjs');
const { approvalStatus, currentBinding, finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { verifySlice } = await import('../../runtime/verify/verify.mjs');
const { startRun, endRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');
const { head: headOf } = await import('../../runtime/apply/git.mjs');
const { alwaysOn, toOperation } = await import('../../runtime/policy/pdp.mjs');
const { ciEvidence, forgeChecks, forgeRepo, gitlabRepo } = await import('../../runtime/policy/forge.mjs');
const prCmd = await import('../../runtime/cli/commands/pr.mjs');
const approvalsCmd = await import('../../runtime/cli/commands/approvals.mjs');

const BRANCHY = `export function classify(order) {
  let label = 'unknown';
  if (order) {
    if (order.total > 1000) {
      if (order.vip) {
        label = 'priority-vip';
      } else {
        label = 'priority';
      }
    } else if (order.total > 100) {
      if (order.vip) {
        label = 'standard-vip';
      } else {
        label = 'standard';
      }
    } else {
      if (order.vip) {
        label = 'small-vip';
      } else {
        label = 'small';
      }
    }
  }
  return label;
}
`;
const FLAT = `export function classify(order) {
  if (!order) return 'unknown';
  const tier = order.total > 1000 ? 'priority' : order.total > 100 ? 'standard' : 'small';
  return order.vip ? \`\${tier}-vip\` : tier;
}
`;
const TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.mjs';
test('classify', () => {
  assert.equal(classify(null), 'unknown');
  assert.equal(classify({ total: 5000, vip: true }), 'priority-vip');
  assert.equal(classify({ total: 50 }), 'small');
});
`;

// GitLab accounts by username: numeric ids are what count.
const ID = { 'alice-gl': 6011, 'bob-gl': 6022, 'carol-gl': 6033, 'dave-gl': 6044, 'erin-gl': 6055, 'mallory-gl': 6066 };
const AGENT = ID['alice-gl'];
const P = `projects/${encodeURIComponent('acme/platform/demo')}`;
const MR = `${P}/merge_requests/7`;
const MR_URL = `https://${HOST}/acme/platform/demo/-/merge_requests/7`;
const START = '1'.repeat(40);
// GitLab's CODEOWNERS at the target branch, with sections: src/ belongs to bob and the reviewers group.
const REMOTE_CODEOWNERS = '[Default]\n* @carol-gl\n\n^[Backend][1]\n/src/ @bob-gl @acme/reviewers\n';

const g = (cwd, args, input) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', input }).trim();

async function cli(mod, dir, positional, { flags = {}, env = {}, ask = () => 'y' } = {}) {
  const saved = { cwd: process.cwd(), env: Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])), in: process.stdin.isTTY, out: process.stdout.isTTY, write: process.stdout.write };
  let out = '';
  process.chdir(dir);
  Object.assign(process.env, env);
  process.stdin.isTTY = true;
  process.stdout.isTTY = true;
  process.stdout.write = (s) => { out += s; return true; };
  try {
    await mod.run({ positional, flags }, { ask });
    return out;
  } finally {
    process.stdout.write = saved.write;
    process.chdir(saved.cwd);
    for (const [k, v] of Object.entries(saved.env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    process.stdin.isTTY = saved.in;
    process.stdout.isTTY = saved.out;
  }
}

test('gitlabRepo accepts only the pinned host\'s remotes and merge request URLs', () => {
  assert.deepEqual(gitlabRepo(HOST, MR_URL), { owner: 'acme/platform', repo: 'demo', number: 7 });
  assert.deepEqual(gitlabRepo(HOST, `git@${HOST}:acme/platform/demo.git`), { owner: 'acme/platform', repo: 'demo', number: null });
  assert.deepEqual(gitlabRepo(HOST, `ssh://git@${HOST}/acme/demo.git`), { owner: 'acme', repo: 'demo', number: null });
  assert.deepEqual(gitlabRepo(HOST, `https://${HOST}/acme/demo`), { owner: 'acme', repo: 'demo', number: null });
  for (const bad of [`https://${HOST}.evil.example/acme/demo`, `https://evil.example/${HOST}/acme/demo`, `http://${HOST}/acme/demo`, `https://${HOST}:8443/acme/demo`, `https://${HOST}/acme/../demo`, `https://${HOST}/demo`,
    `git@${HOST}:acme/demo/-/merge_requests/7`, `${MR_URL}?x=https://evil`, 'https://github.com/acme/demo/pull/7', '']) {
    assert.equal(gitlabRepo(HOST, bad), null, bad);
  }
  // Scenario 3: with a GitLab pin, github.com and any third host are not the forge.
  const config = { approvals: { forge: { gitlab_host: HOST } } };
  assert.equal(forgeRepo(config, 'https://github.com/acme/demo.git'), null);
  assert.equal(forgeRepo(config, 'https://gitlab.com/acme/demo.git'), null);
  assert.equal(forgeRepo({ approvals: { forge: {} } }, `https://${HOST}/acme/demo.git`), null);
  assert.equal(forgeRepo({ approvals: { forge: { gitlab_host: 'github.com' } } }, 'https://github.com/acme/demo.git'), null);
});

test('GitLab approvals count only a role holder\'s approval provably of the bound head', { timeout: 240_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-proj-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'src/classify.mjs'), BRANCHY);
  writeFileSync(join(dir, 'test/classify.test.mjs'), TEST);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/' } }));
  // A local CODEOWNERS naming the agent's accomplice; GitLab's copy at the target branch decides.
  writeFileSync(join(dir, 'CODEOWNERS'), '* @mallory-gl\n');
  g(dir, ['init', '-q']);
  g(dir, ['add', '-A']);
  g(dir, ['commit', '-qm', 'init']);

  const pub = generateApproverKey('alice', 'correct horse battery');
  const ctx = openProject(dir, { create: true });
  const roles = { 'code-owner': { codeowners: true }, 'affected-owner': { users: [ID['dave-gl'], AGENT], teams: ['acme/reviewers'] } };
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({
    version: 1,
    mode: 'assist',
    protected_paths: [],
    commands: { test_unit: ['node', '--test'] },
    detectors: { 'local.complex-function': { cyclomatic: 5, cognitive: 5 }, 'local.deep-nesting': { max_nesting: 2 } },
    approvals: { via: 'forge', forge: { gitlab_host: HOST, glab: glab.bin, repository: 'acme/platform/demo', agent_accounts: [AGENT], roles } },
    approvers: { alice: { roles: ['code-owner', 'affected-owner'], public_key: pub, gitlab_id: AGENT } },
  }));
  g(dir, ['add', '-A']);
  g(dir, ['commit', '-qm', 'unknot config']);
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  const config = cfg.config;
  assert.equal(config.approvals.forge.gitlab_host, HOST, 'the schema accepts the GitLab keys');
  await mapRepository(ctx, { config, configDigest: cfg.digest });
  const finding = (await diagnose(ctx, { config, only: ['local'] })).findings.find((f) => f.scope.includes('src/classify.mjs'));
  const sliceId = createCampaign(ctx, { config, actor: 'model:main', objective: 'Flatten classify', findings: [finding.id] }).slices[0].id;
  let slice = loadSlice(ctx, sliceId);
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: sliceId, config, configDigest: cfg.digest });
  const key = loadApproverKey('alice', 'correct horse battery');
  for (const role of slice.body.approvals) recordApproval(ctx, { config, slice, binding: currentBinding(ctx, slice, 'plan', { cfg, commit: headOf(dir) }), role, approver: 'alice', privateKey: key });
  await startApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  slice = loadSlice(ctx, sliceId);
  writeFileSync(join(slice.worktree, 'src/classify.mjs'), FLAT);
  await finishApply(ctx, { cfg, run, sliceId, actor: 'model:main' });
  const v = await verifySlice(ctx, { cfg, run, sliceId, actor: 'model:main' });
  assert.equal(v.state, 'REVIEW_READY', JSON.stringify(v.results));
  endRun(ctx, run.id);
  slice = loadSlice(ctx, sliceId);

  // Scenario 3: a remote on a third host, or on github.com, is refused before anything is pushed.
  const remote = mkTmp(join(tmpdir(), 'uk-remote-'));
  g(remote, ['init', '-q', '--bare']);
  for (const url of ['https://gitlab.com/acme/platform/demo.git', 'https://github.com/acme/demo.git', `https://${HOST}/mallory/demo.git`]) {
    g(dir, ['remote', 'add', 'origin', url]);
    g(dir, ['remote', 'set-url', '--push', 'origin', remote]);
    await assert.rejects(cli(prCmd, dir, [sliceId]), /remote origin is not acme\/platform\/demo/, url);
    g(dir, ['remote', 'remove', 'origin']);
  }
  g(dir, ['remote', 'add', 'origin', `git@${HOST}:acme/platform/demo.git`]);
  g(dir, ['remote', 'set-url', '--push', 'origin', remote]);
  const prRoutes = (over = {}) => glab.routes({
    [`GET ${P}`]: glFixture('project'),
    [`POST ${P}/merge_requests`]: glFixture('created_mr'),
    [`POST ${MR}/notes`]: glFixture('note'),
    ...over,
  });
  // FR-002: glab configured to send this host's API calls elsewhere is refused; nothing is recorded.
  prRoutes({ [`CONFIG api_host ${HOST}`]: 'gitlab-api.evil.example' });
  await assert.rejects(cli(prCmd, dir, [sliceId]), /glab sends gitlab.example.com API calls to api_host gitlab-api.evil.example/);
  prRoutes({ [`CONFIG api_protocol ${HOST}`]: 'http' });
  await assert.rejects(cli(prCmd, dir, [sliceId]), /api_protocol http, not https/);
  // GitLab reporting a merge request in another project is refused.
  prRoutes({ [`POST ${P}/merge_requests`]: glFixture('created_mr', { web_url: `https://${HOST}/mallory/demo/-/merge_requests/1` }) });
  await assert.rejects(cli(prCmd, dir, [sliceId]), /mallory\/demo\/-\/merge_requests\/1, which is not a merge request in acme\/platform\/demo/);
  assert.equal(ctx.store.all("SELECT payload FROM events WHERE type = 'pr.opened' AND slice_id = ?", sliceId).length, 0);
  // A glab shim first on PATH is never run: unknot pr uses the configured glab.
  const shim = mkTmp(join(tmpdir(), 'uk-glabshim-'));
  writeFileSync(join(shim, 'glab'), `#!/bin/sh\necho ran >> "${join(shim, 'ran')}"\n`);
  chmodSync(join(shim, 'glab'), 0o755);
  prRoutes();
  const before = glab.calls().length;
  let out = await cli(prCmd, dir, [sliceId], { env: { PATH: `${shim}:${process.env.PATH}` } });
  assert.equal(existsSync(join(shim, 'ran')), false, 'the glab shim on PATH never ran');
  assert.match(out, new RegExp(`Opened draft pull request ${MR_URL.replace(/[./]/g, '\\$&')}`));
  assert.match(out, /Posted the approval binding/);
  const prCalls = glab.calls().slice(before);
  const create = prCalls.find((c) => c.includes(`${P}/merge_requests`) && c.includes('POST'));
  assert.ok(create.includes('title=Draft: ' + `${sliceId}: ${slice.body.objective}`), 'opened as a draft');
  assert.ok(create.includes('target_branch=main') && create.includes(`source_branch=${slice.branch}`));
  const note = prCalls.find((c) => c.includes(`${MR}/notes`));
  const body = note[note.indexOf('-f') + 1];
  const posted = JSON.parse(body.slice(body.indexOf('```json\n') + 8, body.lastIndexOf('\n```')));
  const head = g(dir, ['rev-parse', `refs/unknot/pr/${sliceId}`]);
  assert.equal(posted.head, head);
  assert.equal(posted.binding.diff_hash, slice.diff_hash);

  const user = (login, uid = ID[login]) => ({ id: uid, username: login, name: login, state: 'active' });
  const approval = (login, at = '2026-11-27T10:00:00.000Z', over = {}) => ({ user: user(login), approved_at: at, ...over });
  const mr = (sha = head, over = {}) => glFixture('merge_request', { sha, source_branch: slice.branch, diff_refs: { base_sha: START, start_sha: START, head_sha: sha }, ...over });
  const version = (vid, sha, at) => glFixture('version', { id: vid, head_commit_sha: sha, created_at: at });
  const members = (levels = {}) => Object.fromEntries(Object.entries(ID).map(([l, uid]) => [`GET ${P}/members/all/${uid}`, glFixture('member', { id: uid, username: l, access_level: levels[l] ?? 30 })]));
  const serve = (approved, { pr = mr(), versions = [version(110, head, '2026-11-27T09:00:00.000Z')], levels = {}, owners = REMOTE_CODEOWNERS, extra = {} } = {}) => glab.routes({
    [`GET ${P}`]: glFixture('project'),
    [`GET ${MR}`]: pr,
    [`GET ${MR}/approvals`]: glFixture('approvals', { approved_by: approved }),
    [`GET ${MR}/versions?per_page=100`]: versions,
    [`GET ${P}/repository/files/CODEOWNERS?ref=${START}`]: glFixture('file', { content: Buffer.from(owners).toString('base64') }),
    [`GET groups/${encodeURIComponent('acme/reviewers')}/members/all/${ID['erin-gl']}`]: glFixture('member', { id: ID['erin-gl'], username: 'erin-gl' }),
    ...members(levels),
    ...extra,
  });
  const check = (c = cfg) => approvalStatus(ctx, loadSlice(ctx, sliceId), 'change', { cfg: c, commit: slice.baseline_commit, diffHash: slice.diff_hash });
  const why = (st, login) => st.forge.reviews.find((r) => r.login === login)?.reasons.join('; ');
  const forgeEvents = () => ctx.store.all("SELECT payload, actor FROM events WHERE type = 'approval.recorded' AND slice_id = ?", sliceId).map((e) => ({ ...JSON.parse(e.payload), actor: e.actor })).filter((p) => p.via === 'forge');

  serve([]);
  let st = check();
  assert.equal(st.forge.error, null);
  assert.equal(st.forge.head, head);
  assert.equal(st.forge.base, 'main');
  assert.equal(st.satisfied, false);

  // Scenario 2: the merge request's author never counts.
  serve([approval('bob-gl')], { pr: mr(head, { author: user('bob-gl') }) });
  assert.match(why(check(), 'bob-gl'), /pull request author/);
  // ...nor an approver without the mapped role (carol owns other paths; mallory only in the local CODEOWNERS).
  serve([approval('carol-gl'), approval('mallory-gl')]);
  st = check();
  assert.match(why(st, 'carol-gl'), /holds no mapped role/);
  assert.match(why(st, 'mallory-gl'), /holds no mapped role/);
  assert.deepEqual(st.forge.valid, []);
  // ...nor a code owner below Developer access.
  serve([approval('bob-gl')], { levels: { 'bob-gl': 20 } });
  assert.match(why(check(), 'bob-gl'), /no write access/);
  // ...and with no CODEOWNERS readable at the target branch, nobody is a code owner.
  serve([approval('bob-gl')], { extra: { [`GET ${P}/repository/files/CODEOWNERS?ref=${START}`]: undefined } });
  assert.match(why(check(), 'bob-gl'), /holds no mapped role/);

  // Scenario 2: a push after the approval. Head A approved, then a content change pushed as B.
  const withTree = (content) => {
    const index = join(mkTmp(join(tmpdir(), 'uk-idx-')), 'index');
    const env = { ...process.env, GIT_INDEX_FILE: index };
    execFileSync('git', ['read-tree', head], { cwd: dir, env });
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${g(dir, ['hash-object', '-w', '--stdin'], content)},src/evil.mjs`], { cwd: dir, env });
    return g(dir, ['commit-tree', execFileSync('git', ['write-tree'], { cwd: dir, env, encoding: 'utf8' }).trim(), '-p', head, '-m', 'extra']);
  };
  const changed = withTree('export const evil = 1;\n');
  const pushed = [version(110, head, '2026-11-27T09:00:00.000Z'), version(111, changed, '2026-11-27T10:30:00.000Z')];
  serve([approval('bob-gl')], { pr: mr(changed), versions: pushed });
  st = check();
  assert.match(st.forge.error, /is not the bound head .* that unknot pr pushed/);
  assert.deepEqual(st.forge.valid, []);
  // ...or a same-patch commit with a different SHA, which GitLab may keep the approval across.
  const samePatch = g(dir, ['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'same patch']);
  serve([approval('bob-gl')], { pr: mr(samePatch), versions: [version(110, head, '2026-11-27T09:00:00.000Z'), version(111, samePatch, '2026-11-27T10:30:00.000Z')] });
  st = check();
  assert.match(st.forge.error, /is not the bound head/);
  assert.deepEqual(st.forge.valid, []);
  // ...or pushed back to the bound head: the approval was given at B, before GitLab recorded A again.
  serve([approval('bob-gl', '2026-11-27T10:40:00.000Z')], { versions: [...pushed, version(112, head, '2026-11-27T10:45:00.000Z')] });
  st = check();
  assert.match(why(st, 'bob-gl'), /^unverifiable: approved at 2026-11-27T10:40:00.000Z, before GitLab recorded head .* may be of another commit/);
  assert.deepEqual(st.forge.valid, []);
  // ...or an approval of an earlier head kept across a same-patch push to the bound head.
  serve([approval('bob-gl', '2026-11-27T08:30:00.000Z')], { versions: [version(109, samePatch, '2026-11-27T08:00:00.000Z'), version(110, head, '2026-11-27T09:00:00.000Z')] });
  assert.match(why(check(), 'bob-gl'), /^unverifiable: approved at .*before GitLab recorded head/);
  // Approvals still syncing: GitLab shows the bound head but has not yet recorded it as a diff version.
  serve([approval('bob-gl')], { versions: [version(109, samePatch, '2026-11-27T08:00:00.000Z')] });
  st = check();
  assert.match(why(st, 'bob-gl'), /^unverifiable: GitLab has not yet recorded head .* \(approvals still syncing\)/);
  assert.deepEqual(st.forge.valid, []);
  // ...or the merge request's diff refs still name the old head.
  serve([approval('bob-gl')], { pr: mr(head, { diff_refs: { base_sha: START, start_sha: START, head_sha: samePatch } }) });
  assert.match(check().forge.error, /GitLab has not finished updating its diff/);
  // An approval without a time cannot be placed at all.
  serve([approval('bob-gl', undefined, { approved_at: undefined })]);
  assert.match(why(check(), 'bob-gl'), /^unverifiable: GitLab gave no approval time/);
  // A malformed versions list counts nothing rather than picking an older version.
  serve([approval('bob-gl')], { versions: [version(110, head, '2026-11-27T09:00:00.000Z'), { id: 111, head_commit_sha: samePatch }] });
  assert.match(check().forge.error, /malformed versions response/);
  // The head moved between the two reads.
  serve([approval('bob-gl')], { pr: { seq: [mr(), mr(changed)] } });
  assert.match(check().forge.error, /head moved while its reviews were read/);
  // Retargeted to another branch, or opened from a fork.
  serve([approval('bob-gl')], { pr: mr(head, { target_branch: 'agent-branch' }) });
  assert.match(check().forge.error, /base is acme\/platform\/demo:agent-branch, not acme\/platform\/demo:main/);
  serve([approval('bob-gl')], { pr: mr(head, { source_project_id: 9999 }) });
  assert.match(check().forge.error, /head is project 9999:unknot\//);
  // Forged payloads are malformed and ignored.
  serve([approval('bob-gl', undefined, { user: { id: '6022', username: 'bob-gl' } }), approval('bob-gl', undefined, { user: { id: ID['bob-gl'], username: ['bob-gl'] } }), { approved_at: '2026-11-27T10:00:00.000Z' }]);
  st = check();
  assert.equal(st.forge.reviews.filter((r) => r.reasons.includes('malformed review')).length, 3);
  assert.deepEqual(st.forge.valid, []);
  // An agent account's approval needs that person's local signature.
  serve([approval('alice-gl')], { pr: mr(head, { author: user('dave-gl') }) });
  assert.match(why(check(), 'alice-gl'), /an agent account/);
  // FR-002 on reads: an api_host elsewhere refuses every check.
  serve([approval('bob-gl')], { extra: { [`CONFIG api_host ${HOST}`]: 'gitlab-api.evil.example' } });
  assert.match(check().forge.error, /glab sends gitlab.example.com API calls to api_host/);

  // Scenario 1: a code owner with Developer access and a member of the reviewers group, after the head was recorded.
  const good = [approval('bob-gl', '2026-11-27T10:00:00.000Z'), approval('erin-gl', '2026-11-27T10:05:00.000Z')];
  serve(good);
  st = check();
  assert.equal(st.forge.error, null);
  assert.deepEqual(st.forge.reviews.map((r) => [r.login, r.counted]), [['bob-gl', true], ['erin-gl', true]]);
  assert.ok(st.forge.reviews[0].roles.includes('code-owner'));
  assert.ok(st.forge.reviews[1].roles.includes('affected-owner'));
  assert.ok(st.forge.valid.every((x) => x.approver.startsWith('gitlab:')));
  assert.equal(st.satisfied, true, JSON.stringify(st));
  assert.deepEqual(forgeEvents(), [], 'a status read records nothing');
  // Confirmed by typing the slice id: accepted, and recorded with the same binding fields as GitHub.
  out = await cli(approvalsCmd, dir, [sliceId], { ask: () => sliceId });
  assert.match(out, /ACCEPTED/);
  const recorded = forgeEvents();
  assert.equal(recorded.length, 2);
  const bob = recorded.find((p) => p.reviewer === 'bob-gl');
  assert.deepEqual(Object.keys(bob).filter((k) => k !== 'actor').sort(), ['approval_id', 'binding', 'binding_hash', 'head', 'pull_request', 'review_id', 'reviewer', 'reviewer_id', 'roles', 'stage', 'via']);
  assert.equal(bob.actor, 'human:gitlab:bob-gl');
  assert.equal(bob.reviewer_id, ID['bob-gl']);
  assert.equal(bob.head, head);
  assert.equal(bob.pull_request, MR_URL);
  assert.equal(bob.binding.diff_hash, slice.diff_hash);
  assert.equal(bob.review_id, Date.parse('2026-11-27T10:00:00.000Z'));

  // CI evidence stays GitHub only.
  assert.match(ciEvidence(ctx, { config: { ...config, approvals: { ...config.approvals, forge: { ...config.approvals.forge, ci_workflow: `acme/demo/.github/workflows/v.yml@${'a'.repeat(40)}` } } }, slice, current: {} }).error, /GitHub only/);

  // Every glab API call named the pinned host, and the only writes were the merge request and the binding note.
  const api = glab.calls().filter((c) => c[0] === 'api');
  for (const c of api) assert.equal(c[c.indexOf('--hostname') + 1], HOST, c.join(' '));
  const writes = new Set(api.filter((c) => c[c.indexOf('--method') + 1] !== 'GET').map((c) => c[c.indexOf('--method') + 2]));
  assert.deepEqual([...writes].sort(), [`${P}/merge_requests`, `${MR}/notes`]);
});

test('glab merge request approvals are a person\'s decision (control 1)', () => {
  const refused = (command) => Boolean(alwaysOn({ root: process.cwd() }, { ...toOperation('Bash', { command }, process.cwd()), cwd: process.cwd() }, {})?.policy_ids?.includes('approval.human_only'));
  for (const c of ['glab mr approve 7', 'gl""ab mr "approve" 7', 'glab api -X POST projects/1/merge_requests/7/approve', 'glab api graphql -f query=@q.graphql', 'glab api graphql --input q.json',
    'glab alias set lgtm "mr approve"', 'glab mr $VERB 7', 'sh -c "glab mr approve 7"']) assert.equal(refused(c), true, c);
  for (const c of ['glab mr view 7', 'glab api projects/1/merge_requests/7/approvals', 'glab mr list', 'echo glab mr approve']) assert.equal(refused(c), false, c);
});

test('doctor: GitLab remote, protected branch, code owner approval and the agent accounts\' push', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-doc-'));
  g(dir, ['init', '-q']);
  const config = { approvals: { via: 'forge', forge: { gitlab_host: HOST, glab: glab.bin, repository: 'acme/platform/demo', agent_accounts: [AGENT] } } };
  const level = (checks) => Object.fromEntries(checks.map((c) => [c.name, c.level]));
  assert.deepEqual(level(forgeChecks(dir, config)), { 'forge remote': 'fail' });
  for (const url of ['https://github.com/acme/demo.git', 'https://gitlab.com/acme/platform/demo.git']) {
    g(dir, ['remote', 'add', 'origin', url]);
    assert.deepEqual(level(forgeChecks(dir, config)), { 'forge remote': 'fail' }, url);
    g(dir, ['remote', 'remove', 'origin']);
  }
  g(dir, ['remote', 'add', 'origin', `https://${HOST}/acme/platform/demo.git`]);
  const routes = (over = {}) => glab.routes({
    [`GET ${P}`]: glFixture('project'),
    [`GET ${P}/protected_branches/main`]: glFixture('protected_branch'),
    [`GET ${P}/members/all/${AGENT}`]: glFixture('member', { id: AGENT, access_level: 40 }),
    ...over,
  });
  routes();
  assert.deepEqual(level(forgeChecks(dir, config)), { 'forge repository': 'ok', 'forge glab': 'warn', 'forge reviews': 'ok', 'forge code owners': 'ok', 'forge agent push': 'ok' });
  routes({ [`GET ${P}/protected_branches/main`]: undefined });
  assert.deepEqual(level(forgeChecks(dir, config)), { 'forge repository': 'ok', 'forge glab': 'warn', 'forge reviews': 'fail', 'forge code owners': 'fail', 'forge agent push': 'fail' });
  // Maintainers may push, and the agent account is a Maintainer.
  const prot = glFixture('protected_branch');
  routes({ [`GET ${P}/protected_branches/main`]: { ...prot, push_access_levels: [{ access_level: 40, user_id: null, group_id: null }], code_owner_approval_required: false } });
  const checks = forgeChecks(dir, config);
  assert.deepEqual(level(checks), { 'forge repository': 'ok', 'forge glab': 'warn', 'forge reviews': 'fail', 'forge code owners': 'fail', 'forge agent push': 'fail' });
  assert.match(checks.find((c) => c.name === 'forge agent push').detail, /can push to main without a merge request/);
  routes({ [`CONFIG api_host ${HOST}`]: 'elsewhere.example' });
  assert.equal(level(forgeChecks(dir, config)).forge, 'fail');
  assert.equal(level(forgeChecks(dir, { approvals: { via: 'forge', forge: { ...config.approvals.forge, repository: 'other/repo' } } }))['forge repository'], 'fail');
});
