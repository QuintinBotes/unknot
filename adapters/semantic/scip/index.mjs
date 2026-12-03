// Semantic facts from a SCIP index. A person may supply an index as before; with the
// explicit `adapters.scip.run` opt-in, this adapter can also ask the broker to create a
// short-lived, language-table-selected cache entry. It never chooses a tool or command
// shape itself: that information lives in indexers.mjs.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UnknotError } from '../../../runtime/core/errors.mjs';
import { resolveInside } from '../../../runtime/core/paths.mjs';
import { git, isRepo } from '../../../runtime/apply/git.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { packFact, unpackFact } from '../../../runtime/graph/link-state.mjs';
import { sha256 } from '../../../runtime/core/canonical.mjs';
import { fullAnalysis, incrementalAnalysis } from './analyze.mjs';
import { declarationMatcher } from './declarations.mjs';
import { indexContents, indexLanguages, indexStamp, indexTrustProblem, indexedCommit, locateIndexes, staleCoveredFiles, workingChanges } from './locate.mjs';
import { INDEXERS, executableOnPath, indexerArgv, indexersForPaths, presentLanguages, runBudgets } from './indexers.mjs';
import { matcher } from '../../../runtime/core/glob.mjs';

const MAX_TEMPLATE_BYTES = 1_000_000;

const VERSION = '0.4.6';
const EXTRACTOR = `scip@${VERSION}`;
const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
const MAX_LISTED = 50;

// Bump when what a kept state or row holds changes.
const STATE = 3;
// The document directory and blocks of dependency lookups. Neither key can be a repository path.
const ID_ROW = '';
const BLOCK_SIZE = 64;
const blockRow = (block) => `/scip/${block}`;
const templateBlock = (key) => `/scip/templates/${sha256(key).slice(0, 2)}`;

const indexKey = (root, entries) => sha256(JSON.stringify([root, entries.map((e) => [e.rel, e.stamp])])).slice(0, 24);
const digestOf = (s) => sha256(JSON.stringify(s)).slice(0, 16);
/** A file's verdict as the language adapters read it (`ctx.semantic`), from its kept row's `s`. */
const semanticOf = (s, digest) => ({ digest, declared: new Map(s.d.map((dependency) => [dependency.to, dependency])), linked: new Set(s.l), types: new Map(s.t) });
/** The same, read from the row only when a linker asks: `digest` tells a linker whether it changed. */
function lazySemantic(digest, rowS) {
  let s = null;
  const get = () => (s ??= semanticOf(rowS(), digest));
  return { digest, get declared() { return get().declared; }, get linked() { return get().linked; }, get types() { return get().types; } };
}
const templateRows = INDEXERS.filter((r) => r.templates).map((row) => [row, matcher(row.templates)]);
const templateLanguages = new Set(templateRows.flatMap(([row]) => row.languages));

const readTemplate = (root, path) => {
  try { return readFileSync(resolveInside(root, path).real, 'utf8'); }
  catch { return null; }
};

/**
 * The names a language's templates mention: the index does not cover them, so a member named there
 * may be read (a Razor view reads `Model.SearchModel`) and is never reported unused. Kept by the
 * templates' paths and blobs, so an unchanged set is not read again.
 */
function templateNamesFor(ctx, prev) {
  const listed = [];
  for (const [row, matches] of templateRows) {
    for (const [path, file] of ctx.files ?? []) {
      if (!matches(path) || (file?.size ?? 0) > MAX_TEMPLATE_BYTES) continue;
      const text = file?.blob ? undefined : readTemplate(ctx.root, path);
      listed.push({ row, path, text, blob: file?.blob ?? (text === null ? null : `text:${sha256(text)}`) });
    }
  }
  const key = sha256(JSON.stringify(listed.map((t) => [t.row.languages, t.path, t.blob]))).slice(0, 16);
  if (prev?.tkey === key) return { key, saved: prev.tn, names: new Map(Object.entries(prev.tn).map(([language, names]) => [language, new Set(names)])) };
  const names = new Map();
  let readable = true;
  for (const [row] of templateRows) {
    const found = new Set();
    for (const t of listed) {
      if (t.row !== row) continue;
      const text = t.text === undefined ? readTemplate(ctx.root, t.path) : t.text;
      if (text === null) { readable = false; continue; }
      for (const m of text.matchAll(/[A-Za-z_]\w*/g)) found.add(m[0]);
    }
    if (found.size) for (const language of row.languages) names.set(language, found);
  }
  return { key: readable ? key : null, saved: Object.fromEntries([...names].map(([language, found]) => [language, [...found].sort()])), names };
}

function changedTemplateDocuments(previous, current, included, get) {
  const blocks = new Map();
  const changed = new Set();
  for (const language of templateLanguages) {
    const before = new Set(previous[language] ?? []);
    const after = current.get(language) ?? new Set();
    for (const name of new Set([...before, ...after])) {
      if (before.has(name) === after.has(name)) continue;
      const key = JSON.stringify([language, name]);
      const block = templateBlock(key);
      if (!blocks.has(block)) blocks.set(block, get(block));
      for (const i of blocks.get(block)?.[key] ?? []) if (included.has(i)) changed.add(i);
    }
  }
  return changed;
}

const pv = (path, line) => prov({ source_type: 'lsp', source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence: 'high' });
const cacheRel = (entry) => `.unknot/state/adapter-cache/scip/${entry.language}.scip`;

function cacheTarget(ctx, entry) {
  // Derive this from the context path too: the broker independently checks the same exact
  // target before it gives an indexer any write access.
  const wanted = join(ctx.paths.state, 'adapter-cache', 'scip', `${entry.language}.scip`);
  const target = resolveInside(ctx.root, wanted);
  if (target.abs !== target.real || target.isSymlink) throw new UnknotError('UK_POLICY_DENIED', `${cacheRel(entry)} resolves through a symlink`);
  return target;
}

function regularEntry(root, rel) {
  const target = resolveInside(root, rel);
  if (target.abs !== target.real || target.isSymlink) return null;
  try {
    const stat = lstatSync(target.abs, { bigint: true });
    if (!stat.isFile()) return null;
    return { rel: target.rel, abs: target.abs, size: Number(stat.size), mtimeMs: Number(stat.mtimeNs) / 1e6, stamp: indexStamp(stat) };
  } catch {
    return null;
  }
}

function trackedCachePaths(root, repo) {
  // No cache on disk, nothing git tracks there can be read (#483): skip asking git on every map.
  if (!repo || !existsSync(join(root, '.unknot/state/adapter-cache/scip'))) return [];
  const result = git(root, ['ls-files', '--', '.unknot/state/adapter-cache/scip'], { check: false });
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean).sort() : [];
}

function removeFile(path) {
  try {
    rmSync(path, { force: true });
  } catch {
    // A failed cleanup cannot turn a failed indexer into semantic evidence.
  }
}

/** Make a fresh, regular cache output before entering the sandbox. */
function freshOutput(ctx, entry) {
  let target;
  try {
    target = cacheTarget(ctx, entry);
    mkdirSync(dirname(target.abs), { recursive: true, mode: 0o700 });
    target = cacheTarget(ctx, entry);
    try {
      const old = lstatSync(target.abs);
      if (!old.isFile()) return { problem: `${cacheRel(entry)} is not a regular file` };
      rmSync(target.abs);
    } catch (err) {
      if (err.code !== 'ENOENT') return { problem: `cannot prepare ${cacheRel(entry)}: ${err.message}` };
    }
    writeFileSync(target.abs, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
    target = cacheTarget(ctx, entry);
    return { target, entry: { rel: target.rel, abs: target.abs, size: 0, mtimeMs: statSync(target.abs).mtimeMs } };
  } catch (err) {
    return { problem: `${cacheRel(entry)} is not a private cache path: ${err.message}` };
  }
}

function outputProblem(entry, output, limit) {
  try {
    const stat = lstatSync(output.abs);
    if (!stat.isFile() || output.isSymlink) return `${cacheRel(entry)} is not a regular file`;
    if (stat.size === 0) return `${entry.executable} produced an empty SCIP index`;
    if (stat.size > limit) return `${cacheRel(entry)} is ${stat.size} bytes, over adapters.scip.max_index_bytes (${limit})`;
    // Decode the lightweight document stream here, before making it evidence. At least one
    // document is required: an empty protobuf is not useful semantic coverage.
    if (!indexLanguages({ abs: output.abs }).size) return `${entry.executable} produced no SCIP documents`;
    return null;
  } catch (err) {
    return `${entry.executable} produced an unreadable SCIP index: ${err.message}`;
  }
}

function failureReason(entry, result) {
  if (result?.record?.memory_exceeded) return `${entry.executable} exceeded adapters.scip.memory_mb (${result.record.memory_limit_mb} MiB)`;
  if (result?.record?.timed_out) return `${entry.executable} exceeded adapters.scip.timeout_ms`;
  const status = result?.exitCode;
  const suffix = entry.needsNetwork ? '; network remains disabled, so restore dependencies locally before enabling this indexer' : '';
  return `${entry.executable} failed${status == null ? '' : ` with exit code ${status}`}${suffix}`;
}

/** Add a note once without requiring every direct adapter-link caller to supply one. */
function note(ctx, text) {
  if (ctx.notes) ctx.notes.push(text);
}

/**
 * The existing importer, extended with opt-in cache generation. `ctx.exec` is supplied only by
 * the mapping runtime; verification can still import a supplied or existing local cache but
 * never starts an indexer.
 */
async function link(ctx) {
  const started = Date.now();
  const options = ctx.options ?? {};
  const found = locateIndexes(ctx.root, options);
  if (found.missing.length) throw new UnknotError('UK_NOT_FOUND', `adapters.scip.index names ${found.missing.join(', ')}, which does not exist; produce it with an indexer (see \`unknot doctor\`) or remove the setting`);
  const limit = Number.isFinite(options.max_index_bytes) ? options.max_index_bytes : DEFAULT_MAX_BYTES;
  for (const entry of found.entries) {
    if (entry.size > limit) throw new UnknotError('UK_BUDGET_EXCEEDED', `${entry.rel} is ${entry.size} bytes, over adapters.scip.max_index_bytes (${limit})`);
  }

  // What the last map kept (#145): an unchanged index file is not read again for its paths and languages,
  // nor its covered files' history again while HEAD stays.
  const inc = ctx.incremental;
  const prev = inc?.previous?.v === STATE ? inc.previous : null;
  let kept = null;
  let keptId;
  const keptIdentity = () => {
    if (keptId === undefined) {
      keptId = null;
      if (prev && inc.changed) {
        kept = inc.kept?.() ?? null;
        try { keptId = kept?.get(ID_ROW) ?? null; }
        catch { /* An unreadable directory requires a full analysis. */ }
      }
    }
    return keptId;
  };
  const keptFile = (entry) => {
    const f = keptIdentity()?.entries.findIndex(([rel, stamp]) => rel === entry.rel && stamp === entry.stamp) ?? -1;
    return f < 0 ? null : { f, languages: keptId.entries[f][2] };
  };
  const scanned = new Map();
  const contents = (entry) => {
    if (!scanned.has(entry)) scanned.set(entry, indexContents(ctx.root, entry));
    return scanned.get(entry);
  };
  const coveredOf = (entry) => {
    const known = keptFile(entry);
    return known ? keptId.docs.filter((d) => d[0] === known.f && d[3]).map((d) => d[3]) : contents(entry).paths;
  };
  const repo = ctx.checkout?.repo ?? isRepo(ctx.root);
  const head = ctx.checkout ? ctx.checkout.commit : repo ? git(ctx.root, ['rev-parse', '-q', '--verify', 'HEAD'], { check: false }).stdout.trim() : '';

  // Covered files changed since an index was written: read lexically, the rest of the index stands (#355, #438).
  const stale = new Set();
  const changesSince = new Map(); // commit → paths changed since
  let coveredCount = 0;
  const trustProblem = (entry) => {
    const covered = coveredOf(entry);
    const problem = indexTrustProblem(ctx.root, entry, covered, repo);
    if (problem) return problem;
    if (repo) {
      const base = indexedCommit(ctx.root, entry);
      if (!changesSince.has(base)) changesSince.set(base, workingChanges(ctx.root, base));
      const changed = staleCoveredFiles(ctx.root, entry, covered, changesSince.get(base));
      if (covered.length && changed.length === covered.length) return `every file ${entry.rel} covers changed since it was written; run the indexer again`;
      // A requested run gives a current index: one that commits have outdated does not replace it.
      if (options.run === true && changed.length && base !== head) return `${entry.rel} is older than commits that changed files it covers`;
      for (const path of changed) if (ctx.files.has(path)) stale.add(path);
    }
    coveredCount += covered.length;
    return null;
  };

  // Trust person-supplied indices exactly as before. An untrusted one is not allowed to
  // suppress a fresh brokered index for its language.
  const supplied = [];
  for (const entry of found.entries) {
    const problem = trustProblem(entry);
    if (problem) {
      note(ctx, `SCIP index not used: ${problem}`);
      continue;
    }
    supplied.push(entry);
  }
  const suppliedLanguages = new Set(supplied.flatMap((entry) => keptFile(entry)?.languages ?? [...contents(entry).languages]));

  const marked = indexersForPaths([...ctx.files.keys()], options);
  const coverage = new Map();
  const setCoverage = (entry, quality, reason) => {
    for (const language of presentLanguages(entry, ctx.files)) coverage.set(language, { quality, reason });
  };
  const cachePoison = trackedCachePaths(ctx.root, repo);
  if (cachePoison.length) note(ctx, `SCIP cache not used: git tracks ${cachePoison.join(', ')}`);

  const cacheEntries = [];
  const state = new Map();
  for (const entry of marked) {
    const hasSupplied = entry.languages.some((language) => suppliedLanguages.has(language));
    if (hasSupplied) {
      state.set(entry.language, { kind: 'supplied', entry: null });
      setCoverage(entry, 'semantic', 'person-supplied SCIP index is preferred');
      continue;
    }
    if (cachePoison.length) {
      const reason = `SCIP cache is tracked by git (${cachePoison.join(', ')})`;
      state.set(entry.language, { kind: 'blocked', reason });
      setCoverage(entry, 'lexical', reason);
      continue;
    }
    if (options.run === true) continue; // A requested run never relies on a stale cache.
    let cached = null;
    try {
      cached = regularEntry(ctx.root, cacheRel(entry));
    } catch (err) {
      const reason = `${cacheRel(entry)} is not a private cache path: ${err.message}`;
      state.set(entry.language, { kind: 'blocked', reason });
      setCoverage(entry, 'lexical', reason);
      continue;
    }
    if (!cached) continue;
    if (cached.size > limit) {
      const reason = `${cached.rel} is ${cached.size} bytes, over adapters.scip.max_index_bytes (${limit})`;
      state.set(entry.language, { kind: 'blocked', reason });
      setCoverage(entry, 'lexical', reason);
      continue;
    }
    const problem = trustProblem(cached);
    if (problem) {
      note(ctx, `SCIP index not used: ${problem}`);
      state.set(entry.language, { kind: 'blocked', reason: problem });
      setCoverage(entry, 'lexical', problem);
      continue;
    }
    cacheEntries.push(cached);
    state.set(entry.language, { kind: 'cache', entry: cached });
    setCoverage(entry, 'semantic', 'local SCIP cache');
  }

  if (options.run !== true) {
    for (const entry of marked) {
      if (state.has(entry.language)) continue;
      const reason = 'SCIP indexing is disabled (adapters.scip.run is false)';
      state.set(entry.language, { kind: 'blocked', reason });
      setCoverage(entry, 'lexical', reason);
    }
  }

  if (options.run === true) {
    const budgets = runBudgets(options);
    for (const entry of marked) {
      if (state.has(entry.language)) continue;
      if (typeof ctx.exec !== 'function') {
        const reason = 'SCIP indexing is enabled, but this verification pass does not execute indexers';
        state.set(entry.language, { kind: 'blocked', reason });
        setCoverage(entry, 'lexical', reason);
        continue;
      }
      if (!executableOnPath(entry.executable)) {
        const reason = `${entry.executable} is not installed on PATH`;
        state.set(entry.language, { kind: 'blocked', reason });
        setCoverage(entry, 'lexical', reason);
        continue;
      }
      const fresh = freshOutput(ctx, entry);
      if (fresh.problem) {
        state.set(entry.language, { kind: 'blocked', reason: fresh.problem });
        setCoverage(entry, 'lexical', fresh.problem);
        continue;
      }
      let result;
      try {
        result = await ctx.exec(indexerArgv(entry, fresh.target.abs), {
          timeoutMs: budgets.timeoutMs,
          memoryMb: budgets.memoryMb,
          writable: [fresh.target.abs],
        });
      } catch (err) {
        removeFile(fresh.target.abs);
        const reason = `${entry.executable} was not run: ${err.message}`;
        state.set(entry.language, { kind: 'blocked', reason });
        setCoverage(entry, 'lexical', reason);
        continue;
      }
      if (result.exitCode !== 0 || result.record?.timed_out || result.record?.memory_exceeded) {
        removeFile(fresh.target.abs);
        const reason = failureReason(entry, result);
        state.set(entry.language, { kind: 'blocked', reason });
        setCoverage(entry, 'lexical', reason);
        continue;
      }
      const problem = outputProblem(entry, fresh.target, limit);
      if (problem) {
        removeFile(fresh.target.abs);
        state.set(entry.language, { kind: 'blocked', reason: problem });
        setCoverage(entry, 'lexical', problem);
        continue;
      }
      const output = regularEntry(ctx.root, cacheRel(entry));
      if (!output) {
        removeFile(fresh.target.abs);
        const reason = `${cacheRel(entry)} was not a regular file after indexing`;
        state.set(entry.language, { kind: 'blocked', reason });
        setCoverage(entry, 'lexical', reason);
        continue;
      }
      cacheEntries.push(output);
      state.set(entry.language, { kind: 'generated', entry: output });
      setCoverage(entry, 'semantic', `${entry.executable} generated a SCIP index`);
    }
  }

  // A blocked run is retried by the next map (the tool may be installed, a failure transient): that map is not reused.
  if (options.run === true && [...state.values()].some((v) => v.kind === 'blocked')) ctx.stats.scip_blocked = true;
  const entries = [...supplied, ...cacheEntries];
  // Preserve the former no-index behaviour for the default (`run: false`): no SCIP section
  // and no new coverage noise when there is no person-supplied or safe cache index.
  if (!entries.length) {
    if (options.run === true && marked.length) {
      ctx.stats.scip = {
        indexes: [], documents: 0, covered: 0, symbols_defined: 0, ms: 0,
        coverage: Object.fromEntries([...coverage].sort(([a], [b]) => (a < b ? -1 : 1))),
      };
    }
    return [];
  }
  for (const entry of entries) {
    if (entry.size > limit) throw new UnknotError('UK_BUDGET_EXCEEDED', `${entry.rel} is ${entry.size} bytes, over adapters.scip.max_index_bytes (${limit})`);
  }

  // --- the analysis, kept between maps (#145): see analyze.mjs ----------------------------
  const fbf = ctx.factsByFile;
  const moduleOf = (facts) => facts?.find((f) => f.kind === 'node' && f.type === 'module');
  const moduleAt = new Map();
  const present = (path) => {
    if (!moduleAt.has(path)) moduleAt.set(path, Boolean(fbf.has(path) && moduleOf(fbf.get(path))));
    return moduleAt.get(path);
  };
  const hasFile = (path) => present(path) && !stale.has(path);
  const matches = (path) => declarationMatcher(ctx.root, path, fbf.get(path));
  const place = (prefix, rel) => {
    const withPrefix = prefix ? `${prefix}/${rel}` : rel;
    if (hasFile(withPrefix)) return withPrefix;
    return prefix && hasFile(rel) ? rel : null;
  };
  // Lines of DI registrations (link-only candidates the di adapter extracted): the index names the types written there.
  const sitesOf = (path) => {
    let lines = null;
    for (const f of fbf.get(path) ?? []) if (f.kind === 'node' && f.attrs?.di_candidates) lines = new Set(f.attrs.di_candidates.map((c) => c.line));
    return lines;
  };
  // The methods of the generic adapter (C#, Java, Go...: the ones with an `owner`) whose member access the
  // index works out (#562); constructors touch every field, so they are left out. JS/TS and Python
  // methods carry their adapter's own facts.
  const methodsOf = (path) => {
    let list = null;
    for (const f of fbf.get(path) ?? []) {
      if (f.kind !== 'node' || f.type !== 'method' || !f.attrs?.owner || f.name === f.attrs.owner || !(f.attrs.end_line >= f.attrs.start_line)) continue;
      (list ??= []).push({ key: f.id.slice('method:'.length), owner: f.attrs.owner, name: f.name, start: f.attrs.start_line, end: f.attrs.end_line });
    }
    return list;
  };
  // One file's facts: its module, its types (made here only when no other adapter named them), the
  // inheritance of those types, and what it references and calls.
  const pageFacts = (r, tool) => {
    const typeIds = new Map(); // path → name → id of a type node another adapter already made
    const idsAt = (path) => {
      if (!typeIds.has(path)) {
        const ids = new Map();
        for (const f of fbf.get(path) ?? []) if (f.kind === 'node' && (f.type === 'class' || f.type === 'interface') && !ids.has(f.name)) ids.set(f.name, f.id);
        typeIds.set(path, ids);
      }
      return typeIds.get(path);
    };
    const { path } = r;
    const unref = r.members.filter((member) => !member.refs && !member.unresolved).map((member) => `${member.owner ? `${member.owner}.` : ''}${member.name}`).sort();
    const out = [nodeFact('module', path, {
      name: path,
      path,
      attrs: {
        parse_quality: 'semantic',
        semantic: { definitions: r.definitions, types: r.types, members: r.members.length, unreferenced: unref.slice(0, MAX_LISTED), unreferenced_count: unref.length, ...(tool && { indexer: tool }) },
      },
    }, pv(path, 1))];
    const idOf = new Map();
    for (const t of r.typeList) {
      if (idOf.has(t.name)) continue;
      let id = idsAt(path).get(t.name);
      if (!id) {
        const type = t.interface ? 'interface' : 'class';
        id = `${type}:${path}#${t.name}`;
        out.push(nodeFact(type, `${path}#${t.name}`, { name: t.name, path, attrs: { language: r.language ?? null, start_line: t.line } }, pv(path, t.line)));
        out.push(edgeFact('CONTAINS', `module:${path}`, id, {}, pv(path, t.line)));
      }
      idOf.set(t.name, id);
    }
    for (const relation of r.inherits) {
      const { to } = relation;
      const toId = idsAt(to.path).get(to.name) ?? `${to.interface ? 'interface' : 'class'}:${to.path}#${to.name}`;
      out.push(edgeFact(relation.edge, idOf.get(relation.from.name), toId, { via: 'scip' }, pv(path, relation.from.line)));
    }
    for (const a of r.access ?? []) {
      out.push(nodeFact('method', a.key, { name: a.name, path, attrs: { ...(a.member_access && { member_access: a.member_access }), ...(a.param_names && { param_names: a.param_names }) } }, pv(path, a.line)));
    }
    for (const relation of r.links) {
      if (relation.refs) out.push(edgeFact('REFERENCES', `module:${path}`, `module:${relation.to}`, { via: 'scip', count: relation.refs }, pv(path, relation.line)));
      if (relation.calls) out.push(edgeFact('CALLS', `module:${path}`, `module:${relation.to}`, { via: 'scip', count: relation.calls }, pv(path, relation.callLine)));
    }
    return out;
  };
  const templates = templateNamesFor(ctx, prev);
  const keyNow = indexKey(ctx.root, entries);
  const indexPaths = entries.map((entry) => entry.abs);

  let identity = keptIdentity();
  let res = null;
  let reason = null;
  const blocks = new Map();
  const dependencies = (i) => {
    const block = Math.floor(i / BLOCK_SIZE);
    if (!blocks.has(block)) blocks.set(block, kept.get(blockRow(block)));
    const row = blocks.get(block)?.[i % BLOCK_SIZE];
    if (!row) throw new Error(`no kept SCIP dependencies for document ${i}`);
    return row;
  };
  if (identity && prev.id === keyNow && !identity.always) {
    // Which documents are mapped now: a file's module comes or goes only when the file changed.
    const wasPresent = new Set(prev.pm);
    const included = new Set();
    const staleTargets = new Set();
    const presentNow = [];
    const changed = new Set();
    for (let i = 0; i < identity.docs.length; i++) {
      const [, , , path, cut, duplicate] = identity.docs[i];
      if (!path || duplicate) continue;
      const touched = inc.changed.has(path);
      if (touched) changed.add(i);
      const here = touched ? present(path) : wasPresent.has(i);
      if (here) presentNow.push(i);
      if (here && !stale.has(path)) included.add(i);
      // A prefixed path not mapped can resolve to the bare relative one: only a full analysis follows that.
      else if (cut && ctx.files?.has(path.slice(cut + 1)) && hasFile(path.slice(cut + 1))) reason ??= `${path} resolves to ${path.slice(cut + 1)}`;
      else if (here && stale.has(path)) staleTargets.add(i);
    }
    if (!reason) {
      try {
        const row = (path) => kept.get(path);
        const templateChanged = templates.key && prev.tkey === templates.key ? new Set() : changedTemplateDocuments(prev.tn, templates.names, included, row);
        res = incrementalAnalysis(indexPaths, { root: ctx.root, docs: identity.docs, dependencies, included, was: new Set(prev.inc), staleTargets, wereStale: new Set(prev.stale), matches, changed, templateChanged, row, sites: sitesOf, methods: methodsOf, templateNames: templates.names });
      } catch (err) {
        res = { full: String(err?.message ?? err) };
      }
      reason = res.full ?? null;
    }
    if (reason) res = null;
    else {
      const dn = [...prev.dn];
      for (const [i, n] of res.dn) dn[i] = n;
      Object.assign(res, { included, staleTargets, present: presentNow, dn, sg: [...prev.sg], retained: [...prev.retained] });
    }
  } else identity = null;
  if (!res) {
    res = fullAnalysis(indexPaths, { root: ctx.root, place, stale: (path) => stale.has(path) && present(path), matches, sites: sitesOf, methods: methodsOf, templateNames: templates.names, templateLanguages });
    identity = { ...res.identity, entries: entries.map((e, f) => [e.rel, e.stamp, res.languages[f]]) };
    res.included = new Set(res.included);
    res.present = identity.docs.flatMap(([, , , path, , duplicate], i) => (path && !duplicate && present(path) ? [i] : []));
    res.dn = identity.docs.map((d, i) => res.results.get(i)?.definitions ?? 0);
    res.sg = new Array(identity.docs.length).fill('');
    res.retained = new Array(identity.docs.length).fill(0);
  }
  for (const entry of entries) {
    if (indexStamp(statSync(entry.abs, { bigint: true })) !== entry.stamp) throw new Error(`${entry.rel} changed while reading the SCIP index`);
  }
  const tool = identity.tools.join(', ');
  const pathOf = (i) => identity.docs[i][3];
  const indexOf = new Map();
  if (res.rows.size) {
    for (let i = 0; i < identity.docs.length; i++) {
      const doc = identity.docs[i];
      if (!doc[5] && res.rows.has(doc[3])) indexOf.set(doc[3], i);
    }
  }
  const out = [];
  out.pages = new Map();
  const rows = new Map();
  const counts = new Map();
  const fresh = new Map(); // path → semantic entry worked out now
  for (const [i, r] of res.results) {
    const path = pathOf(i);
    const facts = pageFacts(r, tool);
    const s = { d: r.deps, l: r.links.map((l) => l.to), t: [...r.sites] };
    res.sg[i] = digestOf(s);
    res.retained[i] = r.retained;
    rows.set(path, { ...(res.rows.get(path) ?? {}), f: facts.map((f) => packFact(f, path, EXTRACTOR)), s });
    counts.set(path, facts.length);
    for (const f of facts) out.push(f);
    out.pages.set(path, facts);
    fresh.set(path, semanticOf(s, res.sg[i]));
  }
  // A row written again without its document worked out again keeps its result while the document is mapped.
  for (const [path, row] of res.rows) {
    if (rows.has(path)) continue;
    const i = indexOf.get(path);
    const r = { ...row };
    if (!res.included.has(i)) {
      delete r.f;
      delete r.s;
      res.dn[i] = 0;
      res.sg[i] = '';
      res.retained[i] = 0;
    }
    rows.set(path, r);
    counts.set(path, r.f?.length ?? 0);
  }
  if (res.identity) {
    inc?.resetFiles?.();
    rows.set(ID_ROW, identity);
    for (let i = 0; i < res.dependencies.length; i += BLOCK_SIZE) rows.set(blockRow(i / BLOCK_SIZE), res.dependencies.slice(i, i + BLOCK_SIZE));
    for (const [key, docs] of res.templateDocuments) {
      const block = templateBlock(key);
      (rows.get(block) ?? rows.set(block, Object.create(null)).get(block))[key] = docs;
    }
  }
  const semanticPaths = new Set();
  const resolvedLanguages = new Set();
  for (const i of res.included) {
    const path = pathOf(i);
    semanticPaths.add(path);
    resolvedLanguages.add(String(ctx.files.get(path)?.language ?? '').toLowerCase());
    const row = () => rows.get(path) ?? kept.get(path);
    ctx.semantic?.set(path, fresh.get(path) ?? lazySemantic(res.sg[i], () => row().s));
    if (!out.pages.has(path)) out.pages.set(path, rows.has(path) ? rows.get(path).f.map((e) => unpackFact(e, path, EXTRACTOR)) : () => row().f.map((e) => unpackFact(e, path, EXTRACTOR)));
  }
  // The coverage report reads the module fact as extracted: a file the index resolves says semantic.
  // The language adapter's module fact says how it read the file; which module fact comes first varies with the read.
  const markSemantic = (path, facts) => {
    if (!semanticPaths.has(path)) return;
    for (const f of facts) if (f.kind === 'node' && f.type === 'module' && f.attrs?.parse_quality) f.attrs.parse_quality = 'semantic';
  };
  if (typeof fbf.finish === 'function') fbf.finish(markSemantic);
  else for (const [path, facts] of fbf) markSemantic(path, facts);
  if (inc) {
    inc.saveFiles(rows, counts);
    inc.save({ v: STATE, id: keyNow, tkey: templates.key, tn: templates.saved, inc: [...res.included].sort((a, b) => a - b), stale: [...res.staleTargets], pm: res.present, dn: res.dn, sg: res.sg, retained: res.retained });
  }

  // A row can cover several source languages. Only call it semantic when this map actually
  // matched a file of that language; otherwise the lexical fallback and its reason stay visible.
  for (const entry of marked) {
    const source = state.get(entry.language);
    if (!source || !['supplied', 'cache', 'generated'].includes(source.kind)) continue;
    for (const language of presentLanguages(entry, ctx.files)) {
      if (!resolvedLanguages.has(language)) coverage.set(language, { quality: 'lexical', reason: `${coverage.get(language)?.reason ?? 'SCIP index'} did not cover a mapped ${language} file` });
    }
  }

  const documents = identity.docs.length;
  ctx.stats.scip = {
    indexes: entries.map((entry) => entry.rel),
    documents,
    covered: res.included.size,
    symbols_defined: res.dn.reduce((n, x) => n + x, 0),
    ms: Date.now() - started,
    analysis_ms: res.stats.ms,
    ...(marked.length && { coverage: Object.fromEntries([...coverage].sort(([a], [b]) => (a < b ? -1 : 1))) }),
    ...(tool && { indexer: tool }),
    ...(!res.identity && { analysed_again: res.again.size, documents_read: res.stats.parsed, dependency_blocks_read: blocks.size }),
    ...(reason && { full_analysis: reason }),
  };
  const retained = res.retained.reduce((n, count) => n + count, 0);
  if (stale.size) note(ctx, `scip: ${stale.size} of ${coveredCount} files changed since the index was written are read lexically; run the indexer again. Kept ${retained} inbound references and calls to matching declarations`);
  const unmatched = documents - res.included.size - stale.size;
  if (unmatched > 0) note(ctx, `scip: ${unmatched} of ${documents} index documents matched no mapped file (generated, ignored, outside the scope or the index is for another checkout)`);
  return out;
}

export default {
  id: 'scip',
  version: VERSION,
  kind: 'language',
  capabilities: { files: [], executes: [], network: false },
  // One kept row per index document (#145): its counts, writes and result.
  linkFactSource: { extractor: EXTRACTOR, layout: 'f' },
  linkInput: { single: true },
  /** What a map reads outside the census (the index files and the cache an indexer wrote): stamped, so a skipped map notices a new index. */
  inputs(ctx, options = {}) {
    let listed = [];
    try {
      listed = locateIndexes(ctx.root, options).entries.map((e) => [e.rel, e.stamp]);
    } catch {
      listed = ['unreadable'];
    }
    const dir = join(ctx.paths.state, 'adapter-cache', 'scip');
    try {
      for (const name of readdirSync(dir).sort()) listed.push([name, indexStamp(statSync(join(dir, name), { bigint: true }))]);
    } catch {
      // No cache directory: nothing to stamp.
    }
    return listed;
  },
  link,
};
