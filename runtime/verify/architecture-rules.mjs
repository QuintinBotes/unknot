// Measure the approved baseline and staged Git tree through the normal mapper in disposable storage.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../apply/git.mjs';
import { digest } from '../core/canonical.mjs';
import { UnknotError } from '../core/errors.mjs';
import { resolveInside } from '../core/paths.mjs';
import { projectPaths } from '../core/project.mjs';
import { BASELINE_PATH, baselineFor, committedBaseline, writeBaseline } from '../graph/architecture-baseline.mjs';
import { architecturePolicyDigest, architectureViolations } from '../graph/architecture-rules.mjs';
import { mapRepository } from '../graph/builder.mjs';
import { Graph } from '../graph/graph.mjs';
import { IMPORT_KEYS } from '../graph/runtime-imports.mjs';
import { Store } from '../state/store.mjs';

export const hasArchitectureRules = (config) => Object.keys(config.architecture?.rules ?? {}).length > 0;

async function measure(ctx, root, dir, config) {
  const paths = { ...projectPaths(dir), root };
  const store = new Store(paths.db);
  try {
    for (const key of IMPORT_KEYS) {
      const value = ctx.store.meta(key);
      if (value) store.meta(key, value);
    }
    const snapshot = { root, paths, store, projectId: ctx.projectId };
    const mapped = await mapRepository(snapshot, { config, configDigest: digest(config), history: false });
    const gaps = [...mapped.failures, ...mapped.unavailable, ...(mapped.dependencies ?? []).filter((r) => r.status === 'stale')];
    if (gaps.length) throw new UnknotError('UK_BASELINE_INVALID', 'Incomplete architecture map: ' + JSON.stringify(gaps.slice(0, 3)));
    return baselineFor(architectureViolations(Graph.fromStore(store), config.architecture.rules)).violations;
  } finally {
    store.close();
  }
}

async function ruleDelta(ctx, config, slice, frozen, patch) {
  const tmp = mkdtempSync(join(tmpdir(), 'unknot-rules-'));
  const checkout = join(tmp, 'checkout');
  const prefix = git(ctx.root, ['rev-parse', '--show-prefix']).stdout.trim();

  const filter = ['-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
  // Import indexes available in the snapshot. Never run a repository build to generate an index.
  const mapConfig = { ...config, adapters: { ...config.adapters, scip: { ...config.adapters?.scip, run: false } } };
  try {
    git(ctx.root, [...filter, 'worktree', 'add', '--detach', '--quiet', checkout, slice.baseline_commit]);
    const root = resolveInside(checkout, prefix || '.').abs;
    const before = Object.keys(frozen.violations).length ? await measure(ctx, root, join(tmp, 'before'), mapConfig) : {};
    git(checkout, ['apply', '--index', '--binary', '--whitespace=nowarn', '-'], { input: patch });
    resolveInside(checkout, prefix || '.');
    const staged = committedBaseline(root, git(checkout, ['write-tree']).stdout.trim());
    const after = await measure(ctx, root, join(tmp, 'after'), mapConfig);
    const retained = { ...frozen.violations };
    const added = [];
    for (const [fp, edge] of Object.entries(after)) {
      if (!Object.hasOwn(before, fp) || !Object.hasOwn(frozen.violations, fp)) added.push(edge);
    }
    for (const fp of Object.keys(before)) if (!Object.hasOwn(after, fp)) delete retained[fp];
    return { added, staged, expected: { version: 1, violations: retained } };
  } finally {
    git(ctx.root, ['worktree', 'remove', '--force', checkout], { check: false });
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function pruneArchitectureBaseline(ctx, config, slice, staged) {
  const frozen = committedBaseline(ctx.root, slice.baseline_commit);
  if (!Object.keys(frozen.violations).length) return false;
  const prefix = git(ctx.root, ['rev-parse', '--show-prefix']).stdout.trim();
  if (staged.files.includes(prefix + BASELINE_PATH)) return false;
  const { expected } = await ruleDelta(ctx, config, slice, frozen, staged.patch);
  if (Object.keys(expected.violations).length === Object.keys(frozen.violations).length) return false;
  writeBaseline(resolveInside(slice.worktree, prefix || '.').abs, expected);
  return true;
}

export function baselineEdits(ctx, slice, path) {
  if (path !== BASELINE_PATH && !path.endsWith('/' + BASELINE_PATH)) return null;
  const prefix = git(ctx.root, ['rev-parse', '--show-prefix']).stdout.trim();
  if (path !== prefix + BASELINE_PATH) return null;
  const frozen = committedBaseline(ctx.root, slice.baseline_commit);
  const staged = committedBaseline(ctx.root, git(slice.worktree, ['write-tree']).stdout.trim());
  return {
    grows: Object.keys(staged.violations).some((fp) => !Object.hasOwn(frozen.violations, fp)),
    shrinks: Object.keys(staged.violations).length < Object.keys(frozen.violations).length,
  };
}

export async function verifyArchitecture({ ctx, config, slice, patch }) {
  const frozen = committedBaseline(ctx.root, slice.baseline_commit);
  const { added, expected, staged } = await ruleDelta(ctx, config, slice, frozen, patch);
  const mismatch = digest(staged) !== digest(expected);
  const details = added.map((e) => e.rule + ': ' + e.from + ' ' + e.type + ' ' + e.to);
  if (mismatch) details.push('The staged architecture baseline must retain exactly the existing exceptions that still apply.');
  return { verdict: details.length ? 'fail' : 'pass', detail: details.join('; ') || 'Architecture rules pass.',
    data: { violations: added, retained: Object.keys(expected.violations).length, policy_digest: architecturePolicyDigest(config) } };
}
