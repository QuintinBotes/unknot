// Mutation testing on the slice's touched lines (#528). Only the pristine baseline is mutated, with its
// own tests, so the slice cannot weaken the tests being measured. The runtime scores only the mutants
// that start on a touched baseline line, whatever the tool mutated, from a mutation-testing-elements
// JSON report (Stryker, Stryker.NET and others write it).
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { git } from '../apply/git.mjs';
import { createWorktree, removeWorktree } from '../apply/worktree.mjs';
import { brokerExec } from '../broker/broker.mjs';
import { digest, randomId, sha256 } from '../core/canonical.mjs';
import { readReport, reportPath, touchedLines } from './touched-coverage.mjs';

const DETECTED = new Set(['Killed', 'Timeout']);
const UNDETECTED = new Set(['Survived', 'NoCoverage']);

const floorOf = (config) => config.verify?.mutation_floor ?? 0.8;
const reportOf = (config) => config.verify?.mutation_report ?? 'reports/mutation/mutation.json';

export function mutationPolicyDigest(config) {
  return digest({ command: config.commands?.test_mutation, report: reportOf(config), floor: floorOf(config) });
}

/** `path:start-end` ranges of the touched lines, comma-separated: Stryker's `--mutate` syntax. */
export function mutateRanges(touched) {
  const out = [];
  for (const [path, lines] of touched) {
    for (let i = 0; i < lines.length; i++) {
      let j = i;
      while (j + 1 < lines.length && lines[j + 1] === lines[j] + 1) j++;
      out.push(`${path}:${lines[i]}-${lines[j]}`);
      i = j;
    }
  }
  return out.join(',');
}

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Mutants of a mutation-testing-elements report, keyed by repository-relative path. */
export function readMutants(text, root) {
  const json = JSON.parse(text);
  if (!json || typeof json.files !== 'object' || json.files === null) throw new Error('mutation report has no `files` object (expected mutation-testing-elements JSON)');
  const base = typeof json.projectRoot === 'string' && isAbsolute(json.projectRoot) ? json.projectRoot : root;
  const byPath = new Map();
  for (const [name, file] of Object.entries(json.files)) {
    const path = relative(real(root), real(resolve(base, name.replaceAll('\\', '/')))).split('\\').join('/');
    if (path.startsWith('..') || isAbsolute(path)) continue;
    byPath.set(path, (file?.mutants ?? []).map((m) => ({ line: m?.location?.start?.line, column: m?.location?.start?.column, mutator: m?.mutatorName, status: m?.status })));
  }
  return byPath;
}

export async function touchedMutation({ ctx, config, run, slice, patch, obligation }) {
  const floor = floorOf(config);
  const data = { measured: false, baseline_commit: slice.baseline_commit, diff_hash: slice.diff_hash, floor };
  if (!config.commands?.test_mutation) return { verdict: 'inconclusive', detail: 'The configured mutation command is unavailable.', data };
  data.policy_digest = mutationPolicyDigest(config);
  const id = 'mutation-' + randomId(12);
  const tree = createWorktree(ctx, id, slice.baseline_commit, { files: config.apply?.worktree_files ?? [], protectedPaths: config.protected_paths ?? [] });
  let mutants;
  let touched;
  try {
    // The patch goes into the index only, to read the touched lines; the files the tool mutates stay the baseline's.
    git(tree.path, ['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], { input: patch });
    touched = touchedLines(tree.path, slice.baseline_commit);
    git(tree.path, ['reset', '-q']);
    const ranges = mutateRanges(touched);
    if (!ranges) return { verdict: 'inconclusive', needsHuman: true, detail: 'No touched baseline line to mutate: a person confirms the tests pin this change.', data };
    const report = reportOf(config);
    if (lstatSync(reportPath(tree.path, report, 'mutation'), { throwIfNoEntry: false })) throw new Error('mutation report already exists before the configured command');
    const { record } = await brokerExec(ctx, {
      argv: config.commands.test_mutation.map((a) => a.replaceAll('{touched}', ranges)), cwd: tree.path, origin: 'configured', run, writable: [tree.path],
      config: { ...config, security: { ...config.security, require_os_sandbox: true } },
      obligation, sliceId: slice.id, diffHash: slice.diff_hash, timeoutMs: config.limits.max_runtime_minutes * 60_000,
    });
    data.run = { execution: record.id, sandbox: record.sandbox, verdict: record.verdict };
    if (record.verdict !== 'pass') return { verdict: record.verdict, detail: `The mutation command on the baseline returned ${record.verdict}.`, data };
    const text = readReport(tree.path, report, 'mutation');
    data.run.report_digest = 'sha256:' + sha256(text);
    mutants = readMutants(text, tree.path);
  } finally {
    removeWorktree(ctx, id, { deleteBranch: true });
  }
  const files = [...touched].map(([path, lines]) => {
    const on = new Set(lines);
    const scored = (mutants.get(path) ?? []).filter((m) => on.has(m.line) && (DETECTED.has(m.status) || UNDETECTED.has(m.status)));
    const survived = scored.filter((m) => UNDETECTED.has(m.status));
    return { path, mutants: scored.length, killed: scored.length - survived.length, survived };
  });
  const total = files.reduce((n, f) => n + f.mutants, 0);
  const killed = files.reduce((n, f) => n + f.killed, 0);
  Object.assign(data, { files, mutants: total, killed, score: total ? killed / total : null });
  if (!total) return { verdict: 'inconclusive', needsHuman: true, detail: 'The mutation report has no mutant on a touched baseline line: a person confirms the tests pin this change.', data };
  data.measured = true;
  const pct = (x) => `${Math.round(x * 1000) / 10}%`;
  const summary = `Baseline tests killed ${killed} of ${total} mutants on touched lines (${pct(killed / total)}; verify.mutation_floor ${pct(floor)}).`;
  if (killed / total >= floor) return { verdict: 'pass', detail: summary, data };
  const where = files.flatMap((f) => f.survived.map((m) => `${f.path}:${m.line}:${m.column} ${m.mutator} (${m.status})`));
  return { verdict: 'fail', detail: `${summary} Surviving: ${where.join('; ')}`, data };
}
