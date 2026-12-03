// `unknot learn report|propose` — the feedback loop. `report` shows spec §21 metrics and
// per-detector calibration from human decisions; `propose` turns persistent rejections
// into threshold proposals and scoped exclusions (#529) in .unknot/config.proposed.yaml,
// which only a human can accept.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { stronglyConnected } from '../../graph/algorithms.mjs';
import { Graph } from '../../graph/graph.mjs';
import { detectorFeedback, exclusionProposals, thresholdProposals } from '../../learn/calibration.mjs';
import { outcomeSnapshot, productMetrics } from '../../learn/metrics.mjs';
import { parseYAML, stringifyYAML } from '../../core/yaml.mjs';
import { appendEvent } from '../../state/ledger.mjs';
import { humanCommand, output, table } from '../util.mjs';
import { open } from './_shared.mjs';

export async function run({ positional, flags }) {
  const sub = positional[0] ?? 'report';
  const { ctx, config, actor } = open(flags);
  const feedback = detectorFeedback(ctx);
  // A detector whose wrong rejections share a structural trait gets a scoped exclusion, not a
  // threshold: raising the threshold would also hide the findings people did not reject.
  const proposeAll = (graph) => {
    const open = ctx.store.all("SELECT body FROM findings WHERE status = 'open'").map((r) => JSON.parse(r.body));
    const exclusions = exclusionProposals(feedback, graph, config, open);
    return { exclusions, thresholds: thresholdProposals(feedback, config).filter((t) => !exclusions.some((x) => x.detector === t.detector)) };
  };
  if (sub === 'report') {
    const graph = Graph.fromStore(ctx.store);
    const { exclusions, thresholds } = proposeAll(graph);
    const report = { product: productMetrics(ctx), outcomes: outcomeSnapshot(ctx, graph, { stronglyConnected }), detectors: [...feedback.values()].map(({ wrongValues, acceptedValues, wrongFindings, acceptedFindings, ...e }) => e), proposals: thresholds, exclusion_proposals: exclusions };
    if (flags.json) return output(report, { json: true });
    const p = report.product;
    output([
      `Findings decided: ${p.findings.decided} (accepted ${p.findings.acceptance_rate ?? '—'}, rejected ${p.findings.rejection_rate ?? '—'}: wrong ${p.findings.false_positive_rate ?? '—'}, not worth doing ${p.findings.not_worth_rate ?? '—'})`,
      `Slices: ${p.delivery.slices}; proof success ${p.delivery.proof_success_rate ?? '—'}; replan ${p.delivery.replan_rate ?? '—'}; rollback ${p.delivery.rollback_rate ?? '—'}; escaped regressions ${p.delivery.escaped_regression_rate ?? '—'}`,
      `Median hours from finding to review-ready: ${p.delivery.median_hours_finding_to_review_ready ?? '—'}; policy block rate ${p.governance.policy_block_rate ?? '—'}`,
      `Outcomes (generation ${report.outcomes.current.generation}): cycles ${report.outcomes.current.dependency_cycles}, duplicate groups ${report.outcomes.current.duplicate_groups}, shared-writer tables ${report.outcomes.current.shared_writer_tables}${report.outcomes.previous ? ` (was ${report.outcomes.previous.dependency_cycles}/${report.outcomes.previous.duplicate_groups}/${report.outcomes.previous.shared_writer_tables})` : ''}`,
      '',
      'Detector calibration from human decisions:',
      table(report.detectors.map((e) => ({ detector: e.detector, accepted: e.accepted, wrong: e.wrong, not_worth: e.not_worth, other: e.other, precision: e.precision, actionability: e.actionability, rank_multiplier: e.multiplier })), ['detector', 'accepted', 'wrong', 'not_worth', 'other', 'precision', 'actionability', 'rank_multiplier']),
      '',
      report.proposals.length || exclusions.length ? `${report.proposals.length} threshold and ${exclusions.length} scoped exclusion proposal(s); write them with: unknot learn propose` : 'No threshold changes proposed.',
    ].join('\n'));
    return 0;
  }
  if (sub === 'propose') {
    const { exclusions, thresholds: proposals } = proposeAll(Graph.fromStore(ctx.store));
    if (!proposals.length && !exclusions.length) return output('No threshold changes or scoped exclusions to propose: not enough consistent rejections yet.');
    const base = existsSync(ctx.paths.config) ? parseYAML(readFileSync(ctx.paths.config, 'utf8')) ?? { version: 1 } : { version: 1 };
    base.detectors ??= {};
    for (const p of proposals) base.detectors[p.detector] = { ...(base.detectors[p.detector] ?? {}), [p.option]: p.proposed };
    for (const x of exclusions) base.detectors[x.detector] = { ...(base.detectors[x.detector] ?? {}), exclude: [...(base.detectors[x.detector]?.exclude ?? []), x.exclude] };
    writeFileSync(ctx.paths.proposedConfig, stringifyYAML(base));
    appendEvent(ctx, { type: 'config.proposed', actor, payload: { source: 'learning', proposals, exclusions } });
    output([...proposals.map((p) => `${p.detector}.${p.option}: ${p.current} → ${p.proposed} — ${p.reason}`), ...exclusions.map((x) => `${x.detector}.exclude: + ${JSON.stringify(x.exclude)} — ${x.reason}`), '', 'Wrote .unknot/config.proposed.yaml. A person reviews it and accepts it in a separate terminal window:', `  ${humanCommand('config diff')}`, `  ${humanCommand('config accept')}`].join('\n'));
    return 0;
  }
  output('usage: unknot learn report|propose');
  return 2;
}
