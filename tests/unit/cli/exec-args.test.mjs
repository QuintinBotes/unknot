import '../../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';

after(() => K.cleanup());

test("exec: a command's own --flags go after --, and the error says so (#489)", () => {
  const p = K.makeProject({
    files: { 'args.mjs': "console.log('ARGS ' + JSON.stringify(process.argv.slice(2)));\n" },
    config: `version: 1\nmode: plan\ncommands:\n  echo:\n    - node\n    - args.mjs\n`,
  });
  const unknot = (...args) => spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
  const refused = unknot('exec', 'echo', '--no-restore');
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /unknown flag --no-restore: to pass it to the configured command, put the command's own arguments after --: unknot exec <name> -- --no-restore/);
  assert.doesNotMatch(refused.stderr, /Did you mean/);
  // Elsewhere the suggestion stays.
  assert.match(unknot('status', '--jsn').stderr, /Did you mean --json\?/);
  const passed = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), 'exec', 'echo', '--cwd', p.dir, '--', '--no-restore', '-p:Skip=true'], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
  assert.match(passed.stdout, /ARGS \["--no-restore","-p:Skip=true"\]/, passed.stdout + passed.stderr);
});
