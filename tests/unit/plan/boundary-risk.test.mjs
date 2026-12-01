// A slice that moves a module boundary is at least medium risk, whatever its paths (#453), and plan
// lists the selected option apart from its alternatives (#454).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { movesBoundary } from '../../../runtime/policy/risk.mjs';

after(() => K.cleanup());

test('findings about module structure move a boundary; others do not', () => {
  for (const kind of ['module.hub-module', 'module.dependency-cycle', 'architecture.rule-violation', 'decomposition.misplaced-module']) assert.equal(movesBoundary(kind), true, kind);
  for (const kind of ['module.knowledge-concentration', 'code.long-function', 'code.unused-injected-member', 'decomposition.shared-table-writers']) assert.equal(movesBoundary(kind), false, kind);
});

test('a slice from a cycle finding is medium and not lane eligible; a long function stays low', () => {
  const body = Array.from({ length: 120 }, (_, i) => `  total += ${i};`).join('\n');
  const p = K.makeProject({ files: {
    'src/a/a.js': "import { b } from '../b/b.js';\nexport function a() { return b(); }\n",
    'src/b/b.js': "import { a } from '../a/a.js';\nexport function b() { return a; }\n",
    'src/c.js': `export function long() {\n  let total = 0;\n${body}\n  return total;\n}\n`,
  } });
  const run = (...args) => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
  assert.equal(run('map').status, 0);
  const { findings } = JSON.parse(run('diagnose', '--json', '--limit', '100').stdout);
  const plan = (kind) => {
    const f = findings.find((x) => x.kind === kind);
    assert.ok(f, `${kind} in ${findings.map((x) => x.kind)}`);
    return [f, run('plan', `e2e ${kind}`, '--findings', f.id)];
  };
  const [cycle, text] = plan('module.dependency-cycle');
  assert.equal(cycle.risk, 'low', 'a finding is classed by the paths it touches; the slice by what it does');
  assert.match(text.stdout, /medium: module boundary or internal contract changes; lane: not eligible/);
  assert.match(text.stdout, /Selected: address_findings; alternatives considered: retain_and_document$/m);
  const [long, low] = plan('code.long-function');
  assert.equal(long.risk, 'low');
  assert.doesNotMatch(low.stdout, /module boundary/);
});
