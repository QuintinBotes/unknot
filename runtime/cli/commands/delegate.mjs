// `unknot delegate approve --scope <glob> [--scope ...] --as <approver> [--role R] [--base <branch>] [--campaign CMP-id]
//    [--kinds deletion,refactor,tests] [--max-risk low|medium] [--max-files N] [--max-lines N] [--expires 72h]`
// `unknot delegate status [DG-id]`, `unknot delegate revoke <DG-id> --reason "..."`
// A delegation is one signed approval of bounds (see policy/delegations.mjs). Approving and revoking
// are a person's, in a terminal; status is read-only.

import { UnknotError } from '../../core/errors.mjs';
import { loadApproverKey } from '../../core/keys.mjs';
import { DELEGATION_DEFAULTS, allDelegations, coverageProblems, delegatedSlices, delegationRole, delegationValidity, draftDelegation, getDelegation, recordDelegation, revokeDelegation } from '../../policy/delegations.mjs';
import { output, prompt, requireHumanTTY, table } from '../util.mjs';
import { delegationStatement } from '../../core/statements.mjs';
import { open, passkeySignature } from './_shared.mjs';

export const USAGE = 'usage: unknot delegate approve --scope <glob> --as <approver> [--role <role>] [--base <branch>] [--campaign <CMP-id>] [--kinds deletion,refactor,tests] [--max-risk low|medium] [--max-files N] [--max-lines N] [--expires 72h] | status [DG-id] | revoke <DG-id> --as <approver> [--reason "..."]';

const int = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new UnknotError('UK_CONFIG_INVALID', `--${name} needs a positive whole number`);
  return n;
};
const list = (v) => (v === undefined ? undefined : [v].flat().flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean));

async function approve(flags) {
  if (!flags.passkey) requireHumanTTY('signing a delegation');
  const approver = flags.as;
  const scope = list(flags.scope);
  if (!approver || !scope?.length) throw new UnknotError('UK_CONFIG_INVALID', USAGE);
  const { ctx, cfg } = open(flags);
  const reg = cfg.config.approvers?.[approver];
  if (!reg) throw new UnknotError('UK_POLICY_DENIED', `${approver} is not a registered approver in .unknot/config.yaml`);
  const role = delegationRole(cfg.config, reg.roles ?? [], { role: flags.role ?? null, maxRisk: flags.max_risk ?? flags['max-risk'] ?? DELEGATION_DEFAULTS.max_risk });
  const delegation = draftDelegation(ctx, {
    cfg,
    scope,
    role,
    baseBranch: flags.base ?? null,
    campaignId: flags.campaign ?? null,
    kinds: list(flags.kinds),
    maxRisk: flags.max_risk ?? flags['max-risk'],
    maxFiles: int(flags.max_files ?? flags['max-files'], 'max-files'),
    maxLines: int(flags.max_lines ?? flags['max-lines'], 'max-lines'),
    expiry: flags.expires ?? cfg.config.approvals.expiry ?? DELEGATION_DEFAULTS.expiry,
  });
  // The open slices these bounds would cover today; later slices inside them are covered too.
  const open_ = ctx.store.all("SELECT * FROM slices WHERE state = 'AWAITING_APPROVAL' ORDER BY id").map((r) => ({ ...r, body: JSON.parse(r.body) }));
  const covered = open_.filter((s) => !coverageProblems(ctx, { body: delegation }, s, cfg.config).length);
  const summary = [
    `Delegation as ${approver} / ${role}`,
    `Scope: ${delegation.scope.join(', ')}${delegation.campaign_id ? ` (campaign ${delegation.campaign_id} only)` : ''}`,
    `Base branch: ${delegation.base_branch} (a slice's baseline must be in its history)`,
    `Kinds: ${delegation.kinds.join(', ')}; risk at most ${delegation.max_risk}; each patch within ${delegation.max_changed_files} files and ${delegation.max_diff_lines} lines`,
    'Until it expires or you revoke it, the agent may apply any slice inside these bounds without asking you per slice,',
    'and Unknot accepts its change against this signature when every proof obligation passed by a machine verdict.',
    'Anything a person must attest, anything outside the bounds, and any config change falls back to your own approvals.',
    '',
    covered.length ? `Open slices it covers now: ${covered.map((s) => s.id).join(', ')}` : 'No open slice is inside these bounds yet.',
    `Policy digest: ${delegation.policy_digest}`,
    `Expires: ${delegation.expires_at}`,
  ];
  output(summary.join('\n'));
  let key;
  let signature;
  if (flags.passkey) signature = await passkeySignature(ctx, cfg, approver, { title: `Sign a delegation as ${approver}`, lines: summary, statements: [{ body: delegation, textOf: () => delegationStatement(delegation, approver) }], flags });
  else {
    if (prompt('Type delegate to sign this delegation: ').trim() !== 'delegate') throw new UnknotError('UK_POLICY_DENIED', 'confirmation did not match; nothing recorded');
    key = loadApproverKey(approver, prompt(`Passphrase for ${approver}: `, { secret: true }));
    process.stderr.write(`key unlocked for ${approver}\n`);
  }
  const row = recordDelegation(ctx, { config: cfg.config, delegation, approver, privateKey: key, signature, actor: `human:${approver}` });
  output(`Recorded ${row.id}. Revoke it any time with: unknot delegate revoke ${row.id} --as ${approver} --reason "..."`);
}

function status(positional, flags) {
  const { ctx, cfg } = open(flags);
  const id = positional[1];
  const rows = (id ? [getDelegation(ctx, id)] : allDelegations(ctx));
  const bySlice = delegatedSlices(ctx);
  const view = rows.map((d) => {
    const problems = delegationValidity(d, cfg, ctx);
    const slices = Object.entries(bySlice).filter(([, v]) => v === d.id).map(([s]) => `${s}:${ctx.store.get('SELECT state FROM slices WHERE id = ?', s)?.state ?? '?'}`);
    return { id: d.id, approver: `${d.approver}/${d.body.role}`, valid: problems.length ? `no (${problems.join('; ')})` : 'yes', scope: d.body.scope.join(',') + (d.body.campaign_id ? ` in ${d.body.campaign_id}` : ''), base: d.body.base_branch ?? '—', kinds: d.body.kinds.join(','), risk: d.body.max_risk, caps: `${d.body.max_changed_files}f/${d.body.max_diff_lines}l`, expires: d.body.expires_at, slices: slices.join(' ') };
  });
  if (flags.json) return output(view, { json: true });
  output(view.length ? table(view, ['id', 'approver', 'valid', 'scope', 'base', 'kinds', 'risk', 'caps', 'expires', 'slices']) : 'No delegations.');
}

export async function run({ positional, flags }) {
  const sub = positional[0] ?? 'status';
  if (sub === 'approve') return approve(flags);
  if (sub === 'status') return status(positional, flags);
  if (sub === 'revoke') {
    requireHumanTTY('revoking a delegation');
    if (!positional[1] || !flags.as) throw new UnknotError('UK_CONFIG_INVALID', USAGE);
    const { ctx, cfg, actor } = open(flags);
    getDelegation(ctx, positional[1]);
    // The revocation is signed into the ledger with the person's key, so it cannot be quietly undone (#506).
    const key = loadApproverKey(flags.as, prompt(`Passphrase for ${flags.as}: `, { secret: true }));
    process.stderr.write(`key unlocked for ${flags.as}\n`);
    const d = revokeDelegation(ctx, positional[1], { reason: flags.reason ?? null, actor, approver: flags.as, privateKey: key, config: cfg.config });
    return output(`Revoked ${d.id}. Slices already started under it need a person's change approval; new ones need their own plan approval.`);
  }
  throw new UnknotError('UK_CONFIG_INVALID', USAGE);
}
