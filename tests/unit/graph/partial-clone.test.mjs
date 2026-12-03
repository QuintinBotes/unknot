import '../../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { partialClone } from '../../../runtime/graph/builder.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
// What git itself answers, which partialClone must agree with.
const byGit = (cwd) => {
  try {
    git(cwd, 'config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$');
    return true;
  } catch (err) {
    return err.status !== 1;
  }
};

test('partialClone reads the config files git would, and agrees with git (#483)', () => {
  const repo = mkTmp(join(tmpdir(), 'uk-partial-'));
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'a');
  const check = (dir, expected, label) => {
    assert.equal(byGit(dir), expected, `git: ${label}`);
    assert.equal(partialClone(dir), expected, label);
  };
  check(repo, false, 'a plain clone');

  const wt = join(mkTmp(join(tmpdir(), 'uk-partial-wt-')), 'wt');
  git(repo, 'worktree', 'add', '-q', wt);
  check(wt, false, 'a worktree of a plain clone');

  git(repo, 'config', 'remote.origin.promisor', 'true');
  check(repo, true, 'a promisor remote');
  check(wt, true, 'a worktree reads the common config');
  git(repo, 'config', '--unset', 'remote.origin.promisor');
  git(repo, 'config', 'extensions.partialclone', 'origin');
  check(repo, true, 'extensions.partialclone');
  git(repo, 'config', '--unset', 'extensions.partialclone');
  check(repo, false, 'unset again');

  // An include is read by git, so partialClone asks git.
  const extra = join(repo, 'extra.gitconfig');
  writeFileSync(extra, '[remote "origin"]\n\tpromisor = true\n');
  git(repo, 'config', 'include.path', extra);
  check(repo, true, 'a promisor remote set through an include');

  const plain = mkTmp(join(tmpdir(), 'uk-partial-none-'));
  mkdirSync(join(plain, 'sub'));
  assert.equal(partialClone(join(plain, 'sub')), byGit(join(plain, 'sub')), 'outside a repository');
});
