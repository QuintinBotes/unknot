// /unknot:diagnose [scope] [--objective "..."|decompose|simplify|security] [--all] — rank simplification opportunities.
// [--baseline <ref> [--fail-on new:<severity>]] — only the findings the tree adds to that base (#101).

import { findingsSarif, SARIF_MAX_RESULTS } from '../../artifacts/sarif.mjs';
import { git, listFiles } from '../../apply/git.mjs';
import { baseCommit, baselineFindings } from '../../diagnose/baseline.mjs';
import { diagnose, locationOf, SEVERITIES, severityOf } from '../../diagnose/engine.mjs';
import { analysisGapLines } from '../../diagnose/analysis-coverage.mjs';
import { UnknotError, toErrorJSON } from '../../core/errors.mjs';
import { mapRepository } from '../../graph/builder.mjs';
import { output, table, withRun } from '../util.mjs';
import { open } from './_shared.mjs';

/** Version of the `--json` document (docs/commands.md lists its fields). */
const DIAGNOSE_JSON_VERSION = '1.0';

/** Exit code when the base cannot be mapped, so a gate tells it from new findings (1). */
const BASE_UNMAPPED = 5;

export async function run({ positional, flags }) {
  const sarif = flags.format === 'sarif';
  if (flags.format !== undefined && !sarif) throw new UnknotError('UK_SCHEMA_INVALID', '--format takes sarif');
  const limit = Number(flags.limit ?? (sarif ? SARIF_MAX_RESULTS : 25));
  if (sarif && flags.hotspots) throw new UnknotError('UK_SCHEMA_INVALID', '--hotspots supports text and JSON output');
  if (!Number.isSafeInteger(limit) || limit < 0 || flags.limit === '') {
    throw new UnknotError('UK_SCHEMA_INVALID', '--limit needs a non-negative integer');
  }
  const { ctx, cfg, config, actor } = open(flags);
  const ref = flags.baseline === undefined ? null : String(flags.baseline);
  if (flags.baseline === true || ref === '') throw new UnknotError('UK_SCHEMA_INVALID', '--baseline needs a ref: --baseline <branch|tag|commit>');
  const failOn = flags.fail_on === undefined ? null : String(flags.fail_on);
  const threshold = failOn === null ? null : SEVERITIES.indexOf(/^new:(\w+)$/.exec(failOn)?.[1]);
  if (threshold < 0) throw new UnknotError('UK_SCHEMA_INVALID', `--fail-on takes new:${SEVERITIES.join('|')}, not ${failOn}`);
  if (failOn !== null && !ref) throw new UnknotError('UK_SCHEMA_INVALID', '--fail-on judges only what a change adds: give the base with --baseline <ref>');
  const only = flags.only ? String(flags.only).split(',') : null;
  const unmapped = (err) => {
    if (err?.code !== 'UK_BASELINE_INVALID') throw err;
    if (flags.json) output({ error: toErrorJSON(err) }, { json: true });
    else process.stderr.write(`unknot diagnose: ${err.code}: ${err.message}\n`);
    return BASE_UNMAPPED;
  };
  let commit = null;
  try {
    commit = ref && baseCommit(ctx, ref);
  } catch (err) {
    return unmapped(err);
  }
  let tree = null;
  const res = await withRun(ctx, cfg, 'diagnose', { actor, scope: positional }, async (r) => {
    // Judged against a base, the tree is mapped first: a graph of an older tree would hide what it adds.
    if (ref) tree = await mapRepository(ctx, { config, configDigest: cfg.digest, run: r });
    // A gate judges every new finding, including those a named objective folds out of view.
    return diagnose(ctx, { config, run: r, scope: positional, objective: flags.objective ?? null, only, hotspots: Boolean(flags.hotspots), all: Boolean(flags.all || ref) });
  });
  if (res.warning) process.stderr.write(`unknot: ${res.warning}\n`);
  let base = null;
  try {
    base = ref && (await baselineFindings(ctx, { ref, commit, config, configDigest: cfg.digest, only }));
  } catch (err) {
    return unmapped(err);
  }
  const found = res.findings.filter((f) => !(base && (f.baselined || base.fingerprints.has(f.fingerprint)))).map((f) => ({ ...f, severity: severityOf(f, config), location: locationOf(f) }));
  const failed = failOn !== null ? found.some((f) => SEVERITIES.indexOf(f.severity) >= threshold) : null;
  const code = failed ? 1 : 0;
  if (sarif) {
    const prefix = git(ctx.root, ['rev-parse', '--show-prefix'], { check: false });
    output(findingsSarif(found, {
      paths: prefix.status === 0 ? listFiles(ctx.root) : ctx.store.all('SELECT DISTINCT path FROM nodes WHERE path IS NOT NULL ORDER BY path').map((row) => row.path),
      limit, prefix: prefix.status === 0 ? prefix.stdout.trimEnd() : '', redactPatterns: config.security?.redact_patterns,
    }), { json: true });
    return code;
  }
  const named = res.objective ? { objective: res.objective, hidden: res.hidden, hidden_kinds: res.hidden_kinds } : {};
  let hotspots;
  if (res.hotspots) {
    const files = res.hotspots.files.slice(0, limit).map((f) => ({ ...f, findings: [] }));
    const byPath = new Map(files.map((f) => [f.path, f]));
    for (const finding of found) {
      for (const path of finding.scope) byPath.get(path)?.findings.push(finding.id);
    }
    hotspots = { ...res.hotspots, total: res.hotspots.files.length, files };
  }
  if (flags.json) {
    const failures = base && { tree: tree.failure_count ?? 0, base: base.failures };
    const compared = base && { baseline: { ref, commit, findings: base.findings, new: found.length, extraction_failures: failures } };
    output({ schema_version: DIAGNOSE_JSON_VERSION, ...compared, ...(failOn !== null && { fail_on: failOn, failed }), stats: res.stats, errors: res.errors, analysis: res.analysis, ...(res.warning && { warning: res.warning }), ...named, ...(hotspots && { hotspots }), findings: found.slice(0, limit) }, { json: true });
    return code;
  }
  const rows = found.slice(0, limit).map((f) => ({ id: f.id, priority: f.priority.score.toFixed(3), impact: f.impact ?? '', severity: f.severity, risk: f.risk, kind: f.kind, title: f.baselined ? '[baselined] ' + f.title : f.title }));
  const lines = [
    `${res.stats.open} open finding(s) from ${res.stats.detectors} detector(s)${res.stats.objective ? ` · objective: ${res.stats.objective}` : ''}; ${res.stats.suppressed} suppressed by decisions, ${res.stats.accepted} accepted.`,
  ];
  if (res.stats.test_input_skipped) lines.push(`${res.stats.test_input_skipped} infrastructure file(s) skipped as test input (fixtures, testdata, test paths).`);
  if (base) lines.push(`${found.length} new compared with ${ref} (${commit.slice(0, 12)}, which has ${base.findings}).`);
  if (base && (tree.failure_count || base.failures)) lines.push(`Not every file could be read (${tree.failure_count ?? 0} in the tree, ${base.failures} in the base): a finding there may be missing or reported as new.`);
  if (failOn !== null) lines.push(`--fail-on ${failOn}: ${failed ? 'FAILED' : 'passed'}.`);
  if (hotspots) {
    if (!hotspots.measured) lines.push('Hotspots unmeasured.');
    else if (!hotspots.total) lines.push('No file stands above the change-frequency knee.');
    else {
      lines.push('', `Hotspots above ${hotspots.cutoff} commits, by commits × complexity (showing ${hotspots.files.length} of ${hotspots.total}):`);
      for (const f of hotspots.files) {
        const trend = f.complexity_trend === null ? '' : ` (${f.complexity_trend >= 0 ? '+' : ''}${f.complexity_trend} in the window)`;
        const top = f.top_functions.length ? `; most changed: ${f.top_functions.map((t) => `${t.name} (${t.commits})`).join(', ')}` : '';
        lines.push(`${f.commits} commits  ${f.path}  ${f.findings.join(', ') || '(no open findings)'}  [complexity ${f.complexity ?? 'unread'}${trend}${top}]`);
      }
    }
  } else {
    lines.push('', table(rows, ['id', 'priority', 'impact', 'severity', 'risk', 'kind', 'title']));
    if (rows.length) lines.push(`Ranked by priority × √(1 + impact), with objective and calibration weights. Each kind has a limit in the first group of results, followed by its remaining findings.${res.objective ? ' The named objective groups findings by relevance first.' : ''}`);
  }
  if (res.hidden) lines.push('', `${res.hidden} code-style finding${res.hidden === 1 ? '' : 's'} hidden (--all to show)`);
  const gaps = analysisGapLines(res.analysis?.unavailable ?? []);
  if (gaps.length) lines.push('', 'Analysis coverage gaps:', ...gaps);
  if (res.analysis?.contributor_gap && !res.analysis.history_gap) lines.push('', `Contributor counts unmeasured: ${res.analysis.contributor_gap}.`);
  if (res.analysis?.history_gap) lines.push('', `Change frequency and contributor counts unmeasured: ${res.analysis.history_gap}.`);
  if (res.analysis?.generated_functions) lines.push('', `${res.analysis.generated_functions} generated function(s) skipped by the size and complexity detectors.`);
  if (res.analysis?.held_open) lines.push('', `${res.analysis.held_open.findings.length} history-dependent finding(s) left open (${res.analysis.held_open.reason}).`);
  if (res.errors.length) lines.push('', `Detector problems (reported, not hidden): ${res.errors.map((e) => `${e.detector}: ${e.error}`).join('; ')}`);
  lines.push('', 'Next: unknot explain <F-id> for evidence, uncertainty, alternatives and pattern fit.');
  output(lines.join('\n'));
  return code;
}
