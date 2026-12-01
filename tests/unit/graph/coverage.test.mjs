import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { analysisGapLines } from '../../../runtime/diagnose/analysis-coverage.mjs';
import { diagnose } from '../../../runtime/diagnose/engine.mjs';
import quality from '../../../adapters/quality/index.mjs';
import { nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => K.cleanup());

const cs = (n) => `namespace Shop.Billing.N${n}\n{\n    public class C${n} { }\n}\n`;
const map = (p, scope = []) => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', scope, history: false });

test('a repository read only lexically is complete, with coverage per language', async () => {
  const files = { 'README.md': '# x\n' };
  for (let i = 0; i < 4; i++) files[`src/Shop.Billing/C${i}.cs`] = cs(i);
  files['web/app.js'] = 'export const a = 1;\n';
  const p = K.makeProject({ files });
  const r = await map(p);
  assert.equal(r.status, 'complete');
  const u = r.unavailable.find((x) => x.adapter === 'language:csharp');
  const total = r.coverage.reduce((n, x) => n + x.files, 0);
  assert.ok(u && u.reason.includes(`(4 of ${total} source files)`), JSON.stringify(r.unavailable));
  const c = Object.fromEntries(r.coverage.map((x) => [x.language, x]));
  assert.deepEqual(c.csharp, { language: 'csharp', files: 4, adapter: 'generic', quality: 'lexical' });
  assert.equal(c.javascript.quality, 'syntax_tree');
});

test('languages no adapter reads are a notice, not partial', async () => {
  const p = K.makeProject({ files: { 'src/a.js': 'export const a = 1;\n', 'scripts/t.sh': '#!/bin/sh\necho ok\n', 'run.ps1': 'echo 1\n', 'v.cshtml': '<p>x</p>\n' } });
  const r = await map(p);
  assert.equal(r.status, 'complete');
  assert.equal(r.failure_count, 0);
  assert.ok(r.notices.some((n) => /not analysed, no adapter: .*powershell 1, shell 1, razor 1/.test(n)), JSON.stringify(r.notices));
});

test('an extraction failure is still partial', async () => {
  const p = K.makeProject({ files: { 'src/a.js': 'export const a = 1;\n' } });
  const r = await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', scope: [], history: false, adapters: [{ ...quality, link() { throw new Error('boom'); } }] });
  assert.equal(r.failure_count, 1);
  assert.equal(r.status, 'partial');
});

test('a minority lexical language is a notice, not partial', async () => {
  const files = { 'src/Shop.Billing/C0.cs': cs(0) };
  for (let i = 0; i < 3; i++) files[`web/a${i}.js`] = `export const a${i} = 1;\n`;
  const p = K.makeProject({ files });
  const r = await map(p);
  assert.ok(!r.unavailable.some((x) => x.adapter?.startsWith('language:')));
  assert.ok(r.notices.some((n) => /csharp/.test(n)));
});

test('diagnose reports every local analysis that did not run for an unhandled language', async () => {
  const p = K.makeProject({ files: {
    'src/a.js': 'export const a = 1;\n',
    'scripts/tool.sh': '#!/bin/sh\necho ok\n',
  } });
  await map(p);
  const res = await diagnose(p.ctx, { config: K.cfg({ mode: 'plan' }), only: ['local'] });
  const shell = res.analysis.unavailable.find((entry) => entry.language === 'shell');
  assert.deepEqual(shell?.missing, ['size', 'complexity', 'nesting', 'member_count']);
  assert.match(shell?.reason ?? '', /no module fact from an adapter/);
  assert.deepEqual(analysisGapLines(res.analysis.unavailable).filter((line) => line.includes('shell')), [
    '  shell: size, complexity, nesting, and member-count analyses did not run (1 of 1 source file had no module fact from an adapter).',
  ]);
});

test('ownership files outside a narrow scope are still read and link owners to scoped files', async () => {
  const p = K.makeProject({ files: {
    '.github/CODEOWNERS': 'src/Shop.Billing/ @example/billing\n',
    'src/Shop.Billing/C0.cs': cs(0),
    'src/Other/C1.cs': cs(1),
  } });
  const r = await map(p, ['src/**/*Billing*/**']);
  assert.equal(r.adapters.ownership.files, 1);
  assert.equal(r.files, 1, 'the context file is not counted as an in-scope file');
  const rows = p.ctx.store.db.prepare("SELECT * FROM edges WHERE type = 'OWNED_BY'").all();
  assert.ok(rows.length >= 1, JSON.stringify(rows));
  assert.ok(!JSON.stringify(rows).includes('Other'));
});

test('ns: and seed: scope entries get a notice that map only narrows by path', async () => {
  const p = K.makeProject({ files: { 'src/a.js': 'export const a = 1;\n' } });
  const r = await map(p, ['src', 'ns:Shop.Billing']);
  assert.ok(r.notices.some((n) => /ns: and seed:/.test(n)));
});

test('a file that becomes test code under a new classification is extracted again, not served from cache', async () => {
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const p = K.makeProject({ files: { 'src/Shop.Checks/Helper.cs': cs(1), 'src/Shop.Checks/Shop.Checks.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n' } });
  const isTest = () => JSON.parse(p.ctx.store.get("SELECT attrs FROM nodes WHERE id = 'module:src/Shop.Checks/Helper.cs'").attrs).is_test;
  await map(p);
  assert.equal(isTest(), false);
  // Only the project file changes; the helper's bytes (and so its blob) stay the same.
  writeFileSync(join(p.dir, 'src/Shop.Checks/Shop.Checks.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>\n');
  K.git(p.dir, 'commit', '-qam', 'make it a test project');
  await map(p);
  assert.equal(isTest(), true);
});

test('a project named like a test project, or declaring IsTestProject, is test code even without a test package', async () => {
  const p = K.makeProject({ files: {
    'src/Shop/Checks/Helper.cs': cs(1),
    'src/Shop/Checks/Shop.Orders.UnitTests.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
    'src/Shop/Probe/Helper2.cs': cs(2),
    'src/Shop/Probe/Shop.Probe.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup></Project>\n',
    'src/Shop/Core/Order.cs': cs(3),
    'src/Shop/Core/Shop.Core.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
  } });
  await map(p);
  const isTest = (f) => JSON.parse(p.ctx.store.get('SELECT attrs FROM nodes WHERE id = ?', `module:${f}`).attrs).is_test;
  assert.equal(isTest('src/Shop/Checks/Helper.cs'), true);
  assert.equal(isTest('src/Shop/Probe/Helper2.cs'), true);
  assert.equal(isTest('src/Shop/Core/Order.cs'), false);
});

test('a repository above the read budget stops before reading, and a file read by several adapters counts once', async () => {
  const files = { 'web/a.js': 'export const a = 1;\n', 'web/b.js': 'import { a } from "./a.js";\nexport const b = a;\n', 'config/app.json': '{"orders.retry": 3}\n' };
  const small = K.makeProject({ files });
  const { run, config } = K.startTestRun(small, { command: 'map', over: { limits: { max_files_read: 1 } } });
  await assert.rejects(mapRepository(small.ctx, { config, configDigest: 'd', run, history: false }), (e) => e.code === 'UK_BUDGET_EXCEEDED' && /files to analyse is above limits\.max_files_read \(1\)/.test(e.message));
  const p = K.makeProject({ files });
  const t = K.startTestRun(p, { command: 'map' });
  await mapRepository(p.ctx, { config: t.config, configDigest: 'd', run: t.run, history: false });
  const read = p.ctx.store.bump(t.run.id, 'files_read', 0);
  const { census, analysable } = await import('../../../runtime/graph/census.mjs');
  const files_ = census(p.dir, { config: t.config }).files.filter((f) => analysable(f) && !f.context).length;
  assert.ok(read > 0 && read <= files_, `each file charged once (got ${read} for ${files_} files)`);
});

const MIXED = {
  'src/Shop/Order.cs': cs(1),
  'src/Shop/Pricing.fs': 'module Pricing\nlet price x = x * 2\n',
  'src/Shop/Views/Index.cshtml': '@model Shop.Order\n<p>@Model.Id</p>\n',
  'scripts/build.ps1': 'Write-Host "build"\n',
  'scripts/deploy.sh': '#!/bin/sh\necho ok\n',
  'data/export.xyz': 'rows\n',
  'src/Shop/Order.g.cs': cs(2),
};

test('the coverage lists every language present, with its file count (#92)', async () => {
  const p = K.makeProject({ files: MIXED });
  const r = await map(p);
  const c = Object.fromEntries(r.coverage.map((x) => [x.language, x]));
  for (const language of ['fsharp', 'powershell', 'shell', 'razor']) assert.equal(c[language]?.files, 1, language);
  assert.equal(c.csharp.files, 1, 'a generated file is not counted');
});

test('a language no adapter reads is `not analysed`, not `none` (#92)', async () => {
  const p = K.makeProject({ files: MIXED });
  const r = await map(p);
  for (const entry of r.coverage.filter((x) => ['fsharp', 'powershell', 'shell', 'razor', 'other'].includes(x.language))) {
    assert.equal(entry.quality, 'not analysed', entry.language);
    assert.notEqual(entry.quality, 'none');
  }
});

test('files with an unknown extension are counted under `other` (#92)', async () => {
  const p = K.makeProject({ files: MIXED });
  const r = await map(p);
  assert.equal(r.coverage.find((x) => x.language === 'other')?.files, 1);
  const none = await map(K.makeProject({ files: { 'src/a.js': 'export const a = 1;\n' } }));
  assert.ok(!none.coverage.some((x) => x.language === 'other'), 'no entry when nothing is unknown');
});

test('a language with an adapter keeps its entry (#92)', async () => {
  const p = K.makeProject({ files: { 'src/a.js': 'export const a = 1;\n' } });
  const r = await map(p);
  assert.deepEqual(r.coverage, [{ language: 'javascript', files: 2, adapter: 'javascript', quality: 'syntax_tree' }]);
});

test('diagnose names the languages that were not analysed (#92)', async () => {
  const p = K.makeProject({ files: MIXED });
  await map(p);
  const res = await diagnose(p.ctx, { config: K.cfg({ mode: 'plan' }), only: ['local'] });
  const lines = analysisGapLines(res.analysis.unavailable).join('\n');
  for (const language of ['fsharp', 'powershell', 'shell', 'razor']) assert.match(lines, new RegExp(`  ${language}: `), language);
});

test('diagnose identifies one unread C# source file while reporting analyses that ran', async () => {
  const graphAdapter = {
    id: 'coverage-fixture',
    version: '1',
    capabilities: { files: ['src/Read.cs'] },
    extract: (file) => [nodeFact('module', file.path, {
      path: file.path, attrs: { language: 'csharp', analyses: ['size', 'complexity', 'nesting', 'member_count'] },
    }, prov({ source_type: 'ast', source_ref: `${file.path}:1`, extractor: 'coverage-fixture' }))],
  };
  const p = K.makeProject({ files: { 'src/Read.cs': cs(1), 'src/Unread.cs': cs(2) } });
  const config = K.cfg({ mode: 'plan' });
  await mapRepository(p.ctx, { config, configDigest: 'd', history: false, adapters: [graphAdapter] });
  const res = await diagnose(p.ctx, { config, only: ['local'] });
  const csharp = res.analysis.unavailable.find((entry) => entry.language === 'csharp');
  const metrics = ['size', 'complexity', 'nesting', 'member_count'];
  assert.deepEqual(csharp.ran, metrics);
  assert.deepEqual(csharp.missing, []);
  assert.deepEqual(csharp.file_gaps, [{ path: 'src/Unread.cs', missing: metrics, no_module_fact: true }]);
  assert.deepEqual(analysisGapLines([csharp]), [
    '  csharp: 1 of 2 source file(s) have analysis gaps.',
    '    src/Unread.cs: no module fact from an adapter',
  ]);
});

test('an analysis that ran for no file is still named, and a long gap list is capped (#398)', () => {
  const file_gaps = Array.from({ length: 250 }, (_, i) => ({ path: `src/F${i}.cs`, missing: ['nesting'] }));
  const entry = { language: 'csharp', files: 300, ran: ['size'], missing: ['nesting'], file_gaps: file_gaps.slice(0, 200), file_gaps_total: 250 };
  const lines = analysisGapLines([entry]);
  assert.equal(lines[0], '  csharp: nesting analysis ran for no file.');
  assert.equal(lines[1], '  csharp: 250 of 300 source file(s) have analysis gaps.');
  assert.equal(lines.at(-1), '    245 more file(s). Use --json to list the first 200.');
});
