// Analysis coverage is kept apart from findings: an absent lexical metric is a limitation of
// the map, not evidence that the code is healthy. The mapper records this per language and
// diagnose renders any gaps alongside its findings.

import { LOCAL_ANALYSES, analysesFor, templateLanguageIds } from '../graph/languages.mjs';

export { LOCAL_ANALYSES };

const DISPLAY = Object.freeze({
  size: 'size',
  complexity: 'complexity',
  nesting: 'nesting',
  member_count: 'member-count',
});

// A template language (Razor) is no source kind, but no adapter reads it either: it is a gap too (#92).
export const coveredSource = (file) => !file.context && (file.kind === 'source' || (file.kind === 'other' && templateLanguageIds().includes(file.language)));
const moduleFact = (facts) => facts.find((fact) => fact.kind === 'node' && fact.type === 'module') ?? null;
const numeric = (value) => typeof value === 'number' && Number.isFinite(value);

/** What the adapter actually attempted for one source file. */
function fileAnalyses(facts, mod, expected) {
  const ran = new Set(Array.isArray(mod?.attrs?.analyses) ? mod.attrs.analyses.filter((name) => expected.includes(name)) : []);
  if (!mod) return { ran, candidates: new Set() };
  if (numeric(mod.attrs?.loc) || numeric(mod.attrs?.sloc)) ran.add('size');
  const nodes = facts.filter((fact) => fact.kind === 'node');
  const funcs = nodes.filter((fact) => fact.type === 'function' || fact.type === 'method');
  const classes = nodes.filter((fact) => fact.type === 'class');
  if (funcs.some((fact) => numeric(fact.attrs?.cyclomatic))) ran.add('complexity');
  if (funcs.some((fact) => numeric(fact.attrs?.max_nesting))) ran.add('nesting');
  if (classes.some((fact) => numeric(fact.attrs?.methods))) ran.add('member_count');
  return {
    ran,
    candidates: new Set([
      ...(funcs.length ? ['complexity', 'nesting'] : []),
      ...(classes.length ? ['member_count'] : []),
    ]),
  };
}

const expectedFor = (language) => (analysesFor(language).length ? analysesFor(language) : LOCAL_ANALYSES);

const MAX_FILE_GAPS = 200;

/** The analyses one source file's facts show ran, and those it has symbols for (null: no module fact). */
export function fileAnalysis(facts, language = 'unknown') {
  const mod = moduleFact(facts);
  const { ran, candidates } = fileAnalyses(facts, mod, expectedFor(language ?? 'unknown'));
  return { ran: mod ? [...ran] : null, candidates: [...candidates] };
}

/**
 * Per-language analysis status for a map, from each source file's fileAnalysis (`covered`). An
 * analysis with no applicable symbol is not a gap; one with an unhandled source file or a candidate
 * whose metric was not emitted is.
 */
export function analysisCoverage(files, covered) {
  const byLanguage = new Map();
  for (const file of files) {
    if (!coveredSource(file)) continue;
    const language = file.language ?? 'unknown';
    let group = byLanguage.get(language);
    if (!group) {
      group = { expected: expectedFor(language), files: 0, unread: 0, ran: new Set(), missing: new Set(), gaps: [], gapCount: 0 };
      byLanguage.set(language, group);
    }
    const { ran, candidates } = covered.get(file.path);
    group.files++;
    if (ran === null) group.unread++;
    const missing = [];
    for (const name of group.expected) {
      if (ran?.includes(name)) group.ran.add(name);
      else if (ran === null || name === 'size' || candidates.includes(name)) {
        group.missing.add(name);
        missing.push(name);
      }
    }
    if (!missing.length) continue;
    group.gapCount++;
    if (group.gaps.length < MAX_FILE_GAPS) group.gaps.push({ path: file.path, missing, ...(ran === null && { no_module_fact: true }) });
  }
  return [...byLanguage].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([language, group]) => {
    const { expected, files, unread, ran, missing, gaps, gapCount } = group;
    const reason = !gapCount ? null
      : unread === files ? `${unread} of ${files} source file${files === 1 ? '' : 's'} had no module fact from an adapter`
        : 'the adapter did not emit the metric for every applicable source file';
    return {
      language,
      files,
      ran: expected.filter((name) => ran.has(name)),
      missing: expected.filter((name) => !ran.has(name) && missing.has(name)),
      ...(gapCount && { file_gaps: gaps, ...(gapCount > MAX_FILE_GAPS && { file_gaps_total: gapCount }) }),
      ...(reason && { reason }),
    };
  });
}

/** Read the mapper's metadata defensively: old maps simply have no coverage notice. */
export function readAnalysisCoverage(raw) {
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.language === 'string' && Array.isArray(entry.missing)) : [];
  } catch {
    return [];
  }
}

/** Human-readable lines shared by the CLI and tests. */
export function analysisGapLines(coverage) {
  const list = (items) => items.length < 2 ? items[0] : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
  return coverage.flatMap((entry) => {
    const names = entry.missing.map((name) => DISPLAY[name] ?? name);
    if (names.length && (!entry.file_gaps || entry.file_gaps.every((gap) => gap.no_module_fact) && !entry.ran.length)) {
      return [`  ${entry.language}: ${list(names)} ${names.length === 1 ? 'analysis did' : 'analyses did'} not run (${entry.reason ?? 'no metric was recorded'}).`];
    }
    const gaps = entry.file_gaps ?? [];
    const shown = gaps.slice(0, 5).map((gap) => `    ${gap.path}: ${gap.no_module_fact ? 'no module fact from an adapter' : `missing ${list(gap.missing.map((name) => DISPLAY[name] ?? name))}`}`);
    // An analysis that ran for no file is still stated for the whole language (#398).
    const none = names.length ? [`  ${entry.language}: ${list(names)} ${names.length === 1 ? 'analysis' : 'analyses'} ran for no file.`] : [];
    return gaps.length ? [...none, `  ${entry.language}: ${entry.file_gaps_total ?? gaps.length} of ${entry.files} source file(s) have analysis gaps.`, ...shown,
      ...((entry.file_gaps_total ?? gaps.length) > shown.length ? [`    ${(entry.file_gaps_total ?? gaps.length) - shown.length} more file(s). Use --json to list ${entry.file_gaps_total > gaps.length ? `the first ${gaps.length}` : 'them'}.`] : [])] : none;
  });
}
