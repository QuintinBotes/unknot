// The command broker (spec §6, §16.3, §19.3). The only way Unknot executes anything:
// argument vectors, never a shell; executables from an allowlist with per-tool argument
// rules; a minimal environment with no credentials; an OS sandbox; hard timeouts and
// output caps; and an evidence record whose digests cover the complete output.

import { forbiddenAtRoot } from '../core/guidance.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJSON, digest, randomId } from '../core/canonical.mjs';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { isInside, realpathLenient, resolveInside } from '../core/paths.mjs';
import { projectRel } from '../core/project.mjs';
import { redact } from '../core/redact.mjs';
import { charge } from '../policy/budget.mjs';
import { editablePathsFor, trackedRootFiles } from '../apply/worktree.mjs';
import { casPut } from '../state/cas.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { detectSandbox, sandboxInstallHint, sandboxRequired, wrap } from './sandbox.mjs';
import { INDEXER_EXECUTABLES, pinnedIndexerInvocation } from '../../adapters/semantic/scip/indexers.mjs';

const OUTPUT_CAP = 16 * 1024 * 1024;
const TAIL = 64 * 1024;

// Per-executable argument rules for executables the runtime itself drives. Configured
// project commands (config.commands) are human-authored and run as declared.
const TOOL_RULES = {
  git: { allow: new Set(['status', 'log', 'show', 'diff', 'rev-parse', 'ls-files', 'ls-tree', 'cat-file', 'worktree', 'hash-object', 'merge-base', 'rev-list', 'blame', 'apply', 'add', 'commit', 'checkout', 'branch', 'reset', 'stash', 'for-each-ref', 'show-ref', 'check-ignore', 'config', 'update-index', 'write-tree', 'read-tree']) },
  terraform: { allow: new Set(['version', 'validate', 'fmt', 'show', 'graph', 'providers']), deny: /^(apply|destroy|import|state|taint|untaint|force-unlock|login|console|refresh|push)$/ },
  tofu: { allow: new Set(['version', 'validate', 'fmt', 'show', 'graph', 'providers']), deny: /^(apply|destroy|import|state|taint|untaint|force-unlock|login|console|refresh)$/ },
  kubectl: { allow: new Set(['version', 'kustomize', 'apply', 'create', 'diff']), needs: /^--dry-run=(client|server)$/ },
  helm: { allow: new Set(['template', 'lint', 'show', 'version', 'dependency']) },
  kustomize: { allow: new Set(['build', 'version']) },
  python3: { allow: null },
  node: { allow: null },
  semgrep: { allow: null },
  gitleaks: { allow: new Set(['detect', 'protect', 'dir', 'git', 'version']) },
  trivy: { allow: new Set(['config', 'fs', 'image', 'version']) },
  'osv-scanner': { allow: null },
  ...Object.fromEntries(INDEXER_EXECUTABLES.map((name) => [name, { scip: true }])),
};

function subcommand(args) {
  for (const a of args) if (!a.startsWith('-')) return a;
  return null;
}

// System binary directories where an absolute tool path is acceptable.
const SYSTEM_BIN = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin', '/run/current-system/sw/bin'];

// Flags that make a rendering tool execute programs from the repository under analysis.
const EXEC_FLAGS = /^--post-renderer|^--enable-exec|^--enable-alpha-plugins|^--enable-helm|^--load-restrictor|^--plugin|^--exec/;

/** Validate an argv for a runtime-internal tool. Returns null or a denial reason. */
export function checkInternalArgv(argv) {
  // A bare name only: `./git` or `/tmp/x/terraform` could be a binary the repository put
  // there, named like a tool the runtime trusts.
  if ((argv[0].includes('/') || argv[0].includes('\\')) && !SYSTEM_BIN.some((d) => argv[0].startsWith(`${d}/`) && !argv[0].slice(d.length + 1).includes('/'))) {
    return `${argv[0]} must be a bare executable name or live in a system bin directory`;
  }
  const name = basename(argv[0]);
  const rule = TOOL_RULES[name];
  if (!rule) return `${name} is not an executable the runtime drives`;
  const args = argv.slice(1);
  if (rule.scip) {
    const exec = args.find((a) => EXEC_FLAGS.test(a));
    if (exec) return `${name} ${exec} executes programs and is not allowed`;
    if (!pinnedIndexerInvocation([name, ...args])) return `${name} only accepts its pinned SCIP indexer arguments`;
    return null;
  }
  const sub = subcommand(args);
  if (rule.deny && sub && rule.deny.test(sub)) return `${name} ${sub} is forbidden`;
  if (rule.allow && (!sub || !rule.allow.has(sub))) return `${name} ${sub ?? ''} is not allowed`;
  const exec = args.find((a) => EXEC_FLAGS.test(a));
  if (exec) return `${name} ${exec} executes programs and is not allowed`;
  if (rule.needs && ['apply', 'create'].includes(sub)) {
    // Every --dry-run must be client or server: kubectl takes the last one, so a later
    // `--dry-run=none` would turn a preview into a real apply.
    const dry = args.filter((a) => a === '--dry-run' || a.startsWith('--dry-run='));
    if (!dry.length || dry.some((a) => !rule.needs.test(a))) return `${name} ${sub} requires --dry-run=client or --dry-run=server and nothing else`;
  }
  if (name === 'git' && sub === 'push') return 'git push is never run by Unknot';
  if (name === 'helm' && sub === 'dependency' && !['list'].includes(args[args.indexOf('dependency') + 1])) return 'helm dependency is limited to list';
  return null;
}

/** The total resident set of a process and its descendants, in KiB. */
function descendantRss(pid, output) {
  const rows = new Map();
  for (const line of String(output).split('\n')) {
    const [child, parent, rss] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(child) && Number.isInteger(parent) && Number.isFinite(rss)) rows.set(child, { parent, rss });
  }
  const descendants = new Set([pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [child, row] of rows) {
      if (!descendants.has(child) && descendants.has(row.parent)) {
        descendants.add(child);
        changed = true;
      }
    }
  }
  return [...descendants].reduce((total, child) => total + (rows.get(child)?.rss ?? 0), 0);
}

/**
 * Poll RSS outside the sandbox and kill the process group if it crosses an explicit limit.
 * `ps` is available on the supported Unix platforms; if it is unavailable the timeout still
 * bounds the command, and the record says no RSS sample was collected.
 */
function observeMemory(child, memoryMb) {
  const state = { peakRssKb: 0, exceeded: false, stopped: false, sampling: false };
  if (!Number.isFinite(memoryMb) || memoryMb <= 0 || !child.pid) return { state, stop() {} };
  const ps = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
  const limitKb = Math.round(memoryMb * 1024);
  const kill = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  const sample = () => {
    if (state.stopped || state.sampling) return;
    state.sampling = true;
    try {
      execFile(ps, ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8', timeout: 1_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        state.sampling = false;
        if (state.stopped || err) return;
        const rss = descendantRss(child.pid, stdout);
        state.peakRssKb = Math.max(state.peakRssKb, rss);
        if (rss > limitKb && !state.exceeded) {
          state.exceeded = true;
          kill();
        }
      });
    } catch {
      // A hardened outer environment can forbid spawning ps. The command still has its
      // independent time budget; record that RSS sampling was unavailable as zero samples.
      state.sampling = false;
    }
  };
  sample();
  const timer = setInterval(sample, 100);
  return {
    state,
    stop() {
      state.stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * An indexer that runs the repository's build never runs without an OS sandbox, whatever
 * security.require_os_sandbox says: the sandbox is all that stands between that build and the host.
 */
export function unsandboxedBuildProblem(argv, writeAccess, sandbox) {
  if (!writeAccess.executesRepositoryCode || sandbox !== 'none') return null;
  return `${basename(argv[0])} runs the repository's build and needs an OS sandbox, which is not available here`;
}

/** Restrict SCIP indexer writes to its one, table-selected cache file. */
function indexerWritable(ctx, argv, writable) {
  if (!Array.isArray(writable) || writable.some((path) => typeof path !== 'string' || !path)) {
    throw new UnknotError('UK_POLICY_DENIED', 'writable paths must be an array of non-empty strings');
  }
  const name = basename(argv[0]);
  const invocation = pinnedIndexerInvocation([name, ...argv.slice(1)]);
  if (!invocation) {
    return { writable, strictWritable: false };
  }
  if (writable.length !== 1) {
    throw new UnknotError('UK_POLICY_DENIED', `${name} may write only its one SCIP cache output`, { details: { argv, writable } });
  }
  const output = resolveInside(ctx.root, invocation.output);
  const asked = resolveInside(ctx.root, writable[0]);
  const expected = realpathLenient(join(ctx.paths.state, 'adapter-cache', 'scip', `${invocation.entry.language}.scip`));
  if (output.real !== expected || asked.real !== expected) {
    throw new UnknotError('UK_POLICY_DENIED', `${name} may write only ${expected}`, { details: { argv, writable } });
  }
  return { writable: [asked.real], strictWritable: true, executesRepositoryCode: invocation.entry.executesRepositoryCode === true };
}

/** Absolute path of an executable, or null. Bare names are searched on PATH. */
export function which(file, pathEnv = process.env.PATH ?? '') {
  if (file.includes('/')) {
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      return null;
    }
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, file), constants.X_OK);
      return join(dir, file);
    } catch {
      // next PATH entry
    }
  }
  return null;
}

// Transform recipes Unknot ships (#530): a pattern card names them in `recipes`. Like a configured
// command they are pinned (Node and the script's digest) and run only under an approved plan.
// shortcut: the adapter modules a recipe imports are not pinned, only replayed; pin them if recipes ever load project code.
const RECIPES = {
  recipe_remove_dead_code: [process.execPath, fileURLToPath(new URL('../recipes/remove-dead-code.mjs', import.meta.url))],
};

/** The argument vector a transform's named command starts with: a built-in recipe, else the accepted config's command. */
export function transformCommand(config, command) {
  if (Object.hasOwn(RECIPES, command)) return RECIPES[command];
  return Object.hasOwn(config?.commands ?? {}, command) ? config.commands[command] : null;
}

/** Resolve a pinned program exactly as a child in this worktree would, including relative PATH entries. */
export function transformExecutable(cwd, name) {
  if (name.includes('/')) return which(resolvePath(cwd, name));
  const path = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => resolvePath(cwd, dir)).join(delimiter);
  return which(name, path);
}

/** The environment a brokered process sees: enough to run toolchains, no credentials. */
export function minimalEnv({ tmp, home = homedir(), extra = {} } = {}) {
  const keep = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'USER', 'LOGNAME', 'JAVA_HOME', 'GOPATH', 'GOROOT', 'CARGO_HOME', 'RUSTUP_HOME', 'PYENV_ROOT', 'NVM_DIR', 'VOLTA_HOME', 'PNPM_HOME', 'VIRTUAL_ENV',
    // Toolchain locations a private HOME would otherwise lose (#170): pip --user packages and config.
    // Paths only, kept only when absolute, so no credential can ride along.
    'PYTHONUSERBASE', 'PIP_CONFIG_FILE'];
  const pathOnly = new Set(['PYTHONUSERBASE', 'PIP_CONFIG_FILE']);
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined && (!pathOnly.has(k) || process.env[k].startsWith('/'))) env[k] = process.env[k];
  Object.assign(env, { HOME: home, TERM: 'dumb', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', UNKNOT_SANDBOXED: '1' });
  if (tmp) Object.assign(env, { TMPDIR: tmp, TMP: tmp, TEMP: tmp });
  for (const [k, v] of Object.entries(extra)) {
    if (/TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_KEY$|^AWS_|^AZURE_|^GOOGLE_|^GCP_|^GH_|^GITHUB_|^NPM_|^DATABASE_URL$/i.test(k)) {
      throw new UnknotError('UK_POLICY_DENIED', `environment variable ${k} looks like a credential and is never passed to brokered commands`);
    }
    env[k] = String(v);
  }
  return env;
}

/**
 * Execute one argv.
 * @param {object} ctx project context
 * @param {object} req
 * @param {string[]} req.argv
 * @param {string} req.cwd
 * @param {'internal'|'configured'} req.origin internal tools are checked by TOOL_RULES;
 *   configured commands come from config.commands (and obligation commands derived from them)
 * @param {object} [req.run] active run (for budgets and evidence attribution)
 * @param {string[]} [req.writable] extra writable roots (worktree, artifact dir)
 * @param {boolean} [req.network]
 * @param {number} [req.timeoutMs]
 * @param {number} [req.memoryMb]
 * @param {string|Buffer} [req.input] stdin
 * @param {object} [req.config] effective config (sandbox requirement, redaction)
 * @param {object} [req.transform] the named command, arguments and executable pin in the approved slice
 * @param {string} [req.obligation] obligation id, for the evidence record
 * @param {string} [req.sliceId]
 * @param {string} [req.diffHash]
 * @returns {Promise<{record: object, stdout: Buffer, stderr: Buffer, stdoutTail: string, stderrTail: string}>}
 */
export async function brokerExec(ctx, req) {
  const { argv, cwd, origin = 'internal', run = null, writable = [], network = false, timeoutMs = 120_000, memoryMb = null, input, config, obligation = null, sliceId = null, diffHash = null } = req;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    throw new UnknotError('UK_POLICY_DENIED', 'argv must be a non-empty array of strings without NUL bytes');
  }
  const transform = origin === 'transform';
  if (origin === 'internal') {
    const why = checkInternalArgv(argv);
    if (why) throw new UnknotError('UK_POLICY_DENIED', why, { details: { argv } });
  } else if (origin !== 'configured' && !transform) {
    throw new UnknotError('UK_POLICY_DENIED', `unknown command origin ${origin}`);
  }
  if ((config?.forbid_executables ?? []).includes(basename(argv[0]))) {
    throw new UnknotError('UK_POLICY_DENIED', `${basename(argv[0])} is forbidden by organization policy`);
  }
  if (origin === 'configured' || transform) {
    // The repository's guidance can forbid a command shape here; it can never allow one.
    let rule = null;
    try {
      rule = forbiddenAtRoot(ctx.root, argv);
    } catch {}
    if (rule) throw new UnknotError('UK_POLICY_DENIED', `${argv.join(' ')} is not run: ${rule.file}:${rule.line} says "${rule.sentence}"; a person decides`, { details: { policy: 'guidance.command', file: rule.file, line: rule.line } });
  }
  const realCwd = realpathLenient(cwd);
  // The project includes its slice worktrees beside the checkout (#486).
  if (projectRel(ctx.root, realCwd) === null) throw new UnknotError('UK_SCOPE_VIOLATION', `cwd ${cwd} is outside the project`);
  if (transform && (network || !isInside(realpathLenient(ctx.paths.worktrees), realCwd) || realCwd === realpathLenient(ctx.paths.worktrees) || !req.transform?.executable?.digest)) {
    throw new UnknotError('UK_POLICY_DENIED', 'transforms require a pinned executable in an isolated offline worktree');
  }
  if (transform) {
    const named = transformCommand(config, req.transform.command);
    if (!Array.isArray(named) || !Array.isArray(req.transform.args) || canonicalJSON([...named, ...req.transform.args]) !== canonicalJSON(argv)) {
      throw new UnknotError('UK_POLICY_DENIED', 'transform arguments must match the named configured command and approved arguments');
    }
  }
  let writeAccess = { writable, strictWritable: false };
  if (transform) writeAccess = { writable: [realCwd], strictWritable: true };
  if (origin === 'internal') writeAccess = indexerWritable(ctx, argv, writable);
  if (network && (config?.limits?.max_network_requests ?? 0) === 0) {
    throw new UnknotError('UK_POLICY_DENIED', 'network is disabled for this project', { details: { policy: 'limits.max_network_requests' } });
  }
  const sandboxKind = detectSandbox();
  const requireSandbox = transform || sandboxRequired(config);
  if (sandboxKind === 'none' && transform) throw new UnknotError('UK_SANDBOX_REQUIRED', 'a transform requires an OS sandbox');
  if (sandboxKind === 'none' && requireSandbox) {
    throw new UnknotError('UK_SANDBOX_REQUIRED', `no OS sandbox is available, and mode ${config?.mode ?? '(unknown)'} runs repository commands only inside one: ${sandboxInstallHint()}. To run unsandboxed anyway, a person sets security.require_os_sandbox: false and runs \`unknot config accept\` in a terminal`, {
      details: { policy: 'security.require_os_sandbox', mode: config?.mode ?? null, platform: process.platform, argv },
    });
  }
  if (run) charge(ctx, run, 'commands', 1);

  const resolved = transform ? transformExecutable(realCwd, argv[0]) : which(argv[0].includes('/') ? resolvePath(cwd, argv[0]) : argv[0], process.env.PATH);
  if (transform && (!resolved || digest(readFileSync(resolved)) !== req.transform.executable.digest)) {
    throw new UnknotError('UK_APPROVAL_REQUIRED', 'transform executable no longer matches the approved digest');
  }
  if (origin === 'internal' && resolved && projectRel(ctx.root, resolved) !== null) {
    throw new UnknotError('UK_POLICY_DENIED', `${argv[0]} resolves inside the repository (${resolved}); the runtime does not execute repository-supplied tools`);
  }
  const runDir = join(ctx.paths.runs, run?.id ?? 'adhoc');
  // A private temp dir outside the project: tests that create scratch git repositories
  // under TMPDIR behave differently when it sits inside another repository (dogfood
  // round 3: circuit-breaker's suite failed only under Unknot for this reason).
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  // Short on macOS (#487): a socket path must fit in 104 bytes, and .NET puts its pipes under
  // TMPDIR only when they fit; the default /var/folders/… path sends them to /tmp, outside it.
  const tmpBase = transform ? realCwd : process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir();
  const tmp = mkdtempSync(join(tmpBase, process.platform === 'darwin' && !transform ? 'unknot-' : `unknot-${(run?.id ?? 'adhoc').replace(/[^a-z0-9-]/gi, '')}-`));
  const wt = /^(.*\/\.unknot\/worktrees\/[^/]+)(\/|$)/.exec(realCwd);
  const rootFiles = wt ? trackedRootFiles(ctx.root) : [];
  // SCIP indexers get precisely their one fresh output file. The command log is appended by
  // the broker after the child exits, and indexers do not receive a writable temp directory.
  const childWritable = writeAccess.strictWritable ? writeAccess.writable : [...writeAccess.writable, runDir, tmp];
  const wrapped = wrap(transform ? [resolved, ...argv.slice(1)] : argv, {
    kind: sandboxKind, writable: childWritable, sockets: transform ? [] : childWritable,
    hideRoot: ctx.root, rootFiles, cwd: realCwd, network, loopback: !transform && config?.security?.sandbox_loopback === true,
    requireSandbox, strictWritable: writeAccess.strictWritable,
  });
  const unsandboxed = unsandboxedBuildProblem(argv, writeAccess, wrapped.sandbox);
  if (unsandboxed) throw new UnknotError('UK_POLICY_DENIED', unsandboxed, { details: { argv } });
  // Unsandboxed, nothing hides ~/.ssh or ~/.aws: the command gets an empty private HOME instead.
  const home = transform || wrapped.sandbox === 'none' ? join(tmp, 'home') : undefined;
  if (home) mkdirSync(home, { mode: 0o700 });
  const env = minimalEnv({ tmp, home });
  // In a slice worktree, editable Python installs must resolve to the worktree's code.
  if (wt) {
    const paths = editablePathsFor(ctx.root, wt[1]);
    if (paths.length) env.PYTHONPATH = paths.join(delimiter);
  }
  const execId = `ex-${randomId(6)}`;
  const startedAt = nowISO();
  const envDigest = digest({ keys: Object.keys(env).sort(), path: env.PATH, sandbox: wrapped.sandbox, network });
  appendEvent(ctx, { type: 'exec.started', run_id: run?.id, slice_id: sliceId, actor: 'runtime:broker', payload: { exec_id: execId, argv, cwd: realCwd, sandbox: wrapped.sandbox, origin } });

  const result = !resolved
    ? { error: Object.assign(new Error(`${argv[0]}: not found`), { code: 'ENOENT' }), streams: { stdout: { chunks: [], size: 0, hash: createHash('sha256'), truncated: false }, stderr: { chunks: [], size: 0, hash: createHash('sha256'), truncated: false } }, timedOut: false, durationMs: 0 }
    : await new Promise((resolvePromise) => {
    const started = process.hrtime.bigint();
    const child = spawn(wrapped.file, wrapped.args, { cwd: realCwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const memory = observeMemory(child, memoryMb);
    const streams = { stdout: { chunks: [], size: 0, hash: createHash('sha256'), truncated: false }, stderr: { chunks: [], size: 0, hash: createHash('sha256'), truncated: false } };
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        const s = streams[name];
        s.hash.update(chunk);
        if (s.size < OUTPUT_CAP) s.chunks.push(chunk.subarray(0, OUTPUT_CAP - s.size));
        else s.truncated = true;
        s.size += chunk.length;
      });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      memory.stop();
      resolvePromise({ error: err, streams, timedOut, memory: memory.state, durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n) });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      memory.stop();
      resolvePromise({ code, signal, streams, timedOut, memory: memory.state, durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n) });
    });
    // A child that exits before reading all of its input (a failing interpreter shim, a
    // crash) makes the write fail with EPIPE; that is the command's failure, reported through
    // its exit code and stderr, never a crash of the CLI (a live session lost a map this way).
    child.stdin.on('error', () => {});
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });

  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // best effort: the OS cleans its temp directory eventually
  }
  const stdout = Buffer.concat(result.streams.stdout.chunks);
  const stderr = Buffer.concat(result.streams.stderr.chunks);
  const stdoutRef = casPut(ctx, stdout, { mediaType: 'text/plain', runId: run?.id, label: `${execId}.stdout` });
  const stderrRef = casPut(ctx, stderr, { mediaType: 'text/plain', runId: run?.id, label: `${execId}.stderr` });
  // bubblewrap reports a child killed by signal N as exit code 128+N; map it back so a
  // killed command is "inconclusive" on Linux as it is elsewhere.
  if (wrapped.sandbox === 'linux-bwrap' && !result.signal && result.code > 128 && result.code <= 192) {
    result.signal = result.code - 128;
    result.code = null;
  }
  const exitCode = result.error ? null : result.code ?? null;
  const verdict = result.error || result.timedOut || result.memory?.exceeded || exitCode === null ? 'inconclusive' : exitCode === 0 ? 'pass' : 'fail';
  const record = {
    id: execId,
    obligation,
    slice_id: sliceId,
    run_id: run?.id ?? null,
    command: argv,
    working_directory: realCwd,
    environment_digest: envDigest,
    started_at: startedAt,
    duration_ms: result.durationMs,
    exit_code: exitCode,
    stdout_digest: `sha256:${result.streams.stdout.hash.digest('hex')}`,
    stderr_digest: `sha256:${result.streams.stderr.hash.digest('hex')}`,
    artifact_refs: [stdoutRef, stderrRef],
    sandbox: wrapped.sandbox === 'none' && config?.security?.require_os_sandbox === false ? 'none (explicitly allowed)' : wrapped.sandbox,
    timed_out: result.timedOut,
    ...(Number.isFinite(memoryMb) && memoryMb > 0 && { memory_limit_mb: memoryMb, peak_rss_kb: result.memory?.peakRssKb ?? 0, memory_exceeded: result.memory?.exceeded === true }),
    truncated: result.streams.stdout.truncated || result.streams.stderr.truncated,
    diff_hash: diffHash,
    verdict,
    error: result.error ? String(result.error.code ?? result.error.message) : null,
  };
  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, 'command-log.jsonl'), `${canonicalJSON(record)}\n`);
  appendEvent(ctx, { type: 'exec.finished', run_id: run?.id, slice_id: sliceId, actor: 'runtime:broker', payload: { exec_id: execId, exit_code: exitCode, verdict, duration_ms: result.durationMs, stdout_digest: record.stdout_digest } });
  const tail = (buf) => redact(buf.subarray(Math.max(0, buf.length - TAIL)).toString('utf8'), { extraPatterns: config?.security?.redact_patterns ?? [] }).text;
  return { record, stdout, stderr, stdoutTail: tail(stdout), stderrTail: tail(stderr) };
}

/** Adapter-facing exec: internal origin, no network, bounded, returns plain output. */
export function adapterExec(ctx, { run, config, cwd }) {
  return async (argv, { input, timeoutMs = 120_000, memoryMb = null, writable = [] } = {}) => {
    try {
      const r = await brokerExec(ctx, { argv, cwd: cwd ?? ctx.root, origin: 'internal', run, config, input, timeoutMs, memoryMb, writable });
      if (r.record.error === 'ENOENT') throw new UnknotError('UK_ADAPTER_UNSUPPORTED', `${argv[0]} is not installed`);
      return { exitCode: r.record.exit_code, stdout: r.stdout.toString('utf8'), stderr: r.stderr.toString('utf8'), record: r.record };
    } catch (err) {
      if (err instanceof UnknotError && err.code === 'UK_POLICY_DENIED') {
        throw new UnknotError('UK_ADAPTER_UNSUPPORTED', err.message, { cause: err });
      }
      throw err;
    }
  };
}
