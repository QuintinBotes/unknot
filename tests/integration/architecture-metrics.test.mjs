// `architecture --metrics [--history N]` (#520): metrics of the stored graph, and of N commits
// sampled from first-parent history, each read from the stored graph or mapped in a scratch worktree.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../helpers/tmp.mjs';

const BIN = fileURLToPath(new URL('../../bin/unknot', import.meta.url));
const home = mkTmp(join(tmpdir(), 'uk-archmetrics-home-'));
process.env.UNKNOT_HOME = home;
const { openProject } = await import('../../runtime/context.mjs');
const { recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { closeAllStores } = await import('../../runtime/state/store.mjs');
const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
const unknot = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args, '--cwd', dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: home } });

test('--metrics --history 2 --json: the head and two dated samples from history', () => {
  const dir = realpathSync(mkTmp(join(tmpdir(), 'uk-archmetrics-proj-')));
  gitIn(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, '.unknot'));
  const text = 'version: 1\nmode: observe\n';
  writeFileSync(join(dir, '.unknot/config.yaml'), text);
  writeFileSync(join(dir, '.gitignore'), '.unknot/\n');
  recordAcceptedConfig(openProject(dir), text, 'human:test');
  closeAllStores();
  // Commit 1: a; 2: a -> b; 3: a -> b -> c; 4 (HEAD): b -> a closes a cycle.
  writeFileSync(join(dir, 'src/a.js'), 'export const a = 1;\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'one');
  writeFileSync(join(dir, 'src/a.js'), "import { b } from './b.js';\nexport const a = () => b();\n");
  writeFileSync(join(dir, 'src/b.js'), 'export const b = () => 1;\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'two');
  writeFileSync(join(dir, 'src/b.js'), "import { c } from './c.js';\nexport const b = () => c();\n");
  writeFileSync(join(dir, 'src/c.js'), 'export const c = () => 1;\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'three');
  writeFileSync(join(dir, 'src/b.js'), "import { c } from './c.js';\nimport { a } from './a.js';\nexport const b = () => c() + a;\n");
  gitIn(dir, 'commit', '-qam', 'four');
  assert.equal(unknot(dir, 'map').status, 0);

  const r = unknot(dir, 'architecture', '--metrics', '--history', '2', '--json');
  assert.equal(r.status, 0, r.stderr);
  const { head, history } = JSON.parse(r.stdout).metrics;
  assert.equal(head.commit, gitIn(dir, 'rev-parse', 'HEAD'));
  // a <-> b reach {a,b,c}, c reaches itself: 7 / 9.
  assert.equal(head.propagation_cost, 0.7778);
  assert.deepEqual([head.cycles.groups, head.cycles.modules, head.cycles.module_share], [1, 2, 0.6667]);
  // Three earlier commits, two samples: indices 1 and 2 after HEAD, i.e. "two" and "one".
  assert.deepEqual(history.map((h) => [h.commit, h.graph]), [[gitIn(dir, 'rev-parse', 'HEAD~2'), 'mapped'], [gitIn(dir, 'rev-parse', 'HEAD~3'), 'mapped']]);
  assert.ok(history.every((h) => /^\d{4}-\d\d-\d\dT/.test(h.date)));
  // "two": a -> b, 3 / 4; "one": a alone, 1 / 1.
  assert.deepEqual(history.map((h) => [h.modules, h.propagation_cost, h.core.size]), [[2, 0.75, 0], [1, 1, 0]]);
  assert.equal(gitIn(dir, 'worktree', 'list').split('\n').length, 1);

  const table = unknot(dir, 'architecture', '--metrics');
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /prop\. cost/);
  assert.match(table.stdout, new RegExp(`${gitIn(dir, 'rev-parse', 'HEAD').slice(0, 12)}\\s+\\d{4}-\\d\\d-\\d\\d\\s+3\\s+77\\.8%`));
  assert.match(unknot(dir, 'architecture', '--history', '2').stderr, /--history needs --metrics/);
  assert.match(unknot(dir, 'architecture', 'src', '--metrics').stderr, /drop the scope/);
});
