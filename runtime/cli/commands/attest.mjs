// `unknot attest <PO-id> --result pass|fail --note "..." --as <approver>` (human only).

import { UnknotError } from '../../core/errors.mjs';
import { canonicalJSON } from '../../core/canonical.mjs';
import { loadApproverKey } from '../../core/keys.mjs';
import { attest, attestationBody } from '../../verify/verify.mjs';
import { output, prompt, requireHumanTTY, withRun } from '../util.mjs';
import { open, passkeySignature } from './_shared.mjs';

/** What the obligation asks a person to confirm, from its stored body. */
function obligationText(o) {
  try {
    return JSON.parse(o.body).description ?? o.kind;
  } catch {
    return o.kind;
  }
}

export async function run({ positional, flags }) {
  // With --passkey the person confirms on Unknot's page (#647), so it also runs from the agent harness.
  if (!flags.passkey) requireHumanTTY('attesting an obligation');
  const [id] = positional;
  if (!id || !['pass', 'fail'].includes(flags.result) || !flags.note || !flags.as) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot attest <PO-id> --result pass|fail --note "..." --as <approver>');
  const { ctx, cfg, actor } = open(flags);
  const what = { cfg, obligationId: id, result: flags.result, note: flags.note, approver: flags.as };
  let key;
  let signature;
  let signedAt;
  if (flags.passkey) {
    const { o, slice, body } = attestationBody(ctx, what);
    const lines = [`Attesting ${o.id} (${o.kind}) of ${slice.id}: ${flags.result}`, `Obligation: ${obligationText(o)}`, `Objective: ${slice.body.objective}`, `Diff: ${slice.diff_hash}`, `Note: ${flags.note}`];
    output(lines.join('\n'));
    signature = await passkeySignature(ctx, cfg, flags.as, { title: `Attest ${o.id}: ${flags.result}`, lines, statements: [{ body, textOf: () => canonicalJSON(body) }], flags });
    signedAt = body.ledger_head;
  } else key = loadApproverKey(flags.as, prompt(`Passphrase for ${flags.as}: `, { secret: true }));
  const rec = await withRun(ctx, cfg, 'verify', { actor: flags.passkey ? `human:${flags.as}` : actor }, (r) => attest(ctx, { ...what, run: r, privateKey: key, signature, signedAt }));
  output(`Attested ${id}: ${rec.verdict} (${rec.id}). Run unknot verify <slice> to re-evaluate the slice.`);
}
