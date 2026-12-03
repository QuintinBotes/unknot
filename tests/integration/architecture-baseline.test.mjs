// `architecture --baseline <ref>` (#518): the delta between the graph at <ref> and the tree, read
// from the stored graph when it was mapped at <ref>, else mapped in a scratch worktree.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../helpers/tmp.mjs';

const BIN = fileURLToPath(new URL('../../bin/unknot', import.meta.url));
const home = mkTmp(join(tmpdir(), 'uk-archbase-home-'));
process.env.UNKNOT_HOME = home;
const { openProject } = await import('../../runtime/context.mjs');
const { recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { closeAllStores } = await import('../../runtime/state/store.mjs');
const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
const unknot = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args, '--cwd', dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: home } });

test('--baseline HEAD~1 --json reports exactly the import cycle the last commit added', () => {
  const dir = realpathSync(mkTmp(join(tmpdir(), 'uk-archbase-proj-')));
  gitIn(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/a.js'), "import { b } from './b.js';\nexport const a = () => b();\n");
  writeFileSync(join(dir, 'src/b.js'), 'export const b = () => 1;\n');
  writeFileSync(join(dir, 'src/c.js'), "import { a } from './a.js';\nexport const c = () => a();\n");
  mkdirSync(join(dir, '.unknot'));
  const text = 'version: 1\nmode: plan\n';
  writeFileSync(join(dir, '.unknot/config.yaml'), text);
  writeFileSync(join(dir, '.gitignore'), '.unknot/\n');
  recordAcceptedConfig(openProject(dir), text, 'human:test');
  closeAllStores();
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'base');
  assert.equal(unknot(dir, 'map').status, 0);
  // The commit: b now imports a, closing a <-> b.
  writeFileSync(join(dir, 'src/b.js'), "import { a } from './a.js';\nexport const b = () => a;\n");
  gitIn(dir, 'commit', '-qam', 'cycle');

  const check = (r, graph) => {
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.baseline, { ref: 'HEAD~1', commit: gitIn(dir, 'rev-parse', 'HEAD~1'), graph });
    assert.deepEqual(out.cycles, { introduced: [['module:src/a.js', 'module:src/b.js']], removed: [] });
    assert.deepEqual(out.modules, { added: [], removed: [] });
    // The import, and the reference to `a` it brings.
    assert.deepEqual(out.dependencies, ['IMPORTS', 'REFERENCES'].map((type) => ({ change: 'added', type, from: 'module:src/b.js', to: 'module:src/a.js' })));
    assert.deepEqual(out.written, ['.unknot/docs/architecture/unknot-delta.md']);
    const page = readFileSync(join(dir, out.written[0]), 'utf8');
    assert.match(page, /Compared with `HEAD~1` \([0-9a-f]{12}\)/);
    assert.match(page, /1 cycle\(s\) introduced, 0 removed/);
  };
  // The store was mapped at HEAD~1 with nothing uncommitted: that graph is the base.
  check(unknot(dir, 'architecture', '--baseline', 'HEAD~1', '--json'), 'stored');
  // Now the store holds HEAD: the base is mapped in a scratch worktree, which is removed again.
  check(unknot(dir, 'architecture', '--baseline', 'HEAD~1', '--json'), 'mapped');
  assert.equal(gitIn(dir, 'worktree', 'list').split('\n').length, 1);
});

test('--baseline refuses a missing ref and a scope', () => {
  const dir = realpathSync(mkTmp(join(tmpdir(), 'uk-archbase-proj-')));
  gitIn(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'base');
  mkdirSync(join(dir, '.unknot'));
  assert.match(unknot(dir, 'architecture', '--baseline', 'no-such-ref').stderr, /UK_BASELINE_INVALID/);
  assert.match(unknot(dir, 'architecture', 'src', '--baseline', 'HEAD').stderr, /drop the scope/);
});
