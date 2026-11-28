// The map pipeline (spec §9.4, §9.5): census → per-file extraction (cached by path, blob,
// adapter version and options digest; parallel in workers) → cross-file linking →
// whole-repository discovery (evidence imports) → git history → projection.
//
// Failure is explicit (spec §22.2): a file an adapter could not process is listed, and the
// map reports `partial` rather than pretending to be complete.

import { checkoutNotice, checkoutState } from './checkout.mjs';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJSON, digest } from '../core/canonical.mjs';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { tempoSnapshot } from './tempo-import.mjs';
import { matcher } from '../core/glob.mjs';
import { parseScope } from '../core/scope.mjs';
import { resolveScopes } from './mapped-scopes.mjs';
import { isSecretPath, resolveInside } from '../core/paths.mjs';
import { redactDeep } from '../core/redact.mjs';
import { loadAdapters } from '../../adapters/registry.mjs';
import { importFacts } from '../../adapters/runtime/imports.mjs';
import { statsImportFacts } from '../../adapters/database/stats/imports.mjs';
import { deliveryImportFacts } from '../../adapters/delivery/history/imports.mjs';
import { dependencySnapshot, eligibleDependencyFile, projectDependencies } from './dependency-imports.mjs';
import { loadDeliveryImports, loadImports, loadStatsImports } from './runtime-imports.mjs';
import { git } from '../apply/git.mjs';
import { adapterExec } from '../broker/broker.mjs';
import { charge, evidenceByteLimit } from '../policy/budget.mjs';
import { observationId, packInlineObservations } from '../state/fact-observations.mjs';
import { encodeExtraction, readExtraction } from '../state/extraction-cache.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { analysisCoverage } from '../diagnose/analysis-coverage.mjs';
import { analysable, census, readEntry } from './census.mjs';
import { templateLanguageIds } from './languages.mjs';
import { assertFact, edgeFact, edgeId, factId, NODE_TYPES, nodeFact, prov } from './facts.mjs';
import { configuredLayers, DERIVED_EDGE_TYPES, derivedDone, updateDerived, writeDerived } from './derived.mjs';
import { emptyExtractions } from './empty-extractions.mjs';
import { Graph } from './graph.mjs';
import { churn, coChange, commitAuthors, contributorAnalysisEnabled, contributorCounts, inactiveContributorCounts, GIT_LIST_ARGS, GIT_LOG_ARGS, parseGitLog } from './history.mjs';
import { defaultWorkers, extractParallel } from './pool.mjs';
import { pushAll } from '../core/arrays.mjs';

const OTHER = 'other';
const PARALLEL_THRESHOLD = 400;
const MAX_FACTS_PER_FILE = 5000;
const COMMIT_CHUNK = 5000;
// Bump when what a map result depends on changes in a way its fast-path key does not see.
const FAST_VERSION = 4; // Historical contributor coverage on quiet modules.
// Bump when parseGitLog's output changes shape: the per-commit history cache is read again.
// 2: a shallow boundary commit (every file added) is never kept: deepening gives it a parent and a different diff.
const COMMITS_VERSION = 2;
// Bump when what a linker's saved state means changes: every linker re-links in full once.
const LINK_STATE_VERSION = 1;
const NS_SEED_NOTE = 'scope entries ns: and seed: apply to graph commands (diagnose, decompose, graph); map narrows only by path entries';

function optionsDigest(adapter, config) {
  return digest({ v: adapter.version, options: config.adapters?.[adapter.id] ?? {} });
}

const evidenceStampOf = (ctx, config) => Object.values(config.evidence ?? {}).flat().map((p) => {
  try {
    const st = statSync(resolveInside(ctx.root, p).abs);
    return `${p}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${p}:missing`;
  }
});

/**
 * Per-file results of a whole-repository `discover`, kept in file_index (replaced in place) under
 * `adapter` and valid for one blob and one `key` (what else the result depends on). Reads count as
 * cached, writes as scanned; `flush` commits the writes in one transaction.
 */
function fileCache(ctx, adapter, version) {
  const get = ctx.store.db.prepare('SELECT facts FROM file_index WHERE path = ? AND adapter = ? AND blob = ? AND config_digest = ? AND adapter_version = ?');
  const put = ctx.store.db.prepare('INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, ?, ?, ?, ?, ?)');
  const pending = [];
  const c = {
    scanned: 0,
    cached: 0,
    get(path, blob, key) {
      const hit = blob ? get.get(path, adapter, blob, key, version) : null;
      if (hit) c.cached++;
      return hit ? JSON.parse(hit.facts) : undefined;
    },
    put(path, blob, key, value) {
      c.scanned++;
      if (blob) pending.push([path, adapter, version, key, blob, JSON.stringify(value)]);
    },
    flush() {
      if (pending.length) ctx.store.tx(() => { for (const row of pending) put.run(...row); });
      pending.length = 0;
    },
  };
  return c;
}

/**
 * Census entries of tracked files, kept in file_index under `census:entry` (one row per path,
 * replaced in place) for the rules they were worked out under: a re-map does not stat or open a
 * file git sees unchanged (#88).
 */
function censusCache(ctx) {
  const db = ctx.store.db;
  return {
    load(rulesKey) {
      const known = new Map();
      for (const r of ctx.store.iterate("SELECT path, blob, facts FROM file_index WHERE adapter = 'census:entry' AND config_digest = ?", rulesKey)) known.set(r.path, { ...JSON.parse(r.facts), path: r.path, blob: r.blob });
      return known;
    },
    save(rulesKey, entries) {
      const put = db.prepare("INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, 'census:entry', '1', ?, ?, ?)");
      ctx.store.tx(() => {
        for (const { path, blob, context: _, ...rest } of entries) put.run(path, rulesKey, blob, JSON.stringify(rest));
      });
    },
  };
}

/**
 * What a linker needs to re-link only what changed (#88, FR-001). `changed` is the set of paths whose
 * facts are not those the linker's saved state was computed from (extracted again by this map, or
 * added, deleted or reclassified since), or null when there is no usable state (first map, another
 * adapter set, options or configuration): then the linker links in full. `previous` is the data the
 * linker saved last time, `previousFacts(path)` the facts a changed path held before (from its old
 * cache rows), and `save(data)` keeps new data, written only when the link succeeds (`commit`).
 * The state lives in one CAS blob per adapter (meta `link:<id>`), replaced and the old one dropped.
 * A linker that keeps something per file uses `files()` (path → what it kept, for the same state)
 * and `saveFiles(map)` (the files it linked again): rows of file_index under `<id>:link`, so a
 * large repository's state is never one string, and rows of deleted paths are removed.
 */
async function linkState(ctx, id, key, { perFile, filesByPath, extractedPaths, staleRows }) {
  const { casDrop, casGet, casPut } = await import('../state/cas.mjs');
  const metaKey = `link:${id}`;
  const label = `link.${id}`;
  const sigOf = (path) => {
    const f = filesByPath.get(path);
    return f ? `${f.blob}|${f.kind}|${f.is_test ? 1 : 0}|${f.context ? 1 : 0}` : '';
  };
  let stored = null;
  let prev = null;
  let sigs = null;
  let changed = null;
  // Worked out when a linker first asks: most linkers keep no state, and need not pay for it (#145).
  const load = () => {
    if (sigs) return;
    try {
      stored = JSON.parse(ctx.store.meta(metaKey) ?? 'null');
      if (stored?.key === key) prev = JSON.parse(casGet(ctx, stored.ref).toString('utf8'));
    } catch {
      prev = null; // unreadable: link in full
    }
    sigs = {};
    for (const path of perFile.keys()) sigs[path] = sigOf(path);
    if (prev) {
      changed = new Set(extractedPaths);
      for (const [path, sig] of Object.entries(sigs)) if (prev.sigs[path] !== sig) changed.add(path);
      for (const path of Object.keys(prev.sigs)) if (!(path in sigs)) changed.add(path);
    }
  };
  const getRows = ctx.store.db.prepare("SELECT facts FROM file_index WHERE path = ? AND adapter NOT LIKE '%:%'");
  let next;
  let nextFiles = null;
  return {
    files() {
      load();
      const kept = new Map();
      if (!prev) return kept;
      for (const r of ctx.store.iterate('SELECT path, facts FROM file_index WHERE adapter = ? AND config_digest = ?', `${id}:link`, key)) {
        try {
          kept.set(r.path, JSON.parse(inflateRawSync(r.facts)));
        } catch {
          // an unreadable row: that file is linked again
        }
      }
      return kept;
    },
    saveFiles(entries) { nextFiles = entries; },
    get changed() {
      load();
      return changed;
    },
    get previous() {
      load();
      return prev?.data ?? null;
    },
    previousFacts(path) {
      load();
      const rows = staleRows.get(path) ?? (path in sigs ? [] : getRows.all(path).map((r) => r.facts));
      return rows.flatMap(readExtraction);
    },
    save(data) { next = data; },
    async commit() {
      if (next === undefined) return;
      load();
      if (nextFiles) {
        const put = ctx.store.db.prepare("INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, ?, '1', ?, '', ?)");
        const drop = ctx.store.db.prepare('DELETE FROM file_index WHERE path = ? AND adapter = ?');
        ctx.store.tx(() => {
          // Deflated: what a file looked up repeats across files and compresses about tenfold.
          for (const [path, data] of nextFiles) put.run(path, `${id}:link`, key, deflateRawSync(JSON.stringify(data)));
          for (const path of Object.keys(prev?.sigs ?? {})) if (!(path in sigs)) drop.run(path, `${id}:link`);
        });
      }
      const ref = casPut(ctx, JSON.stringify({ sigs, data: next }), { mediaType: 'application/json', label });
      ctx.store.meta(metaKey, JSON.stringify({ key, ref }));
      if (stored?.ref && stored.ref !== ref) casDrop(ctx, stored.ref, label);
    },
  };
}

/** Read an evidence file the user listed in config.evidence, refusing escapes and secrets. */
function evidenceReader(ctx, config) {
  return (path) => {
    const { abs, rel } = resolveInside(ctx.root, path);
    if (isSecretPath(rel)) throw new UnknotError('UK_POLICY_DENIED', `${rel} is a credential path`);
    const size = statSync(abs).size;
    const max = evidenceByteLimit(config);
    if (size > max) throw new UnknotError('UK_BUDGET_EXCEEDED', `${rel} is ${size} bytes, over ${max}`);
    return readFileSync(abs, 'utf8');
  };
}

/**
 * @param {object} ctx project context
 * @param {{config: object, configDigest: string, run?: object, scope?: string[], only?: string[], history?: boolean}} opts
 */
async function mapRepositoryInner(ctx, { config, configDigest, run = null, scope: givenScope = [], replace = false, only = null, history = true, adapters = null, branchOk = null, onProgress = null, dependencyImport = null, tempoImport = null }) {
  const t0 = Date.now();
  const scopes = resolveScopes(ctx, { scope: givenScope, replace });
  const scope = scopes.effective;
  // Wall time per phase, so a slow map says where the time went (docs/benchmarks.md).
  const phases = {};
  let mark = t0;
  const lap = (name) => {
    const now = Date.now();
    phases[name] = now - mark;
    mark = now;
  };
  const observedAt = nowISO();
  const cen = census(ctx.root, { config, scope, cache: censusCache(ctx) });
  lap('census_ms');
  const commit = cen.commit;
  // `adapters` replaces the registry; tests use it to stand in a failing extractor.
  const { loaded, unavailable } = adapters ? { loaded: adapters, unavailable: [] } : await loadAdapters(config, only);
  const notes = []; // degraded-but-working conditions the person should know about
  const workers = defaultWorkers(config.limits.workers);
  const perFile = new Map(); // path → facts (all adapters)
  const failures = [];
  let degradedAny = false; // a degraded batch is retried by the next map, so that map is not skipped
  const stats = { files: cen.files.filter((f) => !f.context).length, by_kind: cen.byKind, cached: 0, extracted: 0, adapters: {} };
  const filesByPath = new Map(cen.files.map((f) => [f.path, f]));
  const getIndex = ctx.store.db.prepare('SELECT blob, adapter_version, config_digest, facts FROM file_index WHERE path = ? AND adapter = ?');
  const packOld = ctx.store.db.prepare('UPDATE file_index SET facts=? WHERE path=? AND adapter=? AND facts=?');
  const putIndex = ctx.store.db.prepare('INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, ?, ?, ?, ?, ?)');

  const moduleBy = new Map(); // path → adapter id that produced its module fact
  const staleRows = new Map(); // path → encoded facts its cache rows held before this map re-extracted it
  const extractedPaths = new Set(); // paths extracted (not read from the cache) by this map
  const addFacts = (path, facts, adapterId) => {
    if (adapterId && !moduleBy.has(path) && facts.some((f) => f.kind === 'node' && f.type === 'module')) moduleBy.set(path, adapterId);
    let list = perFile.get(path);
    if (!list) perFile.set(path, (list = []));
    list.push(...facts);
  };

  // Only an adapter declaring generated-evidence globs may read a generated file. Keep
  // these inputs in the same budget, dirty-file check and per-file cache as its other inputs.
  const generatedMatchers = new Map(loaded.filter((a) => a.capabilities?.generated_evidence?.length)
    .map((a) => [a.id, matcher(a.capabilities.generated_evidence)]));
  const generatedInputs = new Map();
  for (const f of cen.files) {
    if (f.kind !== 'generated' || f.context || f.too_large) continue;
    const readers = [...generatedMatchers].filter(([, matches]) => matches(f.path)).map(([id]) => id);
    if (readers.length) generatedInputs.set(f.path, readers);
  }
  // Too big for the run's read budget: say so before reading anything, naming the setting.
  const charged = new Set();
  if (run) {
    const budget = config.limits?.max_files_read;
    const analysed = cen.files.filter((f) => (analysable(f) && !f.context) || generatedInputs.has(f.path)).length;
    if (Number.isFinite(budget) && analysed > budget) {
      throw new UnknotError('UK_BUDGET_EXCEEDED', `${analysed} files to analyse is above limits.max_files_read (${budget}): raise it in .unknot/config.yaml (a person accepts the change), or map a scope`, { details: { files: analysed, limit: budget } });
    }
  }
  // Nothing a map reads has changed since the last complete one (same commit, same bytes in every
  // file, same adapters, options, evidence and imports): its result stands. Only the checkout
  // notice, which depends on the branch now, is worked out again.
  const tempo = tempoSnapshot(ctx.store, tempoImport);
  const dependencies = dependencySnapshot(ctx.store, dependencyImport);
  if (dependencyImport) {
    for (const path of dependencyImport.modules) {
      if (!eligibleDependencyFile(filesByPath.get(path)) || resolveInside(ctx.root, path).rel !== path) throw new UnknotError('UK_SCHEMA_INVALID', 'dependency module is absent or excluded by the file census: ' + path);
    }
  }
  const dirtyDependencies = new Set(dependencies.entries.length && commit
    ? git(ctx.root, ['diff', '--relative', '--name-only', '-z', 'HEAD', '--', '.']).stdout.split('\0').filter(Boolean) : []);
  const evidenceStamp = evidenceStampOf(ctx, config);
  const fastKey = cen.files.every((f) => f.blob || (!analysable(f) && !generatedInputs.has(f.path))) ? digest({
    v: FAST_VERSION, historyDay: history && nowISO().slice(0, 10), commit, history, scope: scopes.record, given: givenScope, configDigest,
    files: cen.files.map((f) => [f.path, f.blob, f.size, f.kind, f.is_test, f.context, f.too_large, f.language]),
    adapters: loaded.map((a) => [a.id, a.version, config.adapters?.[a.id] ?? {}, a.inputs?.(ctx, config.adapters?.[a.id] ?? {}) ?? null]), unavailable, evidenceStamp,
    ...(dependencies.entries.length && { dependencies: dependencies.entries.map(({ file, digest, modules }) => [file, digest, modules.filter((p) => dirtyDependencies.has(p))]) }),
    ...(tempo.entry && { tempo: tempo.entry.digest }),
    imports: [loadImports(ctx.store), loadStatsImports(ctx.store), loadDeliveryImports(ctx.store)],
    shallow: cen.repo && git(ctx.root, ['rev-parse', '--is-shallow-repository'], { check: false }).stdout.trim() === 'true' ? shallowBoundary(ctx.root) : null,
  }) : null;
  const last = fastKey && ctx.store.meta('map:last');
  if (last && !dependencyImport && !tempoImport) {
    const { key, summary: saved } = JSON.parse(last);
    if (key === fastKey && saved.generation === Number(ctx.store.meta('generation')) && derivedDone(ctx, saved.generation, configuredLayers(config))) {
      const checkout = checkoutState(ctx.root);
      const stale = checkoutNotice(checkout, { expected: branchOk });
      if (checkout) ctx.store.meta('mapped_checkout', JSON.stringify(checkout));
      ctx.store.tx(() => {
        dependencies.commit();
        tempo.commit();
        ctx.store.meta('mapped_commit', commit ?? '');
        ctx.store.meta('mapped_at', observedAt);
      });
      const ps = parseScope(givenScope);
      const notices = [...new Set([...scopes.notes, ...(ps.namespaces.length || ps.seeds.length ? [NS_SEED_NOTE] : []), ...(saved.notices ?? []), ...(stale ? [stale] : [])])];
      const summary = {
        ...saved,
        ...(checkout && { checkout }),
        notices: notices.length ? notices : undefined,
        cache: { hits: saved.cache.hits + saved.cache.extracted, extracted: 0, hit_rate: 1 },
        census: { files: cen.files.length, cached: cen.cached },
        // Counts of this run: nothing was extracted, linked or scanned (#182).
        adapters: Object.fromEntries(Object.entries(saved.adapters ?? {}).map(([id, a]) => [id, { ...a, extracted: 0, cached: a.files }])),
        link: saved.link && Object.fromEntries(Object.entries(saved.link).map(([id, l]) => [id, { ...l, relinked: 0 }])),
        projection: saved.projection && { ...saved.projection, hashed: 0 },
        discover_files: undefined,
        unchanged: true,
        duration_ms: Date.now() - t0,
        phases,
      };
      appendEvent(ctx, { type: 'map.generation', run_id: run?.id, actor: 'runtime:mapper', payload: { ...summary, failures: undefined } });
      return summary;
    }
  }
  const empty = emptyExtractions(ctx.store, scope.length > 0);
  for (const adapter of loaded) {
    if (!adapter.extract && !adapter.extractBatch) continue;
    const od = optionsDigest(adapter, config);
    // Facts depend on how the census classified the file (a test, a context file), not only on
    // its bytes: a file that becomes test code under a newer rule must be extracted again.
    const kindOf = (f) => `${f?.kind ?? ''}${f?.is_test ? '|test' : ''}${f?.context ? '|context' : ''}`;
    const keyOf = (f) => od + '|' + kindOf(f);
    const emptyCache = empty.forAdapter(adapter.id, od);
    const legacy = [];
    let legacySize = 0;
    const migrateCache = () => {
      if (!legacy.length) return;
      ctx.store.tx(() => {
        for (const { file, json, packed } of legacy) {
          if (packed) packOld.run(packed, file.path, adapter.id, json);
          else emptyCache.promote(file.path, file.blob, kindOf(file), keyOf(file));
        }
      });
      legacy.length = 0;
      legacySize = 0;
    };
    const options = config.adapters?.[adapter.id] ?? {};
    // Repository-level context files (kept outside the scope) go only to adapters that declare them.
    // `capabilities.sniff`: files of a glob that an adapter also reads when their first 4000 characters match.
    const sniff = adapter.capabilities?.sniff;
    const sniffable = sniff && matcher(sniff.files);
    const sniffed = (f) => {
      if (!sniff || f.context || !sniffable(f.path)) return false;
      try { return new RegExp(sniff.pattern).test(readEntry(ctx.root, f)?.slice(0, 4000) ?? ''); } catch { return false; }
    };
    const reads = matcher(adapter.capabilities?.files);
    const readsContext = matcher(adapter.capabilities?.context_files);
    const files = cen.files.filter((f) => (analysable(f) && ((f.context ? readsContext : reads)(f.path) || sniffed(f))) || generatedInputs.get(f.path)?.includes(adapter.id));
    const misses = [];
    let scanned = 0;
    for (const f of files) {
      onProgress?.(scanned++, files.length, `map ${adapter.id} files`);
      if (!f.blob) {
        try {
          readEntry(ctx.root, f);
        } catch (err) {
          failures.push({ path: f.path, adapter: adapter.id, error: err.message });
          continue;
        }
      }
      if (emptyCache.has(f.path, f.blob, kindOf(f))) {
        addFacts(f.path, [], adapter.id);
        stats.cached++;
        continue;
      }
      const hit = getIndex.get(f.path, adapter.id);
      if (hit && hit.blob === f.blob && hit.adapter_version === adapter.version && hit.config_digest === keyOf(f)) {
        if (hit.facts === '[]') legacy.push({ file: f });
        else if (typeof hit.facts === 'string') {
          const packed = encodeExtraction(hit.facts);
          if (Buffer.isBuffer(packed)) {
            legacy.push({ file: f, json: hit.facts, packed });
            legacySize += hit.facts.length;
          }
        }
        // Older JSON is repacked on reuse. Bound the retained input between writes,
        // even when one adapter returns a large result for each file.
        if (legacy.length >= COMMIT_CHUNK || legacySize >= 1024 * 1024) migrateCache();
        addFacts(f.path, hit.facts === '[]' ? [] : readExtraction(hit.facts), adapter.id);
        stats.cached++;
      } else {
        misses.push(f);
        // What the file held before this change, for a linker that re-links incrementally (#88).
        if (hit) staleRows.set(f.path, [...(staleRows.get(f.path) ?? []), hit.facts]);
      }
    }
    migrateCache();
    if (run) {
      // A file read by several adapters is still one file read.
      const fresh = misses.filter((f) => !charged.has(f.path));
      for (const f of fresh) charged.add(f.path);
      charge(ctx, run, 'files_read', fresh.length);
      charge(ctx, run, 'bytes_read', fresh.reduce((n, f) => n + f.size, 0));
    }
    // Extract and commit in chunks, so an interrupted cold map resumes from the per-file
    // cache instead of redoing a whole adapter pass (spec §28: resumable at 100k files).
    let extracted = 0;
    for (let at = 0; at < misses.length; at += COMMIT_CHUNK) {
      const chunk = misses.slice(at, at + COMMIT_CHUNK);
      let results = [];
      // A batch that raised a notice ran degraded (e.g. a lexical fallback): its facts serve
      // this map but are not cached, so the next map retries and recovers or says so again.
      // Cached degraded facts hid the problem from every later map.
      let degraded = false;
      if (adapter.extractBatch) {
        const items = chunk.map((file) => ({ file, text: readEntry(ctx.root, file) }));
        const exec = adapterExec(ctx, { run, config });
        const before = notes.length;
        const out = await adapter.extractBatch(items, { commit, options, exec, notes });
        degraded = notes.length > before;
        degradedAny ||= degraded;
        results = chunk.map((f) => (out.has(f.path) ? { path: f.path, blob: f.blob, facts: out.get(f.path) } : { path: f.path, error: 'no output from batch extractor' }));
      } else if (chunk.length >= PARALLEL_THRESHOLD && workers > 1 && adapter.moduleURL) {
        results = await extractParallel({ moduleURL: adapter.moduleURL, root: ctx.root, files: chunk, commit, options, workers });
      } else {
        for (const f of chunk) {
          try {
            const text = readEntry(ctx.root, f);
            results.push({ path: f.path, blob: f.blob, facts: adapter.extract(f, text, { commit, options }) });
          } catch (err) {
            results.push({ path: f.path, error: String(err?.message ?? err) });
          }
        }
      }
      ctx.store.tx(() => {
        for (const r of results) {
          if (r.error) {
            failures.push({ path: r.path, adapter: adapter.id, error: r.error });
            continue;
          }
          let facts = r.facts ?? [];
          if (facts.length > MAX_FACTS_PER_FILE) facts = facts.slice(0, MAX_FACTS_PER_FILE);
          facts = facts.map((f) => redactDeep(assertFact(f)));
          const entry = filesByPath.get(r.path);
          if (entry && !entry.blob) entry.blob = r.blob;
          const text = canonicalJSON(facts);
          if (!degraded) {
            const blob = r.blob ?? entry?.blob ?? 'unknown';
            if (facts.length) {
              emptyCache.clear(r.path);
              putIndex.run(r.path, adapter.id, adapter.version, keyOf(entry), blob, encodeExtraction(text));
            } else emptyCache.put(r.path, blob, kindOf(entry));
          }
          // As the next map reads them from the cache, so the runs `project` keeps keys for match then (#145).
          addFacts(r.path, JSON.parse(text), adapter.id);
          extractedPaths.add(r.path);
          stats.extracted++;
          extracted++;
        }
      });
      onProgress?.(files.length - misses.length + extracted, files.length, `map ${adapter.id} files`);
    }
    stats.adapters[adapter.id] = { files: files.length, extracted, cached: files.length - misses.length };
  }

  // Census order, whatever the order cache hits and extractions arrived in, so a re-map merges
  // facts exactly as a cold map of the same tree does.
  const arrived = new Map(perFile);
  perFile.clear();
  for (const f of cen.files) if (arrived.has(f.path)) perFile.set(f.path, arrived.get(f.path));
  for (const [path, facts] of arrived) if (!perFile.has(path)) perFile.set(path, facts);

  // The census decides what is test code (test projects included); an adapter's own path rule
  // only adds to it, so every command sees one classification.
  for (const [path, facts] of perFile) {
    if (filesByPath.get(path)?.kind !== 'test') continue;
    for (const f of facts) if (f.kind === 'node' && f.type === 'module' && f.attrs) f.attrs.is_test = true;
  }
  // Cached files were added before fresh ones, and fresh ones in whatever order extraction
  // finished; every later step (linking, dedupe, tie-breaks) sees the files in path order.
  const ordered = [...perFile].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  perFile.clear();
  for (const [path, facts] of ordered) perFile.set(path, facts);
  lap('extraction_ms');
  let fileFacts = [];
  const global = [];
  // Files a semantic adapter (a SCIP index) covers, with what it decided about them; read by the language adapters' link.
  const semantic = new Map();
  const linkKey = digest({ v: LINK_STATE_VERSION, configDigest, adapters: loaded.map((a) => [a.id, a.version, config.adapters?.[a.id] ?? {}]), unavailable });
  for (const adapter of loaded) {
    if (!adapter.link) continue;
    const incremental = await linkState(ctx, adapter.id, linkKey, { perFile, filesByPath, extractedPaths, staleRows });
    try {
      const linked = await adapter.link({ root: ctx.root, paths: ctx.paths, files: filesByPath, factsByFile: perFile, options: config.adapters?.[adapter.id] ?? {}, notes, stats, semantic, exec: adapterExec(ctx, { run, config }), incremental });
      pushAll(global, (linked ?? []).map(assertFact));
      await incremental.commit();
    } catch (err) {
      failures.push({ path: '<link>', adapter: adapter.id, error: String(err?.message ?? err) });
    }
  }
  // Linking may retract per-file facts (a client interface a repository implements is a server API).
  fileFacts = [...perFile.values()].flat();
  lap('link_ms');
  const readText = evidenceReader(ctx, config);
  // Discovery is cached like extraction: keyed by everything its result can depend on
  // (adapter version and options, the blobs of the files it reads, the evidence files'
  // size and mtime). Rendering charts or importing traces is not repeated on a re-map.
  for (const adapter of loaded) {
    if (!adapter.discover) continue;
    const reads = matcher(adapter.capabilities?.files);
    const relevant = cen.files.filter((f) => reads(f.path)).map((f) => `${f.path}@${f.blob ?? f.size}`);
    const cacheKey = digest({ adapter: adapter.id, version: adapter.version, options: config.adapters?.[adapter.id] ?? {}, relevant, evidence: evidenceStamp });
    const cached = ctx.store.meta(`discover:${adapter.id}`);
    const previous = cached ? JSON.parse(cached) : null;
    if (previous) {
      const { key, ref } = previous;
      if (key === cacheKey) {
        try {
          pushAll(global, JSON.parse((await import('../state/cas.mjs')).casGet(ctx, ref).toString('utf8')));
          stats.discover_cached = (stats.discover_cached ?? 0) + 1;
          continue;
        } catch {
          // Cache blob missing or unreadable: rediscover.
        }
      }
    }
    const files = fileCache(ctx, `${adapter.id}:uses`, adapter.version);
    try {
      const out = await adapter.discover({
        files,
        root: ctx.root,
        census: cen.files,
        readText,
        exec: adapterExec(ctx, { run, config }),
        options: config.adapters?.[adapter.id] ?? {},
        evidence: config.evidence,
        now: observedAt,
        factsByFile: perFile,
      });
      files.flush();
      if (files.scanned + files.cached) (stats.discover_files ??= {})[adapter.id] = { scanned: files.scanned, cached: files.cached };
      const discovered = (out ?? []).map((f) => redactDeep(assertFact(f)));
      pushAll(global, discovered);
      const discFailures = out?.failures ?? [];
      for (const f of discFailures) failures.push({ path: f.path ?? f.file ?? '<evidence>', adapter: adapter.id, error: String(f.error ?? f.reason ?? f.message ?? 'failed') });
      if (!discFailures.length) {
        const { casDrop, casPut } = await import('../state/cas.mjs');
        const label = `discover.${adapter.id}`;
        const ref = casPut(ctx, JSON.stringify(discovered), { mediaType: 'application/json', label });
        ctx.store.meta(`discover:${adapter.id}`, JSON.stringify({ key: cacheKey, ref }));
        if (previous && previous.ref !== ref) casDrop(ctx, previous.ref, label);
      }
    } catch (err) {
      failures.push({ path: '<discover>', adapter: adapter.id, error: String(err?.message ?? err) });
    }
  }
  if (tempo.entry) pushAll(global, tempo.entry.facts.map(assertFact));
  // One id per thing, whichever adapter named it: an adapter that owns a node type's identity
  // (`canonicalId: { <type>: (id, options) => id }`) rewrites every id of that type.
  const owners = loaded.filter((a) => a.canonicalId).map((a) => [a.canonicalId, config.adapters?.[a.id] ?? {}]);
  if (owners.length) {
    const canon = (id) => {
      for (const [by, options] of owners) {
        const f = by[id.slice(0, id.indexOf(':'))];
        if (f) id = f(id, options);
      }
      return id;
    };
    const rewrite = (f) => {
      if (f.kind === 'node') {
        const id = canon(f.id);
        return id === f.id ? f : { ...f, id };
      }
      const from = canon(f.from);
      const to = canon(f.to);
      return from === f.from && to === f.to ? f : { ...f, from, to };
    };
    fileFacts = fileFacts.map(rewrite);
    for (let i = 0; i < global.length; i++) global[i] = rewrite(global[i]);
  }
  if (dependencies.entries.length) {
    const native = new Set();
    for (const batch of [fileFacts, global]) for (const f of batch) if (f.kind === 'node' && f.type === 'module') native.add(f.id);
    const external = projectDependencies(dependencies.entries, { files: filesByPath, native, commit, dirty: dirtyDependencies });
    pushAll(global, external.facts);
    stats.dependencies = external.reports;
    for (const r of external.reports) notes.push(`Dependency evidence from ${r.producer}: ${r.status}, ${r.observations} observations mapped from ${r.declared_observations} supplied. Missing edges are unknown.`);
  }
  // Imported runtime tables (`unknot import runtime`) are matched against the graph as mapped now.
  const imports = loadImports(ctx.store);
  if (imports.length) {
    try {
      const mapped = Graph.fromFacts([...fileFacts, ...global]);
      pushAll(global, importFacts(imports, mapped, { options: config.adapters?.runtime ?? {} }).map(assertFact));
    } catch (err) {
      failures.push({ path: '<runtime-import>', adapter: 'runtime', error: String(err?.message ?? err) });
    }
  }
  // Imported database statistics (`unknot import database-stats`) attach to the table nodes mapped now.
  const statsImports = loadStatsImports(ctx.store);
  if (statsImports.length) {
    try {
      const mapped = Graph.fromFacts([...fileFacts, ...global]);
      pushAll(global, statsImportFacts(statsImports, mapped, { options: config.adapters?.runtime ?? {} }).map(assertFact));
    } catch (err) {
      failures.push({ path: '<database-stats-import>', adapter: 'database', error: String(err?.message ?? err) });
    }
  }
  // Imported delivery history (`unknot import deliveries`) attaches to the deployable units mapped now.
  const deliveryImports = loadDeliveryImports(ctx.store);
  if (deliveryImports.length) {
    try {
      const mapped = Graph.fromFacts([...fileFacts, ...global]);
      pushAll(global, deliveryImportFacts(deliveryImports, mapped, { options: config.adapters?.delivery ?? {} }).map(assertFact));
    } catch (err) {
      failures.push({ path: '<delivery-import>', adapter: 'delivery', error: String(err?.message ?? err) });
    }
  }
  lap('discovery_ms');
  let historyStats = null;
  if (history && cen.repo) {
    try {
      const sources = new Set(cen.files.filter((f) => f.kind === 'source' || f.kind === 'test').map((f) => f.path));
      // A clone deepened since the last map has the same HEAD: its shallow boundary is part of the key.
      const shallow = git(ctx.root, ['rev-parse', '--is-shallow-repository'], { check: false }).stdout.trim() === 'true'
        ? shallowBoundary(ctx.root) : null;
      const hkey = digest({ version: FAST_VERSION, day: nowISO().slice(0, 10), concentration: contributorAnalysisEnabled(config), commit, shallow, days: config.decomposition.history_days, floor: config.decomposition.history_min_commits, max: config.decomposition.max_changeset, min: config.decomposition.min_shared_commits, sources: [...sources].sort() });
      const hc = ctx.store.meta('history:cache');
      let h = null;
      if (hc) {
        const { key, ref, stats: st } = JSON.parse(hc);
        if (key === hkey) {
          try {
            h = { facts: JSON.parse((await import('../state/cas.mjs')).casGet(ctx, ref).toString('utf8')), stats: { ...st, commits_read: 0, cached: true } };
          } catch {
            h = null;
          }
        }
      }
      if (!h) {
        const { casDrop, casGet, casPut } = await import('../state/cas.mjs');
        // A commit never changes: each one's parsed changes are kept by sha, so a new commit costs
        // reading that commit, not the whole window again. Only the window's commits are kept.
        const kc = ctx.store.meta('history:commits');
        const prev = kc ? JSON.parse(kc) : null;
        let known = new Map();
        if (prev?.v === COMMITS_VERSION) {
          try { known = new Map(JSON.parse(casGet(ctx, prev.ref).toString('utf8')).map((c) => [c.sha, c])); } catch { /* read them again */ }
        }
        h = historyFacts(ctx.root, config, sources, shallow, known);
        const ref = casPut(ctx, JSON.stringify(h.facts), { mediaType: 'application/json', label: 'history' });
        ctx.store.meta('history:cache', JSON.stringify({ key: hkey, ref, stats: h.stats }));
        if (hc && JSON.parse(hc).ref !== ref) casDrop(ctx, JSON.parse(hc).ref, 'history');
        // Without the author hash: co-change and churn do not read it, so the store need not keep it.
        const cref = casPut(ctx, JSON.stringify(h.commits.filter((c) => !(shallow ?? []).includes(c.sha)).map(({ sha, time, files }) => ({ sha, time, files }))), { mediaType: 'application/json', label: 'history.commits' });
        ctx.store.meta('history:commits', JSON.stringify({ v: COMMITS_VERSION, ref: cref }));
        if (prev?.ref && prev.ref !== cref) casDrop(ctx, prev.ref, 'history.commits');
      }
      pushAll(global, h.facts);
      historyStats = h.stats;
    } catch (err) {
      failures.push({ path: '<history>', adapter: 'history', error: String(err?.message ?? err) });
    }
  } else if (history) historyStats = { commits: 0, co_change_pairs: null, ignored_large_commits: 0, unmeasured: 'there is no history: the directory is not a git repository' };

  lap('history_ms');
  notes.push(...scopes.notes);
  const ps = parseScope(givenScope);
  if (ps.namespaces.length || ps.seeds.length) notes.push(NS_SEED_NOTE);
  const coverage = languageCoverage(cen.files, perFile, moduleBy);
  const analysis = analysisCoverage(cen.files, perFile);
  const totalSource = cen.files.filter((f) => f.kind === 'source' && !f.context).length;
  coverage.forEach((c, i) => {
    if (c.qualities?.semantic && c.qualities.lexical) notes.push(`language coverage: ${c.language} ${c.qualities.semantic} of ${c.files} source files are resolved by the SCIP index (semantic), ${c.qualities.lexical} are read lexically`);
    if (c.quality !== 'lexical') return;
    const dominant = i === 0;
    const reason = `no dedicated adapter for ${c.language} (${c.files} of ${totalSource} source files): lexical extraction; imports and type references are matched by name, not resolved by a compiler, and most calls are not seen`;
    if (dominant) unavailable.push({ id: `language:${c.language}`, adapter: `language:${c.language}`, reason });
    else notes.push(`language coverage: ${c.language} (${c.files} source files) is read lexically, without a dedicated adapter`);
  });

  const all = [...fileFacts, ...global];
  lap('coverage_ms');
  // What was mapped, and whether it is behind what the team works on.
  const checkout = checkoutState(ctx.root);
  // What depends on the scopes asked for and kept is worked out again by a skipped map.
  const baseNotes = [...new Set(notes)].filter((n) => n !== NS_SEED_NOTE && !scopes.notes.includes(n));
  const stale = checkoutNotice(checkout, { expected: branchOk });
  if (stale) notes.push(stale);
  if (checkout) ctx.store.meta('mapped_checkout', JSON.stringify(checkout));
  const projection = project(ctx, all, { commit, observedAt, commitEvidence() { dependencies.commit(); tempo.commit(); } });
  lap('projection_ms');
  ctx.store.meta('mapped_scopes', JSON.stringify(scopes.record));
  // Decompose reads it: co-change that could not be measured is unmeasured, not zero (#78).
  ctx.store.meta('mapped_history', JSON.stringify(historyStats ?? { unmeasured: history ? 'the history could not be read (see the <history> failure of this map)' : 'history was not read (map --no-history)' }));
  ctx.store.meta('mapped_analysis_coverage', JSON.stringify(analysis));
  ctx.store.meta('constants', JSON.stringify(stats.constants ?? null));
  // Derived facts are a function of the graph: an unchanged graph keeps the stored ones, and a changed
  // one works out again only what the rows projection changed reach, when it can (#145).
  // A change to the configured layers recomputes them (#245).
  let derived = 'kept';
  const layers = configuredLayers(config);
  if (projection.changed || !derivedDone(ctx, projection.generation, layers)) {
    derived = projection.delta && projection.from !== null && updateDerived(ctx, projection.delta, projection.from, projection.generation, layers) ? 'updated' : 'recomputed';
    if (derived === 'recomputed') writeDerived(ctx, Graph.fromStore(ctx.store, { edgeTypes: DERIVED_EDGE_TYPES }), projection.generation, layers);
  }
  lap('derived_ms');
  const summary = {
    commit,
    generation: projection.generation,
    status: failures.length || unavailable.length || stats.dependencies?.length ? 'partial' : 'complete',
    scope: { whole: scopes.record.whole, covered: scopes.record.scopes, kept: scopes.kept, dropped: scopes.dropped, missing: scopes.missing },
    files: stats.files,
    by_kind: stats.by_kind,
    cache: { hits: stats.cached, extracted: stats.extracted, hit_rate: stats.cached + stats.extracted ? +(stats.cached / (stats.cached + stats.extracted)).toFixed(3) : null },
    // Files whose census entry was reused: neither stat'ed nor opened.
    census: { files: cen.files.length, cached: cen.cached },
    adapters: stats.adapters,
    unavailable,
    coverage,
    analysis,
    ...(checkout && { checkout }),
    ...(stats.dependencies && { dependencies: stats.dependencies }),
    ...(stats.scip && { scip: stats.scip }),
    ...(stats.build_graph && { build_graph: stats.build_graph }),
    // Linkers that re-linked incrementally: how much of their input they linked again (#88).
    ...(stats.link && { link: stats.link }),
    ...(stats.discover_files && { discover_files: stats.discover_files }),
    ...(notes.length && { notices: [...new Set(notes)] }),
    failures: failures.slice(0, 200),
    failure_count: failures.length,
    facts: all.length,
    // How many facts' keys were worked out again rather than kept from the last map, and whether the facts
    // were matched with the store from the runs a change reached (`runs`) or one by one (`store`) (#145).
    projection: { hashed: projection.hashed, matched: projection.matched },
    nodes: projection.nodes,
    edges: projection.edges,
    ...(stats.constants && { constants: stats.constants }),
    history: historyStats,
    derived,
    duration_ms: Date.now() - t0,
    phases,
    config_digest: configDigest,
  };
  if (fastKey && !degradedAny && !failures.length && !stats.scip_blocked) {
    ctx.store.meta('map:last', JSON.stringify({ key: fastKey, summary: { ...summary, generated_at: observedAt, checkout: undefined, notices: baseNotes.length ? baseNotes : undefined, phases: undefined, derived: undefined, duration_ms: undefined } }));
  } else ctx.store.meta('map:last', '');
  appendEvent(ctx, { type: 'map.generation', run_id: run?.id, actor: 'runtime:mapper', payload: { ...summary, failures: undefined } });
  // Fold the write-ahead log into the database, so the store on disk is its size and not its size plus a log.
  try { ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* another process reads the store: the log is folded in later */ }
  return summary;
}

/**
 * Source files per language with the adapter that handled them and how: `semantic` (resolved by
 * a compiler's index), `syntax_tree` (parsed), `degraded` (parsed with fallbacks) or `lexical`
 * (name matching only). Most files first. `qualities` (files per quality) is present when a language
 * is mixed or semantic.
 */
export function languageCoverage(files, perFile, moduleBy) {
  const by = new Map();
  const templates = templateLanguageIds();
  const isTemplate = (f) => f.kind === 'other' && templates.includes(f.language);
  for (const f of files) {
    if (f.context || (f.kind !== 'source' && !isTemplate(f))) continue;
    const mod = (perFile.get(f.path) ?? []).find((x) => x.kind === 'node' && x.type === 'module');
    const pq = mod?.attrs?.parse_quality;
    const quality = !mod ? 'not analysed' : pq === 'lexical' ? 'lexical' : pq === 'degraded' ? 'degraded' : pq === 'semantic' ? 'semantic' : 'syntax_tree';
    const g = by.get(f.language) ?? { language: f.language, template: isTemplate(f), files: 0, adapters: new Map(), quals: new Map() };
    g.files++;
    const a = moduleBy.get(f.path) ?? 'none';
    g.adapters.set(a, (g.adapters.get(a) ?? 0) + 1);
    g.quals.set(quality, (g.quals.get(quality) ?? 0) + 1);
    by.set(f.language, g);
  }
  const top = (m) => [...m].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0][0];
  // Files of an unknown extension are last, whatever their number, and are never read.
  const other = files.filter((f) => f.kind === 'other' && !f.language && !f.context).length;
  return [...by.values()].sort((a, b) => a.template - b.template || b.files - a.files || (a.language < b.language ? -1 : 1)).map((g) => ({ language: g.language, files: g.files, adapter: top(g.adapters), quality: top(g.quals), ...((g.quals.size > 1 || g.quals.has('semantic')) && { qualities: Object.fromEntries([...g.quals].sort(([x], [y]) => (x < y ? -1 : 1))) }) }))
    .concat(other ? [{ language: OTHER, files: other, adapter: 'none', quality: 'not analysed' }] : []);
}

/** The commits a shallow clone is cut at (its .git/shallow file), sorted. */
function shallowBoundary(root) {
  const file = git(root, ['rev-parse', '--git-path', 'shallow'], { check: false }).stdout.trim();
  try {
    return readFileSync(resolve(root, file), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).sort();
  } catch {
    return [];
  }
}

function historyFacts(root, config, sourcePaths, shallow = null, known = new Map()) {
  const d = config.decomposition;
  const maxBuffer = 512 * 1024 * 1024;
  const collectAuthors = contributorAnalysisEnabled(config);
  const logArgs = collectAuthors ? GIT_LOG_ARGS : [...GIT_LOG_ARGS, '--format=%x1e%H%x1f%ct'];
  let read = 0;
  // The same commits, in the same order, as `git log` with these arguments prints; only those not in `known` are read.
  const log = (args) => {
    const shas = git(root, [...GIT_LIST_ARGS, ...args], { check: false, maxBuffer }).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    const missing = shas.filter((s) => !known.has(s));
    if (missing.length) {
      for (const c of parseGitLog(git(root, [...logArgs, '--no-walk=unsorted', '--stdin'], { check: false, maxBuffer, input: `${missing.join('\n')}\n` }).stdout)) known.set(c.sha, c);
      read += missing.length;
    }
    return shas.map((s) => known.get(s)).filter(Boolean);
  };
  const recent = log([`--since=${d.history_days} days ago`]);
  let commits = recent;
  // A quiet repository has too few recent commits for co-change to say anything (an
  // unknown-repository test: 116 commits in a year, no pairs). Read the most recent
  // history_min_commits instead, and say so.
  const floor = d.history_min_commits ?? 0;
  let extended = false;
  if (floor > commits.length) {
    const more = log([`-n${floor}`]);
    if (more.length > commits.length) {
      commits = more;
      extended = true;
    }
  }
  const pv = prov({ source_type: 'vcs', source_ref: 'git log', extractor: 'history@0.2.0', confidence: 'high' });
  const facts = [];
  // A shallow clone cut inside the window, or a history too short for any pair, measures nothing: its pairs would read as no coupling (#78).
  // A boundary commit older than the window start (a fetch with --shallow-since before it) leaves the window whole.
  const start = Date.now() - d.history_days * 86_400_000;
  const boundary = new Set(shallow ?? []);
  const cut = commits.filter((c) => boundary.has(c.sha) && c.time * 1000 >= start);
  const cc = coChange(commits, { maxChangeset: d.max_changeset, minSharedCommits: d.min_shared_commits, pathFilter: (p) => sourcePaths.has(p) });
  const need = d.min_shared_commits ?? 0;
  const since = new Date(start - 30 * 86_400_000).toISOString().slice(0, 10);
  const unmeasured = cut.length ? `the history is shallow (${commits.length} commit(s) read, cut inside the ${d.history_days}-day window), so co-change is unmeasured; fetch it with \`git fetch --shallow-since=${since}\` or \`git fetch --unshallow\``
    : cc.consideredCommits < need ? `the history is too short: ${cc.consideredCommits} commits touch mapped source files, fewer than the ${need} two files must share to co-change (decomposition.min_shared_commits), so co-change is unmeasured` : null;
  for (const p of unmeasured ? [] : cc.pairs) {
    facts.push(edgeFact('CO_CHANGES', `module:${p.a}`, `module:${p.b}`, { shared: p.shared, degree: +p.degree.toFixed(3) }, pv));
  }
  // Keep the requested calendar window separate from the extended co-change window.
  const window = recent.filter((c) => !boundary.has(c.sha) && new Set(c.files.map((f) => f.path)).size <= d.max_changeset
    && c.files.some((f) => sourcePaths.has(f.path)));
  const windowGap = unmeasured ?? (window.length < need ? `only ${window.length} eligible commits in the ${d.history_days}-day window` : null);
  const activity = churn(windowGap ? [] : window);
  let contributors = new Map();
  let contributorGap = windowGap ?? (shallow ? 'shallow history omits earlier module contributors' : null);
  if (!contributorGap && collectAuthors) {
    const missing = window.filter((c) => !c.author);
    if (missing.length) {
      const authors = commitAuthors(git(root, ['log', '--no-walk=unsorted', '--format=%H%x1f%ae', '--stdin'],
        { maxBuffer, input: missing.map((c) => c.sha).join('\n') + '\n' }).stdout);
      for (const c of missing) c.author = authors.get(c.sha);
    }
    const quiet = new Set([...sourcePaths].filter((path) => !activity.has(path)));
    if (quiet.size) {
      try {
        const active = git(root, ['log', `--since-as-filter=${new Date(start).toISOString()}`, '--format=%ae'], { maxBuffer }).stdout;
        // Limit the diff to quiet paths. Git's --stdin path list is line-based, so fall back
        // to the unfiltered NUL-delimited log when a filename cannot be represented there.
        const names = [...quiet];
        const input = names.some((p) => /[\r\n]/.test(p) || p.startsWith('"')) ? undefined : ['--', ...names, ''].join('\n');
        const args = ['--literal-pathspecs', 'log', '--full-history', '--no-merges', '--no-renames', '--format=%x00author:%ae', '--name-only', '-z'];
        if (input) args.push('--stdin');
        const paths = git(root, args, { input, maxBuffer }).stdout;
        for (const [path, count] of inactiveContributorCounts(active, paths, quiet)) {
          facts.push(nodeFact('module', path, { path, attrs: { inactive_contributors: count, contributor_window_days: d.history_days } }, pv));
        }
      } catch {
        contributorGap = 'Git could not read complete contributor history';
      }
    }
    if (!contributorGap) contributors = contributorCounts(window);
  }
  // A boundary commit lists every file as added: it is no change.
  for (const [path, c] of churn(commits.filter((c) => !boundary.has(c.sha)))) {
    if (!sourcePaths.has(path)) continue;
    const w = activity.get(path);
    const attrs = {
      churn_commits: c.commits, churn_lines: c.added + c.deleted, last_change: new Date(c.last_time * 1000).toISOString(),
      ...(w && { window_commits: w.commits, window_last_change: new Date(w.last_time * 1000).toISOString() }),
      ...contributors.get(path),
    };
    facts.push(nodeFact('module', path, { path, attrs }, pv));
  }
  const oldest = commits.reduce((m, c) => Math.min(m, c.time ?? Infinity), Infinity);
  return { facts, commits, stats: { ...(collectAuthors && contributorGap && { contributor_gap: contributorGap }), window_days: d.history_days, window_measured: !windowGap, ...(windowGap && { window_gap: windowGap }), commits: commits.length, commits_read: read, ignored_large_commits: cc.ignoredCommits ?? 0, co_change_pairs: unmeasured ? null : cc.pairs.length, ...(unmeasured && { unmeasured }), window: extended ? `extended to the latest ${commits.length} commits (fewer than ${floor} in ${d.history_days} days)` : `${d.history_days} days`, ...(Number.isFinite(oldest) && { oldest_commit_at: new Date(oldest * 1000).toISOString() }) } };
}

const PLACEHOLDER_TYPE = (id) => {
  const t = id.slice(0, id.indexOf(':'));
  return t !== 'constant' && NODE_TYPES.has(t) ? t : null; // a constant exists only if its adapter kept it (the cap)
};

// Bump when how facts merge into nodes and edges changes: stored rows are only trusted while
// the fact signatures (which include this) match.
const PROJECTION_VERSION = 1;

const labelOf = (sources) => {
  if (sources.some((s) => s.contradicts?.length)) return 'contradicted';
  const kinds = new Set(sources.map((s) => s.source_type));
  if (kinds.size === 1 && kinds.has('inference')) return 'inferred';
  kinds.delete('inference');
  return kinds.size >= 2 ? 'corroborated' : 'observed';
};

/** What a fact row holds beyond what its id (key, source, extractor, attrs) already pins down. */
const sigOf = (f, p) => createHash('sha1').update(JSON.stringify([PROJECTION_VERSION, p.source_type, p.confidence, p.scope ?? [], p.contradicts ?? [], f.type, f.name ?? null, f.path ?? null])).digest('base64').slice(0, 16);
const ID_LEN = 26; // `f-` and 24 hex digits (facts.mjs factId)

// Kept fact keys (#145): file_index rows under this adapter, one per content of a run of facts, keyed by a
// hash of the run's JSON and holding 24 bytes per fact (the 12 bytes of its id, then the 12 of its
// signature), with the number of runs of that content in `blob`. Meta KEYS_STAMP names the generation whose
// facts table the rows describe exactly.
const KEYS_MEMO = 'projection:keys';
const KEYS_STAMP = 'projection:keys';
// The node and edge counts of a generation (#145): counting a large graph's rows took seconds on every map.
const COUNTS = 'projection:counts';
const RUN_CAP = 256;
const fnv = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); // mixed: FNV's low bits barely differ between similar paths
  return (h ^ (h >>> 13)) >>> 0;
};
const keyIn = (buf, o) => `f-${buf.toString('hex', o, o + 12)}${buf.toString('base64', o + 12, o + 24)}`;

/**
 * Fact keys (id and signature, as `project` stores them) by runs. Both are a function of a fact's content
 * alone, so the facts are cut into runs at content-defined points (where the subject changes to one whose
 * hash ends in four zero bits) and a run whose JSON hashes as one did in the last map takes the keys worked
 * out then (`hit`): only the runs a change reached are hashed fact by fact. `key(i)` is fact i's key; `copies`
 * and `before` count the runs of each content now and in the last map; `dropped` lists the last map's rows
 * no run matched; `rows()` writes what brings the kept rows to these runs.
 */
function factRuns(store, facts) {
  const version = String(PROJECTION_VERSION);
  const memo = new Map();
  const before = new Map(); // hash → runs of it in the last map
  for (const r of store.iterate('SELECT path, blob, facts FROM file_index WHERE adapter = ? AND config_digest = ?', KEYS_MEMO, version)) {
    if (!(r.facts instanceof Uint8Array)) continue;
    memo.set(r.path, Buffer.from(r.facts.buffer, r.facts.byteOffset, r.facts.length));
    before.set(r.path, Number(r.blob) || 1);
  }
  const runOf = new Int32Array(facts.length);
  const runs = []; // { start, end, h, buf, hit }
  const keys = new Array(facts.length);
  const copies = new Map(); // hash → runs of it now
  let hashed = 0;
  const close = (start, end) => {
    const h = createHash('sha256').update(JSON.stringify(facts.slice(start, end))).digest('base64');
    runOf.fill(runs.length, start, end);
    copies.set(h, (copies.get(h) ?? 0) + 1);
    const kept = before.has(h) ? memo.get(h) : null;
    if (kept?.length === (end - start) * 24) {
      runs.push({ start, end, h, buf: kept, hit: true });
      return;
    }
    const buf = Buffer.alloc((end - start) * 24);
    for (let i = start, o = 0; i < end; i++, o += 24) {
      const f = facts[i];
      const id = factId(f);
      const sig = sigOf(f, f.provenance);
      keys[i] = id + sig;
      buf.write(id.slice(2), o, 'hex');
      buf.write(sig, o + 12, 'base64');
    }
    hashed += end - start;
    runs.push({ start, end, h, buf, hit: false });
    memo.set(h, buf);
  };
  let start = 0;
  let prev = null;
  for (let i = 0; i < facts.length; i++) {
    const f = facts[i];
    const anchor = f.kind === 'node' ? f.id : f.from;
    if (i > start && (i - start >= RUN_CAP || (anchor !== prev && (fnv(anchor) & 15) === 0))) {
      close(start, i);
      start = i;
    }
    prev = anchor;
  }
  if (facts.length) close(start, facts.length);
  const key = (i) => keys[i] ?? (keys[i] = keyIn(runs[runOf[i]].buf, (i - runs[runOf[i]].start) * 24));
  const dropped = [...before].filter(([h]) => !copies.has(h)).map(([h, n]) => ({ buf: memo.get(h), n }));
  const put = store.db.prepare("INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, ?, '1', ?, ?, ?)");
  const drop = store.db.prepare('DELETE FROM file_index WHERE path = ? AND adapter = ?');
  const rows = () => {
    for (const [h, n] of copies) if (n !== before.get(h)) put.run(h, KEYS_MEMO, version, String(n), memo.get(h));
    for (const h of before.keys()) if (!copies.has(h)) drop.run(h, KEYS_MEMO);
    store.run('DELETE FROM file_index WHERE adapter = ? AND config_digest != ?', KEYS_MEMO, version);
  };
  return { key, runs, copies, before, dropped, hashed, rows };
}

/**
 * Which facts are new and which stored ids are stale, from the runs alone, when the kept rows describe the
 * facts table exactly (the stamp names its generation): every stored fact is in a row of the last map, so
 * only the ids of runs hashed now, of rows dropped and of contents held by another number of runs than before
 * are looked at, and the other runs are scanned only for those. A fact held as often as before with the same
 * signature is unchanged; one held more or fewer times is written again, so the node or edge that merges its
 * copies is too. Null when the rows cannot tell (no stamp, or one of those ids with two signatures): `project`
 * then matches every fact with the store.
 */
function runDelta(store, runs, generation0) {
  if (store.meta(KEYS_STAMP) !== `${PROJECTION_VERSION}:${generation0}`) return null;
  const ids = new Map(); // id → copies by signature now and before (outside the steady runs), in steady runs; indexes of its facts
  const entry = (id) => ids.get(id) ?? ids.set(id, { now: new Map(), was: new Map(), kept: new Map(), at: [] }).get(id);
  const bump = (m, sig, n = 1) => m.set(sig, (m.get(sig) ?? 0) + n);
  const steady = (r) => r.hit && runs.copies.get(r.h) === runs.before.get(r.h);
  const counted = new Set();
  for (const r of runs.runs) {
    if (steady(r)) continue;
    for (let i = r.start; i < r.end; i++) {
      const k = runs.key(i);
      const e = entry(k.slice(0, ID_LEN));
      bump(e.now, k.slice(ID_LEN));
      e.at.push(i);
    }
    // A content held before by another number of runs: its copies then count as before.
    if (r.hit && !counted.has(r.h)) {
      counted.add(r.h);
      for (let o = 0; o < r.buf.length; o += 24) {
        const k = keyIn(r.buf, o);
        bump(entry(k.slice(0, ID_LEN)).was, k.slice(ID_LEN), runs.before.get(r.h));
      }
    }
  }
  for (const { buf, n } of runs.dropped) {
    for (let o = 0; o + 24 <= buf.length; o += 24) {
      const k = keyIn(buf, o);
      bump(entry(k.slice(0, ID_LEN)).was, k.slice(ID_LEN), n);
    }
  }
  if (!ids.size) return { fresh: [], staleIds: [], recount: [] };
  // A steady run rarely holds one of these ids: compare the first four bytes, then the whole key.
  const prefixes = new Set([...ids.keys()].map((id) => parseInt(id.slice(2, 10), 16)));
  for (const r of runs.runs) {
    if (!steady(r)) continue;
    for (let o = 0; o < r.buf.length; o += 24) {
      if (!prefixes.has(r.buf.readUInt32BE(o))) continue;
      const k = keyIn(r.buf, o);
      const e = ids.get(k.slice(0, ID_LEN));
      if (e) bump(e.kept, k.slice(ID_LEN));
    }
  }
  const fresh = [];
  const staleIds = [];
  const recount = []; // stored ids whose number of copies changed only outside the runs looked at: their node or edge merges again
  const sigs = (...ms) => new Set(ms.flatMap((m) => [...m.keys()]));
  const total = (m) => [...m.values()].reduce((x, y) => x + y, 0);
  for (const [id, e] of ids) {
    const now = sigs(e.now, e.kept);
    const was = sigs(e.was, e.kept);
    if (now.size > 1 || was.size > 1) return null;
    const [sigNow] = now;
    const [sigWas] = was;
    if (sigNow === sigWas && total(e.now) === total(e.was)) continue;
    if (sigWas !== undefined && sigNow !== sigWas) staleIds.push(id);
    else if (!e.at.length) recount.push(id);
    for (const i of e.at) fresh.push(i);
  }
  return { fresh: fresh.sort((x, y) => x - y), staleIds, recount };
}

/**
 * Bring the facts, nodes and edges tables to this fact set, writing only what differs.
 * Facts are matched by id and a signature of their content; nodes and edges merge several
 * facts, so only those a changed (inserted, updated or deleted) fact touches are recomputed
 * and compared with their stored rows. With nothing changed the tables are not written and
 * the generation stays; otherwise it advances. The result is the one a full rewrite gives
 * (spec §10.3): corroborated when independent source types agree, inferred when every source
 * is inference, contradicted when any fact declares a contradiction.
 */
export function project(ctx, facts, { commit, observedAt, commitEvidence }) {
  const { store } = ctx;
  packInlineObservations(store);
  const gen0 = store.meta('generation');
  const generation0 = Number(gen0 ?? 0);
  const runs = factRuns(store, facts);
  const hashed = runs.hashed;
  // Pass 1: which facts are new or changed, and which stored ones are stale. From the runs when they
  // describe the facts table; otherwise by matching every fact's id and signature with the stored ones.
  let { fresh, staleIds, recount = [] } = (gen0 != null && runDelta(store, runs, generation0)) || {};
  const matched = fresh ? 'runs' : 'store';
  if (!fresh) {
    const stored = new Map(); // id + signature → whether this fact set holds it
    for (const r of store.iterate("SELECT id || COALESCE(digest, '') AS k FROM facts")) stored.set(r.k, 0);
    fresh = [];
    for (let i = 0; i < facts.length; i++) {
      const key = runs.key(i);
      if (stored.has(key)) {
        stored.set(key, 1);
        continue;
      }
      fresh.push(i);
    }
    staleIds = [];
    for (const [key, hit] of stored) if (!hit) staleIds.push(key.slice(0, ID_LEN));
  }
  const touchedNodes = new Set();
  const touchedEdges = new Map(); // edge id → [type, from, to]
  const ends = new Set(); // endpoints of touched edges: their placeholders may appear or go
  const touch = (kind, subject, predicate, object) => {
    if (kind === 'node') touchedNodes.add(subject);
    else {
      touchedEdges.set(edgeId(predicate, subject, object), [predicate, subject, object]);
      ends.add(subject).add(object);
    }
  };
  for (const i of fresh) {
    const f = facts[i];
    touch(f.kind, f.kind === 'node' ? f.id : f.from, f.type, f.to);
  }
  const getStale = store.db.prepare('SELECT kind, subject, predicate, object FROM facts WHERE id = ?');
  for (const id of [...staleIds, ...recount]) {
    const r = getStale.get(id);
    if (r) touch(r.kind, r.subject, r.predicate, r.object);
  }
  const changed = !!(fresh.length || staleIds.length || recount.length) || gen0 == null;
  // Counted again when the kept counts are not this generation's (another release wrote it).
  let counts = null;
  try { counts = JSON.parse(store.meta(COUNTS) ?? 'null'); } catch { /* counted below */ }
  if (counts?.generation !== generation0) counts = null;
  const count = (generation) => ({ generation, nodes: store.get('SELECT COUNT(*) AS n FROM nodes').n, edges: store.get('SELECT COUNT(*) AS n FROM edges').n });
  if (!changed) {
    store.tx(() => {
      commitEvidence?.();
      runs.rows();
      store.meta(KEYS_STAMP, `${PROJECTION_VERSION}:${generation0}`);
      if (!counts) store.meta(COUNTS, JSON.stringify((counts = count(generation0))));
      store.meta('mapped_commit', commit ?? '');
      store.meta('mapped_at', observedAt);
    });
    return { generation: generation0, changed: false, hashed, matched, nodes: counts.nodes, edges: counts.edges };
  }
  const generation = generation0 + 1;

  // Pass 2: merge the facts of every touched node and edge, in fact order (the merge depends on it).
  const invalidEnd = (id) => !PLACEHOLDER_TYPE(id); // an edge to one exists only while a real node does
  const nodes = new Map();
  const edges = new Map();
  const referenced = new Set(); // ids in `recheck` some edge fact (touched or not) still names
  const recheck = new Set([...touchedNodes, ...ends]); // nodes to rebuild and compare
  const touchedFrom = new Set([...touchedEdges.values()].map(([, from]) => from));
  const idAt = (i) => runs.key(i).slice(0, ID_LEN);
  for (let i = 0; i < facts.length; i++) {
    const f = facts[i];
    if (f.kind === 'node') {
      if (!recheck.has(f.id)) continue;
      let n = nodes.get(f.id);
      if (!n) nodes.set(f.id, (n = { id: f.id, type: f.type, name: f.name, path: f.path, attrs: {}, sources: [], fact_ids: [] }));
      Object.assign(n.attrs, f.attrs);
      if (!n.path && f.path) n.path = f.path;
      n.sources.push(f.provenance);
      n.fact_ids.push(idAt(i));
    } else {
      if (recheck.has(f.from)) referenced.add(f.from);
      if (recheck.has(f.to)) referenced.add(f.to);
      if (!touchedFrom.has(f.from) && !touchedNodes.has(f.from) && !touchedNodes.has(f.to)) continue; // the common case, without building an id
      const eid = edgeId(f.type, f.from, f.to);
      if (!touchedEdges.has(eid) && !(touchedNodes.has(f.from) && invalidEnd(f.from)) && !(touchedNodes.has(f.to) && invalidEnd(f.to))) continue;
      let e = edges.get(eid);
      if (!e) edges.set(eid, (e = { id: eid, type: f.type, from: f.from, to: f.to, attrs: {}, sources: [], fact_ids: [] }));
      const count = (e.attrs.count ?? 0) + (f.attrs?.count ?? 1);
      Object.assign(e.attrs, f.attrs, { count });
      e.sources.push(f.provenance);
      e.fact_ids.push(idAt(i));
    }
  }
  const db = store.db;
  const insertFact = db.prepare(
    "INSERT OR REPLACE INTO fact_rows(id, generation, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, observed_at, observation_id, confidence, scope, contradicts, path, expires_at, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)",
  );
  const getNode = db.prepare('SELECT * FROM nodes WHERE id = ?');
  const getEdge = db.prepare('SELECT * FROM edges WHERE src = ? AND type = ? AND dst = ?');
  const putNode = db.prepare('INSERT OR REPLACE INTO nodes(id, type, name, path, attrs, label, fact_ids) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const putEdge = db.prepare('INSERT OR REPLACE INTO edges(type, src, dst, attrs, label, fact_ids) VALUES (?, ?, ?, ?, ?, ?)');
  const delEdge = db.prepare('DELETE FROM edges WHERE src = ? AND type = ? AND dst = ?');
  const exists = db.prepare('SELECT 1 AS ok FROM nodes WHERE id = ?');
  let dn = 0; // nodes and edges added less those deleted
  let de = 0;
  const delta = { nodes: new Map(), edges: [] }; // rows written or deleted (node id → [before, after]), for derived facts
  store.tx(() => {
    commitEvidence?.();
    const observation = fresh.length ? observationId(db, observedAt, commit) : null;
    const delFact = db.prepare('DELETE FROM fact_rows WHERE id = ?');
    for (const id of staleIds) delFact.run(id);
    for (const i of fresh) {
      const f = facts[i];
      const key = runs.key(i);
      const id = key.slice(0, ID_LEN);
      const sig = key.slice(ID_LEN);
      const p = f.provenance;
      // `path` is left empty: no query reads it, and it repeats the head of `source_ref` (#145).
      insertFact.run(id, generation, f.kind, f.kind === 'node' ? f.id : f.from, f.kind === 'edge' ? f.type : null, f.kind === 'edge' ? f.to : null, canonicalJSON(f.attrs ?? {}), p.source_type, p.source_ref ?? null, p.extractor, observation, p.confidence, canonicalJSON(p.scope ?? []), canonicalJSON(p.contradicts ?? []), null, f.attrs?.expires_at ?? null, sig);
    }
    if (staleIds.length || fresh.length) db.exec('DELETE FROM fact_observations WHERE NOT EXISTS (SELECT 1 FROM fact_rows WHERE observation_id=fact_observations.id)');
    // Nodes: a touched id, or an endpoint of a touched edge, may now be real, a placeholder, or gone.
    const ofNode = (id) => {
      const n = nodes.get(id);
      if (n) return { type: n.type, name: n.name ?? null, path: n.path ?? null, attrs: canonicalJSON(n.attrs), label: labelOf(n.sources), fact_ids: JSON.stringify(n.fact_ids.slice(0, 50)) };
      const type = referenced.has(id) ? PLACEHOLDER_TYPE(id) : null;
      return type && { type, name: id.slice(type.length + 1), path: null, attrs: canonicalJSON({ placeholder: true }), label: 'inferred', fact_ids: '[]' };
    };
    for (const id of recheck) {
      const want = ofNode(id);
      const have = getNode.get(id);
      if (!want) {
        if (have) { store.run('DELETE FROM nodes WHERE id = ?', id); delta.nodes.set(id, [have, null]); dn--; }
      } else if (!have || have.type !== want.type || have.name !== want.name || have.path !== want.path || have.attrs !== want.attrs || have.label !== want.label || have.fact_ids !== want.fact_ids) {
        putNode.run(id, want.type, want.name, want.path, want.attrs, want.label, want.fact_ids);
        delta.nodes.set(id, [have ?? null, want]);
        if (!have) dn++;
      }
    }
    // Edges: those a changed fact touched, and those to a real node with an unprefixed id that came or went.
    for (const eid of new Set([...touchedEdges.keys(), ...edges.keys()])) {
      const e = edges.get(eid);
      const [type, from, to] = e ? [e.type, e.from, e.to] : touchedEdges.get(eid);
      const have = getEdge.get(from, type, to);
      if (!e || !exists.get(e.from) || !exists.get(e.to)) {
        if (have) { delEdge.run(from, type, to); delta.edges.push([type, from, to]); de--; }
        continue;
      }
      const want = { type: e.type, src: e.from, dst: e.to, attrs: canonicalJSON(e.attrs), label: labelOf(e.sources), fact_ids: JSON.stringify(e.fact_ids.slice(0, 50)) };
      if (!have || have.type !== want.type || have.src !== want.src || have.dst !== want.dst || have.attrs !== want.attrs || have.label !== want.label || have.fact_ids !== want.fact_ids) {
        putEdge.run(want.type, want.src, want.dst, want.attrs, want.label, want.fact_ids);
        delta.edges.push([type, from, to]);
        if (!have) de++;
      }
    }
    store.meta('generation', generation);
    runs.rows();
    store.meta(KEYS_STAMP, `${PROJECTION_VERSION}:${generation}`);
    counts = counts ? { generation, nodes: counts.nodes + dn, edges: counts.edges + de } : count(generation);
    store.meta(COUNTS, JSON.stringify(counts));
    store.meta('mapped_commit', commit ?? '');
    store.meta('mapped_at', observedAt);
  });
  return { generation, from: gen0 == null ? null : generation0, delta, changed: true, hashed, matched, nodes: counts.nodes, edges: counts.edges };
}

/** Instrumented entry point (spec §27); a no-op span when telemetry is disabled. */
export async function mapRepository(ctx, opts) {
  const { withSpan } = await import('../telemetry/otel.mjs');
  return withSpan('map', {}, () => mapRepositoryInner(ctx, opts));
}
