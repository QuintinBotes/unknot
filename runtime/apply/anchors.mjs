// A slice row's `worktree`, `branch` and `baseline_commit` are claims; git decides (#505, #496).
// Before Unknot stages, runs commands in, measures or accepts a slice's worktree, it confirms from
// git that the worktree is the linked worktree it derives for the slice, on `unknot/<id>`, with no
// commit of its own above the baseline (one, Unknot's acceptance commit, once ACCEPTED), and that
// the baseline is the commit the (verified) ledger recorded when the slice started and sits in the
// history of a local base branch: the one a delegation signed, else the branch the main checkout was
// on at apply start.

import { realpathSync } from 'node:fs';
import { UnknotError } from '../core/errors.mjs';
import { ledgerProblems } from '../state/ledger.mjs';
import { git } from './git.mjs';
import { branchName, worktreePath } from './worktree.mjs';

/** Why `name` cannot be a base branch: a local branch that exists and is not an unknot/* slice branch (null when it can). */
export function baseBranchProblem(root, name) {
  if (!name) return 'no base branch';
  if (/^unknot\//.test(name)) return `${name} is a slice branch, not a base branch`;
  if (git(root, ['check-ref-format', '--branch', name], { check: false }).status !== 0) return `${name} is not a branch name`;
  if (git(root, ['rev-parse', '-q', '--verify', `refs/heads/${name}^{commit}`], { check: false }).status !== 0) return `refs/heads/${name} does not exist`;
  return null;
}

const contains = (root, base, branch) => git(root, ['merge-base', '--is-ancestor', base, `refs/heads/${branch}`], { check: false }).status === 0;

/**
 * Why the baseline is not one Unknot recorded and a base branch contains (empty when it is). The
 * ledger is verified first, since the recorded baseline and start branch come from it. Notes say
 * when a weaker rule applied (a slice started before the start branch was recorded, or detached).
 */
function baselineProblems(ctx, slice, { baseBranch, config }, notes) {
  const ledger = ledgerProblems(ctx);
  if (ledger.length) return ledger;
  const problems = [];
  const base = git(ctx.root, ['rev-parse', '--verify', '-q', `${slice.baseline_commit}^{commit}`], { check: false }).stdout.trim();
  if (!base) return ['the baseline is not a commit'];
  const row = ctx.store.get("SELECT payload FROM events WHERE type = 'apply.started' AND slice_id = ? ORDER BY seq DESC LIMIT 1", slice.id);
  const started = row ? JSON.parse(row.payload) : null;
  const recorded = started?.baseline ?? null;
  if (recorded !== base) problems.push(`the baseline ${base.slice(0, 12)} is not the commit the slice started from (${recorded ? recorded.slice(0, 12) : 'no apply.started event'})`);
  if (baseBranch !== undefined) {
    // A delegation's signed base branch, as a local branch: no remote-tracking ref or checkout state.
    const bad = baseBranchProblem(ctx.root, baseBranch);
    if (bad) problems.push(`the base branch cannot anchor the baseline: ${bad}`);
    else if (!contains(ctx.root, base, baseBranch)) problems.push(`the baseline is not in the history of ${baseBranch}`);
    return problems;
  }
  // The branch the main checkout was on at apply start, or the configured pull request base.
  const anchors = [started?.base_branch, config?.approvals?.forge?.base].filter((b) => b && !baseBranchProblem(ctx.root, b));
  if (anchors.length) {
    if (!anchors.some((b) => contains(ctx.root, base, b))) problems.push(`the baseline is not in the history of ${[...new Set(anchors)].join(' or ')}`);
    return problems;
  }
  if (started && started.base_branch !== undefined && started.base_branch !== null) problems.push(`the branch the slice started from cannot anchor the baseline: ${baseBranchProblem(ctx.root, started.base_branch)}`);
  else {
    // Started before the start branch was recorded, or from a detached checkout: any local non-slice branch.
    notes.push(`${slice.id}: no start branch recorded${started?.base_branch === null ? ' (the checkout was detached at apply start)' : ' (started before it was recorded)'}; the baseline was checked against every local branch`);
    const holders = git(ctx.root, ['for-each-ref', '--contains', base, '--format=%(refname)', 'refs/heads']).stdout.split('\n').filter((r) => r && !r.startsWith('refs/heads/unknot/'));
    if (!holders.length) problems.push(`the baseline ${base.slice(0, 12)} is in the history of no local branch other than slice branches`);
  }
  return problems;
}

/**
 * Why the slice's worktree, branch and baseline, as git shows them, are not the ones Unknot made
 * (empty when they are). `baseBranch` is a delegation's signed base branch; without it the baseline
 * must be in the branch the main checkout was on at apply start (or `approvals.forge.base` from
 * `config`). Weaker fallbacks are added to `notes`. `worktree: 'skip'` checks only the baseline, for a step
 * that never reads the slice worktree (rollback of an accepted slice reverts its commits from the
 * main checkout's history; a person may have committed in, or removed, the worktree by then).
 * Anything that cannot be checked is a problem.
 */
export function anchorProblems(ctx, slice, { baseBranch, config, worktree = 'required', notes = [] } = {}) {
  const problems = [];
  try {
    if (worktree === 'skip') return baselineProblems(ctx, slice, { baseBranch, config }, notes);
    const derived = worktreePath(ctx, slice.id);
    const real = (p) => realpathSync(p);
    const wt = real(slice.worktree);
    if (wt !== real(derived)) problems.push(`the slice worktree ${slice.worktree} is not ${derived}`);
    if (wt === real(ctx.root)) problems.push('the slice worktree is the main checkout');
    const gitDir = real(git(wt, ['rev-parse', '--absolute-git-dir']).stdout.trim());
    const common = real(git(ctx.root, ['rev-parse', '--absolute-git-dir']).stdout.trim());
    if (gitDir === common || real(git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim()) !== common) problems.push('the slice worktree is not a linked worktree of this repository');
    const branch = git(wt, ['symbolic-ref', '-q', '--short', 'HEAD'], { check: false }).stdout.trim();
    if (branch !== branchName(slice.id)) problems.push(`the slice worktree is on ${branch || 'a detached HEAD'}, not ${branchName(slice.id)}`);
    else if (slice.branch !== branch) problems.push(`the slice row names branch ${slice.branch ?? '(none)'}, not ${branch}`);
    const base = git(ctx.root, ['rev-parse', '--verify', '-q', `${slice.baseline_commit}^{commit}`], { check: false }).stdout.trim();
    if (base) {
      const head = git(wt, ['rev-parse', 'HEAD']).stdout.trim();
      const parent = git(wt, ['rev-parse', '-q', '--verify', 'HEAD^1'], { check: false }).stdout.trim();
      const accepted = slice.state === 'ACCEPTED' && parent === base && git(wt, ['rev-list', '--count', `${base}..HEAD`]).stdout.trim() === '1';
      if (head !== base && !accepted) problems.push('the slice worktree has commits on top of its baseline');
    }
    problems.push(...baselineProblems(ctx, slice, { baseBranch, config }, notes));
  } catch (e) {
    problems.push(`the slice worktree cannot be checked (${e.message})`);
  }
  return problems;
}

/** Refuse, naming every mismatch, unless git confirms the slice's anchors. Returns the notes. */
export function assertAnchors(ctx, slice, what, opts = {}) {
  const notes = [];
  const problems = anchorProblems(ctx, slice, { ...opts, notes });
  if (problems.length) throw new UnknotError('UK_STATE_CONFLICT', `${slice.id}: ${what} refused: the slice row does not match git: ${problems.join('; ')}`, { slice_id: slice.id, details: { policy: 'slice.anchors', problems } });
  return notes;
}
