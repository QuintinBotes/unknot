import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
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
