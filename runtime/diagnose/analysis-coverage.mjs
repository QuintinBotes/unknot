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
    const { ran, candidates } = covered.get(file.path);
    const entry = { path: file.path, mod: ran !== null, expected: expectedFor(language), ran: new Set(ran), candidates: new Set(candidates) };
    if (!byLanguage.has(language)) byLanguage.set(language, []);
    byLanguage.get(language).push(entry);
  }
  return [...byLanguage].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([language, entries]) => {
    const expected = entries[0]?.expected ?? LOCAL_ANALYSES;
    const unread = entries.filter((entry) => !entry.mod);
    const ran = expected.filter((name) => entries.some((entry) => entry.ran.has(name)));
    const file_gaps = entries.flatMap((entry) => {
      const missing = expected.filter((name) => !entry.ran.has(name) &&
        (!entry.mod || name === 'size' || entry.candidates.has(name)));
      return missing.length ? [{ path: entry.path, missing, ...(!entry.mod && { no_module_fact: true }) }] : [];
    });
    const missing = expected.filter((name) => !ran.includes(name) && file_gaps.some((gap) => gap.missing.includes(name)));
    const reason = !file_gaps.length ? null
      : unread.length === entries.length ? `${unread.length} of ${entries.length} source file${entries.length === 1 ? '' : 's'} had no module fact from an adapter`
        : 'the adapter did not emit the metric for every applicable source file';
    return {
      language,
      files: entries.length,
      ran,
      missing,
      // shortcut: the stored list is capped so a large repository's map metadata stays small; raise MAX_FILE_GAPS if --json needs every path.
      ...(file_gaps.length && { file_gaps: file_gaps.slice(0, MAX_FILE_GAPS), ...(file_gaps.length > MAX_FILE_GAPS && { file_gaps_total: file_gaps.length }) }),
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
