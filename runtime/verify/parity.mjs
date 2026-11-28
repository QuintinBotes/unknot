import { fields, label, list, requireField } from '../core/observation-format.mjs';

// Only declared field paths and observation positions reach the report. The values
// at those paths and the contents of effect summaries stay inside the comparison.
const fieldPath = (path) => typeof path === 'string' && path.length <= 256 && /^(\/[a-zA-Z0-9_.-]+)+$/.test(path);
const scalar = (v) => v === null || typeof v === 'boolean' || typeof v === 'string' || (Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));

function observation(obs) {
  fields(obs, ['status', 'output', 'effects'], 'observation');
  requireField(obs.status === null || (Number.isInteger(obs.status) && obs.status >= 100 && obs.status <= 599), 'use a numeric HTTP status or null for an event');
  requireField(obs.output && typeof obs.output === 'object' && !Array.isArray(obs.output), 'expected output fields keyed by path');
  requireField(Object.entries(obs.output).every(([path, v]) => fieldPath(path) && scalar(v)), 'output needs scalar values at sanitized field paths');
  requireField(list(obs.effects, 'effects').every((v) => typeof v === 'string' && v.length > 0), 'effects need ordered non-empty summaries');
}

function differences(a, b, ignored) {
  const changed = [];
  if (a.status !== b.status) changed.push('/status');
  const paths = new Set([...Object.keys(a.output), ...Object.keys(b.output)]);
  for (const path of [...paths].sort()) {
    if (!ignored.has(path) && a.output[path] !== b.output[path]) changed.push('/output' + path);
  }
  if (a.effects.length !== b.effects.length) changed.push('/effects/length');
  for (let i = 0; i < Math.max(a.effects.length, b.effects.length); i++) {
    if (a.effects[i] !== b.effects[i]) changed.push('/effects/' + i);
  }
  return changed;
}

function key(row) {
  requireField(label(row.operation) && label(row.case_id), 'each case needs a sanitized operation and case_id');
  return row.operation + '/' + row.case_id;
}

function indexRows(rows, side, expected) {
  const index = new Map();
  for (const row of list(rows, side)) {
    fields(row, side === 'baseline' ? ['operation', 'case_id', 'revision', 'observation', 'repeats'] : ['operation', 'case_id', 'revision', 'observation'], side + ' case');
    const id = key(row);
    requireField(expected.has(id), side + ' contains a case outside the expected inventory');
    requireField(label(row.revision), 'each observation needs a revision label');
    observation(row.observation);
    if (row.repeats !== undefined) for (const obs of list(row.repeats, 'baseline repeats')) observation(obs);
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(row);
  }
  return index;
}

export function compareParity(manifest) {
  fields(manifest, ['version', 'baseline_revision', 'candidate_revision', 'ignore_output_paths', 'expected', 'baseline', 'candidate'], 'parity manifest');
  const { baseline_revision, candidate_revision } = manifest;
  requireField(manifest.version === 1 && label(baseline_revision) && label(candidate_revision), 'expected parity version 1 and both build revisions');
  const ignored = new Set(list(manifest.ignore_output_paths === undefined ? [] : manifest.ignore_output_paths, 'ignore_output_paths'));
  requireField([...ignored].every(fieldPath), 'exclusions must be exact output field paths');
  const expected = new Map();
  for (const row of list(manifest.expected, 'expected')) {
    fields(row, ['operation', 'case_id'], 'expected case');
    const id = key(row);
    requireField(!expected.has(id), 'duplicate case in expected inventory');
    expected.set(id, row);
  }
  requireField(expected.size > 0, 'expected inventory must contain cases');
  const baseline = indexRows(manifest.baseline, 'baseline', expected);
  const candidate = indexRows(manifest.candidate, 'candidate', expected);
  const cases = [];
  let compared = 0;
  let matches = 0;
  for (const id of [...expected.keys()].sort()) {
    const { operation, case_id } = expected.get(id);
    const reasons = [];
    for (const [side, rows, revision] of [['baseline', baseline.get(id) ?? [], baseline_revision], ['candidate', candidate.get(id) ?? [], candidate_revision]]) {
      if (!rows.length) reasons.push('missing_' + side);
      if (rows.length > 1) reasons.push('duplicate_' + side);
      if (rows.some((r) => r.revision !== revision)) reasons.push('wrong_' + side + '_revision');
    }
    const base = baseline.get(id)?.[0];
    if (baseline.get(id)?.some((r) => r.repeats?.some((obs) => differences(r.observation, obs, ignored).length))) reasons.push('unstable_baseline');
    if (reasons.length) {
      cases.push({ operation, case_id, status: 'incomplete', reasons });
      continue;
    }
    const changed = differences(base.observation, candidate.get(id)[0].observation, ignored);
    compared++;
    if (!changed.length) matches++;
    cases.push({ operation, case_id, status: changed.length ? 'mismatch' : 'match', changed });
  }
  return { version: 1, advisory: true, baseline_revision, candidate_revision, ignore_output_paths: [...ignored].sort(), expected: expected.size, compared, matches, mismatches: compared - matches, incomplete: expected.size - compared, cases };
}

export function parityText(r) {
  return [
    'Advisory parity comparison v1  ' + r.baseline_revision + ' -> ' + r.candidate_revision,
    r.compared + '/' + r.expected + ' cases compared, ' + r.matches + ' match, ' + r.mismatches + ' mismatch, ' + r.incomplete + ' incomplete',
    'Excluded output paths: ' + (r.ignore_output_paths.join(', ') || 'none'),
    ...r.cases.map((c) => [c.operation, c.case_id, c.status, ...(c.reasons ?? c.changed)].join('  ')),
  ].join('\n');
}
