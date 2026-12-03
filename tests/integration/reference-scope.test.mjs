// A slice planned from a finding whose remedy edits the code that names its subject (#526): the
// plan's scope holds the referencing files from the graph, so the patch the advice describes passes
// apply finish and the scope check without a replan. Over max_changed_files the plan is ordered
// parts whose union covers the references, and next offers them in order.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
delete process.env.CLAUDECODE;
delete process.env.CLAUDE_CODE_ENTRYPOINT;

const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { mapRepository } = await import('../../runtime/graph/builder.mjs');
const { diagnose } = await import('../../runtime/diagnose/engine.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { selectNext } = await import('../../runtime/plan/next.mjs');
const { generateApproverKey, loadApproverKey } = await import('../../runtime/core/keys.mjs');
const { recordApproval } = await import('../../runtime/policy/approvals.mjs');
const { currentBinding, finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { CHECKS } = await import('../../runtime/verify/checks.mjs');
const { startRun, endRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');

const pub = generateApproverKey('alice', 'correct horse battery');
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
const USERS = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
const FILES = {
  'src/store.ts': 'export interface Store {\n  get(key: string): string;\n}\n',
  'src/mem-store.ts': "import { Store } from './store';\n\nexport class MemStore implements Store {\n  get(key: string): string {\n    return key;\n  }\n}\n",
  ...Object.fromEntries(USERS.map((p, i) => [p, `import { Store } from './store';\n\nexport function use${i}(s: Store): string {\n  return s.get('${p}');\n}\n`])),
  'src/other.ts': 'export const other = 1;\n',
};

const STORE = (f) => f.kind === 'code.one-implementation-interface' && /^Store /.test(f.title);
async function project(limits = {}, files = { ...FILES, 'package.json': JSON.stringify({ name: 'demo', type: 'module' }) }, pick = STORE, scope = ['src/store.ts']) {
  const dir = mkTmp(join(tmpdir(), 'uk-refs-'));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({
    version: 1, mode: 'assist', protected_paths: [], limits,
    approvers: { alice: { roles: ['code-owner', 'tech-lead', 'architect', 'security', 'sre', 'dba'], public_key: pub } },
  }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'unknot config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  const cfg = loadConfig(ctx);
  await mapRepository(ctx, { config: cfg.config, configDigest: cfg.digest, history: false });
  const diag = await diagnose(ctx, { config: cfg.config, only: ['local'] });
  const finding = diag.findings.find(pick);
  assert.ok(finding, `the finding under test: ${diag.findings.map((f) => f.title).join('; ')}`);
  assert.deepEqual(finding.scope, scope);
  return { dir, ctx, cfg, finding, key: loadApproverKey('alice', 'correct horse battery') };
}

test('a plan from a one-implementation interface named in three files has them in scope, and a patch editing them passes apply finish and the scope check', { timeout: 180_000 }, async () => {
  const { dir, ctx, cfg, finding, key } = await project();
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Collapse the Store interface', findings: [finding.id] });
  assert.equal(slices.length, 1);
  let slice = loadSlice(ctx, slices[0].id);
  assert.deepEqual([...slice.body.scope.include].sort(), ['src/mem-store.ts', 'src/store.ts', ...USERS].sort());
  assert.ok(!slice.body.scope.include.includes('src/other.ts'));
  assert.match(slice.body.rationale, /4 file\(s\) outside src\/store\.ts name the subject/);

  // A person signs the exact plan (the test holds alice's key); then the agent applies it.
  const commit = g(dir, 'rev-parse', 'HEAD').trim();
  for (const role of slice.body.approvals) recordApproval(ctx, { config: cfg.config, slice, binding: currentBinding(ctx, slice, 'plan', { cfg, commit }), role, approver: 'alice', privateKey: key });
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: slice.id, config: cfg.config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId: slice.id, actor: 'model:main' });
  slice = loadSlice(ctx, slice.id);
  assert.equal(slice.state, 'PATCHING');

  // The advice as written: merge the interface into its implementation and retarget the references.
  writeFileSync(join(slice.worktree, 'src/store.ts'), "export { MemStore as Store } from './mem-store';\n");
  writeFileSync(join(slice.worktree, 'src/mem-store.ts'), 'export class MemStore {\n  get(key: string): string {\n    return key;\n  }\n}\n');
  for (const p of USERS) writeFileSync(join(slice.worktree, p), FILES[p].replaceAll('Store', 'MemStore').replace("'./store'", "'./mem-store'"));
  const done = await finishApply(ctx, { cfg, run, sliceId: slice.id, actor: 'model:main' });
  assert.equal(done.files.length, 5);
  slice = loadSlice(ctx, slice.id);
  assert.equal(slice.state, 'VERIFYING', 'no replan');
  const changes = done.files.map((path) => ({ path, status: 'M' }));
  const scope = CHECKS.scope({ ctx, slice, config: cfg.config, changes });
  assert.equal(scope.verdict, 'pass', scope.detail);
  endRun(ctx, run.id);
});

test('references over max_changed_files become ordered parts whose union covers them, and next offers them in order', { timeout: 180_000 }, async () => {
  const { ctx, cfg, finding } = await project({ max_changed_files: 3 });
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Collapse the Store interface', findings: [finding.id] });
  assert.equal(slices.length, 2);
  const [first, second] = slices.map((s) => loadSlice(ctx, s.id));
  for (const s of [first, second]) {
    assert.equal(s.body.scope.include[0], 'src/store.ts');
    assert.ok(s.body.scope.include.length <= 3);
  }
  assert.deepEqual([...new Set([...first.body.scope.include, ...second.body.scope.include])].sort(), ['src/mem-store.ts', 'src/store.ts', ...USERS].sort());
  assert.match(first.body.objective, /\(part 1 of 2: 2 referencing file\(s\)\)$/);
  assert.match(second.body.objective, /\(part 2 of 2: 2 referencing file\(s\)\)$/);
  assert.match(first.body.invariants.at(-1), /keep the old form until the last part/);
  assert.deepEqual(second.body.preconditions, [first.id]);
  // A wider scope only raises risk: each part is at least as risky as the finding's own file alone.
  const own = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Only the interface file', proposal: { slices: [{ objective: 'x', kind: 'code', scope: { include: ['src/store.ts'] } }] } }).slices[0];
  const rank = ['low', 'medium', 'high', 'critical'];
  for (const s of [first, second]) assert.ok(rank.indexOf(s.risk) >= rank.indexOf(own.risk));

  const before = selectNext(ctx, { campaign: first.campaign_id, config: cfg.config });
  assert.equal(before.next?.id, first.id);
  assert.deepEqual(before.blocked, [{ id: second.id, waiting_for: [first.id] }]);
  ctx.store.run("UPDATE slices SET state = 'ACCEPTED' WHERE id = ?", first.id);
  const after = selectNext(ctx, { campaign: first.campaign_id, config: cfg.config });
  assert.equal(after.next?.id, second.id);
});

test("when the finding's own files already reach max_changed_files, the plan is one slice on its scope with a note, not parts that cannot pass", { timeout: 180_000 }, async () => {
  const { ctx, cfg, finding } = await project({ max_changed_files: 1 });
  const { campaign, slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Collapse the Store interface', findings: [finding.id] });
  assert.equal(slices.length, 1);
  const slice = loadSlice(ctx, slices[0].id);
  assert.deepEqual(slice.body.scope.include, ['src/store.ts']);
  assert.match(slice.body.rationale, /4 file\(s\) outside its scope name the subject, but its own 1 file\(s\) already reach max_changed_files 1/);
  assert.match(campaign.rationale, /already reach max_changed_files 1/);
});

// Java and C# record no INSTANTIATES edge and no imported names: a caller in the same package or
// namespace reaches the constructor's class only through a type dependency on its file.
const CTOR = {
  java: {
    files: {
      'src/main/java/app/Widget.java': 'package app;\n\npublic class Widget {\n  private int a;\n  public Widget(int a, int b, int c, int d, int e, int f, int g) {\n    this.a = a + b + c + d + e + f + g;\n  }\n  public int get() { return a; }\n}\n',
      'src/main/java/app/Maker.java': 'package app;\n\npublic class Maker {\n  public Widget make() {\n    return new Widget(1, 2, 3, 4, 5, 6, 7);\n  }\n}\n',
      'src/main/java/app/Other.java': 'package app;\n\npublic class Other {\n  public int x() { return 1; }\n}\n',
    },
    own: 'src/main/java/app/Widget.java', caller: 'src/main/java/app/Maker.java',
  },
  csharp: {
    files: {
      'App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
      'App/Widget.cs': 'namespace App;\n\npublic class Widget\n{\n    private int a;\n    public Widget(int a, int b, int c, int d, int e, int f, int g)\n    {\n        this.a = a + b + c + d + e + f + g;\n    }\n    public int Get() { return a; }\n}\n',
      'App/Maker.cs': 'namespace App;\n\npublic class Maker\n{\n    public Widget Make()\n    {\n        return new Widget(1, 2, 3, 4, 5, 6, 7);\n    }\n}\n',
      'App/Other.cs': 'namespace App;\n\npublic class Other\n{\n    public int X() { return 1; }\n}\n',
    },
    own: 'App/Widget.cs', caller: 'App/Maker.cs',
  },
};
for (const [lang, { files, own, caller }] of Object.entries(CTOR)) {
  test(`${lang}: a long constructor's plan has the file that instantiates its class in scope, with no import naming the class`, { timeout: 180_000 }, async () => {
    const { ctx, cfg, finding } = await project({}, files, (f) => f.kind === 'code.long-parameter-list' && /^Widget\.Widget /.test(f.title), [own]);
    const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Introduce a Widget parameter object', findings: [finding.id] });
    assert.equal(slices.length, 1);
    assert.deepEqual(loadSlice(ctx, slices[0].id).body.scope.include, [own, caller]);
  });
}

test('a JavaScript constructor reaches the file that instantiates its class without importing it by name', { timeout: 180_000 }, async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'demo', type: 'module' }),
    'src/widget.js': 'export class Widget {\n  constructor(a, b, c, d, e, f, g) {\n    this.a = a + b + c + d + e + f + g;\n  }\n}\n',
    'src/maker.js': "import * as w from './widget.js';\n\nexport function make() {\n  return new w.Widget(1, 2, 3, 4, 5, 6, 7);\n}\n",
    'src/other.js': 'export const other = 1;\n',
  };
  const { ctx, cfg, finding } = await project({}, files, (f) => f.kind === 'code.long-parameter-list' && /Widget/.test(f.title), ['src/widget.js']);
  const { slices } = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Introduce a Widget parameter object', findings: [finding.id] });
  assert.deepEqual(loadSlice(ctx, slices[0].id).body.scope.include, ['src/widget.js', 'src/maker.js']);
});
