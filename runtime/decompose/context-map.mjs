import { readManifest } from '../cli/local-evidence.mjs';
import { UnknotError } from '../core/errors.mjs';
import { matcher } from '../core/glob.mjs';
import { fields, requireField } from '../core/observation-format.mjs';
import { currentGeneration, loadRecords } from './records.mjs';

const isName = (value) => typeof value === 'string' && value.trim().length > 0;

export function readContextMap(ctx, path) {
  const data = readManifest(ctx, path);
  let entries;
  if (Array.isArray(data)) {
    entries = data.map((row) => {
      fields(row, ['name', 'globs'], 'context map entry');
      return [row.name, row.globs];
    });
  } else {
    fields(data, ['contexts'], 'context map');
    const { contexts } = data;
    requireField(contexts && typeof contexts === 'object' && !Array.isArray(contexts), 'context map must contain a contexts object');
    entries = Object.entries(contexts);
  }
  const patterns = new Map();
  for (const [name, globs] of entries) {
    requireField(isName(name) && !patterns.has(name), 'context names must be nonempty and unique');
    requireField(Array.isArray(globs) && globs.every(isName), `context ${name} must have an array of file paths or globs`);
    try {
      patterns.set(name, matcher(globs));
    } catch (e) {
      throw new UnknotError('UK_SCHEMA_INVALID', `invalid glob in context ${name}: ${e.message}`);
    }
  }
  const names = [...patterns.keys()].sort();
  const cache = new Map();
  return {
    names,
    matches(file) {
      if (!cache.has(file)) cache.set(file, names.filter((name) => patterns.get(name)(file)));
      return cache.get(file);
    },
  };
}

function overlaps(map, files) {
  const counts = new Map();
  for (const file of files) {
    for (const name of map.matches(file)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

export function declaredContext(map, paths) {
  const files = new Set(paths.filter(Boolean));
  const counts = overlaps(map, files);
  let best;
  for (const [name, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    const share = count / files.size;
    if (share > (best?.share ?? 0.5)) best = { name, share };
  }
  return best;
}

function compareLevel(map, totals, records, paths) {
  const best = new Map();
  const spanning_candidates = [];
  for (const record of records) {
    const files = new Set(record.candidate.modules.map((id) => paths.get(id)).filter(Boolean));
    const spans = [];
    for (const [name, shared] of overlaps(map, files)) {
      const purity = shared / files.size;
      const coverage = shared / totals.get(name);
      const jaccard = shared / (totals.get(name) + files.size - shared);
      if (jaccard > (best.get(name)?.jaccard ?? 0)) {
        best.set(name, { best_match: record.id, purity, coverage, jaccard });
      }
      if (purity > 0.1) spans.push({ name, share: purity });
    }
    if (spans.length >= 3) spanning_candidates.push({ id: record.id, contexts: spans.sort((a, b) => a.name.localeCompare(b.name)) });
  }
  const contexts = map.names.map((name) => ({
    name,
    files: totals.get(name) ?? 0,
    ...(best.get(name) ?? { best_match: null, purity: 0, coverage: 0, jaccard: 0 }),
  }));
  return { contexts, unmatched_contexts: contexts.filter((c) => c.jaccard < 0.2).map((c) => c.name), spanning_candidates };
}

export function compareContextMap(ctx, map) {
  const generation = currentGeneration(ctx);
  // A persistent run can contain several decompositions. The latest event names its own records.
  const event = ctx.store.get('SELECT run_id, payload FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1', 'decomposition.recommended');
  requireField(event, 'run unknot decompose before comparing a context map');
  const payload = JSON.parse(event.payload);
  const ids = new Set(payload.recommendations.map((r) => r.id));
  const records = loadRecords(ctx).filter((r) => ids.has(r.id) && r.run_id === event.run_id && r.graph_generation === generation);
  requireField(records.length === ids.size && (payload.graph_generation ?? generation) === generation,
    'saved candidates are missing or from an older graph generation, rerun unknot decompose');
  const paths = new Map(ctx.store.all('SELECT id, path FROM nodes WHERE type = ? AND path IS NOT NULL', 'module').map(({ id, path }) => [id, path]));
  const totals = overlaps(map, new Set(paths.values()));
  const report = {
    graph_generation: generation,
    run_id: event.run_id,
    top_level: compareLevel(map, totals, records.filter((r) => !r.drill_down_of), paths),
    drill_down: compareLevel(map, totals, records.filter((r) => r.drill_down_of), paths),
  };
  requireField(currentGeneration(ctx) === generation, 'graph changed during comparison, rerun the report');
  return report;
}
