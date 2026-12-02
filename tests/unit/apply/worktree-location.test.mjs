import '../../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { createWorktree, removeWorktree, worktreePath } from '../../../runtime/apply/worktree.mjs';
import { findProjectRoot, projectRel, worktreeIdFor, worktreesDir } from '../../../runtime/core/project.mjs';

after(() => K.cleanup());

test('a slice worktree sits beside the checkout, so nothing above it is the checkout (#486)', () => {
  const p = K.makeProject({ files: { 'Directory.Build.props': '<Project />\n', 'src/a.js': 'export const a = 1;\n' } });
  const root = realpathSync(p.dir);
  const wt = createWorktree(p.ctx, 'UK-0001', p.commit);
  const real = realpathSync(wt.path);
  assert.equal(real, join(dirname(root), `.${basename(root)}.unknot-worktrees`, 'UK-0001'));
  assert.equal(worktreesDir(root), dirname(real));
  // A build looking upward for Directory.Build.props from inside the worktree never reaches the checkout.
  for (let d = dirname(real); d !== dirname(d); d = dirname(d)) assert.notEqual(d, root, 'the checkout is an ancestor of the worktree');

  // It still belongs to its project.
  mkdirSync(join(real, 'src', 'deep'), { recursive: true });
  assert.equal(findProjectRoot(join(real, 'src', 'deep')), root);
  assert.equal(worktreeIdFor(join(real, 'src', 'a.js')), 'UK-0001');
  assert.equal(projectRel(root, join(real, 'src', 'a.js')), '.unknot/worktrees/UK-0001/src/a.js');
  assert.equal(projectRel(root, join(root, 'src', 'a.js')), 'src/a.js');
  assert.equal(projectRel(root, dirname(real)), null, 'the folder itself is not a path in the project');
  assert.equal(projectRel(root, dirname(root)), null);
  removeWorktree(p.ctx, 'UK-0001', { deleteBranch: true });
});

test('a folder that only looks like a worktree folder, or another project\'s, is not this project (#486)', () => {
  const p = K.makeProject({ files: { 'a.js': 'export const a = 1;\n' } });
  const root = realpathSync(p.dir);
  const other = K.makeProject({ files: { 'b.js': 'export const b = 1;\n' } });
  const otherWt = createWorktree(other.ctx, 'UK-0009', other.commit);
  assert.equal(projectRel(root, join(realpathSync(otherWt.path), 'b.js')), null);
  const fake = join(dirname(root), '.not-a-project.unknot-worktrees', 'UK-1');
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, 'x.js'), '1\n');
  assert.equal(worktreeIdFor(join(fake, 'x.js')), null);
  assert.notEqual(findProjectRoot(fake), join(dirname(root), 'not-a-project'));
  removeWorktree(other.ctx, 'UK-0009', { deleteBranch: true });
});

test('a slice opened before #486 keeps its worktree inside the checkout', () => {
  const p = K.makeProject({ files: { 'a.js': 'export const a = 1;\n' } });
  const legacy = join(p.ctx.paths.legacyWorktrees, 'UK-0002');
  K.git(p.dir, 'worktree', 'add', '-q', '-b', 'unknot/UK-0002', legacy, p.commit);
  assert.equal(worktreePath(p.ctx, 'UK-0002'), legacy);
  const again = createWorktree(p.ctx, 'UK-0002', p.commit);
  assert.equal(again.path, legacy);
  assert.equal(again.reused, true);
  assert.equal(findProjectRoot(join(legacy, 'a.js')), realpathSync(p.dir));
  removeWorktree(p.ctx, 'UK-0002', { deleteBranch: true });
  assert.equal(worktreePath(p.ctx, 'UK-0003'), join(p.ctx.paths.worktrees, 'UK-0003'));
});
