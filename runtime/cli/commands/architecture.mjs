// /unknot:architecture [scope] [--out dir] [--json] [--max-nodes N] — C4 and topology views; `rules propose|freeze`
// (spec §10). Writing documentation needs mode plan or above; in observe mode the pages are
// printed instead, so a sensitive repository gets the analysis without a single file write.
// --baseline <ref>: the delta page instead, modules, dependencies and cycles added or removed since <ref> (#518).
// --metrics [--history N]: structure metrics of the whole graph, and of N commits sampled from history (#520).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UnknotError } from '../../core/errors.mjs';
import { scopePredicate, unmatchedScopeWarning } from '../../core/scope.mjs';
import { isSecretPath, resolveInside } from '../../core/paths.mjs';
import { redact } from '../../core/redact.mjs';
import { configuredLayers, layersFor, readDerived } from '../../graph/derived.mjs';
import { mapRepository } from '../../graph/builder.mjs';
import { architectureViolations } from '../../graph/architecture-rules.mjs';
import { BASELINE_PATH, baselineFor, writeBaseline } from '../../graph/architecture-baseline.mjs';
import { Graph } from '../../graph/graph.mjs';
import { modeRank } from '../../policy/defaults.mjs';
import { architectureViews, proposeRules, renderDsmPage, renderEventsPage, renderStylesPage, renderViewPage } from '../../artifacts/architecture.mjs';
import { architectureDelta, computeDelta } from '../../artifacts/delta.mjs';
import { plain } from '../../artifacts/mermaid.mjs';
import { architectureMetrics, renderMetricsTable } from '../../artifacts/metrics.mjs';
import { baseCommit, mapBase } from '../../diagnose/baseline.mjs';
import { git } from '../../apply/git.mjs';
import { flattenConfig } from '../../policy/config-diff.mjs';
import { appendEvent } from '../../state/ledger.mjs';
import { humanCommand, output, withRun } from '../util.mjs';
import { open } from './_shared.mjs';
import { editProposal } from './init.mjs';

const DEFAULT_OUT = '.unknot/docs/architecture';

/** Writes `pages` under --out when the mode permits documentation: the paths written, or null. */
function writePages(ctx, config, flags, pages) {
  if (modeRank(config.mode) < modeRank('plan')) return null;
  const out = resolveInside(ctx.root, typeof flags.out === 'string' ? flags.out : DEFAULT_OUT, { allowRoot: false });
  if (isSecretPath(out.rel)) throw new UnknotError('UK_POLICY_DENIED', `${out.rel} is a credential path; choose another --out`);
  const written = [];
  for (const [file, text] of pages) {
    const target = resolveInside(ctx.root, join(out.rel, file));
    mkdirSync(dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, redact(text).text);
    written.push(target.rel);
  }
  return written;
}

/** The graph at `commit`: the stored one when the last map was a clean, whole, error-free map of it with this config. */
function storedGraph(ctx, cfg, commit) {
  const last = JSON.parse(ctx.store.meta('map:last') || 'null')?.summary;
  const checkout = JSON.parse(ctx.store.meta('mapped_checkout') || 'null');
  // shortcut: untracked files are mapped but not counted as dirty; record them in mapped_checkout if a base ever shows them.
  const clean = last?.commit === commit && checkout?.commit === commit && checkout.dirty_files === 0;
  return clean && last.config_digest === cfg.digest && last.scope?.whole && last.generation === Number(ctx.store.meta('generation')) ? Graph.fromStore(ctx.store) : null;
}

async function baselineDelta({ ctx, cfg, config, actor }, flags, positional) {
  const ref = String(flags.baseline);
  if (flags.baseline === true || ref === '') throw new UnknotError('UK_SCHEMA_INVALID', '--baseline needs a ref: --baseline <branch|tag|commit>');
  if (positional.length) throw new UnknotError('UK_SCHEMA_INVALID', '--baseline compares the whole graph; drop the scope');
  const commit = baseCommit(ctx, ref);
  const res = await withRun(ctx, cfg, 'architecture', { actor }, async (run) => {
    const stored = storedGraph(ctx, cfg, commit);
    // The tree is mapped first: a graph of an older tree would hide what it adds.
    await mapRepository(ctx, { config, configDigest: cfg.digest, run });
    const after = Graph.fromStore(ctx.store);
    const before = stored ?? await mapBase(ctx, { ref, commit, config, configDigest: cfg.digest }, (base) => (base ? Graph.fromStore(base.store) : new Graph()));
    const d = computeDelta(before, after);
    const page = architectureDelta(before, after).replace('\n\n', `\n\nCompared with \`${plain(ref, 60)}\` (${commit.slice(0, 12)}).\n\n`);
    const pages = new Map([['unknot-delta.md', page]]);
    const written = writePages(ctx, config, flags, pages);
    // Module-to-module dependencies (CONTAINS and CALLS between symbols are counted in `edges`; co-change is history).
    const dependencies = d.changedEdges
      .filter(({ e, g }) => e.type !== 'CO_CHANGES' && g.node(e.from)?.type === 'module' && g.node(e.to)?.type === 'module')
      .map(({ e, change }) => ({ change, type: e.type, from: e.from, to: e.to }));
    return {
      mode: config.mode, baseline: { ref, commit, graph: stored ? 'stored' : 'mapped' },
      modules: d.modules, dependencies, edges: d.edgesBy, cycles: d.cycles, api: d.api, sizes: d.sizes,
      written: written ?? [], wrote: written !== null, page,
    };
  });
  if (flags.json) {
    const { page, ...rest } = res;
    return output({ ...rest, note: res.wrote ? null : `mode ${res.mode} does not permit writing documentation; nothing was written` }, { json: true });
  }
  const count = (x) => `${x.added?.length ?? x.introduced.length} added, ${x.removed.length} removed`;
  const deps = { added: res.dependencies.filter((x) => x.change === 'added'), removed: res.dependencies.filter((x) => x.change === 'removed') };
  const lines = [
    `Compared with ${ref} (${commit.slice(0, 12)}, ${res.baseline.graph === 'stored' ? 'the stored graph' : 'mapped in a scratch worktree'}): modules ${count(res.modules)}; module dependencies ${count(deps)}; cycles ${count(res.cycles)}.`,
  ];
  if (res.wrote) return output([...lines, `Wrote ${res.written.join(', ')}`].join('\n'));
  return output([...lines, `Mode ${res.mode} does not permit writing documentation (needs plan or above); printing instead.`, '', res.page].join('\n'));
}

const commitDate = (ctx, commit) => git(ctx.root, ['show', '-s', '--format=%cI', commit], { check: false }).stdout.trim() || null;

/**
 * Metrics of `count` commits spread evenly over the first-parent history before HEAD, newest
 * first: from the stored graph when it was mapped at that commit, else mapped in a scratch worktree.
 */
async function metricsHistory({ ctx, cfg, config }, count) {
  const commits = git(ctx.root, ['rev-list', '--first-parent', 'HEAD']).stdout.trim().split('\n').filter(Boolean).slice(1);
  const n = Math.min(count, commits.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const commit = commits[Math.floor(((i + 1) * commits.length) / (n + 1))];
    const stored = storedGraph(ctx, cfg, commit);
    const graph = stored ?? await mapBase(ctx, { ref: commit, commit, config, configDigest: cfg.digest }, (base) => (base ? Graph.fromStore(base.store) : new Graph()));
    out.push({ commit, date: commitDate(ctx, commit), graph: stored ? 'stored' : 'mapped', ...architectureMetrics(graph) });
  }
  return out;
}

export async function run({ positional, flags }) {
  const { ctx, cfg, config, actor } = open(flags);
  if (positional[0] === 'rules' && positional[1] === 'freeze') {
    if (positional.length !== 2) throw new UnknotError('UK_SCHEMA_INVALID', 'usage: unknot architecture rules freeze [--json]');
    if (modeRank(config.mode) < modeRank('plan')) throw new UnknotError('UK_POLICY_DENIED', 'freezing architecture rules requires plan mode or above');
    const result = await withRun(ctx, cfg, 'architecture', { actor }, async (run) => {
      const mapped = await mapRepository(ctx, { config, configDigest: cfg.digest, run });
      if (mapped.failure_count) throw new UnknotError('UK_BASELINE_INVALID', 'Fix the map extraction failures before freezing rule violations.');
      const graph = Graph.fromStore(ctx.store);
      const baseline = baselineFor(architectureViolations(graph, config.architecture?.rules));
      writeBaseline(ctx.root, baseline);
      return { path: BASELINE_PATH, count: Object.keys(baseline.violations).length };
    });
    return output(flags.json ? result : `Wrote ${result.count} violation(s) to ${result.path}. Commit the file to freeze them.`, { json: flags.json });
  }
  if (positional[0] === 'rules' && positional[1] === 'propose') {
    if (positional.length !== 2) throw new UnknotError('UK_SCHEMA_INVALID', 'usage: unknot architecture rules propose [--json]');
    const graph = Graph.fromStore(ctx.store);
    if (graph.size.nodes === 0) throw new UnknotError('UK_BASELINE_INVALID', 'the graph is empty; run unknot map first');
    const proposal = proposeRules(graph);
    if (!Object.keys(proposal.rules).length) throw new UnknotError('UK_NOT_FOUND', 'fewer than two components with a path selector; no rule set to propose');
    await editProposal(ctx, (proposed, entries) => {
      proposed.architecture = { ...proposed.architecture, rules: { ...proposed.architecture?.rules, ...proposal.rules } };
      for (const key of flattenConfig({ architecture: { rules: proposal.rules } }).keys()) entries[key] = { source: 'architecture rules propose' };
    });
    appendEvent(ctx, { type: 'config.proposed', actor, payload: { architecture: 'rules propose', rules: Object.keys(proposal.rules), skipped: proposal.skipped } });
    const violations = architectureViolations(graph, proposal.rules).length;
    const result = { proposal: '.unknot/config.proposed.yaml', ...proposal, violations, accepted: false };
    if (flags.json) return output(result, { json: true });
    return output([
      `Proposed ${Object.keys(proposal.rules).join(' and ')} from ${proposal.components.length} components (${proposal.basis}) in .unknot/config.proposed.yaml${proposal.skipped.length ? `; left out ${proposal.skipped.length} with no path selector of their own: ${proposal.skipped.join(', ')}` : ''}.`,
      ...proposal.components.map((c) => `  level ${c.level}${c.cyclic ? ' (cycle)' : ''}  ${c.selector ?? `(left out) ${c.name}`}  ${c.modules} modules`),
      `${violations} current dependencies break these rules; once the rules are accepted, \`unknot architecture rules freeze\` records them as the baseline.`,
      `To review: ${humanCommand('config diff')}. To accept (a person, in a separate terminal window): unknot config accept.`,
    ].join('\n'));
  }
  if (flags.baseline !== undefined) return baselineDelta({ ctx, cfg, config, actor }, flags, positional);
  if (flags.history !== undefined && !flags.metrics) throw new UnknotError('UK_SCHEMA_INVALID', '--history needs --metrics');
  if (flags.metrics && positional.length) throw new UnknotError('UK_SCHEMA_INVALID', '--metrics measures the whole graph; drop the scope');
  const history = flags.history === undefined ? 0 : Number(flags.history);
  if (!Number.isSafeInteger(history) || history < 0) throw new UnknotError('UK_SCHEMA_INVALID', '--history needs a whole number of commits');
  const maxNodes = flags.max_nodes === undefined ? 60 : Number(flags.max_nodes);
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new UnknotError('UK_SCHEMA_INVALID', '--max-nodes needs a whole number of at least 1');
  const res = await withRun(ctx, cfg, 'architecture', { actor, scope: positional }, async () => {
    const graph = Graph.fromStore(ctx.store);
    if (graph.size.nodes === 0) throw new UnknotError('UK_BASELINE_INVALID', 'the graph is empty; run unknot map first');
    const warning = unmatchedScopeWarning(graph, scopePredicate(graph, positional));
    if (warning) process.stderr.write(`unknot: ${warning}\n`);
    readDerived(ctx, 'layers', { graph }); // seeds the stored layers the layered style reads
    const result = architectureViews(graph, { scope: positional, maxNodes, container: flags.container ?? null, layers: layersFor(graph, configuredLayers(config)) });
    const pages = new Map();
    for (const [name, v] of Object.entries(result.views)) pages.set(`unknot-${name.replace(/_/g, '-')}.md`, renderViewPage(name, v));
    pages.set('unknot-events.md', renderEventsPage(result.events));
    pages.set('unknot-dsm.md', renderDsmPage(result.dsm));
    pages.set('styles.md', renderStylesPage(result.styles, result.labels));
    if (result.views.containers.structurizr) pages.set('workspace.dsl', `${result.views.containers.structurizr}\n`);
    if (flags.metrics) {
      const t0 = Date.now();
      const commit = JSON.parse(ctx.store.meta('mapped_checkout') || 'null')?.commit ?? null;
      const head = { commit, date: commit ? commitDate(ctx, commit) : null, graph: 'stored', ...architectureMetrics(graph) };
      result.timings.metrics = Date.now() - t0;
      result.metrics = { head, history: history ? await metricsHistory({ ctx, cfg, config }, history) : [] };
    }

    const written = writePages(ctx, config, flags, pages);
    return { mode: config.mode, written: written ?? [], wrote: written !== null, ...result, pages };
  });
  if (flags.json) {
    const { pages, ...rest } = res;
    return output({ ...rest, note: res.wrote ? null : `mode ${res.mode} does not permit writing documentation; nothing was written` }, { json: true });
  }
  const lines = [
    `Styles: ${res.styles.map((s) => `${s.style} (${s.label})`).join(', ')}`,
    `Time per view: ${Object.entries(res.timings).map(([v, ms]) => `${v} ${ms} ms`).join(', ')}`,
  ];
  if (res.metrics) {
    const row = (label, m) => ({ label, date: m.date?.slice(0, 10), metrics: m });
    const { head, history: past } = res.metrics;
    lines.push('', 'Structure metrics (source modules, IMPORTS):', renderMetricsTable([row(head.commit ? head.commit.slice(0, 12) : 'graph', head), ...past.map((m) => row(m.commit.slice(0, 12), m))]));
    if (head.propagation_method !== 'exact') lines.push(`Propagation cost: ${head.propagation_method}`);
  }
  if (res.wrote) {
    lines.push('', `Wrote ${res.written.length} file(s):`, ...res.written.map((w) => `  ${w}`));
    return output(lines.join('\n'));
  }
  lines.push('', `Mode ${res.mode} does not permit writing documentation (needs plan or above); printing instead.`, '');
  for (const [file, text] of res.pages) lines.push(`<!-- ${file} -->`, text);
  return output(lines.join('\n'));
}
