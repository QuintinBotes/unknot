// Where the SCIP index is, whether it is behind the code, and how to make one. Used by the
// adapter (to find the file) and by `unknot doctor`. A person can always supply an index; with
// adapters.scip.run enabled, Unknot may instead broker a table-selected local indexer.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { UnknotError } from '../../../runtime/core/errors.mjs';
import { isSecretPath, resolveInside } from '../../../runtime/core/paths.mjs';
import { git, isRepo, listFiles } from '../../../runtime/apply/git.mjs';
import { projectPrefix } from './analyze.mjs';
import { documentLanguage, executableOnPath, indexersForSourcePaths, projectMarker } from './indexers.mjs';
import { scipRecords } from './reader.mjs';

export const DEFAULT_INDEX = 'index.scip';

/** Identifies the bytes behind offsets kept across maps, including rewrites that preserve mtime. */
export const indexStamp = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

/** The indexers' own commands (see each project's README) for producing a supplied index. */
export const HOW_TO = Object.freeze([
  'C# (Roslyn): `dotnet tool install --global scip-dotnet`, then `scip-dotnet index` in the solution folder (scip-dotnet'
  + ' builds the projects itself, so it needs the .NET SDK and restored packages)',
  'TypeScript and JavaScript: `npm install -g @sourcegraph/scip-typescript`, then `scip-typescript index` in the project folder'
  + ' (`--yarn-workspaces`, `--pnpm-workspaces` or `--infer-tsconfig` as the project needs)',
  'Java and Kotlin: scip-java; Python: scip-python (see each indexer\'s README)',
]);

/**
 * The index files for `adapters.scip.index` (a path or a list of paths relative to the repository),
 * else `index.scip` at the repository root when present. A configured path that is missing is
 * reported as `missing`, not skipped silently.
 * @returns {{configured: boolean, entries: {rel: string, abs: string, size: number, mtimeMs: number, stamp: string}[], missing: string[]}}
 */
export function locateIndexes(root, options = {}) {
  const configured = options.index !== undefined && options.index !== null;
  const wanted = configured ? [].concat(options.index).map(String) : [DEFAULT_INDEX];
  const entries = [];
  const missing = [];
  for (const w of wanted) {
    const { abs, rel } = resolveInside(root, w);
    if (isSecretPath(rel)) throw new UnknotError('UK_POLICY_DENIED', `${rel} is a credential path`);
    let st = null;
    try {
      st = statSync(abs, { bigint: true });
    } catch {
      st = null;
    }
    if (st?.isFile()) entries.push({ rel, abs, size: Number(st.size), mtimeMs: Number(st.mtimeNs) / 1e6, stamp: indexStamp(st) });
    else if (configured) missing.push(rel);
  }
  return { configured, entries, missing };
}

/** Repository paths of the files an index covers (documents only are decoded: cheap). */
export function coveredPaths(root, entry) {
  return indexContents(root, entry).paths;
}

/** Coverage and normalized languages from a single scan of the document headers. */
export function indexContents(root, entry) {
  const paths = [];
  const languages = new Set();
  let prefix = '';
  for (const rec of scipRecords(entry.abs, { pathsOnly: true })) {
    if (rec.type === 'metadata') prefix = projectPrefix(root, rec.value.project_root);
    else if (rec.type === 'document') {
      const { relative_path: path } = rec.value;
      if (path) paths.push(prefix ? `${prefix}/${path}` : path);
      const language = documentLanguage(rec.value);
      if (language) languages.add(language);
    }
  }
  return { paths, languages };
}

/** Language ids declared by the index documents, normalized for the registry table. */
export function indexLanguages(entry) {
  const out = new Set();
  for (const rec of scipRecords(entry.abs, { pathsOnly: true })) {
    if (rec.type !== 'document') continue;
    const language = documentLanguage(rec.value);
    if (language) out.add(language);
  }
  return out;
}

/**
 * The commit the index describes: the newest first-parent commit no later than it, or the empty
 * tree when HEAD's whole history is later. Merged work counts from its merge, whatever its own dates.
 */
export function indexedCommit(root, entry) {
  const at = Math.floor(entry.mtimeMs / 1000);
  // HEAD's reflog names what was checked out when the index was written, also after a checkout or reset to older code (#468).
  const reflog = git(root, ['log', '-g', '--date=unix', '--format=%H %gd', 'HEAD'], { check: false });
  if (reflog.status === 0) {
    for (const line of reflog.stdout.split('\n')) {
      const m = /^([0-9a-f]+) HEAD@\{(\d+)\}$/.exec(line);
      if (m && Number(m[2]) <= at) return m[1];
    }
  }
  const found = git(root, ['rev-list', '-1', '--first-parent', `--min-age=${at}`, 'HEAD'], { check: false });
  if (found.status !== 0) return 'HEAD'; // no commit yet
  return found.stdout.trim() || git(root, ['hash-object', '-t', 'tree', '/dev/null']).stdout.trim();
}

/**
 * The doctor checks for the SCIP index and each detected, table-selected indexer:
 * `[{ name, level, detail }]`.
 * stale = files the index covers changed since the commit it describes.
 */
export function scipChecks(root, options = {}) {
  const checks = [];
  const how = HOW_TO.map((h) => `  ${h}`).join('\n');
  let found;
  try {
    found = locateIndexes(root, options);
  } catch (err) {
    return [{ name: 'scip index', level: 'warn', detail: String(err.message ?? err) }];
  }
  if (found.missing.length) checks.push({ name: 'scip index', level: 'warn', detail: `configured but not found: ${found.missing.join(', ')}. Produce it with the indexer's own command:\n${how}` });
  if (!found.entries.length && !found.missing.length) {
    checks.push({ name: 'scip index', level: 'info', detail: `none configured and no ${DEFAULT_INDEX} at the repository root (optional: without it C# and other languages are read lexically). These are the indexers' own commands for a supplied index:\n${how}\nThen set adapters.scip.index if it is not at ${DEFAULT_INDEX}; or opt into a brokered local indexer with adapters.scip.run: true.` });
  }
  for (const e of found.entries) {
    let detail = `${e.rel} (${(e.size / 1048576).toFixed(1)} MB, written ${new Date(e.mtimeMs).toISOString()})`;
    let level = 'ok';
    try {
      const paths = coveredPaths(root, e);
      const stale = staleCoveredFiles(root, e, paths);
      detail += `, covers ${paths.length} files`;
      if (stale.length) {
        level = 'warn';
        detail += `; stale: ${stale.length} of them changed since it was written; run the indexer again:\n${how}`;
      } else detail += isRepo(root) ? '; current with every file it covers' : '; age unknown (not a git repository)';
    } catch (err) {
      level = 'warn';
      detail += `; unreadable: ${err.message}`;
    }
    checks.push({ name: 'scip index', level, detail });
  }
  let paths = [];
  try {
    paths = listFiles(root);
  } catch {
    // The index status above is still useful outside a git checkout.
  }
  for (const entry of indexersForSourcePaths(paths, options)) {
    const installed = executableOnPath(entry.executable);
    const marker = projectMarker(entry, paths);
    const markerNote = marker ? '' : `; no project marker (${entry.markers.map((m) => m.replace(/^\*\*\//, '')).join(' or ')})`;
    const detail = `${entry.executable}: ${installed ? `installed (${installed})` : 'not installed'}; run: ${options.run === true ? 'on' : 'off'}; executes repository code: ${entry.executesRepositoryCode ? 'yes' : 'no'}${markerNote}${entry.needsNetwork ? '; a missing local restore falls back to lexical because network stays disabled' : ''}`;
    checks.push({ name: `scip ${entry.language}`, level: 'info', detail });
  }
  return checks;
}

/**
 * Why an index cannot be evidence for this code, or null. An index committed to the repository
 * is repository content (anyone who can push could write it, and Unknot treats repository text
 * as data), yet its facts would be trusted as compiler-resolved, so it is set aside. In a git
 * checkout a changed file is set aside on its own (staleCoveredFiles); elsewhere any covered
 * file written after the index sets the whole index aside.
 */
export function indexTrustProblem(root, entry, coveredFiles, repo = isRepo(root)) {
  if (repo && git(root, ['ls-files', '--error-unmatch', '--', `:(literal)${entry.rel}`], { check: false }).status === 0) {
    return `${entry.rel} is committed to the repository; produce it locally and keep it out of git (add it to .gitignore)`;
  }
  if (repo) return null;
  const changed = newerThan(root, entry, coveredFiles)[0];
  return changed ? `${changed} changed after ${entry.rel} was written; run the indexer again` : null;
}

const newerThan = (root, entry, files) => files.filter((f) => {
  try {
    return statSync(join(root, f)).mtimeMs > entry.mtimeMs;
  } catch {
    return false;
  }
});

/** The paths whose working-tree content differs from `base`, and the untracked ones. */
export function workingChanges(root, base) {
  const diff = git(root, ['diff', '--relative', '--no-renames', '--name-only', '-z', base, '--', '.'], { check: false });
  if (diff.status !== 0) return null; // no HEAD yet: nothing to compare against
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', '.'], { check: false });
  return { tracked: diff.stdout.split('\0').filter(Boolean), untracked: untracked.stdout.split('\0').filter(Boolean) };
}

/**
 * Covered files the accepted index no longer describes: tracked files whose content differs
 * from the commit it describes, and untracked files written after the index. Outside Git,
 * indexTrustProblem decides.
 */
export function staleCoveredFiles(root, entry, coveredFiles, changes) {
  if (changes === undefined) {
    if (!isRepo(root)) return [];
    changes = workingChanges(root, indexedCommit(root, entry));
  }
  if (!changes) return newerThan(root, entry, coveredFiles);
  const covered = new Set(coveredFiles);
  return [...changes.tracked.filter((p) => covered.has(p)), ...newerThan(root, entry, changes.untracked.filter((p) => covered.has(p)))];
}
