// Imported coverage informs the plan. It never discharges a verification obligation.
import { posix } from 'node:path';
import { matcher } from '../core/glob.mjs';
import { isTestCode } from '../graph/census.mjs';
import { languageForPath } from '../graph/languages.mjs';
import { plannedKinds } from '../policy/kinds.mjs';

/** Prefer observed test modules. Otherwise propose a filename using this language's test conventions. */
function testScope(ctx, files) {
  const linked = ctx.store.all(`SELECT DISTINCT e.dst, t.path FROM edges e JOIN nodes t ON t.id = e.src
    WHERE e.type = 'TESTS' AND e.dst IN (SELECT value FROM json_each(?)) ORDER BY e.dst, t.path`,
  JSON.stringify(files.map((f) => 'module:' + f.path)));
  const scope = new Set();
  const associated = new Set();
  for (const row of linked) {
    if (!row.path || !isTestCode(row.path)) continue;
    scope.add(row.path);
    associated.add(row.dst);
  }
  for (const f of files) {
    if (associated.has('module:' + f.path)) continue;
    const { name, ext } = posix.parse(f.path);
    const stem = name.replace(/[^\p{Letter}\p{Number}_.-]/gu, '?');
    const conventions = languageForPath(f.path)?.testGlobs.filter((glob) => /^\*\*\/[^*/]*\*[^*/]*$/.test(glob)) ?? [];
    for (const glob of conventions.length ? conventions : ['**/*.test' + ext]) {
      const [prefix, suffix] = glob.slice(3).split('*');
      scope.add('**/' + prefix + stem + suffix);
    }
  }
  return [...scope].sort();
}

export function coveragePrerequisite(ctx, report, draft) {
  if (!report || (draft.kind ?? 'code') !== 'code' || !draft.scope?.include?.length) return null;
  if (!plannedKinds(ctx, draft).shape.includes('refactor')) return null;
  const include = matcher(draft.scope.include);
  const exclude = matcher(draft.scope.exclude);
  const changes = new Set((draft.changes ?? []).map((c) => c.path));
  const files = report.files.filter((f) => f.covered.length < f.executable.length && !isTestCode(f.path)
    && include(f.path) && !exclude(f.path) && (!changes.size || changes.has(f.path)));
  if (!files.length) return null;
  const examples = files.slice(0, 5).map((f) => f.path).join(', ');
  const missing = files.reduce((sum, f) => sum + f.executable.length - f.covered.length, 0);
  return { targets: files.map((f) => f.path), draft: {
    objective: `Add characterization tests for ${examples}${files.length > 5 ? ' and ' + (files.length - 5) + ' more files' : ''}`,
    scope: { include: testScope(ctx, files), exclude: [] },
    rationale: `Coverage from ${report.source} at ${report.commit} reports ${missing} unexecuted line(s) across ${files.length} file(s) targeted by the refactor.`,
    invariants: ['Pin the current behaviour of the uncovered code before changing it.'],
  } };
}
