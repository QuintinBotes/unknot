// Where a project's Unknot state lives, and where the per-user secrets live.
//
// Project state: <root>/.unknot/ (config and plans are committed; state/, cas/, runs/,
// worktrees/ and telemetry/ are not). User secrets: $UNKNOT_HOME, else
// $XDG_CONFIG_HOME/unknot, else ~/.config/unknot. Secrets never live in the repository.

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { sha256 } from './canonical.mjs';
import { isInside, realpathLenient, toPosix } from './paths.mjs';

export const UNKNOT_DIR = '.unknot';
// Where slice worktrees lived before #486: inside the checkout. Still recognised for slices opened then.
const WORKTREE_MARK = `${sep}${UNKNOT_DIR}${sep}worktrees${sep}`;
const WORKTREES_SUFFIX = '.unknot-worktrees';

/**
 * Where slice worktrees live: a hidden folder beside the checkout, not inside it (#486). A build
 * that looks above its repository root (MSBuild's Directory.Build.props chain, editorconfig,
 * tsconfig) then finds what it would in a fresh clone, not the main checkout's files.
 */
export function worktreesDir(root) {
  return join(dirname(root), `.${basename(root)}${WORKTREES_SUFFIX}`);
}

/** `{ root, id }` when `real` is inside a project's external worktree folder, else null. */
function externalWorktree(real) {
  const parts = toPosix(real).split('/');
  const i = parts.findIndex((seg) => seg.length > WORKTREES_SUFFIX.length + 1 && seg.startsWith('.') && seg.endsWith(WORKTREES_SUFFIX));
  if (i === -1 || !parts[i + 1]) return null;
  const name = parts[i].slice(1, -WORKTREES_SUFFIX.length);
  const root = join(parts.slice(0, i).join('/') || '/', name);
  // Only a folder some initialised project names: a directory that merely looks like one is not.
  return isDir(join(root, UNKNOT_DIR)) ? { root, id: parts[i + 1] } : null;
}

/**
 * A path's place in the project, as a POSIX path relative to the root; null outside it. A path in
 * the project's worktree folder maps to `.unknot/worktrees/<id>/…`, where worktrees lived before
 * #486, so every rule that names them applies unchanged.
 */
export function projectRel(root, abs) {
  const r = realpathLenient(root);
  const real = realpathLenient(abs);
  if (isInside(r, real)) return toPosix(relative(r, real));
  const wt = realpathLenient(worktreesDir(r));
  if (real !== wt && isInside(wt, real)) return toPosix(join(UNKNOT_DIR, 'worktrees', relative(wt, real)));
  return null;
}

/**
 * The project root for a working directory. A path inside one of Unknot's own worktrees
 * belongs to the project that created it, not to the checkout the worktree contains.
 */
export function findProjectRoot(cwd = process.cwd()) {
  const start = realpathLenient(resolve(cwd));
  const mark = start.indexOf(WORKTREE_MARK);
  if (mark !== -1) return start.slice(0, mark);
  const external = externalWorktree(start);
  if (external) return external.root;
  let gitRoot = null;
  for (let dir = start; ; dir = dirname(dir)) {
    if (isDir(join(dir, UNKNOT_DIR))) return dir;
    if (!gitRoot && existsSync(join(dir, '.git'))) gitRoot = dir;
    if (dirname(dir) === dir) break;
  }
  return gitRoot ?? start;
}

/** The worktree id when `cwd` is inside `<root>/.unknot/worktrees/<id>`, else null. */
export function worktreeIdFor(path) {
  const real = realpathLenient(resolve(path));
  const mark = real.indexOf(WORKTREE_MARK);
  if (mark === -1) return externalWorktree(real)?.id ?? null;
  return real.slice(mark + WORKTREE_MARK.length).split(sep)[0] || null;
}

export function projectPaths(root) {
  const base = join(root, UNKNOT_DIR);
  return {
    root,
    base,
    config: join(base, 'config.yaml'),
    proposedConfig: join(base, 'config.proposed.yaml'),
    // Where each proposed line came from; local state, ignored and protected like the rest of state/.
    proposedSources: join(base, 'state', 'config.proposed.sources.json'),
    decisions: join(base, 'decisions.jsonl'),
    campaigns: join(base, 'campaigns'),
    slices: join(base, 'slices'),
    docs: join(base, 'docs'),
    state: join(base, 'state'),
    db: join(base, 'state', 'unknot.db'),
    cas: join(base, 'cas'),
    runs: join(base, 'runs'),
    worktrees: worktreesDir(root),
    legacyWorktrees: join(base, 'worktrees'),
    telemetry: join(base, 'telemetry'),
  };
}

export function isInitialized(root) {
  return isDir(join(root, UNKNOT_DIR));
}

export function unknotHome() {
  if (process.env.UNKNOT_HOME) return resolve(process.env.UNKNOT_HOME);
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg ? resolve(xdg) : join(homedir(), '.config'), 'unknot');
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Out-of-repository checkpoint for this checkout's enrolled shared campaign ledger. */
export function sharedCheckpointPath(root) {
  return join(unknotHome(), 'roots', sha256(realpathLenient(root)), 'shared-ledger.json');
}

export const SHARED_PROJECTION_CURSOR = 'shared_ledger_cursor_v1';
