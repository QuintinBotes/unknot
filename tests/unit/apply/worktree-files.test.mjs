import '../../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { createWorktree, diffStat, removeWorktree } from '../../../runtime/apply/worktree.mjs';
import { applyOrgPolicy } from '../../../runtime/policy/merge.mjs';

after(() => K.cleanup());

test('apply.worktree_files copies ignored build inputs into a new worktree, never into its diff (#488)', () => {
  const p = K.makeProject({ files: {
    '.gitignore': 'obj/\n*.gen.cs\n.env\nsecrets/\n',
    'src/App/App.csproj': '<Project />\n',
    'src/App/Program.cs': 'class P {}\n',
  } });
  const put = (rel, body) => {
    mkdirSync(join(p.dir, rel, '..'), { recursive: true });
    writeFileSync(join(p.dir, rel), body);
  };
  put('src/App/obj/project.assets.json', '{"version":3}\n');
  put('src/App/obj/App.csproj.nuget.g.props', '<Project />\n');
  put('src/App/Config.gen.cs', 'class Generated {}\n');
  put('src/App/notes.gen.txt', 'untracked, not ignored\n');
  put('src/App/obj/.env', 'TOKEN=x\n');
  put('src/App/obj/protected/deploy.json', '{}\n');
  symlinkSync(join(p.dir, 'src/App/obj/project.assets.json'), join(p.dir, 'src/App/obj/link.json'));
  const head = K.git(p.dir, 'rev-parse', 'HEAD').trim();

  const files = ['**/obj/**', '**/*.gen.cs', '**/*.gen.txt'];
  const wt = createWorktree(p.ctx, 'UK-0001', head, { files, protectedPaths: ['**/protected/**'] });
  const copied = [...wt.copied.copied].sort();
  assert.deepEqual(copied, ['src/App/Config.gen.cs', 'src/App/obj/App.csproj.nuget.g.props', 'src/App/obj/project.assets.json']);
  assert.equal(readFileSync(join(wt.path, 'src/App/obj/project.assets.json'), 'utf8'), '{"version":3}\n');
  const skipped = Object.fromEntries(wt.copied.skipped.map((s) => [s.path, s.reason]));
  assert.equal(skipped['src/App/obj/.env'], 'secret-shaped path');
  assert.equal(skipped['src/App/obj/protected/deploy.json'], 'protected path');
  assert.equal(skipped['src/App/obj/link.json'], 'symlink');
  assert.ok(!existsSync(join(wt.path, 'src/App/notes.gen.txt')), 'an untracked file git does not ignore is not copied');
  // Copies are ignored in the worktree too, so the diff stays empty.
  assert.deepEqual(diffStat(wt.path).paths, []);
  removeWorktree(p.ctx, 'UK-0001', { deleteBranch: true });

  // Without the key nothing is copied.
  const plain = createWorktree(p.ctx, 'UK-0002', head);
  assert.deepEqual(plain.copied.copied, []);
  assert.ok(!existsSync(join(plain.path, 'src/App/obj/project.assets.json')));
  removeWorktree(p.ctx, 'UK-0002', { deleteBranch: true });
});

test('apply.worktree_files is tighten-only under organization policy (#488)', () => {
  const config = K.cfg({ mode: 'assist' });
  config.apply = { worktree_files: ['**/obj/project.assets.json', '**/*.gen.cs'] };
  const merged = applyOrgPolicy(config, { apply: { worktree_files: ['**/obj/project.assets.json', 'extra/**'] } });
  const out = merged.config ?? merged;
  assert.deepEqual(out.apply.worktree_files, ['**/obj/project.assets.json']);
});
