// Semantic facts from a SCIP index. A person may supply an index as before; with the
// explicit `adapters.scip.run` opt-in, this adapter can also ask the broker to create a
// short-lived, language-table-selected cache entry. It never chooses a tool or command
// shape itself: that information lives in indexers.mjs.

import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UnknotError } from '../../../runtime/core/errors.mjs';
import { resolveInside } from '../../../runtime/core/paths.mjs';
import { git, isRepo } from '../../../runtime/apply/git.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { packFact, unpackFact } from '../../../runtime/graph/link-state.mjs';
import { sha256 } from '../../../runtime/core/canonical.mjs';
import { fullAnalysis, incrementalAnalysis, loadIdentity } from './analyze.mjs';
import { coveredPaths, indexLanguages, indexTrustProblem, lastCommitTouching, locateIndexes, staleCoveredFiles } from './locate.mjs';
import { INDEXERS, executableOnPath, indexerArgv, indexersForPaths, presentLanguages, runBudgets } from './indexers.mjs';
import { matchAny } from '../../../runtime/core/glob.mjs';

const MAX_TEMPLATE_BYTES = 1_000_000;

const VERSION = '0.4.0';
const EXTRACTOR = `scip@${VERSION}`;
const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
const MAX_LISTED = 50;

// Bump when what a kept state or row holds changes.
const STATE = 1;
// The row holding the index's own tables (analyze.mjs `identity`); no file has an empty path.
const ID_ROW = '';

/** Which index files, at which size and time: an index written again is analysed in full. */
const indexKey = (root, entries) => sha256(JSON.stringify([VERSION, root, entries.map((e) => [e.rel, e.size, e.mtimeMs])])).slice(0, 24);
const digestOf = (s) => sha256(JSON.stringify(s)).slice(0, 16);
/** A file's verdict as the language adapters read it (`ctx.semantic`), from its kept row's `s`. */
const semanticOf = (s, digest) => ({ digest, declared: new Map(s.d.map((dependency) => [dependency.to, dependency])), linked: new Set(s.l), types: new Map(s.t) });
/** The same, read from the row only when a linker asks: `digest` tells a linker whether it changed. */
function lazySemantic(digest, rowS) {
  let s = null;
  const get = () => (s ??= semanticOf(rowS(), digest));
  return { digest, get declared() { return get().declared; }, get linked() { return get().linked; }, get types() { return get().types; } };
}
// `need` lists are ascending: kept as gaps, which compress well.
const packIdentity = (identity) => ({ ...identity, rev: undefined, need: identity.need.map((list) => list.map((j, n) => (n ? j - list[n - 1] : j))) });
const unpackIdentity = (raw) => ({ ...raw, need: raw.need.map((gaps) => {
  let at = 0;
  return gaps.map((g) => (at += g));
}) });

/**
 * The names a language's templates mention: the index does not cover them, so a member named there
 * may be read (a Razor view reads `Model.SearchModel`) and is never reported unused. Kept by the
 * templates' paths and blobs, so an unchanged set is not read again.
 */
function templateNamesFor(ctx, prev) {
  const listed = [];
  for (const row of INDEXERS.filter((r) => r.templates)) {
    for (const [path, file] of ctx.files ?? []) {
      if (!matchAny(path, row.templates) || (file?.size ?? 0) > MAX_TEMPLATE_BYTES) continue;
      listed.push({ row, path, blob: file?.blob ?? null });
    }
  }
  const key = sha256(JSON.stringify(listed.map((t) => [t.row.languages, t.path, t.blob]))).slice(0, 16);
  if (prev?.tkey === key && prev.tn && listed.every((t) => t.blob)) return { key, saved: prev.tn, names: new Map(Object.entries(prev.tn).map(([language, names]) => [language, new Set(names)])) };
  const names = new Map();
  for (const row of INDEXERS.filter((r) => r.templates)) {
    const found = new Set();
    for (const t of listed) {
      if (t.row !== row) continue;
      let text;
      try { text = readFileSync(resolveInside(ctx.root, t.path).real, 'utf8'); } catch { continue; }
      for (const m of text.matchAll(/[A-Za-z_]\w*/g)) found.add(m[0]);
    }
    if (found.size) for (const language of row.languages) names.set(language, found);
  }
  // A template without a blob (changed in the working tree, not read by an extractor) is read on every map.
  const sure = listed.every((t) => t.blob);
  return { key: sure ? key : null, saved: Object.fromEntries([...names].map(([language, found]) => [language, [...found].sort()])), names };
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
    const stat = lstatSync(target.abs);
    if (!stat.isFile()) return null;
    return { rel: target.rel, abs: target.abs, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function trackedCachePaths(root) {
  if (!isRepo(root)) return [];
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

function sourceLanguages(entries) {
  const languages = new Set();
  for (const entry of entries) for (const language of indexLanguages(entry)) languages.add(language);
  return languages;
}

/**
 * The existing importer, extended with opt-in cache generation. `ctx.exec` is supplied only by
 * the mapping runtime; verification can still import a supplied or existing local cache but
 * never starts an indexer.
 */
async function link(ctx) {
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
        const raw = kept?.get(ID_ROW);
        if (raw) keptId = loadIdentity(unpackIdentity(raw));
      }
    }
    return keptId;
  };
  const keptFile = (entry) => {
    const f = keptIdentity()?.entries.findIndex(([rel, size, mtimeMs]) => rel === entry.rel && size === entry.size && mtimeMs === entry.mtimeMs) ?? -1;
    return f < 0 ? null : { f, languages: keptId.entries[f][3] };
  };
  const coveredOf = (entry) => {
    const known = keptFile(entry);
    return known ? keptId.docs.filter((d) => d[0] === known.f && d[3]).map((d) => d[3]) : coveredPaths(ctx.root, entry);
  };
  const head = isRepo(ctx.root) ? git(ctx.root, ['rev-parse', '-q', '--verify', 'HEAD'], { check: false }).stdout.trim() : '';
  const trustNext = {};
  const lastFor = (entry, covered) => () => {
    const was = prev?.trust?.[entry.rel];
    const last = head && was?.[0] === entry.size && was[1] === entry.mtimeMs && was[2] === head ? was[3] : lastCommitTouching(ctx.root, covered);
    if (head) trustNext[entry.rel] = [entry.size, entry.mtimeMs, head, last];
    return last;
  };

  // Covered files a working-tree change made stale: read lexically, the rest of the index stands (#355).
  const stale = new Set();
  let coveredCount = 0;
  const trustProblem = (entry) => {
    const covered = coveredOf(entry);
    const problem = indexTrustProblem(ctx.root, entry, covered, lastFor(entry, covered));
    if (!problem) {
      coveredCount += covered.length;
      for (const path of staleCoveredFiles(ctx.root, entry, covered)) if (ctx.files.has(path)) stale.add(path);
    }
    return problem;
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
  const suppliedLanguages = new Set(supplied.flatMap((entry) => keptFile(entry)?.languages ?? [...sourceLanguages([entry])]));

  const marked = indexersForPaths([...ctx.files.keys()], options);
  const coverage = new Map();
  const setCoverage = (entry, quality, reason) => {
    for (const language of presentLanguages(entry, ctx.files)) coverage.set(language, { quality, reason });
  };
  const cachePoison = trackedCachePaths(ctx.root);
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
    const unref = r.members.filter((member) => !member.refs).map((member) => `${member.owner ? `${member.owner}.` : ''}${member.name}`).sort();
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
  if (identity && prev.id === keyNow && templates.key && prev.tkey === templates.key && !identity.always) {
    // Which documents are mapped now: a file's module comes or goes only when the file changed.
    const wasPresent = new Set(prev.pm);
    const included = new Set();
    const presentNow = [];
    const changed = new Set();
    for (let i = 0; i < identity.docs.length; i++) {
      const [, , , path, cut] = identity.docs[i];
      if (!path) continue;
      const touched = inc.changed.has(path);
      if (touched) changed.add(i);
      const here = touched ? present(path) : wasPresent.has(i);
      if (here) presentNow.push(i);
      if (here && !stale.has(path)) included.add(i);
      // A prefixed path not mapped can resolve to the bare relative one: only a full analysis follows that.
      else if (cut && ctx.files?.has(path.slice(cut + 1)) && hasFile(path.slice(cut + 1))) reason ??= `${path} resolves to ${path.slice(cut + 1)}`;
    }
    if (!reason) {
      try {
        res = incrementalAnalysis(indexPaths, { root: ctx.root, identity, included, was: new Set(prev.inc), changed, row: (path) => kept.get(path), sites: sitesOf, templateNames: templates.names });
      } catch (err) {
        res = { full: String(err?.message ?? err) };
      }
      reason = res.full ?? null;
    }
    if (reason) res = null;
    else {
      const dn = [...prev.dn];
      for (const [i, n] of res.dn) dn[i] = n;
      Object.assign(res, { included, present: presentNow, dn, sg: [...prev.sg] });
    }
  } else identity = null;
  if (!res) {
    res = fullAnalysis(indexPaths, { root: ctx.root, place, sites: sitesOf, templateNames: templates.names });
    identity = { ...res.identity, entries: entries.map((e, f) => [e.rel, e.size, e.mtimeMs, res.languages[f]]) };
    res.included = new Set(res.included);
    res.present = identity.docs.flatMap(([, , , path], i) => (path && present(path) ? [i] : []));
    res.dn = identity.docs.map((d, i) => res.results.get(i)?.definitions ?? 0);
    res.sg = new Array(identity.docs.length).fill('');
  }
  const tool = identity.tools.join(', ');
  const pathOf = (i) => identity.docs[i][3];
  const indexOf = new Map(identity.docs.map((d, i) => [d[3], i]));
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
    }
    rows.set(path, r);
    counts.set(path, r.f?.length ?? 0);
  }
  if (res.identity) rows.set(ID_ROW, packIdentity(identity));
  const semanticPaths = new Set();
  for (const i of res.included) {
    const path = pathOf(i);
    semanticPaths.add(path);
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
    inc.save({ v: STATE, id: keyNow, tkey: templates.key, tn: templates.saved, inc: [...res.included].sort((a, b) => a - b), pm: res.present, dn: res.dn, sg: res.sg, trust: trustNext });
  }

  // A row can cover several source languages. Only call it semantic when this map actually
  // matched a file of that language; otherwise the lexical fallback and its reason stay visible.
  const resolvedLanguages = new Set([...semanticPaths].map((path) => String(ctx.files.get(path)?.language ?? '').toLowerCase()));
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
    ms: res.stats?.ms ?? 0,
    ...(marked.length && { coverage: Object.fromEntries([...coverage].sort(([a], [b]) => (a < b ? -1 : 1))) }),
    ...(tool && { indexer: tool }),
    ...(!res.identity && { analysed_again: res.again?.size ?? 0 }),
    ...(reason && { full_analysis: reason }),
  };
  if (stale.size) note(ctx, `scip: ${stale.size} of ${coveredCount} files changed since the index was written are read lexically; run the indexer again`);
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
  linkInput: { single: true },
  /** What a map reads outside the census (the index files and the cache an indexer wrote): stamped, so a skipped map notices a new index. */
  inputs(ctx, options = {}) {
    let listed = [];
    try {
      listed = locateIndexes(ctx.root, options).entries.map((e) => [e.rel, e.size, e.mtimeMs]);
    } catch {
      listed = ['unreadable'];
    }
    const dir = join(ctx.paths.state, 'adapter-cache', 'scip');
    try {
      for (const name of readdirSync(dir).sort()) listed.push([name, statSync(join(dir, name)).size, statSync(join(dir, name)).mtimeMs]);
    } catch {
      // No cache directory: nothing to stamp.
    }
    return listed;
  },
  link,
};
