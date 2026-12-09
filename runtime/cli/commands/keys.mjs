import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UnknotError } from '../../core/errors.mjs';
import { approverDir, generateApproverKey, keyFingerprint } from '../../core/keys.mjs';
import { passkeyFingerprint } from '../../core/webauthn.mjs';
import { output, prompt, requireHumanTTY } from '../util.mjs';

const USAGE = 'usage: unknot keys generate <approver-name> | passkey <approver-name>';

export async function run({ positional }) {
  const [sub, name] = positional;
  if (!['generate', 'passkey'].includes(sub) || !name) throw new UnknotError('UK_CONFIG_INVALID', USAGE);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new UnknotError('UK_CONFIG_INVALID', `bad approver name ${name}`);
  if (sub === 'passkey') return passkey(name);
  requireHumanTTY('generating an approver key');
  const p1 = prompt(`Passphrase for ${name}: `, { secret: true });
  const p2 = prompt('Repeat passphrase: ', { secret: true });
  if (p1 !== p2) throw new UnknotError('UK_CONFIG_INVALID', 'passphrases differ');
  const pub = generateApproverKey(name, p1);
  output(`Approver key created (${keyFingerprint(pub)}). Register it in .unknot/config.yaml:\n\napprovers:\n  ${name}:\n    roles: [code-owner]\n    public_key: |\n${pub.trim().split('\n').map((l) => `      ${l}`).join('\n')}\n`);
}

/**
 * Register a passkey for approver `name` (#647). Only from an interactive terminal: a credential an
 * agent registered (a virtual authenticator in a browser it drives) would let it sign approvals.
 */
async function passkey(name) {
  requireHumanTTY('registering a passkey');
  const { passkeyCeremony } = await import('../../approve/passkey-page.mjs');
  const { passkey: pk } = await passkeyCeremony({ mode: 'create', title: `Register a passkey for ${name}`, user: name, lines: [`Approver: ${name}`, 'Use Touch ID, Windows Hello or a security key you keep. Approvals will need it.'] });
  writeFileSync(join(approverDir(), `${name}.passkey.json`), `${JSON.stringify(pk, null, 2)}\n`, { mode: 0o644 });
  output([
    `Passkey registered (${passkeyFingerprint(pk)}). Add it to the approver in .unknot/config.yaml, then accept the configuration:`,
    '',
    'approvers:',
    `  ${name}:`,
    '    roles: [code-owner]',
    '    passkey:',
    `      credential_id: ${pk.credential_id}`,
    `      public_key: ${pk.public_key}`,
    `      alg: ${pk.alg}`,
    '',
    `Then approve from anywhere, the agent harness included: unknot approve <slice> --role <role> --as ${name} --passkey`,
  ].join('\n'));
}
