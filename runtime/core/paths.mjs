// Canonical path and symlink checks (spec §16.3).
//
// Every path that reaches a policy decision goes through `resolveInside`, which answers
// one question: after following every symlink that exists on disk, is this path still
// inside the root it claims to be in? Lexical checks alone are not enough: `src/link`
// can be a symlink to `/etc`, and `src/link/passwd` normalises to something innocent.

import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { UnknotError } from './errors.mjs';
import { matchAny } from './glob.mjs';

export function toPosix(p) {
  return sep === '/' ? p : p.split(sep).join('/');
}

/** True when `child` is `parent` or below it. Both must already be absolute and canonical. */
export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Whether a repository-relative path lies under a code root (`.` or empty: the whole repository). */
export function underRoot(path, root) {
  if (root === '.' || root === '') return true;
  if (typeof root !== 'string' || !root) return false;
  const r = root.replace(/^\.\//, '').replace(/\/+$/, '');
  return r === '.' || r === '' || path === r || path.startsWith(`${r}/`);
}

export const isDotDirectoryPath = (path) => /(?:^|\/)\.[^/]+\//.test(path);

/** CI and lint tooling directories and static-analysis rule files. */
export const isStaticToolingPath = (path) => isDotDirectoryPath(path)
  || /(?:^|\/)(?:semgrep(?:-rules)?|codeql(?:-queries)?|eslint[-_]?rules|eslint\/rules)\//i.test(path)
  || /(?:^|\/)\.?semgrep[^/]*\.ya?ml$/i.test(path);

/** Index a fixed set of repository-relative directories for a link pass. Return
 * enclosing roots from outermost to innermost, including the empty repository root. */
export function enclosingRoots(directories) {
  const cache = new Map();
  const empty = [];
  return (path) => {
    if (!directories.size) return empty;
    const end = path.lastIndexOf('/');
    const parent = end < 0 ? '' : path.slice(0, end);
    let roots = cache.get(parent);
    if (roots) return roots;
    roots = [];
    if (directories.has('')) roots.push('');
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      const prefix = path.slice(0, slash);
      if (prefix && directories.has(prefix)) roots.push(prefix);
    }
    cache.set(parent, roots);
    return roots;
  };
}

/**
 * Display names for units that may share one (#109): the name alone when it is unique, otherwise
 * the fewest trailing folders of the unit's directory that tell it apart (`billing/Api`), and the
 * unit's path when even its directory does not.
 * @param {{id: string, name: string, dir: string, path?: string}[]} units
 * @returns {Map<string, string>} id -> display name
 */
export function distinctNames(units) {
  const groups = new Map();
  for (const u of units) groups.set(u.name, [...(groups.get(u.name) ?? []), u]);
  const out = new Map();
  for (const group of groups.values()) {
    const segs = group.map((u) => u.dir.split('/').filter((s) => s && s !== '.'));
    const label = (i, k) => {
      const tail = segs[i].slice(Math.max(0, segs[i].length - k));
      return (tail.at(-1) === group[i].name ? tail : [...tail, group[i].name]).join('/');
    };
    let k = 0;
    while (k <= Math.max(...segs.map((s) => s.length)) && new Set(group.map((_, i) => label(i, k))).size < group.length) k++;
    const unique = new Set(group.map((_, i) => label(i, k))).size === group.length;
    group.forEach((u, i) => out.set(u.id, unique ? label(i, k) : u.path ?? u.id));
  }
  return out;
}

const pkgNames = new WeakMap();
/** A package node's display name: its name, with the shortest distinguishing path when another package shares it (#109). */
export function packageName(graph, id) {
  if (!pkgNames.has(graph)) pkgNames.set(graph, distinctNames(graph.nodes('package').map((p) => ({ id: p.id, name: p.name ?? p.id.slice(8), dir: p.attrs?.dir ?? '', path: p.path }))));
  return pkgNames.get(graph).get(id) ?? id.replace(/^package:/, '');
}

/** realpath of the deepest existing ancestor, with the missing tail re-appended. */
export function realpathLenient(abs) {
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Resolve `input` against `root` and prove it stays inside `root` after symlinks.
 * @returns {{abs: string, real: string, rel: string, isSymlink: boolean}}
 */
export function resolveInside(root, input, { allowRoot = true } = {}) {
  if (typeof input !== 'string' || input.length === 0) {
    throw new UnknotError('UK_SCOPE_VIOLATION', 'empty path');
  }
  if (input.includes('\0')) throw new UnknotError('UK_SCOPE_VIOLATION', 'path contains a NUL byte');
  const realRoot = realpathLenient(resolve(root));
  const abs = resolve(realRoot, input);
  if (!isInside(realRoot, abs)) {
    throw new UnknotError('UK_SCOPE_VIOLATION', `path escapes the root: ${input}`, {
      details: { path: input, root: realRoot },
    });
  }
  const real = realpathLenient(abs);
  if (!isInside(realRoot, real)) {
    throw new UnknotError('UK_SCOPE_VIOLATION', `path resolves through a symlink outside the root: ${input}`, {
      details: { path: input, resolved: real },
    });
  }
  const rel = toPosix(relative(realRoot, real));
  if (!allowRoot && rel === '') throw new UnknotError('UK_SCOPE_VIOLATION', 'the root itself is not a valid target');
  let isSymlink = false;
  try {
    isSymlink = lstatSync(abs).isSymbolicLink();
  } catch {
    // Does not exist yet; a write would create a regular file.
  }
  return { abs, real, rel, isSymlink };
}

// Files whose content is a credential or routinely contains one. Model reads of these are
// denied and census never hands their text to an adapter. Matched case-insensitively.
export const SECRET_PATH_PATTERNS = Object.freeze([
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.jks',
  '**/*.keystore',
  '**/*.kdbx',
  '**/id_rsa*',
  '**/id_dsa*',
  '**/id_ecdsa*',
  '**/id_ed25519*',
  '**/.npmrc',
  '**/.pypirc',
  '**/.netrc',
  '**/.git-credentials',
  '**/.aws/credentials',
  '**/.docker/config.json',
  '**/kubeconfig',
  '**/.kube/config',
  '**/*.tfstate',
  '**/*.tfstate.backup',
  '**/*.tfvars',
  '**/secrets.{yml,yaml,json}',
  '**/credentials.json',
  '**/service-account*.json',
]);

// Templates people commit on purpose; they are documentation, not secrets.
const SECRET_PATH_EXCEPTIONS = Object.freeze([
  '**/.env.example',
  '**/.env.sample',
  '**/.env.template',
  '**/.env.dist',
  '**/*.example.tfvars',
]);

export function isSecretPath(rel) {
  const p = toPosix(rel);
  return matchAny(p, SECRET_PATH_PATTERNS, { nocase: true }) && !matchAny(p, SECRET_PATH_EXCEPTIONS, { nocase: true });
}
