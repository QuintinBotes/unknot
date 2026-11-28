// A transform is approved as an argument vector and content pins. Rebuild the pins in
// the checkout that will execute it, including configured script and recipe files.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { brokerExec, transformExecutable } from '../broker/broker.mjs';
import { digest } from '../core/canonical.mjs';
import { UnknotError } from '../core/errors.mjs';
import { globToRegExp, matchAny } from '../core/glob.mjs';
import { isInside, isSecretPath, resolveInside } from '../core/paths.mjs';
import { checkDiffBudget, sliceDiffLimits } from '../policy/budget.mjs';
import { git } from './git.mjs';
import { hasUnstagedChanges, linkDependencies, stagedPatch, stagedStat, stagePatch } from './worktree.mjs';

function capture(root, config, { command, args = [], scope }) {
  if (typeof command !== 'string' || !/^[a-z][a-z0-9_]*$/.test(command)) throw new UnknotError('UK_SCHEMA_INVALID', 'invalid transform command name');
  const configured = Object.hasOwn(config.commands ?? {}, command) && config.commands[command];
  if (!Array.isArray(configured) || !configured.length) throw new UnknotError('UK_CONFIG_INVALID', 'transform requires a named configured command');
  if (typeof scope !== 'string' || !scope || !Array.isArray(args) || !args.every((a) => typeof a === 'string' && !a.includes('\0'))) {
    throw new UnknotError('UK_SCHEMA_INVALID', 'transform requires a scope glob and string arguments');
  }
  globToRegExp(scope);
  const argv = [...configured, ...args];
  const file = transformExecutable(root, argv[0]);
  if (!file || !statSync(file).isFile()) throw new UnknotError('UK_TOOL_FAILED', 'cannot pin transform executable ' + argv[0]);
  const real = realpathSync(file);
  const executable = { path: isInside(root, file) ? './' + relative(root, file) : real, digest: digest(readFileSync(real)) };
  const inputs = [];
  for (const [i, value] of argv.entries()) {
    if (!i || !value || value.startsWith('-')) continue;
    // Extra arguments can name repository inputs. Only accepted configuration may name an external file.
    if (i >= configured.length && (isAbsolute(value) || value.split('/').includes('..'))) {
      throw new UnknotError('UK_SCOPE_VIOLATION', 'transform file arguments must be repository-relative');
    }
    const path = resolve(root, value);
    try {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    } catch (err) {
      if (err.code === 'ENAMETOOLONG') continue; // A literal argument rather than a filename.
      throw err;
    }
    if (i >= configured.length) resolveInside(root, value);
    if (isSecretPath(value) || isSecretPath(realpathSync(path))) throw new UnknotError('UK_POLICY_DENIED', 'transform cannot pin a credential file');
    inputs.push({ index: i, digest: digest(readFileSync(path)) });
  }
  return { command, args, scope, argv, executable, inputs };
}

export function planTransform(root, config, draft) {
  if (!draft || typeof draft !== 'object' || Object.keys(draft).some((key) => !['command', 'args', 'scope'].includes(key))) {
    throw new UnknotError('UK_SCHEMA_INVALID', 'transform accepts command, args and scope');
  }
  return capture(root, config, draft);
}

/** Generate the patch on an isolated copy of the approved base. A failed or interrupted
 * command cannot leave half of a rewrite in the slice worktree. */
export async function transformPatch(ctx, { config, slice, base, run, verify = false }) {
  const planned = slice.body.transform;
  mkdirSync(ctx.paths.worktrees, { recursive: true });
  const tree = mkdtempSync(join(ctx.paths.worktrees, 'transform-'));
  try {
    git(ctx.root, ['worktree', 'add', '--quiet', '--detach', tree, base]);
    linkDependencies(ctx.root, tree);
    const pins = capture(tree, config, planned);
    if (digest(pins) !== digest(planned)) throw new UnknotError('UK_APPROVAL_REQUIRED', 'transform command or pinned contents changed since planning');
    const gitfile = join(tree, '.git');
    const pointer = readFileSync(gitfile, 'utf8');
    const result = await brokerExec(ctx, { argv: pins.argv, transform: pins, origin: 'transform',
      cwd: tree, config, run, sliceId: slice.id, timeoutMs: (config.limits.max_runtime_minutes ?? 30) * 60000 });
    if (result.record.verdict !== 'pass') throw new UnknotError('UK_TOOL_FAILED', 'transform failed: ' + result.stderrTail.slice(-1200), { details: { evidence: result.record.id } });
    if (!lstatSync(gitfile).isFile() || readFileSync(gitfile, 'utf8') !== pointer) throw new UnknotError('UK_INTEGRITY', 'transform changed its Git worktree metadata');
    let staged = stagePatch(tree, base);
    const paths = git(tree, ['diff', '--cached', '--name-only', '--no-renames', '-z', base]).stdout.split('\0').filter(Boolean);
    const outside = paths.filter((p) => !matchAny(p, [planned.scope]) || !matchAny(p, slice.body.scope.include) || matchAny(p, slice.body.scope.exclude));
    if (outside.length) throw new UnknotError('UK_SCOPE_VIOLATION', 'transform changed paths outside its approved scope: ' + outside.join(', '));
    const budget = checkDiffBudget(sliceDiffLimits(config.limits, slice.body), stagedStat(tree, base));
    if (!budget.ok) throw new UnknotError('UK_BUDGET_EXCEEDED', budget.problems.join('; '));
    const rawHash = staged.diff_hash;
    const rawTree = git(tree, ['write-tree']).stdout.trim();
    // Finish may also remove resolved architecture exceptions. Replay that same
    // deterministic step before comparing the complete patch that was staged.
    if (verify && Object.keys(config.architecture?.rules ?? {}).length) {
      const { pruneArchitectureBaseline } = await import('../verify/architecture-rules.mjs');
      if (await pruneArchitectureBaseline(ctx, config, { ...slice, worktree: tree, baseline_commit: base }, staged)) staged = stagePatch(tree, base);
    }
    const treeId = staged.diff_hash === rawHash ? rawTree : git(tree, ['write-tree']).stdout.trim();
    return { ...staged, rawHash, rawTree, treeId, record: result.record };
  } finally {
    git(ctx.root, ['worktree', 'remove', '--force', tree], { check: false });
    rmSync(tree, { recursive: true, force: true });
  }
}

/** Install the generated patch. Retrying after an interrupted git apply accepts only
 * the identical staged patch and never stages or overwrites a user's pending edits. */
export async function applyTransform(ctx, { config, slice, base, run, worktree }) {
  if (hasUnstagedChanges(worktree)) throw new UnknotError('UK_STATE_CONFLICT', 'slice worktree has pending edits before the transform');
  const generated = await transformPatch(ctx, { config, slice, base, run });
  if (!generated.patch) throw new UnknotError('UK_STATE_CONFLICT', 'transform produced no changes at the approved base');
  const existing = stagedPatch(worktree, base);
  if (hasUnstagedChanges(worktree) || (existing.patch && existing.diff_hash !== generated.diff_hash)) {
    throw new UnknotError('UK_STATE_CONFLICT', 'existing worktree changes differ from the approved transform');
  }
  if (!existing.patch) git(worktree, ['apply', '--index', '--binary', '--whitespace=nowarn', '-'], { input: generated.patch });
  return { ...generated.record, kind: 'transform', baseline: base, transform_digest: digest(slice.body.transform),
    transform: slice.body.transform, diff_hash: generated.diff_hash, result_tree: generated.rawTree };
}
