// The steps only a person can do, as one ready-to-paste block. `unknot status` and the MCP
// `status` tool print it, and the human-only refusal points to it. This only builds text: every
// step it lists still needs a TTY and a passphrase in the person's own terminal.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { canonicalJSON } from '../core/canonical.mjs';
import { parseYAML } from '../core/yaml.mjs';
import { cliPath } from '../cli/util.mjs';
import { applyHold } from '../plan/next.mjs';
import { activeRun } from '../state/runs.mjs';
import { acceptedConfigText } from './config.mjs';

export const HUMAN_BLOCK_HEADING = 'For you, in your own terminal:';

/**
 * Whether `unknot` resolves on a login shell's PATH: true, false, or null when that could not be
 * found out (no shell, a timeout, a shell that refused). Unknown is never reported as missing.
 */
export function loginShellHasUnknot({ shell = process.env.SHELL, timeoutMs = 3000, spawn = spawnSync } = {}) {
  if (!shell) return null;
  try {
    const r = spawn(shell, ['-lc', 'command -v unknot'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.error || r.signal || r.status === null || r.status === undefined) return null;
    const found = Boolean(String(r.stdout ?? '').trim());
    if (r.status === 0) return found;
    // `command -v` exits 1 with no output for a missing command; any other status is unknown.
    return r.status === 1 && !found ? false : null;
  } catch {
    return null;
  }
}

export function defaultName() {
  try {
    return userInfo().username.replace(/[^A-Za-z0-9._-]/g, '_') || '<your-name>';
  } catch {
    return '<your-name>';
  }
}

/**
 * @param {object} ctx project context
 * @param {{config: object, acceptance?: string}} cfg loaded configuration
 * @param {{unknotOnPath?: boolean|null, checkCli?: boolean}} [opts] `unknotOnPath` injects the PATH check (true, false, null = unknown); `checkCli` runs it even with nothing else to do, so a missing CLI is listed (status)
 * @returns {{heading: string, steps: {step: string, commands: string[], note?: string}[], text: string|null}}
 */
let pathCheck = null; // { at, value }: the login-shell check, kept for ten minutes in long-lived processes

function proposalListsRepositories(ctx) {
  try {
    return (parseYAML(readFileSync(ctx.paths.proposedConfig, 'utf8'))?.workspace?.repositories ?? []).length > 0;
  } catch {
    return false;
  }
}

export function humanSteps(ctx, cfg, { unknotOnPath, checkCli = false } = {}) {
  const steps = [];
  const proposal = existsSync(ctx.paths.proposedConfig);
  if (proposal || ['unaccepted', 'changed', 'invalid'].includes(cfg.acceptance)) {
    const workspace = proposal && !(cfg.config.workspace?.repositories ?? []).length && proposalListsRepositories(ctx);
    // An approver with a passkey in the configuration already accepted can accept inside the agent harness (#647).
    // Not for a change to approvers: that is accepted in a terminal.
    const prior = acceptedConfigText(ctx);
    const priorApprovers = prior ? parseYAML(prior)?.approvers ?? {} : null;
    let next = null;
    try {
      next = parseYAML(readFileSync(proposal ? ctx.paths.proposedConfig : ctx.paths.config, 'utf8'))?.approvers ?? {};
    } catch {
      // unreadable: no harness command
    }
    const keyed = priorApprovers && next && canonicalJSON(priorApprovers) === canonicalJSON(next) ? Object.entries(priorApprovers).filter(([, r]) => r?.passkey).map(([a]) => a) : [];
    steps.push({
      step: 'accept_config', commands: ['unknot config diff', 'unknot config accept'],
      note: `${workspace ? 'review the proposal, then accept it: it lists workspace repositories, and `unknot workspace list` and `map` need it accepted' : proposal ? 'review the proposal, then accept it' : 'review the configuration file, then accept it'}${keyed.length ? '; or Claude starts it with --passkey and you confirm with your passkey on the page it opens' : ''}`,
      ...(keyed.length && { harness_commands: [`unknot config accept --passkey --as ${keyed[0]}`] }),
    });
  }
  const approvers = cfg.config.approvers ?? {};
  const name = defaultName();
  if (!Object.keys(approvers).length) {
    steps.push({ step: 'register_approver', commands: [`unknot setup --as ${name}`], note: 'registers a passkey (or --key for a passphrase key), adds you as an approver and accepts the configuration, in one step' });
  }
  const held = [];
  for (const s of ctx.store.all("SELECT id, campaign_id, state, risk, body FROM slices WHERE state IN ('AWAITING_APPROVAL', 'REVIEW_READY') ORDER BY id")) {
    let body = null;
    try {
      body = JSON.parse(s.body);
    } catch {
      // unreadable body: fall back to a placeholder role
    }
    // An approval apply would never use is not asked for (#178); a patched slice is past those checks.
    const hold = body && s.state === 'AWAITING_APPROVAL' && applyHold(ctx, { ...s, body }, cfg.config);
    if (hold) {
      held.push({ slice: s.id, ...hold });
      continue;
    }
    let roles = body?.approvals ?? [];
    if (!roles.length) roles = ['<role>'];
    const who = roles.map((role) => [role, Object.keys(approvers).find((a) => approvers[a].roles?.includes(role)) ?? name]);
    // An approver with a passkey can confirm inside the agent harness (#647): the agent starts it, the person taps.
    // A low-risk plan is approved through to its change by default (#647): one approval per slice;
    // the command falls back to the plan alone, and says why, when the slice does not qualify.
    const through = s.state === 'AWAITING_APPROVAL' && s.risk === 'low' && who.length === 1 ? ' --through-change' : '';
    const harness = who.filter(([, a]) => approvers[a]?.passkey).map(([role, a]) => `unknot approve ${s.id} --role ${role} --as ${a}${through} --passkey`);
    steps.push({
      step: 'approve_slice',
      slice: s.id,
      commands: who.map(([role, a]) => `unknot approve ${s.id} --role ${role} --as ${a}${through}`),
      ...(harness.length && { harness_commands: harness, note: 'or Claude starts it with --passkey and you confirm with your passkey on the page it opens' }),
    });
  }
  const run = activeRun(ctx.store);
  if (run) steps.push({ step: 'end_run', run: run.id, commands: [`unknot run end ${run.id}`], note: 'only if it is stuck: a /unknot command\'s run ends with its turn' });
  // Whether `unknot` resolves in a login shell matters only when there is something to run; the
  // check starts a login shell, so it runs then, at most every ten minutes.
  if (steps.length || checkCli) {
    if (unknotOnPath === undefined) {
      if (!pathCheck || Date.now() - pathCheck.at > 600_000) pathCheck = { at: Date.now(), value: loginShellHasUnknot() };
      unknotOnPath = pathCheck.value;
    }
    if (unknotOnPath === false) steps.unshift({ step: 'install_cli', commands: [`node ${cliPath()} cli install`], note: 'puts `unknot` on your PATH; open a new terminal afterwards' });
  }
  const text = steps.length
    ? [HUMAN_BLOCK_HEADING, ...steps.flatMap((s) => [...s.commands.map((c) => `  ${c}`), ...(s.note ? [`    # ${s.note}`] : [])])].join('\n')
    : null;
  return { heading: HUMAN_BLOCK_HEADING, steps, text, held };
}
