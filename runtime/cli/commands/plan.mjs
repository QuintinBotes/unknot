// /unknot:plan "<objective>" --from DEC-xxxx | --findings F-1,F-2 | --proposal file.json
// `unknot plan show <CMP-id>` prints a campaign with its slices.

import { readFileSync } from 'node:fs';
import { UnknotError } from '../../core/errors.mjs';
import { modeRank } from '../../policy/defaults.mjs';
import { patternOutcomes } from '../../learn/metrics.mjs';
import { createCampaign } from '../../plan/campaign.mjs';
import { humanCommand, output, table, withRun } from '../util.mjs';
import { open } from './_shared.mjs';

export async function run({ positional, flags }) {
  const { ctx, cfg, config, actor } = open(flags);
  if (positional[0] === 'show') {
    const row = ctx.store.get('SELECT body FROM campaigns WHERE id = ?', positional[1]);
    if (!row) throw new UnknotError('UK_NOT_FOUND', `no campaign ${positional[1]}`);
    const c = JSON.parse(row.body);
    const { sliceStanding, laneLine, provenLine } = await import('../../policy/lanes.mjs');
    const slices = ctx.store.all('SELECT id, campaign_id, state, risk, body FROM slices WHERE campaign_id = ? ORDER BY id', c.id).map((s) => {
      const body = JSON.parse(s.body);
      const st = sliceStanding({ ...s, body }, config, ctx);
      return { id: s.id, state: s.state, risk: s.risk, objective: body.objective, risk_reasons: st.risk_reasons, approvals: st.approvals.roles, lane: st.lane, proven_deletion: st.proven_deletion, plan_only: st.plan_only };
    });
    const why = slices.map((s) => `  ${s.id} ${s.risk}: ${s.risk_reasons.join('; ')}; approvals ${s.approvals.join('+')}; ${s.plan_only ? `${s.plan_only}; ` : ''}${laneLine(s)}${s.proven_deletion ? `; ${provenLine(s)}` : ''}`);
    return output(flags.json ? { campaign: c, slices } : `${c.id}: ${c.objective}\nselected ${c.selected} (alternatives: ${c.alternatives.filter((a) => a !== c.selected).join(', ')})\n\n${table(slices, ['id', 'state', 'risk', 'objective'])}\n\nWhy each risk, and whether a lane can cover it:\n${why.join('\n')}`, { json: flags.json });
  }
  if (modeRank(config.mode) < modeRank('plan')) throw new UnknotError('UK_POLICY_DENIED', `mode ${config.mode} does not permit writing plans; a human sets mode: plan in .unknot/config.yaml`);
  const fromUpgrade = flags.from_upgrade;
  if (fromUpgrade && (flags.proposal || flags.from || flags.findings || flags.scope)) throw new UnknotError('UK_SCHEMA_INVALID', '--from-upgrade uses the complete assessed project graph and is a separate plan source.');
  const objective = positional.join(' ');
  const proposal = flags.proposal ? JSON.parse(readFileSync(flags.proposal, 'utf8')) : null;
  const res = await withRun(ctx, cfg, 'plan', { actor }, () =>
    createCampaign(ctx, { config, actor, objective, fromUpgrade: fromUpgrade && (flags.target ?? true), decomposition: flags.from ?? null, findings: flags.findings ? String(flags.findings).split(',') : null, proposal, scope: flags.scope ? String(flags.scope).split(',') : [] }),
  );
  const { sliceStanding, laneLine, provenLine } = await import('../../policy/lanes.mjs');
  const standing = (body) => sliceStanding({ id: body.id, campaign_id: res.campaign.id, state: 'AWAITING_APPROVAL', risk: body.risk, body }, config, ctx);
  // Each slice's pattern cards with the success rate of past slices that applied them, once there are 3 (#529).
  const outcomes = patternOutcomes(ctx);
  const track = res.slices.flatMap((s) => (s.patterns ?? []).filter((p) => outcomes.get(p)?.slices >= 3).map((p) => ({ slice: s.id, pattern: p, ...outcomes.get(p) })));
  if (flags.json) return output({ ...res, standing: Object.fromEntries(res.slices.map((s) => [s.id, standing(s)])), pattern_outcomes: track }, { json: true });
  output([
    `Created ${res.campaign.id}: ${res.campaign.objective}`,
    `Selected: ${res.campaign.selected}; alternatives considered: ${res.campaign.alternatives.filter((a) => a !== res.campaign.selected).join(', ')}`,
    '',
    table(res.slices.map((s) => ({ id: s.id, risk: s.risk, approvals: s.approvals.join('+'), obligations: s.proof_obligations.length, objective: s.objective })), ['id', 'risk', 'approvals', 'obligations', 'objective']),
    '',
    'Why each risk, and whether a lane can cover it:',
    ...res.slices.map((s) => {
      const st = standing(s);
      return `  ${s.id} ${s.risk}: ${st.risk_reasons.join('; ')}; ${st.plan_only ? `${st.plan_only}; ` : ''}${laneLine(st)}${st.proven_deletion ? `; ${provenLine(st)}` : ''}`;
    }),
    ...(track.length ? ['', 'Pattern success from past slices (accepted without a replan or rollback):', ...track.map((t) => `  ${t.slice} ${t.pattern}: ${t.succeeded} of ${t.slices} (${t.rate})`)] : []),
    '',
    'Every slice is AWAITING_APPROVAL. A human approves the exact plan in a separate terminal window:',
    `  ${humanCommand(`approve ${res.slices[0].id} --role <role> --as <approver>`)}`,
    'Then: /unknot:next, /unknot:apply <slice>, /unknot:verify <slice>.',
  ].join('\n'));
}
