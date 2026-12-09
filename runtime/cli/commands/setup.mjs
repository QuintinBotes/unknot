// `unknot setup [--as <name>] [--key] [--roles r1,r2]` (#647): the one terminal step. It proposes a
// configuration if there is none, registers the person as an approver (a passkey by default, or an
// Ed25519 key with --key), writes them into the proposal and accepts it. Afterwards approvals,
// lanes, delegations, attestations and later config changes can be confirmed from the agent
// harness with the passkey.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UnknotError } from '../../core/errors.mjs';
import { approverDir, generateApproverKey } from '../../core/keys.mjs';
import { parseYAML, stringifyYAML } from '../../core/yaml.mjs';
import { acceptedConfigText } from '../../policy/config.mjs';
import { DEFAULT_CONFIG } from '../../policy/defaults.mjs';
import { defaultName } from '../../policy/human-steps.mjs';
import { output, prompt, requireHumanTTY } from '../util.mjs';
import { open } from './_shared.mjs';

/** Every role the approval rules name, so one person can approve each risk level. */
export function setupRoles(proposal) {
  const rules = { ...DEFAULT_CONFIG.approvals, ...proposal?.approvals };
  return [...new Set(['low', 'medium', 'high', 'critical'].flatMap((r) => rules[r] ?? []))].filter((r) => r !== 'any-approver');
}

/**
 * `proposal` with approver `name` holding `roles` and only `credential` ({ passkey } or
 * { public_key }): a key or passkey already under that name is dropped, since anyone could have
 * written it into the proposal; registering both is `unknot keys` and a config change.
 */
export function withApprover(proposal, name, roles, credential) {
  const approvers = { ...proposal.approvers };
  const { public_key, passkey, ...had } = approvers[name] ?? {};
  approvers[name] = { ...had, roles: [...new Set([...(had.roles ?? []), ...roles])], ...credential };
  return { ...proposal, approvers };
}

/** Approvers in `proposal` other than `name` that the accepted configuration does not have. */
export function newApprovers(proposal, accepted, name) {
  return Object.keys(proposal?.approvers ?? {}).filter((a) => a !== name && !(a in (accepted?.approvers ?? {})));
}

export async function run({ flags }) {
  requireHumanTTY('setting up Unknot');
  const name = flags.as ?? defaultName();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new UnknotError('UK_CONFIG_INVALID', `bad approver name ${name}; pass --as <name>`);
  let { ctx } = open(flags);
  if (!existsSync(ctx.paths.proposedConfig) && !existsSync(ctx.paths.config)) {
    output('No configuration yet: proposing one from the project.');
    await (await import('./init.mjs')).run({ flags });
    ({ ctx } = open(flags));
  }
  const path = existsSync(ctx.paths.proposedConfig) ? ctx.paths.proposedConfig : ctx.paths.config;
  const proposal = parseYAML(readFileSync(path, 'utf8')) ?? {};
  const roles = flags.roles ? String(flags.roles).split(',').map((r) => r.trim()).filter(Boolean) : setupRoles(proposal);

  let credential;
  if (flags.key) {
    const p1 = prompt(`Passphrase for ${name}: `, { secret: true });
    if (prompt('Repeat passphrase: ', { secret: true }) !== p1) throw new UnknotError('UK_CONFIG_INVALID', 'passphrases differ');
    credential = { public_key: generateApproverKey(name, p1) };
  } else {
    const { passkeyCeremony } = await import('../../approve/passkey-page.mjs');
    const { passkey } = await passkeyCeremony({ mode: 'create', title: `Register a passkey for ${name}`, user: name, lines: [`Approver: ${name}`, `Roles: ${roles.join(', ')}`, 'Use Touch ID, Windows Hello or a security key you keep. Approvals will need it.', 'No browser passkey? Run unknot setup --key for a passphrase key instead.'] });
    writeFileSync(join(approverDir(), `${name}.passkey.json`), `${JSON.stringify(passkey, null, 2)}\n`, { mode: 0o644 });
    credential = { passkey };
  }
  writeFileSync(ctx.paths.proposedConfig, stringifyYAML(withApprover(proposal, name, roles, credential)));
  output(`${name} is in the proposal as an approver (${roles.join(', ')}). Review and accept it:`);
  const prior = acceptedConfigText(ctx);
  const others = newApprovers(proposal, prior ? parseYAML(prior) : null, name);
  if (others.length) output(`Warning: the proposal also adds approver(s) ${others.join(', ')}. Anyone listed can approve; decline below unless you added them.`);
  await (await import('./config.mjs')).run({ positional: ['accept'], flags: { ...flags, passkey: undefined, as: undefined } });
  output(flags.key
    ? `Set up. Approve in a terminal with: unknot approve <slice> --role <role> --as ${name}`
    : `Set up. From now on Claude can start approvals with --passkey and you confirm with your passkey on the page it opens; no terminal needed. Try: /unknot:plan, then approve when asked.`);
}
