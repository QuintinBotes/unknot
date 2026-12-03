// Only the pristine baseline supplies coverage numbers for the approval decision.
// Run the patched command separately so the slice cannot replace the baseline producer.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { readCoverage } from '../../adapters/quality/coverage.mjs';
import { git } from '../apply/git.mjs';
import { createWorktree, removeWorktree } from '../apply/worktree.mjs';
import { brokerExec } from '../broker/broker.mjs';
import { digest, randomId, sha256 } from '../core/canonical.mjs';
import { resolveInside } from '../core/paths.mjs';

/** Changed baseline lines; with `around`, a pure insertion (`-N,0`) adds the baseline lines N and N+1 it sits between. */
export function baselineLines(worktree, baseline, path, { around = false } = {}) {
  const diff = git(worktree, ['--literal-pathspecs', 'diff', '--cached', '--no-renames', '--no-ext-diff',
    '--no-textconv', '--unified=0', baseline, '--', path]).stdout;
  const created = /^--- \/dev\/null$/m.test(diff);
  const lines = [];
  const add = (n) => n >= 1 && lines.at(-1) !== n && lines.push(n);
  for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const start = Number(hunk[1]);
    const count = Number(hunk[2] ?? 1);
    if (around && count === 0 && !created) [start, start + 1].forEach(add);
    for (let n = start; n < start + count; n++) add(n);
  }
  return lines;
}

export function reportPath(root, path, what = 'coverage') {
  const target = resolveInside(root, path, { allowRoot: false });
  if (isAbsolute(path) || path.split(/[\\/]/).some((s) => ['..', '.git', '.unknot'].includes(s)) || target.real !== target.abs || target.isSymlink) {
    throw new Error(`${what} report must be a regular file inside the measurement worktree`);
  }
  return target.abs;
}

/** The changed baseline lines of each path the index of `tree` changes against `baseline`. */
export function touchedLines(tree, baseline, options) {
  const touched = new Map();
  const changed = git(tree, ['diff', '--cached', '--name-only', '--no-renames', '-z', baseline]).stdout.split('\0').filter(Boolean);
  for (const path of changed) touched.set(path, baselineLines(tree, baseline, path, options));
  return touched;
}

/** The text of a fresh report the measured command wrote: one regular file, no link, up to 64 MiB. */
export function readReport(root, path, what = 'coverage') {
  const fd = openSync(reportPath(root, path, what), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) throw new Error(`${what} report must be a single regular file up to 64 MiB`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

async function measure(ctx, { config, run, slice, obligation, patch }) {
  const id = 'coverage-' + randomId(12);
  const tree = createWorktree(ctx, id, slice.baseline_commit, { files: config.apply?.worktree_files ?? [], protectedPaths: config.protected_paths ?? [] });
  try {
    if (patch) git(tree.path, ['apply', '--index', '--binary', '--whitespace=nowarn', '-'], { input: patch });
    const touched = patch ? touchedLines(tree.path, slice.baseline_commit) : new Map();
    const paths = new Set(git(tree.path, ['ls-files', '-z']).stdout.split('\0').filter(Boolean));
    const report = config.quality.coverage_report ?? 'coverage/lcov.info';
    if (lstatSync(reportPath(tree.path, report), { throwIfNoEntry: false })) throw new Error('coverage report already exists before the configured command');
    const { record } = await brokerExec(ctx, {
      argv: config.commands.test_coverage, cwd: tree.path, origin: 'configured', run, writable: [tree.path],
      config: { ...config, security: { ...config.security, require_os_sandbox: true } },
      obligation, sliceId: slice.id, diffHash: slice.diff_hash, timeoutMs: config.limits.max_runtime_minutes * 60_000,
    });
    if (record.verdict !== 'pass') return { record };
    const text = readReport(tree.path, report);
    return { record, touched, report: readCoverage(text, { paths, root: tree.path }), digest: 'sha256:' + sha256(text) };
  } finally {
    removeWorktree(ctx, id, { deleteBranch: true });
  }
}

export function coveragePolicyDigest(config) {
  return digest({ command: config.commands.test_coverage, report: config.quality.coverage_report ?? 'coverage/lcov.info',
    minimum: config.quality.min_touched_coverage ?? 1 });
}

export async function touchedCoverage({ ctx, config, run, slice, patch, obligation }) {
  const threshold = config.quality.min_touched_coverage ?? 1;
  const data = { measured: false, baseline_commit: slice.baseline_commit, diff_hash: slice.diff_hash, threshold, runs: {} };
  if (!config.commands?.test_coverage) return { verdict: 'inconclusive', detail: 'The configured coverage command is unavailable.', data };
  data.policy_digest = coveragePolicyDigest(config);
  let baseline, touched;
  for (const phase of ['baseline', 'changed']) {
    const result = await measure(ctx, { config, run, slice, obligation, patch: phase === 'changed' ? patch : null });
    data.runs[phase] = { execution: result.record.id, sandbox: result.record.sandbox, verdict: result.record.verdict,
      ...(result.report && { format: result.report.format, report_digest: result.digest, unmatched: result.report.unmatched }) };
    if (result.record.verdict !== 'pass') return { verdict: result.record.verdict, detail: `Coverage tests on the ${phase} revision returned ${result.record.verdict}.`, data };
    if (phase === 'baseline') baseline = new Map(result.report.files.map((f) => [f.path, new Set(f.covered)]));
    else touched = result.touched;
  }
  const files = [...touched].map(([path, lines]) => {
    const uncovered = lines.filter((n) => !baseline.get(path)?.has(n));
    const covered = lines.length - uncovered.length;
    return { path, touched: lines.length, covered, share: lines.length ? covered / lines.length : null, uncovered };
  });
  const missing = files.filter((f) => !f.covered || f.share < threshold);
  Object.assign(data, { measured: true, files });
  if (missing.length || !files.length) {
    const detail = missing.map((f) => `${f.path}: ${f.touched ? f.uncovered.join(', ') : 'no changed baseline lines'}`).join('; ');
    return { verdict: 'inconclusive', needsHuman: true, detail: 'Touched lines not executed by any test: ' + (detail || 'no changed baseline lines'), data };
  }
  return { verdict: 'pass', detail: `The baseline tests executed the required share of touched lines in ${files.length} file(s). The changed tests passed.`, data };
}
