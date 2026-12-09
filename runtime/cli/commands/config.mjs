import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { UnknotError } from '../../core/errors.mjs';
import { validateArtifact } from '../../core/schema.mjs';
import { parseYAML, stringifyYAML } from '../../core/yaml.mjs';
import { appendEvent } from '../../state/ledger.mjs';
import { canonicalJSON, digest } from '../../core/canonical.mjs';
import { configAcceptanceStatement } from '../../core/statements.mjs';
import { approverSignature } from '../../policy/approvals.mjs';
import { acceptedConfigText, recordAcceptedConfig } from '../../policy/config.mjs';
import { clearSources, diffConfig, readSources, renderDiff, withoutGuidance } from '../../policy/config-diff.mjs';
import { output, prompt, requireHumanTTY } from '../util.mjs';
import { open, passkeySignature } from './_shared.mjs';

export async function run({ positional, flags }) {
  const sub = positional[0] ?? 'show';
  const { ctx, cfg, actor } = open(flags);
  if (sub === 'show') return output({ effective: cfg.config, digest: cfg.digest, acceptance: cfg.acceptance, notice: cfg.notice, sources: cfg.sources, org: cfg.org, adjustments: cfg.adjustments }, { json: true });
  if (sub === 'diff' || sub === 'accept') {
    // Accept the proposal from `unknot init` if there is one, else the current file (for
    // hand edits and merged changes, which stay inert until someone accepts them here).
    const fromProposal = existsSync(ctx.paths.proposedConfig);
    if (!fromProposal && !existsSync(ctx.paths.config)) throw new UnknotError('UK_NOT_FOUND', 'no .unknot/config.proposed.yaml or config.yaml; run unknot init');
    const proposedText = readFileSync(fromProposal ? ctx.paths.proposedConfig : ctx.paths.config, 'utf8');
    const proposed = parseYAML(proposedText);
    const v = validateArtifact('config', proposed);
    if (!v.valid) throw new UnknotError('UK_CONFIG_INVALID', `proposed config is invalid: ${v.errors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join('; ')}`);
    const currentExists = existsSync(ctx.paths.config);
    const currentConfig = currentExists ? parseYAML(readFileSync(ctx.paths.config, 'utf8')) ?? {} : {};
    const sources = fromProposal ? readSources(ctx.paths, proposedText) : null;
    if (sub === 'diff') return output(renderDiff(diffConfig(currentConfig, proposed, sources ?? (fromProposal ? null : { entries: {}, omitted: [] })), { currentExists }), { json: false });
    // `--detected-only` leaves out the lines inferred from repository guidance; the rest of the
    // accept path (human terminal, typed mode) is unchanged.
    let text = proposedText;
    let accepting = proposed;
    let dropped = [];
    if (flags.detected_only) {
      if (!sources) throw new UnknotError('UK_CONFIG_INVALID', '--detected-only needs the source record `unknot init` wrote with this proposal; run unknot config diff to see what is known, or accept without the flag');
      ({ proposed: accepting, dropped } = withoutGuidance(currentConfig, proposed, sources));
      if (dropped.length) text = stringifyYAML(accepting);
      const v2 = validateArtifact('config', accepting);
      if (!v2.valid) throw new UnknotError('UK_CONFIG_INVALID', `config without guidance lines is invalid: ${v2.errors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join('; ')}`);
    }
    // Accepting config can raise the mode; the spec forbids inferring that from language,
    // so it takes a person: at a terminal who types the mode back, or (#647) an approver of the
    // configuration already accepted confirming with their passkey on Unknot's page.
    const mode = accepting.mode ?? 'plan';
    const shown = `Proposed mode: ${mode}\n${dropped.length ? `(without ${dropped.length} line(s) inferred from guidance: ${dropped.map((d) => `${d.key} [${d.label}]`).join('; ')})\n` : ''}${text}`;
    let proof = null;
    if (flags.passkey) proof = await passkeyAcceptance(ctx, { approver: flags.as, text, accepting, mode, shown, sources, flags });
    else {
      requireHumanTTY('accepting configuration');
      output(shown);
      const typed = prompt(`Type the mode (${mode}) to accept: `);
      if (typed.trim() !== mode) throw new UnknotError('UK_POLICY_DENIED', 'confirmation did not match; nothing changed');
    }
    if (fromProposal) {
      // After a passkey wait the proposal file may have changed: write exactly what was signed.
      if (text === proposedText && !proof) renameSync(ctx.paths.proposedConfig, ctx.paths.config);
      else {
        writeFileSync(ctx.paths.config, text);
        rmSync(ctx.paths.proposedConfig, { force: true });
      }
      clearSources(ctx.paths);
    }
    const by = proof ? `human:${proof.approver}` : actor;
    const accepted = recordAcceptedConfig(ctx, text, by);
    appendEvent(ctx, { type: 'config.accepted', actor: by, payload: { mode, digest: accepted, ...(flags.detected_only && { detected_only: true, dropped: dropped.map((d) => d.key) }), ...(proof && { passkey: proof }) } });
    return output('accepted .unknot/config.yaml');
  }
  throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot config show|diff|accept [--detected-only] [--passkey --as <approver>]');
}

/**
 * `approver`'s passkey confirmation of accepting `text` (#647), verified. Only an approver with a
 * passkey in the configuration already accepted counts, so the first acceptance stays in a terminal.
 * The page shows the change against that accepted configuration (never the file on disk, which an
 * agent can write), and a change to `approvers` (who may approve, with which credential) is refused
 * here: it would let a proposal bring the credential that approves everything after it.
 */
async function passkeyAcceptance(ctx, { approver, text, accepting, mode, shown, sources, flags }) {
  if (!approver) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot config accept --passkey --as <approver>');
  const priorText = acceptedConfigText(ctx);
  const prior = priorText ? parseYAML(priorText) ?? {} : null;
  const reg = prior?.approvers?.[approver];
  if (!reg?.passkey) throw new UnknotError('UK_POLICY_DENIED', `${approver} has no passkey in the configuration already accepted; accept in a terminal with: unknot config accept`);
  if (canonicalJSON(prior.approvers ?? {}) !== canonicalJSON(accepting.approvers ?? {})) {
    throw new UnknotError('UK_POLICY_DENIED', 'this configuration changes approvers (who may approve, or with which key or passkey); accept that in a terminal with: unknot config accept');
  }
  const acceptance = { project_id: ctx.projectId, root: ctx.root, digest: digest(text), mode };
  const textOf = () => configAcceptanceStatement(acceptance, approver);
  const lines = [`Changes against the configuration accepted now (mode ${prior.mode ?? 'plan'}):`, renderDiff(diffConfig(prior, accepting, sources ?? { entries: {}, omitted: [] }), { currentExists: true }), '', shown];
  const signature = await passkeySignature(ctx, { config: { approvers: { [approver]: reg } } }, approver, { title: `Accept .unknot/config.yaml (mode ${mode})`, lines, statements: [{ body: acceptance, textOf }], flags });
  const { fingerprint } = approverSignature(ctx, { reg, approver, body: acceptance, textOf, signature });
  return { approver, key_fingerprint: fingerprint, signature, ledger_head: acceptance.ledger_head };
}
