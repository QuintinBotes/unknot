import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { DOTNET_RULES } from '../../../runtime/graph/dotnet-upgrade-rules.mjs';

after(K.cleanup);
const root = join(K.REPO_ROOT, 'tests/fixtures/dotnet-upgrade');
const files = Object.fromEntries(readdirSync(root, { recursive: true }).filter((p) => /\.(cs|csproj)$/.test(p))
  .map((p) => [p, readFileSync(join(root, p), 'utf8')]));
function cli(p, ...args) {
  return spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8' });
}
function json(p, ...args) {
  const res = cli(p, ...args, '--json');
  assert.equal(res.status, 0, res.stderr + res.stdout);
  return JSON.parse(res.stdout);
}

test('assess reports all mapped projects, precise declaration and API lines, and unknown package compatibility', () => {
  const p = K.makeProject({ files });
  const missing = cli(p, 'upgrade', 'assess', '--target', 'net8.0', '--json');
  assert.notEqual(missing.status, 0);
  assert.match(JSON.parse(missing.stdout).error.message, /unknot map/);
  json(p, 'map');
  const args = ['upgrade', 'assess', '--target', 'net8.0'];
  const report = json(p, ...args);
  assert.deepEqual(json(p, ...args), report);
  assert.equal(report.schema_version, 1);
  assert.equal(report.ruleset_version, 1);
  assert.equal(report.target, 'net8.0');
  assert.deepEqual(report.projects.map((v) => [v.name, v.style]), [['Contracts', 'sdk'], ['Core', 'sdk'], ['Web', 'legacy'], ['Worker', 'sdk']]);
  assert.deepEqual(report.projects[0].frameworks.map((f) => f.value), ['netstandard2.0', 'net48']);
  const web = report.projects[2];
  assert.deepEqual(web.frameworks, [{ value: 'net48', line: 4 }]);
  assert.deepEqual(web.packages, [{ name: 'Legacy.Widget', version: '1.2.3', line: 6, compatibility: 'unknown' }]);
  assert.equal(web.blocker_counts['project-format'], 1);
  const bySymbol = new Map(web.blockers.filter((b) => b.kind === 'api').map((b) => [b.symbol, b]));
  assert.deepEqual([...bySymbol.keys()].sort(), DOTNET_RULES.map((r) => r.symbol).sort());
  assert.equal(bySymbol.get('System.Web').tier, 'lexical');
  assert.match(bySymbol.get('System.Web').hint, /ASP.NET Core/);
  assert.deepEqual(bySymbol.get('System.Web').evidence, [
    { path: 'Common/Linked.cs', line: 1, kind: 'import' }, { path: 'Common/Linked.cs', line: 3, kind: 'use' },
    { path: 'Web/Legacy.cs', line: 1, kind: 'import' }, { path: 'Web/Legacy.cs', line: 19, kind: 'use' },
    { path: 'Web/Web.csproj', line: 9, kind: 'assembly' },
  ]);
  assert.deepEqual(report.projects[1].blockers, []);
  assert.deepEqual(report.projects[1].review[0].evidence, [
    { path: 'Core/Portable.cs', line: 1, kind: 'import' }, { path: 'Core/Portable.cs', line: 3, kind: 'reference' },
  ]);
  assert.ok(report.projects.every((v) => v.compatibility === 'unknown'));
  const text = cli(p, ...args);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Web\/Legacy.cs:19/);
  assert.match(text.stdout, /Legacy.Widget 1.2.3/);
  assert.match(text.stdout, /Core\/Core.csproj/);
  assert.ok(json(p, 'upgrade', 'assess', '--target', 'net10.0-windows').projects.length);
});

test('an unsupported target or subcommand gets an actionable usage error', () => {
  const p = K.makeProject();
  for (const args of [['assess'], ['assess', '--target', 'net48'], ['plan', '--target', 'net8.0']]) {
    const res = cli(p, 'upgrade', ...args, '--json');
    assert.notEqual(res.status, 0);
    assert.match(JSON.parse(res.stdout).error.message, /target/);
  }
});

test('an offline versioned package inventory distinguishes supported assets, blockers and missing evidence', () => {
  const deps = [
    ['Old.Widget', '1.0.0', ['net48']], ['Portable.Widget', '2.0', ['netstandard2.0']],
    ['Modern.Widget', '3.0.1', ['net6.0', 'net9.0']], ['Windows.Widget', '1.0', ['net8.0-windows']],
    ['Unrecognized.Widget', '1.0', ['custom', 'net48']], ['Absent.Widget', '1.0', null],
    ['Wrong.Version', '1.0.1', ['net8.0']], ['Floating.Version', '1.*', null],
    ['Platform.Version', '1.0', ['net8.0-windows10.0.19041.0']], ['No.Managed.Assets', '1.0', []],
  ];
  const manifest = '<Project Sdk="Microsoft.NET.Sdk">\n' + deps.map(([name, version]) => '  <PackageReference Include="' + name + '" Version="' + version + '" />').join('\n') + '\n</Project>';
  const packages = deps.filter((row) => row[2]).map(([id, version, asset_frameworks]) => ({
    id: id.toLowerCase(), version: id === 'Wrong.Version' ? '1.0' : version, asset_frameworks,
  }));
  const document = { schema_version: 1, packages };
  const p = K.makeProject({ files: { 'App.csproj': manifest, 'metadata.json': JSON.stringify(document),
    'invalid.json': JSON.stringify({ ...document, packages: [packages[0], packages[0]] }) } });
  json(p, 'map');
  const assess = (target) => json(p, 'upgrade', 'assess', '--target', target, '--package-metadata', 'metadata.json');
  const report = assess('net8.0');
  assert.equal(report.package_metadata.path, 'metadata.json');
  assert.match(report.package_metadata.sha256, /^[a-f0-9]{64}$/);
  const project = report.projects[0];
  assert.deepEqual(project.packages.map((r) => r.compatibility),
    ['no-compatible-asset', 'compatible', 'compatible', 'no-compatible-asset', 'unknown', 'unknown', 'unknown', 'unknown', 'no-compatible-asset', 'unknown']);
  assert.equal(project.compatibility, 'unknown');
  assert.equal(project.blocker_counts.package, 3);
  assert.deepEqual(project.blockers[0].evidence, [
    { path: 'App.csproj', line: 2, kind: 'declaration' }, { path: 'metadata.json', pointer: '/packages/0', kind: 'metadata' },
  ]);
  assert.equal(assess('net8.0-windows').projects[0].packages[3].compatibility, 'compatible');
  assert.equal(assess('net8.0-windows').projects[0].packages[8].compatibility, 'unknown');
  assert.equal(assess('net8.0-windows10.0.22000.0').projects[0].packages[8].compatibility, 'compatible');
  assert.equal(assess('net8.0-windows10.0.17763.0').projects[0].packages[8].compatibility, 'no-compatible-asset');
  const text = cli(p, 'upgrade', 'assess', '--target', 'net8.0', '--package-metadata', 'metadata.json');
  assert.equal(text.status, 0);
  assert.match(text.stdout, /metadata.json#\/packages\/0/);
  assert.match(text.stdout, /Portable.Widget 2.0 — compatible \(netstandard2.0\)/);
  const invalid = cli(p, 'upgrade', 'assess', '--target', 'net8.0', '--package-metadata', 'invalid.json', '--json');
  assert.notEqual(invalid.status, 0);
  assert.match(JSON.parse(invalid.stdout).error.message, /Duplicate package version/);
});

test('nearest directory build files retain provenance and only unambiguous central versions select package evidence', () => {
  const p = K.makeProject({ files: {
    'Directory.Build.props': '<Project><TargetFramework>net48</TargetFramework></Project>',
    'Directory.Build.targets': '<Project>\n<ItemGroup><PackageReference Include="Shared" Version="1.0"/></ItemGroup>\n</Project>',
    'Directory.Packages.props': '<Project><PackageVersion Include="Portable" Version="9.0"/></Project>',
    'src/Directory.Build.props': '<Project>\n<PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup>\n</Project>',
    'src/Directory.Packages.props': [
      '<Project>', '<PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>',
      '<ItemGroup><PackageVersion Include="PORTABLE" Version="2.0" /></ItemGroup>',
      '<ItemGroup Condition="X"><PackageVersion Include="Conditional" Version="2.0" /></ItemGroup>', '</Project>',
    ].join('\n'),
    'src/App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n<PackageReference Include="Portable" />\n<PackageReference Include="Conditional" />\n</Project>',
    'src/Off/Off.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally><PackageReference Include="Portable"/></Project>',
    'meta.json': JSON.stringify({ schema_version: 1, packages: [
      { id: 'Portable', version: '2.0', asset_frameworks: ['net48'] },
      { id: 'Shared', version: '1.0', asset_frameworks: ['netstandard2.0'] },
      { id: 'Conditional', version: '2.0', asset_frameworks: ['netstandard2.0'] },
    ] }),
  } });
  json(p, 'map');
  const report = json(p, 'upgrade', 'assess', '--target', 'net8.0', '--package-metadata', 'meta.json');
  const [app, off] = report.projects;
  assert.deepEqual(app.frameworks, [{ value: 'netstandard2.0', line: 2, path: 'src/Directory.Build.props' }]);
  assert.deepEqual(app.settings_files, ['src/Directory.Build.props', 'src/Directory.Packages.props', 'Directory.Build.targets']);
  assert.deepEqual(app.packages.map((v) => [v.name, v.version, v.compatibility]), [
    ['Portable', '2.0', 'no-compatible-asset'], ['Conditional', null, 'unknown'], ['Shared', '1.0', 'compatible'],
  ]);
  assert.deepEqual(app.blockers[0].evidence, [
    { path: app.manifest, line: 2, kind: 'declaration' }, { path: 'src/Directory.Packages.props', line: 3, kind: 'version' },
    { path: 'meta.json', pointer: '/packages/0', kind: 'metadata' },
  ]);
  assert.equal(app.packages[2].path, 'Directory.Build.targets');
  assert.equal(off.packages[0].compatibility, 'unknown');
});

test('declared generated files provide lexical evidence without becoming source modules and a remap refreshes it', () => {
  const generated = '// <auto-generated>\nclass Screen { object Site => System.Web.HttpContext.Current; }\n';
  const p = K.makeProject({ files: {
    'UI/App.csproj': '<Project ToolsVersion="15.0"><ItemGroup><Compile Include="Screen.Designer.cs"/><Compile Include="../Shared/Linked.cs"/></ItemGroup></Project>',
    'UI/Screen.Designer.cs': generated, 'Shared/Linked.cs': generated, 'UI/Unused.cs': generated,
  } });
  const assess = () => json(p, 'upgrade', 'assess', '--target', 'net8.0').projects[0];
  json(p, 'map');
  const uses = assess().blockers.find((b) => b.symbol === 'System.Web').evidence;
  assert.deepEqual(uses, ['Shared/Linked.cs', 'UI/Screen.Designer.cs'].map((path) => ({ path, kind: 'use', line: 2, generated: true })));
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM nodes WHERE type='module' AND path IN ('UI/Screen.Designer.cs','Shared/Linked.cs','UI/Unused.cs')").n, 0);
  const updated = generated.replace('System.Web.HttpContext', 'ExampleApp.HttpContext');
  assert.equal(generated.length, updated.length);
  writeFileSync(join(p.dir, 'Shared/Linked.cs'), updated);
  json(p, 'map');
  assert.deepEqual(assess().blockers.find((b) => b.symbol === 'System.Web').evidence.map((e) => e.path), ['UI/Screen.Designer.cs']);
});

test('plan --from-upgrade orders the project DAG, reuses gates, and holds a retarget until blockers are removed', () => {
  const config = { version: 1, mode: 'assist', commands: { build: ['dotnet', 'build'], test_unit: ['dotnet', 'test'] },
    security: { dependency_changes: 'approval_required' } };
  const p = K.makeProject({ files, config: JSON.stringify(config) });
  json(p, 'map');
  json(p, 'upgrade', 'assess', '--target', 'net10.0');
  const { slices, campaign } = json(p, 'plan', '--from-upgrade');
  assert.equal(campaign.selected, 'retarget_projects');
  assert.equal(slices.length, 4);
  const [contracts, core, web, worker] = slices;
  assert.deepEqual(slices.map((s) => s.upgrade.manifest), ['Contracts/Contracts.csproj', 'Core/Core.csproj', 'Web/Web.csproj', 'Worker/Worker.csproj']);
  assert.deepEqual(slices.map((s) => s.preconditions), [[], [contracts.id], [core.id], [core.id]]);
  for (const s of slices) {
    assert.equal(s.upgrade.target, 'net10.0');
    assert.deepEqual(s.scope.include, [s.upgrade.manifest]);
    const obs = p.ctx.store.all('SELECT body FROM proof_obligations WHERE slice_id=?', s.id).map((r) => JSON.parse(r.body));
    assert.ok(obs.some((o) => o.builtin === 'api'));
    assert.ok(obs.some((o) => o.builtin === 'upgrade-target'));
    assert.ok(obs.some((o) => o.command?.join(' ') === 'dotnet build'));
    assert.ok(obs.some((o) => o.command?.join(' ') === 'dotnet test'));
    assert.ok(obs.some((o) => o.requires_human && o.description.includes('security.dependency_changes')));
  }
  const next = () => json(p, 'next', campaign.id);
  assert.equal(next().next.id, contracts.id);
  assert.match(next().plan_only.find((hold) => hold.id === web.id).reason, /System.Web/);
  const apply = cli(p, 'apply', web.id, 'start', '--json');
  assert.notEqual(apply.status, 0);
  assert.match(JSON.parse(apply.stdout).error.message, /System.Web/);
  assert.equal(p.ctx.store.get('SELECT worktree FROM slices WHERE id=?', web.id).worktree, null);
  writeFileSync(join(p.dir, 'Web/Legacy.cs'), 'class Converted {}');
  writeFileSync(join(p.dir, 'Common/Linked.cs'), 'class Linked {}');
  writeFileSync(join(p.dir, web.upgrade.manifest), files[web.upgrade.manifest].replace(/<Reference Include="System.Web[^"]*"\s*\/>/, ''));
  K.git(p.dir, 'add', 'Web', 'Common');
  K.git(p.dir, 'commit', '-qm', 'Remove classic web references');
  assert.match(next().plan_only.find((hold) => hold.id === contracts.id).reason, /committed checkout/);
  json(p, 'map');
  assert.match(next().plan_only.find((hold) => hold.id === web.id).reason, /assess again/);
  json(p, 'upgrade', 'assess', '--target', 'net10.0');
  assert.ok(!next().plan_only.some((hold) => hold.id === web.id));
  assert.deepEqual(next().blocked.find((s) => s.id === worker.id).waiting_for, [core.id]);
});

test('cycles, missing references and forbidden dependency changes refuse the campaign atomically', () => {
  for (const [ref, back, forbidden, reason] of [
    ['../B/B.csproj', '../A/A.csproj', false, /cycle/],
    ['../Missing.csproj', null, false, /unresolved/i],
    ['../B/B.csproj', null, true, /security.dependency_changes/],
  ]) {
    const proj = (r) => '<Project Sdk="Microsoft.NET.Sdk">' + (r ? '<ItemGroup><ProjectReference Condition="true" Include="' + r + '"/></ItemGroup>' : '') + '</Project>';
    const p = K.makeProject({ files: { 'A/A.csproj': proj(ref), 'B/B.csproj': proj(back) },
      config: JSON.stringify({ version: 1, mode: 'plan', ...(forbidden && { security: { dependency_changes: 'forbidden' } }) }) });
    json(p, 'map');
    json(p, 'upgrade', 'assess', '--target', 'net8.0');
    const failed = cli(p, 'plan', '--from-upgrade', '--json');
    assert.notEqual(failed.status, 0);
    assert.match(JSON.parse(failed.stdout).error.message, reason);
    assert.equal(p.ctx.store.get('SELECT count(*) AS n FROM slices').n, 0);
  }
});

test('verification checks the edited project declares the planned target', async () => {
  const { CHECKS, graphPair } = await import('../../../runtime/verify/checks.mjs');
  const manifest = 'App/App.csproj';
  const text = '<Project Sdk="Microsoft.NET.Sdk"><TargetFramework>net6.0</TargetFramework></Project>';
  const p = K.makeProject({ files: { [manifest]: text } });
  json(p, 'map');
  const config = K.configMod.loadConfig(p.ctx).config;
  const changes = [{ path: manifest, status: 'M' }];
  const slice = { body: { upgrade: { manifest, target: 'net8.0' } } };
  for (const [tfm, expected] of [['net7.0', 'fail'], ['net8.0', 'pass']]) {
    writeFileSync(join(p.dir, manifest), text.replace('net6.0', tfm));
    const pair = await graphPair(p.ctx, { config, worktree: p.dir, base: p.commit, changes });
    assert.equal(CHECKS['upgrade-target']({ slice, pair, changes }).verdict, expected);
    assert.equal(CHECKS['upgrade-target']({ slice, pair, changes: [] }).verdict, 'fail');
  }
});

test('a framework declared by a project and its Directory.Build.props is listed once (#446)', () => {
  const project = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n';
  const p = K.makeProject({ files: { 'Directory.Build.props': project.replace(' Sdk="Microsoft.NET.Sdk"', ''), 'App/App.csproj': project, 'App/A.cs': 'class A {}\n' } });
  json(p, 'map');
  const text = cli(p, 'upgrade', 'assess', '--target', 'net10.0').stdout;
  assert.match(text, /App\/App\.csproj — sdk, net10\.0\n/);
});

test('plan --from-upgrade leaves out projects already on the target (#455)', () => {
  const project = (tfm, ref = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>${tfm}</PropertyGroup><ItemGroup>${ref}</ItemGroup></Project>\n`;
  const p = K.makeProject({ files: {
    'Core/Core.csproj': project('<TargetFrameworks>net10.0-android;net10.0</TargetFrameworks><TargetFrameworks>$(TargetFrameworks);net10.0-windows</TargetFrameworks>'), 'Core/A.cs': 'class A {}\n',
    'App/App.csproj': project('<TargetFramework>net8.0</TargetFramework>', '<ProjectReference Include="../Core/Core.csproj" />'), 'App/B.cs': 'class B {}\n',
  } });
  const plan = (target) => { json(p, 'map'); json(p, 'upgrade', 'assess', '--target', target); return cli(p, 'plan', '--from-upgrade', '--json'); };
  const { slices } = JSON.parse(plan('net10.0').stdout);
  assert.deepEqual(slices.map((s) => [s.upgrade.manifest, s.preconditions]), [['App/App.csproj', []]]);
  writeFileSync(join(p.dir, 'App/App.csproj'), project('<TargetFramework>net10.0</TargetFramework>'));
  const none = plan('net10.0');
  assert.notEqual(none.status, 0);
  assert.match(JSON.parse(none.stdout).error.message, /Every assessed project already targets net10\.0/);
});
