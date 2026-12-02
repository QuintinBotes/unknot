// /unknot:status — campaigns, slices, approvals, blockers and stale evidence.

import { tempoSnapshot } from '../../graph/tempo-import.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { estimateCampaign, settledRatios } from '../../learn/estimate.mjs';
import { head } from '../../apply/git.mjs';
import { checkoutNote, checkoutNotice } from '../../graph/checkout.mjs';
import { reapprovalSlices, staleSlices } from '../../plan/staleness.mjs';
import { waitingProposal } from '../../policy/config.mjs';
import { delegatedSlices } from '../../policy/delegations.mjs';
import { humanSteps } from '../../policy/human-steps.mjs';
import { provenDeletion } from '../../policy/proven.mjs';
import { activeRun } from '../../state/runs.mjs';
import { output, table } from '../util.mjs';
import { readMappedScopes } from '../../graph/mapped-scopes.mjs';
import { open, requireCampaign, runOwnerWarning } from './_shared.mjs';

/** One line on the identifier-like string constants in the graph: how many, of which sub-kinds, and what was cut. */
export const constantsLine = (c) => `Constants: ${c.nodes} identifier-like string nodes (${Object.entries(c.by_subkind).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}; sub-kinds inferred)${c.dropped_by_repo_cap ? `; ${c.dropped_by_repo_cap} more cut by the repository cap` : ''}${c.files_capped ? `; ${c.files_capped} file(s) cut by the per-file cap` : ''}`;

export async function run({ flags, positional = [] }, { unknotOnPath } = {}) {
  const { ctx, config, cfg, abandonedRun } = open(flags, { readOnly: flags.read_only === true });
  if (flags.estimate) {
    if (positional.length !== 1) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot status <campaign> --estimate');
    const [id] = positional;
    requireCampaign(ctx, id);
    const slices = ctx.store.all('SELECT body FROM slices WHERE campaign_id = ? ORDER BY id', id).map((s) => JSON.parse(s.body));
    const ratios = settledRatios(ctx.store, new Set(slices.map((s) => s.id)), config.estimates);
    const report = estimateCampaign(id, slices, config.estimates, ratios);
    if (flags.json) return output(report, { json: true });
    return output([
      `${id} · ${report.basis} · reviewer-hours`, report.formula,
      ...(report.caveat ? [report.caveat, `Local scale: ${report.scale}`] : []),
      Object.entries(report.factors).map(([key, value]) => `${key}=${value}`).join(', '),
      ...report.slices.map((s) => `${s.id}  ${s.low}–${s.high} reviewer-hours (${s.planned_files} files, ${s.diff_line_budget}-line budget, ${s.risk} risk)`),
      `Total: ${report.total.low}–${report.total.high} reviewer-hours`,
    ].join('\n'));
  }
  if (positional[0]) requireCampaign(ctx, positional[0]);
  const now = new Date().toISOString();
  const run = activeRun(ctx.store);
  const runWarning = runOwnerWarning(run, abandonedRun);
  const mapped = ctx.store.meta('mapped_commit');
  const current = head(ctx.root);
  // The delegation (#496) a slice was started under, so a reader sees whose signature it relied on.
  const delegated = delegatedSlices(ctx);
  const slices = ctx.store.all('SELECT id, campaign_id, state, risk, updated_at FROM slices ORDER BY id').map((s) => (delegated[s.id] ? { ...s, delegation: delegated[s.id] } : s));
  const campaigns = ctx.store.all('SELECT id, status, body FROM campaigns ORDER BY id').map((c) => ({ id: c.id, status: c.status, objective: JSON.parse(c.body).objective }));
  const findings = ctx.store.all('SELECT status, COUNT(*) AS n FROM findings GROUP BY status');
  const expired = ctx.store.get('SELECT COUNT(*) AS n FROM facts WHERE expires_at IS NOT NULL AND expires_at < ?', now).n;
  const stale = ctx.store.all("SELECT slice_id, COUNT(*) AS n FROM approvals WHERE revoked_at IS NULL AND expires_at < ? GROUP BY slice_id", now);
  const open_obligations = ctx.store.all("SELECT slice_id, COUNT(*) AS n FROM proof_obligations WHERE status IN ('open','inconclusive','fail') GROUP BY slice_id");
  let mappedCheckout = null;
  try {
    mappedCheckout = JSON.parse(ctx.store.meta('mapped_checkout') ?? 'null');
  } catch {
    // older store
  }
  const behindNote = checkoutNotice(mappedCheckout) ?? (mappedCheckout ? checkoutNote(mappedCheckout) : null);
  let constants = null;
  try {
    constants = JSON.parse(ctx.store.meta('constants') ?? 'null');
  } catch {
    // older store
  }
  // Open slices that are proven deletions, with why; the others with what stands in the way.
  const proven = { qualifying: [], not_qualifying: [] };
  for (const s of slices.filter((x) => !['ACCEPTED', 'ABANDONED', 'ROLLED_BACK'].includes(x.state))) {
    const row = ctx.store.get('SELECT body FROM slices WHERE id = ?', s.id);
    const v = provenDeletion(ctx, { id: s.id, body: JSON.parse(row.body) }, { config });
    if (v.qualifies) proven.qualifying.push({ id: s.id, reasons: v.reasons });
    else proven.not_qualifying.push({ id: s.id, problems: v.problems });
  }
  const scopes = readMappedScopes(ctx.store);
  const forYou = humanSteps(ctx, cfg, { checkCli: true, ...(unknotOnPath === undefined ? {} : { unknotOnPath }) });
  const held = new Set(forYou.held.map((h) => h.slice));
  const tempo = tempoSnapshot(ctx.store).entry?.summary;
  const status = {
    ...(tempo && { tempo }),
    mode: config.mode,
    config_acceptance: cfg.acceptance,
    active_run: run ? { id: run.id, command: run.command, started_at: run.started_at, slice: run.slice_id, ...(!abandonedRun && runWarning) } : null,
    ...(abandonedRun && { abandoned_run: { id: abandonedRun.id, command: abandonedRun.command, outcome: abandonedRun.outcome, detail: runWarning.detail } }),
    graph: { generation: ctx.store.meta('generation'), mapped_commit: mapped || null, head: current, stale: Boolean(mapped && current && mapped !== current), checkout: mappedCheckout, ...(scopes && { scope: scopes }), ...(constants && { constants }) },
    findings: Object.fromEntries(findings.map((f) => [f.status, f.n])),
    campaigns,
    slices,
    blockers: slices.filter((s) => s.state.startsWith('BLOCKED') || s.state === 'NEEDS_REPLAN' || s.state === 'VERIFICATION_FAILED'),
    awaiting_approval: slices.filter((s) => (s.state === 'AWAITING_APPROVAL' || s.state === 'REVIEW_READY') && !held.has(s.id)).map((s) => s.id),
    open_obligations,
    proven_deletion: proven,
    stale_evidence: { expired_runtime_facts: expired, expired_approvals: stale, slices: staleSlices(ctx), reapproval: reapprovalSlices(ctx) },
    proposal_waiting: waitingProposal(ctx),
    for_you: forYou,
  };
  if (flags.json) return output(status, { json: true });
  const lines = [
    `Mode: ${status.mode}${run ? ` · active run ${run.id} (${run.command})` : ''}${cfg.notice ? `\nConfig: ${cfg.notice}` : ''}`,
    ...(runWarning ? [runWarning.detail] : []),
    `Graph: generation ${status.graph.generation ?? '—'} at ${mapped?.slice(0, 12) || '—'}${status.graph.stale ? ` (STALE: HEAD is ${current?.slice(0, 12)}; run unknot map)` : ''}`,
    ...(scopes ? [`Covers: ${scopes.whole ? 'the whole repository' : scopes.scopes.join(', ')}`] : []),
    ...(constants ? [constantsLine(constants)] : []),
    `Findings: ${Object.entries(status.findings).map(([k, v]) => `${v} ${k}`).join(', ') || 'none (run unknot diagnose)'}`,
    '',
    'Campaigns:',
    table(campaigns, ['id', 'status', 'objective']),
    '',
    'Slices:',
    table(slices, ['id', 'campaign_id', 'state', 'risk', ...(Object.keys(delegated).length ? ['delegation'] : [])]),
  ];
  if (tempo) lines.push(tempo.source + ' collected ' + tempo.collected_at + ', expires ' + tempo.expires_at + (tempo.partial ? ' (partial coverage)' : ''));
  if (proven.qualifying.length || proven.not_qualifying.length) {
    lines.push('', 'Proven deletions (one approval from approvals.proven_deletion; a person still signs at a terminal):');
    for (const q of proven.qualifying) lines.push(`  ${q.id}: proven deletion: yes (${q.reasons.join('; ')})`);
    for (const q of proven.not_qualifying) lines.push(`  ${q.id}: proven deletion: no (${q.problems.join('; ')})`);
  }
  if (status.awaiting_approval.length) lines.push('', `Awaiting human approval: ${status.awaiting_approval.join(', ')} (see the block at the end)`);
  if (forYou.held.length) {
    lines.push('', 'Not offered for approval (apply would refuse them; they stay plans):');
    for (const h of forYou.held) lines.push(h.plan_only ? `  ${h.slice}: ${h.plan_only}` : `  ${h.slice}: waits on evidence: ${h.waits_on_evidence}`);
  }
  for (const s of status.stale_evidence.slices) lines.push(`Stale evidence: slice ${s.slice_id} was planned from ${s.findings.map((f) => f.finding_id).join(', ')}, no longer reported by the current map; re-plan or abandon it.`);
  for (const s of status.stale_evidence.reapproval) lines.push(`Needs re-approval: slice ${s.slice_id}: ${s.reason}; its approvals no longer hold (unknot slice ${s.slice_id} shows the conventions).`);
  if (expired) lines.push(`Stale evidence: ${expired} runtime/plan facts past their TTL; re-import evidence.`);
  if (behindNote) lines.push(`Graph: ${behindNote}`);
  if (status.proposal_waiting) lines.push(`A newer configuration proposal is waiting (${status.proposal_waiting.path}, differs in ${status.proposal_waiting.differs.join(', ')}); it is not in force until a person reviews and accepts it (see the block at the end)`);
  if (status.for_you.text) lines.push('', status.for_you.text);
  output(lines.join('\n'));
}
