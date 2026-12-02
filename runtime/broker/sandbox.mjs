// OS sandboxing for brokered commands (spec §16.3: read-only filesystem outside the
// worktree and artifact area, network disabled by default). Hooks are defense in depth;
// this is the layer that holds when a test suite itself is hostile.
//
// macOS: sandbox-exec with a generated SBPL profile. Linux: bubblewrap when installed.
// Elsewhere: no sandbox. Write modes (assist and above) then refuse to run brokered commands
// unless a person explicitly set `security.require_os_sandbox: false` (sandboxRequired).

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnknotError } from '../core/errors.mjs';
import { realpathLenient } from '../core/paths.mjs';
import { unknotHome } from '../core/project.mjs';

const SECRET_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.config/gcloud', '.config/gh', '.password-store', '.vault-token',
  // Agent and tool credentials and session data (security review: ~/.claude.json was readable).
  '.claude', '.codex', '.config/claude', '.terraform.d', '.orbstack', '.config/op', '.local/share/keyrings', 'Library/Keychains', '.m2', '.gradle/gradle.properties', '.cargo/credentials', '.config/hub', '.config/doctl', '.oci'];
const SECRET_HOME_FILES = ['.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.my.cnf', '.claude.json', '.cargo/credentials.toml', '.boto', '.s3cfg'];

// What a command running in a slice worktree may still read from the main checkout: git's
// object store (the worktree's .git points there) and the dependency directories the
// worktree links to. Everything else there (.env files, untracked notes) stays hidden.
export const MAIN_CHECKOUT_READABLE = ['.git', 'node_modules', '.venv', 'venv', 'vendor/bundle'];

/** Extra secret directories named by the environment (a relocated Claude config). */
function envSecretDirs() {
  return [process.env.CLAUDE_CONFIG_DIR].filter((p) => typeof p === 'string' && p.startsWith('/'));
}

// The plugin's own directory (runtime/broker/ -> repository root), never secret.
const PLUGIN_ROOT = realpathLenient(fileURLToPath(new URL('../../', import.meta.url))).replace(/\/$/, '');

/**
 * A project inside a hidden directory (a Claude Code background job clones into scratch space
 * inside the Claude config directory) must stay usable: its working set is put back after the
 * secret-directory rules, the directories leading to it become listable, and secrets nested
 * inside it are hidden again. A project that merely contains a hidden directory (one at
 * $HOME) gets nothing back. Found when the Python extractor and the tests of a clone in a
 * job's scratch directory could not read the project.
 */
function reexposed(hiddenDirs, read, write) {
  const inside = (p, h) => p.startsWith(`${h}/`);
  const pick = (list) => [...new Set(list.filter(Boolean).map((p) => realpathLenient(p)))].filter((p) => hiddenDirs.some((h) => inside(p, h)));
  const r = pick(read);
  const w = pick(write);
  const all = [...new Set([...r, ...w])];
  const ancestors = new Set();
  for (const p of all) {
    const h = hiddenDirs.find((x) => inside(p, x));
    for (let d = dirname(p); d.startsWith(h); d = dirname(d)) {
      ancestors.add(d);
      if (d === h) break;
    }
  }
  const nested = hiddenDirs.filter((h) => all.some((p) => inside(h, p)));
  return { read: r, write: w, ancestors: [...ancestors], nested };
}

const hiddenHomeDirs = (home) => [...SECRET_HOME_DIRS.map((d) => join(home, d)), ...envSecretDirs(), unknotHome()].map((p) => realpathLenient(p));

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Root owns `path` and every directory above it, and none is group- or world-writable. A
// symlink's own mode bits mean nothing; its owner and the directory holding it still count.
function rootOnly(path, stat) {
  for (let d = path; ; d = dirname(d)) {
    let st;
    try {
      st = stat(d);
    } catch {
      return false;
    }
    const link = (st.mode & 0o170000) === 0o120000;
    if (st.uid !== 0 || (!link && (st.mode & 0o022) !== 0)) return false;
    if (d === dirname(d)) return true;
  }
}

/**
 * The real path of a sandbox binary, or null when it is not trusted (#170). Both the path as
 * given (each component and the directory holding a link, by lstat) and its real path must be
 * root-owned and not group- or world-writable: on Debian the `staff` group can write
 * /usr/local, so it could put its own `bwrap`, or a link to anything, there. Callers spawn the
 * returned real path, so a link swapped after the check is never followed. `stat` and `lstat`
 * are seams for tests.
 */
export function trustedBinary(path, { stat = statSync, lstat = lstatSync } = {}) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  let real;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  return rootOnly(path, lstat) && rootOnly(real, stat) && executable(real) ? real : null;
}

const usable = new Map();

// A trusted binary that cannot start is no sandbox, not a sandbox that fails every command:
// a managed Mac can forbid sandbox_apply, and bubblewrap without unprivileged user namespaces
// (an AppArmor default on Ubuntu 24.04) cannot start.
function starts(file, args) {
  const key = `${file}\0${args.join('\0')}`;
  if (!usable.has(key)) {
    const result = spawnSync(file, args, { stdio: 'ignore', timeout: 2_000 });
    usable.set(key, result.status === 0 && !result.error);
  }
  return usable.get(key);
}

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
// Fixed locations only: the wrapper runs the binary detection found, never one PATH names, so
// a fake `bwrap` earlier on PATH cannot pass for the sandbox.
const BWRAP_PATHS = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];
const bwrapPath = (paths = BWRAP_PATHS) => paths.map((p) => trustedBinary(p)).find(Boolean) ?? null;
// What the wrapper runs when no binary is trusted: the fixed path when nothing is there, or a
// path that cannot exist when an untrusted file is. Either way the spawn fails and nothing runs.
function untrusted(fixed) {
  try {
    lstatSync(fixed); // a dangling link counts as something there
    return '/nonexistent/untrusted-sandbox';
  } catch {
    return fixed;
  }
}

/** Which OS sandbox brokered commands run in. `platform` and `bwrapPaths` are seams for tests. */
export function detectSandbox({ platform = process.platform, bwrapPaths = BWRAP_PATHS } = {}) {
  if (platform === 'darwin') {
    const p = trustedBinary(SANDBOX_EXEC);
    if (p && starts(p, ['-p', '(version 1) (allow default)', '/usr/bin/true'])) return 'macos-sandbox-exec';
  }
  if (platform === 'linux') {
    const p = bwrapPath(bwrapPaths);
    if (p && starts(p, ['--ro-bind', '/', '/', '--unshare-net', 'true'])) return 'linux-bwrap';
  }
  return 'none';
}

/**
 * Whether brokered commands must run inside an OS sandbox. An explicit `true` or `false` in the
 * effective config decides (org policy can force `true`, and an unaccepted edit cannot set
 * `false`); otherwise it is required in every mode that can change code. A missing config or an
 * unknown mode counts as a write mode.
 */
export function sandboxRequired(config) {
  const set = config?.security?.require_os_sandbox;
  if (set === false) return false;
  if (set != null) return true;
  return !['observe', 'plan'].includes(config?.mode);
}

/** How to get an OS sandbox on this platform, for refusals and `doctor`. */
export function sandboxInstallHint(platform = process.platform) {
  if (platform === 'darwin') return 'macOS sandbox-exec (/usr/bin/sandbox-exec, part of macOS) is missing or cannot apply a profile here (a managed Mac or an already sandboxed parent process can forbid it); run Unknot outside that sandbox';
  if (platform === 'linux') return 'install bubblewrap (apt install bubblewrap, or dnf install bubblewrap) and allow unprivileged user namespaces (on Ubuntu 24.04: sysctl kernel.apparmor_restrict_unprivileged_userns=0); check with: bwrap --ro-bind / / --unshare-net true';
  return `no supported OS sandbox on ${platform}; use macOS, or Linux with bubblewrap (WSL2 on Windows)`;
}

// File names a sandbox profile can carry; a tracked name with quotes or control characters is
// simply not shown.
const expressible = (names) => names.filter((n) => typeof n === 'string' && n && !n.includes('/') && !/["\\\n\r\0]/.test(n));

function sbplString(p) {
  if (/["\\\n\r\0]/.test(p)) throw new UnknotError('UK_SCOPE_VIOLATION', `path cannot be expressed in a sandbox profile: ${p}`);
  return `"${p}"`;
}

/**
 * The SBPL profile for one command. Exported for tests and `doctor --show-sandbox`.
 * Unix sockets may be used only inside `sockets` (the run's private directories), so a
 * sandboxed test cannot reach the Docker API, tmux, or any other local control socket.
 * With `hideRoot` (the main checkout, when the command runs in a slice worktree) only the
 * working directory and MAIN_CHECKOUT_READABLE stay readable there.
 */
const MSBUILD_PIPES = '#"^/private/tmp/MSBuild"';

export function macosProfile({ writable, network, sockets = [], hideRoot = null, rootFiles = [], cwd = null, loopback = false }) {
  const home = realpathLenient(homedir());
  const lines = ['(version 1)', '(allow default)'];
  if (!network) {
    lines.push('(deny network*)');
    if (loopback) {
      // Opt-in (security.sandbox_loopback): test suites that start servers on 127.0.0.1.
      // macOS cannot isolate loopback per process, so this also reaches any local TCP
      // service; the internet stays blocked. Not `network* (local ip ...)`: the local end of
      // every socket is on this host, so that form allows every outbound connection.
      lines.push('(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))');
    }
    if (sockets.length) {
      const sp = sockets.map((p) => `(subpath ${sbplString(realpathLenient(p))})`).join(' ');
      lines.push(`(allow network* (local unix-socket ${sp}))`, `(allow network* (remote unix-socket ${sp}))`);
      // MSBuild puts its node pipes at /tmp/MSBuild… on macOS whatever TMPDIR says (#487). Only that
      // prefix: other programs keep control sockets in /tmp (tmux-<uid>/default), out of reach.
      lines.push(`(allow network* (local unix-socket (regex ${MSBUILD_PIPES})))`, `(allow network* (remote unix-socket (regex ${MSBUILD_PIPES})))`);
    }
  }
  lines.push('(deny file-write*)');
  const w = [...writable, '/dev'].map((p) => `(subpath ${sbplString(realpathLenient(p))})`);
  lines.push(`(allow file-write* ${w.join(' ')})`);
  let readSet = [cwd];
  if (hideRoot && cwd) {
    const root = realpathLenient(hideRoot);
    lines.push(`(deny file-read* (subpath ${sbplString(root)}))`);
    const keep = [realpathLenient(cwd), ...writable.map((p) => realpathLenient(p)).filter((p) => p.startsWith(`${root}/`)), ...MAIN_CHECKOUT_READABLE.map((d) => join(root, d))];
    readSet = [...new Set(keep)];
    lines.push(`(allow file-read* ${readSet.map((p) => `(subpath ${sbplString(p)})`).join(' ')})`);
    // Tracked top-level files, for tools that search upward for a manifest (trackedRootFiles).
    const top = expressible(rootFiles).map((f) => join(root, f));
    if (top.length) lines.push(`(allow file-read* ${top.map((p) => `(literal ${sbplString(p)})`).join(' ')})`);
    readSet.push(...top);
    // getcwd and path resolution list the directories between the root and the working
    // directory: those directories themselves (names, never file contents) stay readable.
    const ancestors = [];
    for (let d = dirname(realpathLenient(cwd)); d.startsWith(root); d = dirname(d)) {
      ancestors.push(d);
      if (d === root) break;
    }
    lines.push(`(allow file-read-metadata (subpath ${sbplString(root)}))`);
    if (ancestors.length) lines.push(`(allow file-read* ${ancestors.map((d) => `(literal ${sbplString(d)})`).join(' ')})`);
  }
  const hidden = [
    ...[...SECRET_HOME_DIRS.map((d) => join(home, d)), ...envSecretDirs()].map((d) => `(subpath ${sbplString(d)})`),
    ...SECRET_HOME_FILES.map((f) => `(literal ${sbplString(join(home, f))})`),
    `(subpath ${sbplString(realpathLenient(unknotHome()))})`,
  ];
  lines.push(`(deny file-read* file-write* ${hidden.join(' ')})`);
  const back = reexposed(hiddenHomeDirs(home), readSet, writable);
  const sub = (list) => list.map((p) => `(subpath ${sbplString(p)})`).join(' ');
  if (back.read.length || back.write.length) {
    lines.push(`(allow file-read* ${sub([...new Set([...back.read, ...back.write])])})`);
    if (back.write.length) lines.push(`(allow file-write* ${sub(back.write)})`);
    lines.push(`(allow file-read* ${back.ancestors.map((d) => `(literal ${sbplString(d)})`).join(' ')})`);
    if (back.nested.length) lines.push(`(deny file-read* file-write* ${sub(back.nested)})`);
  }
  // Unknot's own files stay readable: an installed plugin lives inside the Claude config
  // directory hidden above, and its extractors (extract.py) run in this sandbox. Without
  // this, every Python file in a live session fell back to lexical reading.
  lines.push(`(allow file-read* (subpath ${sbplString(PLUGIN_ROOT)}))`);
  return lines.join('\n');
}

const isRealDir = (p) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Wrap an argv for the sandbox.
 * @returns {{file: string, args: string[], sandbox: string}}
 */
export function wrap(argv, { kind = detectSandbox(), writable = [], network = false, requireSandbox = false, sockets = writable, hideRoot = null, rootFiles = [], cwd = null, loopback = false, strictWritable = false } = {}) {
  const tmp = realpathLenient(tmpdir());
  // System temp locations exist per platform (/private/tmp only on macOS); binding a path
  // that does not exist makes bubblewrap refuse to start (caught by the Linux CI job).
  // A SCIP indexer is different: its output path is its only writable project surface. Do
  // not silently re-open a shared temp tree for that stricter profile.
  const system = strictWritable ? [] : [tmp, '/private/tmp', '/tmp'].filter((p) => existsSync(p));
  const allWritable = [...new Set([...writable, ...system].map((p) => realpathLenient(p)))];
  const hide = hideRoot && cwd && realpathLenient(cwd) !== realpathLenient(hideRoot) ? hideRoot : null;
  if (kind === 'macos-sandbox-exec') {
    return { file: trustedBinary(SANDBOX_EXEC) ?? untrusted(SANDBOX_EXEC), args: ['-p', macosProfile({ writable: allWritable, network, sockets, hideRoot: hide, rootFiles, cwd, loopback }), ...argv], sandbox: kind };
  }
  if (kind === 'linux-bwrap') {
    const home = realpathLenient(homedir());
    const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...(strictWritable ? [] : ['--tmpfs', '/tmp']), '--die-with-parent', '--new-session', '--unshare-ipc', '--unshare-pid', '--unshare-uts'];
    // A project that lives under /tmp (temporary clones, test fixtures) would vanish under the
    // fresh /tmp: put it back read-only before the narrower mounts below.
    // Tool directories on PATH that live there (a tool installed under /tmp) need the same.
    const pathDirs = (process.env.PATH ?? '').split(':').filter((d) => d.startsWith('/tmp/') && isRealDir(d));
    for (const p of new Set([hideRoot, cwd, ...pathDirs].filter(Boolean).map((x) => realpathLenient(x)))) {
      if (p.startsWith('/tmp/')) args.push('--ro-bind', p, p);
    }
    // Control sockets (Docker, D-Bus, systemd) live under /run.
    for (const d of ['/run', '/var/run']) if (isRealDir(d)) args.push('--tmpfs', d);
    if (hide) {
      const root = realpathLenient(hide);
      args.push('--tmpfs', root);
      for (const d of MAIN_CHECKOUT_READABLE) args.push('--ro-bind-try', join(root, d), join(root, d));
      for (const f of expressible(rootFiles)) args.push('--ro-bind-try', join(root, f), join(root, f));
      args.push('--ro-bind', realpathLenient(cwd), realpathLenient(cwd));
    }
    for (const p of allWritable) if (p !== '/tmp') args.push('--bind', p, p);
    // bwrap creates mount points on demand, which fails (EROFS) inside the read-only root:
    // only paths that exist can be hidden. A path that does not exist cannot be read anyway.
    // Resolved first, so a symlinked secret directory is hidden at its real location.
    const present = (p) => (existsSync(p) ? realpathLenient(p) : null);
    const hiddenDirs = [...SECRET_HOME_DIRS.map((x) => join(home, x)), ...envSecretDirs(), unknotHome()].map(present).filter((p) => p && isRealDir(p));
    for (const d of new Set(hiddenDirs)) args.push('--tmpfs', d);
    // Mount points inside a tmpfs are created on demand, so a project inside a hidden
    // directory can be put back on top of it.
    const readSet = hide ? [realpathLenient(cwd), ...[...MAIN_CHECKOUT_READABLE, ...expressible(rootFiles)].map((d) => join(realpathLenient(hide), d)).filter((p) => existsSync(p))] : [cwd];
    const back = reexposed(hiddenDirs, readSet, allWritable);
    for (const p of back.read) if (!back.write.includes(p)) args.push('--ro-bind', p, p);
    for (const p of back.write) args.push('--bind', p, p);
    for (const d of back.nested) args.push('--tmpfs', d);
    for (const f of SECRET_HOME_FILES) {
      const real = present(join(home, f));
      if (real && !isRealDir(real)) args.push('--ro-bind', '/dev/null', real);
    }
    args.push('--ro-bind', PLUGIN_ROOT, PLUGIN_ROOT); // after the tmpfs mounts: see macosProfile
    // The tmpfs hiding the main checkout is writable; once every mount point inside it exists,
    // make it read-only, so a write there fails instead of landing in memory (#486: a worktree
    // beside the checkout no longer re-binds the checkout's tracked files read-only).
    if (hide) args.push('--remount-ro', realpathLenient(hide));
    if (!network) args.push('--unshare-net');
    // The checked real path, never the name that was checked (a link could be swapped).
    return { file: bwrapPath() ?? untrusted(BWRAP_PATHS[0]), args: [...args, '--', ...argv], sandbox: kind };
  }
  if (requireSandbox) {
    throw new UnknotError('UK_POLICY_DENIED', 'security.require_os_sandbox is set but no OS sandbox is available (need sandbox-exec or bubblewrap)', {
      details: { policy: 'security.require_os_sandbox' },
    });
  }
  return { file: argv[0], args: argv.slice(1), sandbox: 'none' };
}
