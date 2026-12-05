import { ADAPTERS } from '../../../adapters/registry.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { superviseMap } from '../../graph/map-supervisor.mjs';
import { isRepo, listFiles } from '../../apply/git.mjs';
import { matchAny } from '../../core/glob.mjs';
import { parseScope } from '../../core/scope.mjs';
import { impossibleWarning, loadDerived, rowsGeneration } from '../../graph/derived.mjs';
import { historyNotice, output, withRun } from '../util.mjs';
import { progressFor } from '../progress.mjs';
import { open } from './_shared.mjs';
import { constantsLine } from './status.mjs';

const coverLine = (s) => (s.whole ? 'the whole repository' : s.covered.join(', '));

export const USAGE = 'usage: unknot map [scope...] [--replace] [--adapter <ids>] [--no-history] [--full] [--json]\n  --full  skip the unchanged shortcut and every cache: build a cold generation (decisions, history and approvals are kept)';

export async function run({ positional, flags }) {
  // An unknown id would map with no adapter and replace the graph with an empty one (#186).
  const only = flags.adapter ? String(flags.adapter).split(',') : null;
  const ids = ADAPTERS.map((a) => a.id);
  const unknown = (only ?? []).filter((id) => !ids.includes(id));
  if (unknown.length) throw new UnknotError('UK_CONFIG_INVALID', `unknown adapter ${unknown.join(', ')}; the adapters are ${ids.join(', ')}`);
  const { ctx, cfg, config, actor } = open(flags);
  // `--replace B` parses as a flag value: it is the first scope.
  const replace = flags.replace !== undefined && flags.replace !== 'false';
  const scope = typeof flags.replace === 'string' && replace ? [flags.replace, ...positional] : positional;
  const summary = await withRun(ctx, cfg, 'map', { actor, scope }, (r) =>
    superviseMap(ctx, { config, configDigest: cfg.digest, run: r, scope, replace, only, history: !flags.no_history, full: !!flags.full, branchOk: typeof flags.branch_ok === 'string' ? flags.branch_ok : null, onProgress: progressFor(flags) }),
  );
  const { paths } = parseScope(scope);
  if (paths.length && isRepo(ctx.root) && !listFiles(ctx.root).some((p) => matchAny(p, paths))) process.stderr.write(`unknot: scope "${scope.join(' ')}" matched no file\n`);
  // A cycle the build forbids is an analysis artifact: say so where it is seen first (#72).
  // Read straight from the stored components: mapRepository has written them for this generation.
  for (const r of ctx.store.all("SELECT body FROM derived WHERE kind = 'scc' AND generation = ?", rowsGeneration(ctx, summary.generation))) {
    const body = loadDerived('scc', r.body);
    if (body.impossible_by_build) process.stderr.write(`unknot: warning: ${impossibleWarning(body)}\n`);
  }
  historyNotice(summary.history);
  if (flags.json) return output(summary, { json: true });
  const lines = [
    summary.unchanged
      ? `Unchanged since the last map: reused generation ${summary.generation}${summary.generated_at ? ` from ${summary.generated_at}` : ''} (${summary.files} files at ${summary.commit?.slice(0, 12) ?? 'working tree'} → ${summary.nodes} nodes, ${summary.edges} edges; ${summary.duration_ms} ms).`
      : `Mapped ${summary.files} files at ${summary.commit?.slice(0, 12) ?? 'working tree'} → ${summary.nodes} nodes, ${summary.edges} edges (generation ${summary.generation}, ${summary.duration_ms} ms).`,
    `Mode: ${summary.mode} (${summary.staged ? 'staged' : 'not staged'}).`,
    ...(summary.full ? ['Full rebuild: reuse skipped, every file extracted and linked from scratch.'] : []),
    `Covers: ${coverLine(summary.scope)}.`,
    `Cache: ${summary.cache.hits} reused, ${summary.cache.extracted} extracted.`,
    `Files by kind: ${Object.entries(summary.by_kind).map(([k, v]) => `${k} ${v}`).join(', ')}.`,
  ];
  if (summary.coverage?.length) lines.push(`Language coverage: ${summary.coverage.map((c) => `${c.language} ${c.files} files, ${c.adapter}, ${c.qualities ? Object.entries(c.qualities).map(([q, n]) => `${q} ${n}`).join(' + ') : c.quality}`).join('; ')}.`);
  if (summary.constants) lines.push(`${constantsLine(summary.constants)}.`);
  if (summary.history) {
    const h = summary.history;
    const commits = h.commits_unreadable ? `${h.commits_listed} commits listed, ${h.commits_unreadable} with unreadable changes` : `${h.commits} commits`;
    lines.push(`History: ${commits}, ${h.unmeasured ? 'co-change unmeasured' : `${h.co_change_pairs} co-change pairs`} (${h.ignored_large_commits} oversized commits ignored)${h.window_measured === 'partial' ? `; window measured partially, from ${h.oldest_commit_at.slice(0, 10)}` : ''}.`);
  }
  if (summary.unavailable.length) lines.push(`Adapters unavailable: ${summary.unavailable.map((u) => `${u.id ?? u.adapter} (${u.reason})`).join(', ')}.`);
  if (summary.build_graph?.rejected) lines.push(`Build graph: ${summary.build_graph.rejected} name-matched edge(s) between files of projects that cannot see each other were not drawn.`);
  for (const n of summary.notices ?? []) lines.push(`Note: ${n}.`);
  if (summary.unparsed_count) lines.push(`Unparsed input: ${summary.unparsed_count} file(s) did not parse and gave no facts: ${summary.unparsed.slice(0, 10).map((f) => `${f.path} [${f.adapter}]: ${f.reason}`).join('; ')}${summary.unparsed_count > 10 ? '; …' : ''}.`);
  if (summary.failure_count) lines.push(`PARTIAL: ${summary.failure_count} extraction failure(s), e.g. ${summary.failures.slice(0, 3).map((f) => `${f.path} [${f.adapter}]: ${f.error}`).join('; ')}.`);
  output(lines.join('\n'));
}
