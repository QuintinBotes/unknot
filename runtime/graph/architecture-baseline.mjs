import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { git } from '../apply/git.mjs';
import { digest } from '../core/canonical.mjs';
import { UnknotError } from '../core/errors.mjs';
import { resolveInside } from '../core/paths.mjs';

export const BASELINE_PATH = '.unknot/architecture-baseline.json';
const kind = 'architecture.rule-violation';

export const architectureKey = (id, edge) => JSON.stringify([id, edge.type, edge.from, edge.to]);

export function baselineFor(violations) {
  const entries = violations.map(({ id, edge }) => {
    const fingerprint = digest({ kind, key: architectureKey(id, edge) });
    return [fingerprint, { rule: id, type: edge.type, from: edge.from, to: edge.to }];
  });
  entries.sort(([a], [b]) => a.localeCompare(b));
  return { version: 1, violations: Object.fromEntries(entries) };
}

function invalid(reason) {
  return new UnknotError('UK_BASELINE_INVALID', BASELINE_PATH + ': ' + reason);
}

export function parseArchitectureBaseline(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw invalid('malformed JSON'); }
  if (data?.version !== 1 || !data.violations || typeof data.violations !== 'object' || Array.isArray(data.violations)) {
    throw invalid('expected version 1 and a violations object');
  }
  for (const [fp, row] of Object.entries(data.violations)) {
    if (![row?.rule, row?.type, row?.from, row?.to].every((v) => typeof v === 'string' && v.length) ||
        digest({ kind, key: architectureKey(row.rule, row) }) !== fp) throw invalid('invalid edge fingerprint ' + fp);
  }
  return data;
}

/** Read a regular file from the specified revision. Only a committed baseline may exempt an edge. */
export function committedBaseline(root, commit) {
  if (!commit) return baselineFor([]);
  const entry = git(root, ['ls-tree', '-z', commit, '--', BASELINE_PATH]).stdout;
  if (!entry) return baselineFor([]);
  const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
  if (!match) throw invalid('expected a regular file');
  return parseArchitectureBaseline(git(root, ['cat-file', 'blob', match[1]]).stdout);
}

export function writeBaseline(root, baseline) {
  const path = resolveInside(root, BASELINE_PATH);
  if (path.abs !== path.real || path.isSymlink) throw invalid('expected a regular file inside the project');
  const tmp = path.abs + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(baseline, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, path.abs);
  } finally {
    rmSync(tmp, { force: true });
  }
}
