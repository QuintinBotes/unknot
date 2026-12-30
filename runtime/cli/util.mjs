// CLI plumbing shared by every command: argument parsing, who is acting, run lifecycle,
// output (always redacted), and TTY-only prompts for human decisions.

import { openSync, readSync, closeSync, writeSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnknotError } from '../core/errors.mjs';
import { redact } from '../core/redact.mjs';

/**
 * The Claude Code session this CLI runs inside, or null in a person's own terminal. A run
 * started here governs that session (and its subagents) only, not other sessions that open the
 * repository (issue #32).
 */
export function agentSession(env = process.env) {
  return env.CLAUDECODE && env.CLAUDE_CODE_SESSION_ID ? String(env.CLAUDE_CODE_SESSION_ID) : null;
}

// Flags that are only ever on or off: the word after one is a positional, not its value
// (`unknot diagnose --all src`, `unknot map --replace src/b`).
const SWITCHES = new Set(['allow_transform_rebase', 'json', 'all', 'hotspots', 'replace', 'scan', 'regex', 'supersede', 'dry_run', 'no_history', 'no_tests', 'full', 'estimate', 'summary', 'verbose', 'detected_only', 'keep', 'quick', 'include_large', 'no_recall', 'evidence', 'progress', 'read_only', 'from_upgrade', 'metrics', 'passkey', 'through_change']);
// Flags that only make sense with a value: given bare they are a usage error, never `true` (#186).
const VALUED = new Map(Object.entries({
  adapter: '<id>[,<id>...]', findings: '<F-id>[,<F-id>...]', proposal: '<file>', scope: '<path>', from: '<id>', to: '<id>',
  rationale: '"<text>"', reason: '<reason>', days: '<days>', session: '<id>', as: '<approver>', role: '<role>', result: 'pass|fail',
  note: '"<text>"', limit: '<n>', slice: '<UK-id>', run: '<run-id>', cwd: '<dir>', objective: '"<text>"', fail_on: 'new:<severity>',
  lane: '<LN-id>', kinds: '<kind>[,<kind>...]', only: '<id>[,<id>...]', max: '<n>', max_files: '<n>', max_lines: '<n>', max_cycles: '<n>',
  max_nodes: '<n>', history: '<n>', max_risk: 'low|medium', campaign: '<CMP-id>', base: '<branch>', expires: '<time>', stage: 'plan|change|rollback', target: '<target>', treatment: '<treatment>', category: '<category>',
  drivers_file: '<file>', passphrase_file: '<file>', direction: 'in|out|both', level: 'module|component', budget_seconds: '<n>', port: '<port>',
  signals: '<json>', container: '<id>', outcome: '<outcome>', after: '<seq>', path: '<glob>',
  package_metadata: '<file>', context_map: '<file>', from_ci: '<pull request url or number>', in_ci: '<evidence file>', timeout: '<minutes>', roles: '<role>[,<role>...]',
}));

// Every other flag a command reads: bare or with a value.
const FLAGS = new Set([...SWITCHES, ...VALUED.keys(), 'anchor', 'baseline', 'branch_ok', 'commit', 'depth', 'dir', 'driver', 'driver_quote', 'driver_source', 'environment',
  'format', 'key', 'name', 'out', 'shred', 'source', 'type', 'window', 'within', 'workspace']);

/** Edit distance, for suggesting the command or flag a mistyped one was meant to be. */
export function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** The known word closest to a mistyped one, or null when none is close (ties go to the first). */
export function nearest(word, known) {
  const [best, d] = [...known].map((k) => [k, distance(word, k)]).sort((x, y) => x[1] - y[1])[0];
  return d <= Math.max(2, Math.floor(best.length / 3)) && d < word.length ? best : null;
}

export function parseArgs(argv, { command = null } = {}) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = (eq === -1 ? a.slice(2) : a.slice(2, eq)).replace(/-/g, '_');
      if (!FLAGS.has(key)) {
        const shown = eq === -1 ? a : a.slice(0, eq);
        // `exec` runs a configured command: its own flags go after `--` (#489).
        if (command === 'exec') throw new UnknotError('UK_USAGE', `unknown flag ${shown}: to pass it to the configured command, put the command's own arguments after --: unknot exec <name> -- ${a}`);
        const near = nearest(key, FLAGS);
        throw new UnknotError('UK_USAGE', `unknown flag ${shown}${near ? `. Did you mean --${near.replace(/_/g, '-')}?` : ''}`);
      }
      if (eq !== -1) flags[key] = a.slice(eq + 1);
      else if (!SWITCHES.has(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
      else flags[key] = true;
      if (VALUED.has(key) && flags[key] === true) {
        const flag = `--${key.replace(/_/g, '-')}`;
        throw new UnknotError('UK_CONFIG_INVALID', `${flag} needs a value: ${flag} ${VALUED.get(key)}`);
      }
      if (Array.isArray(flags[`${key}[]`])) flags[`${key}[]`].push(flags[key]);
      else flags[`${key}[]`] = [flags[key]];
    } else positional.push(a);
  }
  return { positional, flags };
}

/**
 * The variable that says an agent's session started this process, or undefined. Claude Code sets
 * the first two; Tervin sets the third on every agent it launches, whichever agent that is. One of
 * them set takes authority away; none set proves nothing, since a process can unset them.
 */
export const agentMarker = (env = process.env) => ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'TERVIN_AGENT'].find((k) => env[k]);

/**
 * Who is running this command. A human is someone at an interactive terminal; an agent's
 * shell has no TTY, and environment variables are not evidence (a model can unset
 * CLAUDECODE), so only the TTY test can make an actor human.
 */
export function currentActor() {
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!tty || agentMarker()) return process.env.CI && !tty ? 'ci:pipeline' : 'model:main';
  let name = 'user';
  try {
    name = userInfo().username.replace(/[^A-Za-z0-9._-]/g, '_') || 'user';
  } catch {
    // no passwd entry
  }
  return `human:${name}`;
}

export const isHuman = (actor) => actor.startsWith('human:');

/** Absolute path of this plugin's `bin/unknot`. */
export const cliPath = () => fileURLToPath(new URL('../../bin/unknot', import.meta.url));

/** The `unknot` executable on PATH, or null. Inside Claude Code this is the versioned plugin bin. */
export function unknotOnPath(env = process.env) {
  for (const d of (env.PATH ?? '').split(delimiter)) {
    const f = d && join(d, 'unknot');
    if (f && existsSync(f)) return f;
  }
  return null;
}

/** The `unknot` on PATH when it is a stable command: not a plugin checkout's or version's own bin/ (those move on upgrade). */
export function stableUnknot(env = process.env) {
  const found = unknotOnPath(env);
  try {
    return found && !existsSync(join(dirname(realpathSync(found)), '..', 'runtime', 'cli', 'main.mjs')) ? found : null;
  } catch {
    return null;
  }
}

/**
 * The command a person should run in a terminal, plus how to reach the CLI when `unknot`
 * is not a stable command there: the plugin's bin/ is on PATH only inside Claude Code and
 * its installed path changes with every version.
 */
export function humanCommand(args = '') {
  const a = Array.isArray(args) ? args.join(' ') : String(args);
  if (stableUnknot() || shimInstalled()) return `unknot${a ? ` ${a}` : ''}`;
  // Until the stable command exists, a bare `unknot` fails in a normal terminal, so the full
  // path comes first; installing the command is offered once, and never for the install itself.
  const abs = cliPath();
  const full = `node ${abs}${a ? ` ${a}` : ''}`;
  return /^cli\s+install\b/.test(a) ? full : `${full}\n(To type just \`unknot ...\` next time, install the command once: node ${abs} cli install)`;
}

/** Whether `unknot cli install` wrote its shim to the default directory (what `unknot cli status` reports). */
export function shimInstalled(dir = join(process.env.HOME || homedir(), '.local', 'bin')) {
  try {
    return readFileSync(join(dir, 'unknot'), 'utf8').includes('// unknot-cli-shim');
  } catch {
    return false;
  }
}

export function requireHumanTTY(what, { args = process.argv.slice(2) } = {}) {
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const agent = agentMarker();
  if (tty && !agent) return;
  const [cmd, ...rest] = humanCommand(args).split('\n');
  const why = !tty
    ? 'no interactive terminal detected'
    : `this looks like an agent session (${agent} is set), and approvals are for a person`;
  const message = `${what} must be done by a human in an interactive terminal: ${why}. Run \`${cmd}\` in a separate terminal window${tty ? '' : " (Claude Code's `!` prefix is not interactive)"}.`;
  throw new UnknotError('UK_POLICY_DENIED', [message, ...rest].join('\n'), { details: { policy: 'approval.human_only' } });
}

/** A secret prompt says its typing is hidden, so a silent terminal does not read as skipped (#494). */
export const secretLabel = (question) => (/\(typing is hidden\)/.test(question) ? question : question.replace(/:\s*$/, ' (typing is hidden): '));

/** Read a line from the controlling terminal, optionally without echo. */
export function prompt(question, { secret = false } = {}) {
  writeSync(1, secret ? secretLabel(question) : question);
  if (secret && process.stdin.isTTY) process.stdin.setRawMode(true);
  const fd = openSync('/dev/tty', 'r');
  const buf = Buffer.alloc(1);
  let out = '';
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, 1, null);
      if (n === 0) break;
      const ch = buf.toString('utf8');
      if (ch === '\r' || ch === '\n') break;
      if (ch === '\u0003') throw new UnknotError('UK_POLICY_DENIED', 'cancelled');
      if (ch === '\u007f') out = out.slice(0, -1);
      else out += ch;
    }
  } finally {
    closeSync(fd);
    if (secret && process.stdin.isTTY) process.stdin.setRawMode(false);
    if (secret) writeSync(1, '\n');
  }
  return out;
}

export function output(value, { json = false, redactPatterns = [] } = {}) {
  const text = json ? `${JSON.stringify(value, null, 2)}\n` : typeof value === 'string' ? `${value.replace(/\n?$/, '\n')}` : `${JSON.stringify(value, null, 2)}\n`;
  process.stdout.write(redact(text, { extraPatterns: redactPatterns }).text);
}

const ID_COLUMNS = new Set(['id', 'from', 'to', 'src', 'dst']);
const NODE_ID = /^[a-z][a-z_]*:\S+$/;

/** Rows as aligned columns. Cells cap at 60 characters, except ids: the tail of an id is what tells two apart. */
/** The shallow-history notice, said once per map where it is seen (#78); `who` names a workspace member. */
export function historyNotice(history, who = '') {
  if (history?.unmeasured) process.stderr.write(`unknot: notice: ${who ? `${who}: ` : ''}${history.unmeasured}\n`);
}

export function table(rows, columns) {
  if (!rows.length) return '(none)';
  const text = (v) => String(v ?? '');
  const whole = (c, v) => ID_COLUMNS.has(c) || NODE_ID.test(text(v));
  const cell = (c, v) => (whole(c, v) ? text(v) : text(v).slice(0, 60));
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(c, r[c]).length)));
  const fmt = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  return [fmt(columns), fmt(widths.map((w) => '-'.repeat(w))), ...rows.map((r) => fmt(columns.map((c) => cell(c, r[c]))))].join('\n');
}

/** Use a deliberately open run, or claim a command run and end it when `fn` finishes. */
export async function withRun(ctx, cfg, command, { actor, scope = [], slice_id = null, campaign_id = null, persist = false }, fn) {
  const { abandonStaleRun, activeRun, startRun, endRun, setRunSlice } = await import('../state/runs.mjs');
  const { commandRunOwner } = await import('../state/run-owner.mjs');
  let keep = persist && !isHuman(actor);
  const { run, owned } = ctx.store.tx(() => {
    abandonStaleRun(ctx);
    const existing = activeRun(ctx.store);
    if (existing?.owner?.kind === 'process') {
      throw new UnknotError('UK_STATE_CONFLICT', `run ${existing.id} (${existing.command}) owns this project. Wait for it to finish or check unknot status.`, { run_id: existing.id });
    }
    // A map run from before owners were recorded (#378) can only be one a killed map left open: map never
    // keeps its run on purpose. Supersede it, so its counters do not charge this map.
    if (existing && !existing.owner && existing.command === 'map' && command === 'map' && !keep) {
      const run = startRun(ctx, {
        command, actor, scope, slice_id, campaign_id, session_id: agentSession(), config: cfg.config, configDigest: cfg.digest,
        supersede: true, owner: commandRunOwner(),
      });
      return { run, owned: true };
    }
    if (existing) {
      const run = slice_id && existing.slice_id !== slice_id
        ? setRunSlice(ctx, existing.id, slice_id, actor, { mode: cfg.config.mode }) : existing;
      return { run, owned: false };
    }
    const run = startRun(ctx, {
      command, actor, scope, slice_id, campaign_id, session_id: agentSession(), config: cfg.config, configDigest: cfg.digest,
      ...(keep ? {} : { owner: commandRunOwner() }),
    });
    return { run, owned: true };
  });
  if (!owned) {
    return fn(run);
  }
  const t0 = Date.now();
  let telemetry;
  let outcome = 'completed';
  try {
    telemetry = await import('../telemetry/otel.mjs');
    telemetry.configureTelemetry(cfg.config, { root: ctx.root });
    return await telemetry.withSpan('unknot.run', { 'unknot.command': command, 'unknot.mode': cfg.config.mode }, () => fn(run));
  } catch (err) {
    outcome = err?.code === 'UK_BUDGET_EXCEEDED' ? 'budget_exceeded' : 'failed';
    keep = false;
    throw err;
  } finally {
    try {
      telemetry?.metric('unknot.run.duration', Date.now() - t0, { 'unknot.outcome': outcome });
      telemetry?.metric('unknot.run.count', 1, { 'unknot.outcome': outcome });
      await telemetry?.flush();
    } finally {
      // An agent's apply keeps hook enforcement until the Stop hook ends the run.
      if (!keep) endRun(ctx, run.id, { outcome, actor });
    }
  }
}
