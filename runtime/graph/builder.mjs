// The map pipeline (spec §9.4, §9.5): census → per-file extraction (cached by path, blob,
// adapter version and options digest; parallel in workers) → cross-file linking →
// whole-repository discovery (evidence imports) → git history → projection.
//
// Failure is explicit (spec §22.2): a file an adapter could not process is listed, and the
// map reports `partial` rather than pretending to be complete.

import { edgeNameId, storePathId, textBind } from '../state/dictionary-keys.mjs';
import { dropHistoryCache, historyPages, historyProvenance, packChurn, packTouches, publishHistoryChanges, readHistoryChangesCache, readHistoryCommits, readHistorySnapshot, saveHistoryCache, unpackChurn, unpackTouches } from './history-cache.mjs';
import { projectCold } from './cold-projection.mjs';
import { checkoutNotice, checkoutState, uncommittedPaths } from './checkout.mjs';
import { compactPriorRuns, KEYS_STAMP, projectionChanges } from './projection-runs.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalJSON, digest } from '../core/canonical.mjs';
import { now, nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { tempoSnapshot } from './tempo-import.mjs';
import { matcher } from '../core/glob.mjs';
import { parseScope } from '../core/scope.mjs';
import { resolveScopes } from './mapped-scopes.mjs';
import { isSecretPath, resolveInside } from '../core/paths.mjs';
import { redactDeep } from '../core/redact.mjs';
import { loadAdapters } from '../../adapters/registry.mjs';
import { importFacts, tableUsageFacts } from '../../adapters/runtime/imports.mjs';
import { statsImportFacts } from '../../adapters/database/stats/imports.mjs';
import { deliveryImportFacts } from '../../adapters/delivery/history/imports.mjs';
import { dependencySnapshot, eligibleDependencyFile, projectDependencies } from './dependency-imports.mjs';
import { loadDeliveryImports, loadStatsImports, runtimeImportSnapshot } from './runtime-imports.mjs';
import { git } from '../apply/git.mjs';
import { adapterExec } from '../broker/broker.mjs';
import { charge, evidenceByteLimit } from '../policy/budget.mjs';
import { graphAttributeKeys } from '../state/graph-attributes.mjs';
import { factIdKey } from '../state/compact-graph.mjs';
import { edgeWriter } from '../state/edge-endpoints.mjs';
import { FACT_REBIND, factPageWriter, pagedGraphName, saveExtractorVersions } from '../state/fact-pages.mjs';
import { extractionBatch, extractionJSON, extractionRows, lazyExtractions } from '../state/extraction-cache.mjs';
import { pageReader } from '../state/extraction-pages.mjs';
import { mapStaging, usesMapStaging } from '../state/map-staging.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { analysisCoverage, coveredSource, fileAnalysis } from '../diagnose/analysis-coverage.mjs';
import { analysable, census, readEntry } from './census.mjs';
import { language, templateLanguageIds } from './languages.mjs';
import { assertFact, bareFact, edgeFact, edgeId, ID_LEN, NODE_TYPES, nodeFact, prov } from './facts.mjs';
import { configuredLayers, DERIVED_EDGE_TYPES, derivedDone, updateDerived, writeDerived, writeStagedDerived } from './derived.mjs';
import { emptyExtractions } from './empty-extractions.mjs';
import { linkInputs, linkStates } from './link-state.mjs';
import { Graph } from './graph.mjs';
import { churn, coChange, commitAuthors, contributorAnalysisEnabled, contributorCounts, inactiveContributorCounts, GIT_LIST_ARGS, GIT_LOG_ARGS, GIT_PATCH_ARGS, largeChangeset, lineTouches, parseGitLog, parsePatches } from './history.mjs';
import { defaultWorkers, extractParallel, unparsable } from './pool.mjs';
import { pushAll } from '../core/arrays.mjs';

const OTHER = 'other';
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const PARALLEL_THRESHOLD = 400;
const MAX_FACTS_PER_FILE = 5000;
const COMMIT_CHUNK = 5000;
const EXTRACTION_BATCH = 64;
const STAGED_BATCH_BYTES = 8 * 1024 * 1024;
// Bump when what a map result depends on changes in a way its fast-path key does not see.
const FAST_VERSION = 7; // 6: history snapshots carry each file's changed line ranges (#527); 7: or say they are unmeasured.
// Bump when parseGitLog's output changes shape: the per-commit history cache is read again.
// 2: a shallow boundary commit (every file added) is never kept: deepening gives it a parent and a different diff.
// 3: each commit keeps its source hunks (`patch`, #527). 4: a renamed file keeps its old path (`from`).
const COMMITS_VERSION = 4;
// Bump when what a linker's saved state means changes: every linker re-links in full once.
const LINK_STATE_VERSION = 6; // Stores linked before #441 can hold stale reverse references.
const NS_SEED_NOTE = 'scope entries ns: and seed: apply to graph commands (diagnose, decompose, graph); map narrows only by path entries';

function extractionOptions(adapter, config) {
  const options = config.adapters?.[adapter.id] ?? {};
  if (adapter.id !== 'generic' || (!config.events && !Object.hasOwn(options, 'events'))) return options;
  return { ...options, events: config.events ?? null };
}

const evidenceStampOf = (ctx, config) => Object.values(config.evidence ?? {}).flat().map((p) => {
  try {
    const st = statSync(resolveInside(ctx.root, p).abs);
    return `${p}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${p}:missing`;
  }
});

const EMPTY_DISCOVERY = Object.freeze([]);

/**
 * Per-file results of a whole-repository `discover`, kept in file_index (replaced in place) under
 * `adapter` and valid for one blob and one `key` (what else the result depends on). Reads count as
 * cached, writes as scanned. Large incremental maps look up rows by path and flush writes
 * in batches. Other maps fetch the rows for one key together and decode hits as needed.
 */
function fileCache(ctx, adapter, version, bounded) {
  const read = ctx.store.db.prepare('SELECT path, blob, facts FROM file_index WHERE adapter = ? AND config_digest = ? AND adapter_version = ?');
  const readOne = bounded && ctx.store.db.prepare(`SELECT blob, facts FROM file_index_by_path WHERE path_id=${storePathId} AND adapter = ? AND config_digest = ? AND adapter_version = ?`);
  const put = ctx.store.db.prepare('INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, ?, ?, ?, ?, ?)');
  let loadedKey, rows;
  const pending = [];
  const c = {
    scanned: 0,
    cached: 0,
    get(path, blob, key) {
      if (!blob) return undefined;
      if (!bounded && (!rows || loadedKey !== key)) {
        rows = new Map(read.all(adapter, key, version).map((row) => [row.path, row]));
        loadedKey = key;
      }
      const hit = bounded ? readOne.get(path, adapter, key, version) : rows.get(path);
      if (hit?.blob !== blob) return undefined;
      c.cached++;
      return hit.facts === '[]' ? EMPTY_DISCOVERY : JSON.parse(hit.facts);
    },
    put(path, blob, key, value) {
      c.scanned++;
      if (blob) pending.push([path, adapter, version, key, blob, JSON.stringify(value)]);
      if (bounded && pending.length >= EXTRACTION_BATCH) c.flush();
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
  let rule;
  return {
    load(rulesKey) {
      rule = rulesKey;
      const known = new Map();
      for (const r of ctx.store.iterate("SELECT path, blob, facts, adapter_version FROM file_index WHERE adapter = 'census:entry' AND config_digest = ?", rulesKey)) {
        const entry = JSON.parse(r.facts);
        entry.path = r.path;
        entry.blob = r.blob;
        entry.extractionProfile = r.adapter_version;
        known.set(r.path, entry);
      }
      return known;
    },
    save(rulesKey, entries) {
      const put = db.prepare("INSERT OR REPLACE INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES (?, 'census:entry', '1', ?, ?, ?)");
      ctx.store.tx(() => {
        for (const { path, blob, context: _, ...rest } of entries) put.run(path, rulesKey, blob, JSON.stringify(rest));
      });
    },
    saveExtractionProfiles(entries) {
      const put = db.prepare(`UPDATE file_index_by_path SET adapter_version=?
        WHERE path_id=${storePathId} AND adapter='census:entry' AND config_digest=? AND (blob=? OR ?='1')`);
      for (const [file, profile] of entries) put.run(profile, file.path, rule, file.blob, profile);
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

function* checkedLinkFacts(facts, skip) {
  for (const f of facts ?? []) {
    const fact = assertFact(f);
    if (!skip?.has(fact)) yield fact;
  }
}

/**
 * @param {object} ctx project context
 * @param {{config: object, configDigest: string, run?: object, scope?: string[], only?: string[], history?: boolean}} opts
 */
async function mapRepositoryInner(ctx, { config, configDigest, run = null, scope: givenScope = [], replace = false, only = null, history = true, full = false, adapters = null, branchOk = null, onProgress = null, onPhase = null, beforePublish = null, beforeExec = null, dependencyImport = null, tempoImport = null, runtimeImport = null }, stage) {
  const t0 = Date.now();
  onPhase?.('census');
  const scopes = resolveScopes(ctx, { scope: givenScope, replace });
  const scope = scopes.effective;
  const execute = adapterExec(ctx, { run, config });
  const exec = beforeExec ? async (...args) => {
    await beforeExec();
    return execute(...args);
  } : execute;
  // Wall time per phase, so a slow map says where the time went (docs/benchmarks.md).
  const phases = {};
  let mark = t0;
  const lap = (name, next) => {
    const now = Date.now();
    phases[name] = now - mark;
    mark = now;
    onPhase?.(next);
  };
  const observedAt = nowISO();
  const censusEntries = censusCache(ctx);
  const cen = census(ctx.root, { config, scope, cache: censusEntries });
  let staged;
  const publish = (fn) => beforePublish ? ctx.store.checkedPublication(fn, beforePublish) : staged ? ctx.store.tx(fn) : fn();
  lap('census_ms', 'extraction');
  const commit = cen.commit;
  // `adapters` replaces the registry; tests use it to stand in a failing extractor.
  const { loaded, unavailable } = adapters ? { loaded: adapters, unavailable: [] } : await loadAdapters(config, only);
  const notes = []; // degraded-but-working conditions the person should know about
  const workers = defaultWorkers(config.limits.workers);
  const failures = [];
  const unparsed = new Map(); // path -> {path, adapter, reason}: content that does not parse, not a failure (#589)
  let degradedAny = false; // a degraded batch is retried by the next map, so that map is not skipped
  const stats = { files: cen.files.filter((f) => !f.context).length, by_kind: cen.byKind, cached: 0, extracted: 0, looked_up: 0, adapters: {} };
  const filesByPath = new Map(cen.files.map((f) => [f.path, f]));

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
  const runtime = runtimeImportSnapshot(ctx.store, runtimeImport);
  const imports = runtime.entries;
  const commitEvidence = () => {
    dependencies.commit();
    tempo.commit();
    runtime.commit();
  };
  const statsImports = loadStatsImports(ctx.store);
  const deliveryImports = loadDeliveryImports(ctx.store);
  const importsReadGraph = imports.length || statsImports.length || deliveryImports.length;
  if (dependencyImport) {
    for (const path of dependencyImport.modules) {
      if (!eligibleDependencyFile(filesByPath.get(path)) || resolveInside(ctx.root, path).rel !== path) throw new UnknotError('UK_SCHEMA_INVALID', 'dependency module is absent or excluded by the file census: ' + path);
    }
  }
  const dirtyDependencies = new Set(dependencies.entries.length && commit
    ? git(ctx.root, ['diff', '--relative', '--name-only', '-z', 'HEAD', '--', '.']).stdout.split('\0').filter(Boolean) : []);
  const evidenceStamp = evidenceStampOf(ctx, config);
  const shallow = cen.repo && git(ctx.root, ['rev-parse', '--is-shallow-repository'], { check: false }).stdout.trim() === 'true' ? shallowBoundary(ctx.root) : null;
  const fastKey = cen.files.every((f) => f.blob || (!analysable(f) && !generatedInputs.has(f.path))) ? digest({
    v: FAST_VERSION, analysisCoverage: 2, linkVersion: LINK_STATE_VERSION, historyDay: history && nowISO().slice(0, 10), commit, history, scope: scopes.record, given: givenScope, configDigest,
    files: cen.files.map((f) => [f.path, f.blob, f.size, f.kind, f.is_test, f.context, f.too_large, f.language]),
    adapters: loaded.map((a) => [a.id, a.version, config.adapters?.[a.id] ?? {}, a.inputs?.(ctx, config.adapters?.[a.id] ?? {}) ?? null]), unavailable, evidenceStamp,
    ...(dependencies.entries.length && { dependencies: dependencies.entries.map(({ file, digest, modules }) => [file, digest, modules.filter((p) => dirtyDependencies.has(p))]) }),
    ...(tempo.entry && { tempo: tempo.entry.digest }),
    imports: [imports, statsImports, deliveryImports],
    shallow,
  }) : null;
  const last = fastKey && ctx.store.meta('map:last');
  if (last && !full && !dependencyImport && !tempoImport && !runtimeImport) {
    const { key, summary: saved } = JSON.parse(last);
    if (key === fastKey && saved.generation === Number(ctx.store.meta('generation')) && derivedDone(ctx, saved.generation, configuredLayers(config))) {
      return publish(() => {
        const checkout = checkoutState(ctx.root);
        const stale = checkoutNotice(checkout, { expected: branchOk });
        if (checkout) ctx.store.meta('mapped_checkout', JSON.stringify(checkout));
        ctx.store.meta('mapped_uncommitted', JSON.stringify(checkout ? uncommittedPaths(ctx.root) : []));
        ctx.store.tx(() => {
          commitEvidence();
          ctx.store.meta('mapped_commit', commit ?? '');
          ctx.store.meta('mapped_at', observedAt);
        });
        const ps = parseScope(givenScope);
        const notices = [...new Set([...scopes.notes, ...(ps.namespaces.length || ps.seeds.length ? [NS_SEED_NOTE] : []), ...(saved.notices ?? []), ...(stale ? [stale] : [])])];
        const summary = {
          ...saved,
          mode: 'reused',
          staged: false,
          full: undefined,
          ...(checkout && { checkout }),
          notices: notices.length ? notices : undefined,
          cache: { hits: saved.cache.hits + saved.cache.extracted, extracted: 0, hit_rate: 1, looked_up: 0 },
          ...(saved.history && { history: { ...saved.history, commits_read: 0, commits_walked: 0 } }),
          census: { files: cen.files.length, cached: cen.cached },
          // Counts of this run: nothing was extracted, linked or scanned (#182).
          adapters: Object.fromEntries(Object.entries(saved.adapters ?? {}).map(([id, a]) => [id, { ...a, extracted: 0, cached: a.files }])),
          link: saved.link && Object.fromEntries(Object.entries(saved.link).map(([id, l]) => [id, { ...l, relinked: 0 }])),
          facts_read: { files: 0, facts: 0, pages: 0, all: { files: 0, facts: 0, pages: 0 } },
          link_inputs: { checked: 0, loaded: 0 },
          projection: saved.projection && { ...saved.projection, hashed: 0, metadata_chunks: 0, pages: { dirty: 0, read: 0 } },
          discover_files: undefined,
          staging_bytes: undefined,
          unchanged: true,
          duration_ms: Date.now() - t0,
          phases,
        };
        appendEvent(ctx, { type: 'map.generation', run_id: run?.id, actor: 'runtime:mapper', payload: { ...summary, failures: undefined } });
        return summary;
      });
    }
  }
  const mode = full || !ctx.store.meta('generation') ? 'full' : 'incremental';
  staged = stage(cen.files.length);
  const cachedRows = extractionRows(ctx.store.db);
  const cachedPart = ctx.store.db.prepare(`SELECT blob, adapter_version, config_digest, extraction_page, facts
    FROM file_index_by_path WHERE adapter=? AND path_id=${storePathId}`);
  const cacheKeys = new Map();
  // Each file's facts (all adapters), decoded when asked for (#145). The census decides what is test
  // code (test projects included); an adapter's own path rule only adds to it, so every command sees one classification.
  const byFile = lazyExtractions(ctx.store.db, {
    staged,
    restore(file, adapter) {
      const { version, keyOf } = cacheKeys.get(adapter);
      const row = cachedPart.get(adapter, file.path);
      if (row?.blob === file.blob && row.adapter_version === version && row.config_digest === keyOf(file)) return row;
    },
    prepare(path, facts) {
      if (filesByPath.get(path)?.kind === 'test') for (const f of facts) if (f.kind === 'node' && f.type === 'module' && f.attrs) f.attrs.is_test = true;
    },
    lost: (path, adapter) => failures.push({ path, adapter, error: 'its cache entry changed during the map: map again' }),
  });
  // Keep old linker inputs on disk during a rebind, when an adapter upgrade
  // may re-extract many files at once.
  const priorExtractions = staged && ctx.store.meta(FACT_REBIND) && staged.records('previous-extractions');
  const staleRows = priorExtractions || new Map();
  const stalePage = pageReader(ctx.store.db, undefined, { sparse: false });
  const extractedPaths = new Set(); // paths extracted (not read from the cache) by this map
  // `full`: a key no earlier map used, so no cached reference or link state matches.
  // Options an adapter reads from the repository itself (`repositoryOptions`): a change extracts its files again.
  // Read through a copy: readEntry records a dirty file's blob, which the steps below still look for.
  const readNow = (f) => { try { return readEntry(ctx.root, { ...f }); } catch { return null; } };
  const fromRepository = new Map(loaded.map((a) => [a.id, a.repositoryOptions?.(cen.files, readNow)]));
  const linkKey = digest({ v: LINK_STATE_VERSION, ...(full && { full: randomUUID() }), configDigest, adapters: loaded.map((a) => [a.id, a.version, config.adapters?.[a.id] ?? {}, ...(fromRepository.get(a.id) ? [fromRepository.get(a.id)] : [])]), unavailable });
  // The published census profile says which adapters read a file and which have facts.
  // An unchanged profile needs no extraction cache lookup until someone asks for facts.
  const refs = cacheRefs(ctx.store, linkKey, loaded.map((a) => a.id), filesByPath, censusEntries);
  const fileSig = (f) => f?.blob && `${f.blob}:${f.kind}:${f.is_test ? 1 : 0}${f.context ? 1 : 0}`;
  const unchecked = [];
  const covered = new Map();
  const missingCoverage = [];
  for (const file of cen.files) {
    const kept = refs.reuse(file);
    if (kept) {
      if (kept.readers.length) byFile.reuse(file, kept.positive);
      if (kept.coverage) covered.set(file.path, kept.coverage);
      else if (coveredSource(file)) missingCoverage.push(file);
    } else {
      unchecked.push(file);
      if (coveredSource(file)) missingCoverage.push(file);
    }
  }
  // A dirty or untracked file can replace the result for an old Git blob before
  // projection publishes. Invalidate its clean profile before extraction starts.
  const dirty = cen.repo ? unchecked.filter((file) => !file.blob) : [];
  if (dirty.length) ctx.store.tx(() => censusEntries.saveExtractionProfiles(dirty.map((file) => [file, '1'])));
  const reused = refs.counts();
  const empty = emptyExtractions(ctx.store, scope.length > 0 || refs.published);
  for (const adapter of loaded) {
    if (!adapter.extract && !adapter.extractBatch) continue;
    const options = { ...extractionOptions(adapter, config), ...fromRepository.get(adapter.id) };
    const od = digest({ v: adapter.version, options });
    // Facts depend on how the census classified the file (a test, a context file), not only on
    // its bytes: a file that becomes test code under a newer rule must be extracted again.
    const kindOf = (f) => `${f?.kind ?? ''}${f?.is_test ? '|test' : ''}${f?.context ? '|context' : ''}`;
    const keyOf = (f) => od + '|' + kindOf(f);
    cacheKeys.set(adapter.id, { version: adapter.version, keyOf });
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
    // A file whose census entry is unchanged is read by the adapters that read it at the last map.
    const files = unchecked.filter((f) => {
      const read = (analysable(f) && ((f.context ? readsContext : reads)(f.path) || sniffed(f))) || generatedInputs.get(f.path)?.includes(adapter.id);
      if (read) refs.reader(f.path);
      return read;
    });
    const reusedCount = reused.get(adapter.id) ?? 0;
    const fileCount = reusedCount + files.length;
    stats.cached += reusedCount;
    if (reusedCount) onProgress?.(reusedCount, fileCount, `map ${adapter.id} files`);
    if (!files.length) {
      stats.adapters[adapter.id] = { files: fileCount, extracted: 0, cached: reusedCount };
      continue;
    }
    const emptyCache = empty.forAdapter(adapter.id, od);
    const positives = extractionBatch(ctx.store, adapter.id, (path, page, slot, row) => {
      refs.keep(path, adapter.id, true, page !== null);
      if (!staged || row.original !== undefined) return;
      byFile.add(path, adapter.id, page === null ? { json: row.json } : { row: {
        blob: row.blob, adapter_version: row.version, config_digest: row.config, extraction_page: page, facts: String(slot),
      } });
    }, { paged: Boolean(staged), pageNew: mode === 'incremental' });
    const emptyHits = [];
    const migrateEmpty = () => {
      if (emptyHits.length) ctx.store.tx(() => {
        for (const f of emptyHits) {
          emptyCache.promote(f.path, f.blob, kindOf(f), keyOf(f));
          refs.keep(f.path, adapter.id, false);
        }
      });
      emptyHits.length = 0;
    };
    const misses = [];
    function* filesToLookUp() {
      let scanned = reusedCount;
      for (const f of files) {
        onProgress?.(scanned++, fileCount, `map ${adapter.id} files`);
        if (!f.blob) {
          try {
            readEntry(ctx.root, f);
          } catch (err) {
            failures.push({ path: f.path, adapter: adapter.id, error: err.message });
            continue;
          }
        }
        if (!full && emptyCache.has(f.path, f.blob, kindOf(f))) {
          byFile.add(f.path, adapter.id);
          refs.keep(f.path, adapter.id, false);
          stats.cached++;
          continue;
        }
        yield f;
      }
    }
    for (const [f, hit] of cachedRows(adapter.id, filesToLookUp())) {
      stats.looked_up++;
      if (!full && hit && hit.blob === f.blob && hit.adapter_version === adapter.version && hit.config_digest === keyOf(f)) {
        if (hit.extraction_page != null) {
          byFile.add(f.path, adapter.id, { row: hit });
          refs.keep(f.path, adapter.id, true);
        }
        else {
          const json = extractionJSON(hit.facts);
          if (json === '[]') {
            emptyHits.push(f);
            if (emptyHits.length === COMMIT_CHUNK) migrateEmpty();
          } else {
            refs.keep(f.path, adapter.id, true, false);
            positives.add({ path: f.path, version: adapter.version, config: keyOf(f), blob: f.blob, json, original: hit.facts, page: null });
          }
          byFile.add(f.path, adapter.id, { json });
        }
        stats.cached++;
      } else {
        misses.push(f);
        // What the file held before this change, for a linker that re-links incrementally (#88): read
        // now, as writing the new result can release a paged row's page.
        if (hit && (!staged || staged.incremental)) {
          const value = hit.extraction_page == null
            ? (priorExtractions ? extractionJSON(hit.facts) : hit.facts)
            : stalePage(hit.extraction_page, hit.facts)?.json ?? '[]';
          staleRows.set(f.path, [...(staleRows.get(f.path) ?? []), value]);
        }
      }
    }
    migrateEmpty();
    positives.flush();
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
    const writeResults = (results, degraded = false) => {
      ctx.store.tx(() => {
        refs.outdate();
        for (const r of results) {
          if (r.error && !r.unparsed) {
            failures.push({ path: r.path, adapter: adapter.id, error: r.error });
            continue;
          }
          // Unparsed input gives no facts and is not cached, so every map that extracts it reports it again.
          if (r.unparsed && !unparsed.has(r.path)) unparsed.set(r.path, { path: r.path, adapter: adapter.id, reason: r.error });
          const uncached = degraded || r.unparsed;
          let facts = r.facts ?? [];
          if (facts.length > MAX_FACTS_PER_FILE) facts = facts.slice(0, MAX_FACTS_PER_FILE);
          facts = facts.map((f) => redactDeep(assertFact(f)));
          const entry = filesByPath.get(r.path);
          if (entry && !entry.blob) entry.blob = r.blob;
          const text = canonicalJSON(facts);
          if (!uncached) {
            const blob = r.blob ?? entry?.blob ?? 'unknown';
            if (facts.length) {
              emptyCache.clear(r.path);
              positives.add({ path: r.path, version: adapter.version, config: keyOf(entry), blob, json: text });
            } else {
              emptyCache.put(r.path, blob, kindOf(entry));
              refs.keep(r.path, adapter.id, false);
            }
          }
          // As the next map reads them from the cache, so the runs `project` keeps keys for match then (#145).
          if (!staged) byFile.add(r.path, adapter.id, { facts: JSON.parse(text) });
          else if (uncached) byFile.add(r.path, adapter.id, { json: text });
          else if (!facts.length) byFile.add(r.path, adapter.id);
          extractedPaths.add(r.path);
          stats.extracted++;
          extracted++;
        }
        positives.flush();
      });
      onProgress?.(fileCount - misses.length + extracted, fileCount, `map ${adapter.id} files`);
    };
    if (staged && !adapter.extractBatch && misses.length >= PARALLEL_THRESHOLD && workers > 1 && adapter.moduleURL) {
      await extractParallel({
        moduleURL: adapter.moduleURL, adapter: adapter.id, root: ctx.root, files: misses, commit, options,
        workers: Math.min(workers, Math.ceil(COMMIT_CHUNK / EXTRACTION_BATCH)),
        batch: EXTRACTION_BATCH, consume: writeResults,
      });
    } else {
      const chunkSize = staged && !adapter.extractBatch ? EXTRACTION_BATCH : COMMIT_CHUNK;
      for (let at = 0; at < misses.length;) {
        let end = Math.min(misses.length, at + chunkSize);
        if (staged && adapter.extractBatch) {
          let bytes = 0;
          let next = at;
          while (next < end) {
            bytes += misses[next].size;
            if (next > at && bytes > STAGED_BATCH_BYTES) break;
            next++;
          }
          end = next;
        }
        const chunk = misses.slice(at, end);
        at = end;
        let results = [];
        // A batch that raised a notice ran degraded (e.g. a lexical fallback): its facts serve
        // this map but are not cached, so the next map retries and recovers or says so again.
        // Cached degraded facts hid the problem from every later map.
        let degraded = false;
        if (adapter.extractBatch) {
          const items = chunk.map((file) => ({ file, text: readEntry(ctx.root, file) }));
          const before = notes.length;
          const out = await adapter.extractBatch(items, { commit, options, exec, notes });
          degraded = notes.length > before;
          degradedAny ||= degraded;
          results = chunk.map((f) => (out.has(f.path) ? { path: f.path, blob: f.blob, facts: out.get(f.path) } : { path: f.path, error: 'no output from batch extractor' }));
        } else if (chunk.length >= PARALLEL_THRESHOLD && workers > 1 && adapter.moduleURL) {
          results = await extractParallel({ moduleURL: adapter.moduleURL, adapter: adapter.id, root: ctx.root, files: chunk, commit, options, workers });
        } else {
          for (const f of chunk) {
            try {
              const text = readEntry(ctx.root, f);
              results.push({ path: f.path, blob: f.blob, facts: adapter.extract(f, text, { commit, options }) });
            } catch (err) {
              results.push({ path: f.path, error: String(err?.message ?? err), ...(unparsable(err) && { unparsed: true }) });
            }
          }
        }
        writeResults(results, degraded);
      }
    }
    stats.adapters[adapter.id] = { files: fileCount, extracted, cached: fileCount - misses.length };
  }

  globalThis.gc?.();
  lap('extraction_ms', 'all_facts');
  // Before linking, which may change facts: coverage counts them as extracted.
  const failedExtractions = new Set(failures.map((f) => f.path));
  for (const f of missingCoverage) {
    const cached = !extractedPaths.has(f.path) && !failedExtractions.has(f.path) && refs.cachedCoverage(f);
    const entry = cached || coverageOf(f, byFile);
    covered.set(f.path, entry);
    refs.cover(f.path, entry, Boolean(cached));
  }
  // Every file's facts in path order, whatever order cache hits and extractions arrived in, so a
  // re-map links, dedupes and merges exactly as a cold map of the same tree does; each decoded when read (#145 M4).
  const perFile = byFile.facts();
  lap('all_facts_ms', 'link');
  const global = [];
  // Cold projection consumes repository-wide observations in the order each
  // adapter emitted them. A full reconciliation can still use the same stream.
  const output = importsReadGraph ? null : staged?.output();
  const append = (facts) => output ? output.append(facts) : pushAll(global, facts);
  const outputSize = () => output?.length ?? global.length;
  // Files a semantic adapter (a SCIP index) covers, with what it decided about them; read by the language adapters' link.
  const semantic = new Map();
  const linkStart = performance.now();
  let forAdapter = linkStates(ctx, linkKey, { perFile, filesByPath, extractedPaths, staleRows, staged });
  // What each linker reads of each file, kept between maps (#145 M4).
  let inputState = forAdapter('inputs');
  const linkInputCounts = { checked: 0, loaded: 0 };
  let factsFor = linkInputs(inputState, perFile, loaded, staged, linkInputCounts);
  const linkTimes = { inputs: performance.now() - linkStart };
  // How many files' facts each linker read (#569).
  const linkReads = {};
  // Each linker's share of `global`, and what it attributes to the file whose link produced it (`pages`).
  const segments = [];
  const inPage = new Set();
  for (const adapter of loaded) {
    if (!adapter.link) continue;
    const started = performance.now();
    const quality = adapter.id === 'quality';
    if (quality) onPhase?.('quality');
    const incremental = forAdapter(adapter.id, { single: Boolean(adapter.linkInput?.single), indexed: adapter.linkInput?.indexed });
    const start = outputSize();
    let read;
    try {
      read = factsFor(adapter, incremental);
      const linked = await adapter.link({ root: ctx.root, paths: ctx.paths, files: filesByPath, factsByFile: read, options: config.adapters?.[adapter.id] ?? {}, notes, stats, semantic, exec, incremental, staging: staged, importsReadGraph, checkout: { repo: cen.repo, commit } });
      if (output && linked?.pages) {
        const pageFacts = new Set();
        for (const page of (linked.pages.fresh ?? linked.pages).values()) if (Array.isArray(page)) for (const f of page) pageFacts.add(f);
        append(checkedLinkFacts(linked, pageFacts));
      } else if (output) append(checkedLinkFacts(linked));
      else append(Array.from(linked ?? [], assertFact));
      incremental.commit();
      if (linked?.pages) {
        // A page given as a function is read when projection asks for it; its facts are not in `linked` (#145 M4).
        if (!output) for (const facts of (linked.pages.fresh ?? linked.pages).values()) if (Array.isArray(facts)) for (const f of facts) inPage.add(f);
        segments.push({ id: adapter.id, start, end: outputSize(), pages: linked.pages, source: adapter.linkFactSource, relinked: incremental.relinked, stamp: incremental.stamps });
      }
    } catch (err) {
      failures.push({ path: '<link>', adapter: adapter.id, error: String(err?.message ?? err) });
    }
    perFile.release();
    if (staged) globalThis.gc?.();
    linkTimes[adapter.id] = +(performance.now() - started).toFixed(1);
    linkReads[adapter.id] = read?.readCount ?? 0;
    if (quality) onPhase?.('link');
  }
  const inputCommitStart = performance.now();
  const inputsChanged = inputState.changed;
  inputState.commit();
  const inputsStamp = inputState.stamps;
  linkTimes.inputs = +(linkTimes.inputs + (performance.now() - inputCommitStart)).toFixed(1);
  phases.link_adapters = linkTimes;
  forAdapter = inputState = null;
  if (priorExtractions) priorExtractions.clear();
  stalePage.clear();
  const linkedEnd = global.length;
  const pageAt = new Uint8Array(linkedEnd);
  for (let i = 0; i < linkedEnd; i++) if (inPage.has(global[i])) pageAt[i] = 1;
  // A linker that replaces or extends a file's facts (a retraction, an ORM table) changes its page.
  const mutated = perFile.mutated();
  if (staged) ctx.store.db.exec('PRAGMA shrink_memory');
  globalThis.gc?.();
  lap('link_ms', 'discovery');
  const readText = evidenceReader(ctx, config);
  // Discovery is cached like extraction: keyed by everything its result can depend on
  // (adapter version and options, the blobs of the files it reads, the evidence files'
  // size and mtime). Rendering charts or importing traces is not repeated on a re-map.
  const discoveryTimes = {};
  for (const adapter of loaded) {
    if (!adapter.discover) continue;
    const started = performance.now();
    try {
      const options = config.adapters?.[adapter.id] ?? {};
      const globs = adapter.discoverFiles ? adapter.discoverFiles(options, stats) : adapter.capabilities?.files;
      const reads = matcher(globs);
      const relevant = globs?.length ? cen.files.filter((f) => reads(f.path)).map((f) => `${f.path}@${f.blob ?? f.size}`) : EMPTY_DISCOVERY;
      const cacheKey = digest({ adapter: adapter.id, version: adapter.version, options, relevant, evidence: evidenceStamp });
      const cached = ctx.store.meta(`discover:${adapter.id}`);
      const previous = cached ? JSON.parse(cached) : null;
      if (previous) {
        const { key, ref } = previous;
        if (key === cacheKey) {
          try {
            append(JSON.parse((await import('../state/cas.mjs')).casGet(ctx, ref).toString('utf8')));
            stats.discover_cached = (stats.discover_cached ?? 0) + 1;
            continue;
          } catch {
            // Cache blob missing or unreadable: rediscover.
          }
        }
      }
      const files = fileCache(ctx, `${adapter.id}:uses`, adapter.version, staged?.incremental);
      try {
        let discoveryFacts;
        const out = await adapter.discover({
          files,
          root: ctx.root,
          census: cen.files,
          readText,
          exec,
          options,
          evidence: config.evidence,
          now: observedAt,
          stats,
          get factsByFile() { return (discoveryFacts ??= factsFor(adapter)); },
        });
        files.flush();
        if (files.scanned + files.cached) (stats.discover_files ??= {})[adapter.id] = { scanned: files.scanned, cached: files.cached };
        const discovered = (out ?? []).map((f) => redactDeep(assertFact(f)));
        append(discovered);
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
    } finally {
      perFile.release();
      discoveryTimes[adapter.id] = +(performance.now() - started).toFixed(1);
    }
  }
  phases.discovery_adapters = discoveryTimes;
  factsFor = null;
  if (staged) staged.records('inputs').clear();
  if (tempo.entry) append(tempo.entry.facts.map(assertFact));
  // One id per thing, whichever adapter named it: an adapter that owns a node type's identity
  // (`canonicalId: { <type>: (id, options) => id }`) rewrites every id of that type.
  const owners = loaded.filter((a) => a.canonicalId).map((a) => [a.canonicalId, config.adapters?.[a.id] ?? {}]);
  let rewrite = (f) => f;
  if (owners.length) {
    const canon = (id) => {
      for (const [by, options] of owners) {
        const f = by[id.slice(0, id.indexOf(':'))];
        if (f) id = f(id, options);
      }
      return id;
    };
    rewrite = (f) => {
      if (f.kind === 'node') {
        const id = canon(f.id);
        return id === f.id ? f : { ...f, id };
      }
      const from = canon(f.from);
      const to = canon(f.to);
      return from === f.from && to === f.to ? f : { ...f, from, to };
    };
    for (let i = 0; i < global.length; i++) global[i] = rewrite(global[i]);
  }
  // A file's facts as projected; every file's only for the steps below that read them all.
  const pageFacts = (path) => (owners.length ? perFile.get(path).map(rewrite) : perFile.get(path));
  function* eachFileFact() {
    for (const path of perFile.keys()) yield* pageFacts(path);
    for (const g of segments) for (const v of g.pages.values()) {
      if (typeof v === 'function') yield* v().map(rewrite);
      else if (output) yield* v.map(rewrite);
    }
  }
  function* eachGlobalFact() {
    for (const f of output ?? global) yield output ? rewrite(f) : f;
  }
  let flat;
  const fileFacts = () => staged ? eachFileFact() : (flat ??= [...eachFileFact()]);
  if (dependencies.entries.length) {
    const native = new Set();
    for (const batch of [fileFacts(), eachGlobalFact()]) for (const f of batch) if (f.kind === 'node' && f.type === 'module') native.add(f.id);
    const external = projectDependencies(dependencies.entries, { files: filesByPath, native, commit, dirty: dirtyDependencies });
    append(external.facts);
    stats.dependencies = external.reports;
    for (const r of external.reports) notes.push(`Dependency evidence from ${r.producer}: ${r.status}, ${r.observations} observations mapped from ${r.declared_observations} supplied. Missing edges are unknown.`);
  }
  // Imported runtime tables (`unknot import runtime`) are matched against the graph as mapped now.
  if (imports.length) {
    try {
      const callImports = imports.filter((entry) => entry.format !== 'table-usage');
      const tableImports = imports.filter((entry) => entry.format === 'table-usage');
      const inventory = [];
      for (const batch of [fileFacts(), eachGlobalFact()]) {
        for (const f of batch) {
          if (callImports.length || (f.kind === 'node' && (f.type === 'endpoint' || f.type === 'table'))) inventory.push(f);
        }
      }
      const mapped = Graph.fromFacts(inventory);
      const options = config.adapters?.runtime ?? {};
      append([
        ...importFacts(callImports, mapped, { options }),
        ...tableUsageFacts(tableImports, mapped, { options }),
      ].map(assertFact));
    } catch (err) {
      if (runtimeImport) throw err;
      failures.push({ path: '<runtime-import>', adapter: 'runtime', error: String(err?.message ?? err) });
    }
  }
  // Imported database statistics (`unknot import database-stats`) attach to the table nodes mapped now.
  if (statsImports.length) {
    try {
      const mapped = Graph.fromFacts([...fileFacts(), ...eachGlobalFact()]);
      append(statsImportFacts(statsImports, mapped, { options: config.adapters?.runtime ?? {} }).map(assertFact));
    } catch (err) {
      failures.push({ path: '<database-stats-import>', adapter: 'database', error: String(err?.message ?? err) });
    }
  }
  // Imported delivery history (`unknot import deliveries`) attaches to the deployable units mapped now.
  if (deliveryImports.length) {
    try {
      const mapped = Graph.fromFacts([...fileFacts(), ...eachGlobalFact()]);
      append(deliveryImportFacts(deliveryImports, mapped, { options: config.adapters?.delivery ?? {} }).map(assertFact));
    } catch (err) {
      failures.push({ path: '<delivery-import>', adapter: 'delivery', error: String(err?.message ?? err) });
    }
  }
  flat = null;
  perFile.release();
  globalThis.gc?.();
  lap('discovery_ms', 'history');
  let historyStats = null;
  let historyChanges;
  let historySection;
  const replacedHistory = [];
  if (history && cen.repo) {
    try {
      const sources = new Set(cen.files.filter((f) => f.kind === 'source' || f.kind === 'test').map((f) => f.path));
      // A clone deepened since the last map has the same HEAD: its shallow boundary is part of the key.
      const inputs = digest({ configDigest, concentration: contributorAnalysisEnabled(config), shallow, decomposition: config.decomposition, sources: [...sources].sort() });
      const hkey = digest({ version: FAST_VERSION, day: observedAt.slice(0, 10), commit, inputs });
      const hc = ctx.store.meta('history:cache');
      const previousHistory = JSON.parse(hc || 'null');
      let snapshot;
      let h = null;
      if (previousHistory) {
        const { key, ref, changesRef, stats: st } = previousHistory;
        try {
          snapshot = readHistorySnapshot(ctx, ref);
          if (key === hkey) {
            h = { snapshot, packedChanges: readHistoryChangesCache(ctx, changesRef),
              stats: { ...st, commits_read: 0, commits_walked: 0, cached: true }, changedPaths: new Set() };
          }
        } catch { /* an absent snapshot is rebuilt */ }
      }
      if (!h) {
        // A commit never changes: each one's parsed changes are kept by sha, so a new commit costs
        // reading that commit, not the whole window again. Only the window's commits are kept.
        const kc = ctx.store.meta('history:commits');
        const prev = JSON.parse(kc || 'null');
        const cached = prev?.v === COMMITS_VERSION ? prev : null;
        h = historyFacts(ctx, config, sources, shallow, cached, commit, inputs, snapshot, previousHistory?.stats);
        if (!h.stats.commits_unreadable) h.packedChanges = saveHistoryCache(ctx, {
          key: hkey, history: h, shallow, version: COMMITS_VERSION, priorFacts: hc, priorCommits: kc,
        });
      }
      historySection = {
        id: 'history', ...historyPages(h.snapshot, h.aggregate, h.changedPaths),
        stamp: { was: previousHistory?.key, now: hkey },
        changed: h.changedPaths,
      };
      historyStats = h.stats;
      historyChanges = h.packedChanges;
    } catch (err) {
      failures.push({ path: '<history>', adapter: 'history', error: String(err?.message ?? err) });
    }
  } else if (history) historyStats = { commits: 0, co_change_pairs: null, ignored_large_commits: 0, unmeasured: 'there is no history: the directory is not a git repository' };

  globalThis.gc?.();
  lap('history_ms', 'coverage');
  notes.push(...scopes.notes);
  const ps = parseScope(givenScope);
  if (ps.namespaces.length || ps.seeds.length) notes.push(NS_SEED_NOTE);
  const coverage = languageCoverage(cen.files, covered, semantic);
  const analysis = analysisCoverage(cen.files, covered);
  if (staged) covered.clear();
  const totalSource = cen.files.filter((f) => f.kind === 'source' && !f.context).length;
  coverage.forEach((c, i) => {
    if (c.qualities?.semantic && c.qualities.lexical) notes.push(`language coverage: ${c.language} ${c.qualities.semantic} of ${c.files} source files are resolved by the SCIP index (semantic), ${c.qualities.lexical} are read lexically`);
    if (c.quality !== 'lexical') return;
    const dominant = i === 0;
    const reason = `no dedicated adapter for ${c.language} (${c.files} of ${totalSource} source files): lexical extraction; imports and type references are matched by name, not resolved by a compiler, and most calls are not seen`;
    if (dominant) unavailable.push({ id: `language:${c.language}`, adapter: `language:${c.language}`, reason });
    else notes.push(`language coverage: ${c.language} (${c.files} source files) is read lexically, without a dedicated adapter`);
  });

  // Languages no adapter reads are a gap in what was mapped, not a failure of the map.
  const skipped = coverage.filter((c) => c.quality === 'not analysed' && c.language !== OTHER && !language(c.language)?.qualityFamily);
  if (skipped.length) notes.push(`language coverage: not analysed, no adapter: ${skipped.map((c) => `${c.language} ${c.files}`).join(', ')}`);
  // What projection writes, in merge order (#145 M4): each file's facts as one page, then each linker's
  // facts, those it attributes to the file whose link produced them as that file's page, then the rest.
  // A page is projected again only when its file or its link changed.
  function projectionSections() {
    const failed = new Set(failures.map((f) => f.path));
    const sigOf = (path) => {
      const sig = fileSig(filesByPath.get(path));
      return sig ? `${sig}${semantic.has(path) ? 1 : 0}` : null;
    };
    const filePage = (path) => {
      const sig = sigOf(path);
      return { sig: sig && `${sig}${perFile.pageSignature(path)}${mutated.has(path) ? '!' : ''}`, dirty: !sig || mutated.has(path) || extractedPaths.has(path) || failed.has(path), facts: () => pageFacts(path), sources: () => byFile.adaptersOf(path).map((adapter) => ({ adapter })) };
    };
    // The staged writer consumes one page at a time.
    const files = {
      size: perFile.size,
      keys: () => perFile.keys(),
      has: (path) => perFile.has(path),
      get: filePage,
      *[Symbol.iterator]() { for (const path of perFile.keys()) yield [path, filePage(path)]; },
    };
    const sections = [{ id: '', pages: files, rest: [], stamp: inputsStamp, changed: cleanFilePages && inputsChanged }];
    const restRange = (start, end) => output ? {
      *[Symbol.iterator]() { for (const f of output.range(start, end)) yield rewrite(f); },
    } : global.slice(start, end);
    let at = 0;
    for (const g of segments) {
      if (g.start > at) sections.push({ id: null, pages: null, rest: restRange(at, g.start) });
      const present = (facts) => typeof facts === 'function' || Boolean(facts?.length);
      const pages = {
        size: g.pages.size,
        has: (path) => present(g.pages.get(path)),
        *keys() { for (const [path, facts] of g.pages) if (present(facts)) yield path; },
        get(path) {
          const facts = g.pages.get(path);
          return { sig: 'k', dirty: !g.relinked || g.relinked.has(path), facts: () => (typeof facts === 'function' ? facts() : facts).map(rewrite), sources: g.source && (() => [{ adapter: g.id + ':link', ...g.source }]) };
        },
        *[Symbol.iterator]() { for (const path of this.keys()) yield [path, this.get(path)]; },
      };
      const rest = output ? restRange(g.start, g.end) : [];
      if (!output) for (let i = g.start; i < g.end; i++) if (!pageAt[i]) rest.push(global[i]);
      sections.push({ id: g.id, pages, rest, stamp: g.stamp, changed: g.relinked });
      at = g.end;
    }
    sections.push({ id: null, pages: null, rest: restRange(at, outputSize()) });
    if (historySection) sections.push(historySection);
    return sections;
  }
  const cleanFilePages = !failures.length && !semantic.size && !mutated.size && !perFile.hasPageRewrites;
  lap('coverage_ms', 'projection');
  const result = await publish(() => {
    // What was mapped, and whether it is behind what the team works on.
    const checkout = checkoutState(ctx.root);
    // What depends on the scopes asked for and kept is worked out again by a skipped map.
    const baseNotes = [...new Set(notes)].filter((n) => n !== NS_SEED_NOTE && !scopes.notes.includes(n));
    const stale = checkoutNotice(checkout, { expected: branchOk });
    if (stale) notes.push(stale);
    if (checkout) ctx.store.meta('mapped_checkout', JSON.stringify(checkout));
    ctx.store.meta('mapped_uncommitted', JSON.stringify(checkout ? uncommittedPaths(ctx.root) : []));
    // A linker that failed left its facts' link-only attributes in place: every page is compared again then, and once it links again.
    const epoch = [linkKey, cleanFilePages, ...new Set(failures.filter((f) => f.path === '<link>').map((f) => f.adapter))].join(':');
    const projection = project(ctx, { epoch, sections: projectionSections() }, { commit, observedAt, staged, commitEvidence });
    perFile.release();
    byFile.release();
    global.length = segments.length = 0;
    inPage.clear();
    repack(ctx.store, byFile.repack);
    refs.save(new Set([...failures, ...unparsed.values()].map((f) => f.path)));
    if (staged) ctx.store.db.exec('PRAGMA shrink_memory');
    globalThis.gc?.();
    lap('projection_ms', 'derived');
    ctx.store.meta('mapped_scopes', JSON.stringify(scopes.record));
    // Decompose reads it: co-change that could not be measured is unmeasured, not zero (#78).
    ctx.store.tx(() => publishHistoryChanges(ctx, historyStats ?? {
      unmeasured: history ? 'the history could not be read (see the <history> failure of this map)' : 'history was not read (map --no-history)',
    }, historyChanges, replacedHistory));
    ctx.store.meta('mapped_analysis_coverage', JSON.stringify(analysis));
    ctx.store.meta('constants', JSON.stringify(stats.constants ?? null));
    // Derived facts are a function of the graph: an unchanged graph keeps the stored ones, and a changed
    // one works out again only what the rows projection changed reach, when it can (#145).
    // A change to the configured layers recomputes them (#245).
    let derived = 'kept';
    const layers = configuredLayers(config);
    if (projection.changed || !derivedDone(ctx, projection.generation, layers)) {
      derived = projection.delta && projection.from !== null && updateDerived(ctx, projection.delta, projection.from, projection.generation, layers) ? 'updated' : 'recomputed';
      if (derived === 'recomputed') {
        if (staged) writeStagedDerived(ctx.store, projection.generation, layers);
        else writeDerived(ctx, Graph.fromStore(ctx.store, { edgeTypes: DERIVED_EDGE_TYPES }), projection.generation, layers);
      }
    }
    globalThis.gc?.();
    lap('derived_ms', 'publish');
    const summary = {
      mode,
      staged: Boolean(staged),
      ...(full && { full: true }),
      commit,
      generation: projection.generation,
      status: failures.length || unavailable.some((u) => !String(u.id ?? u.adapter).startsWith('language:')) || stats.dependencies?.length ? 'partial' : 'complete',
      scope: { whole: scopes.record.whole, covered: scopes.record.scopes, kept: scopes.kept, dropped: scopes.dropped, missing: scopes.missing },
      files: stats.files,
      by_kind: stats.by_kind,
      // `looked_up`: cache rows read to check them; a file unchanged since the last map is not (#145 M4).
      cache: { hits: stats.cached, extracted: stats.extracted, hit_rate: stats.cached + stats.extracted ? +(stats.cached / (stats.cached + stats.extracted)).toFixed(3) : null, looked_up: stats.looked_up },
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
      ...(unparsed.size && { unparsed: [...unparsed.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).slice(0, 200), unparsed_count: unparsed.size }),
      facts: projection.facts,
      // Facts and extraction pages decoded on demand, and by the step that still reads every file's (`all`, #145).
      facts_read: byFile.counts,
      link_inputs: linkInputCounts,
      link_reads: linkReads,
      // How many facts' keys were worked out again rather than kept from the last map, and whether the facts
      // were matched with the store from the runs a change reached (`runs`) or one by one (`store`) (#145).
      // and how many pages (one file's facts, or one linker's share for a file) changed and were read (#145 M4).
      projection: { hashed: projection.hashed, matched: projection.matched, metadata_chunks: projection.metadataChunks, pages: projection.pages },
      nodes: projection.nodes,
      edges: projection.edges,
      ...(stats.constants && { constants: stats.constants }),
      history: historyStats,
      derived,
      duration_ms: Date.now() - t0,
      phases,
      ...(staged && { staging_bytes: staged.bytes() }),
      config_digest: configDigest,
    };
    if (fastKey && !degradedAny && !failures.length && !stats.scip_blocked && !historyStats?.commits_unreadable) {
      ctx.store.meta('map:last', JSON.stringify({ key: fastKey, summary: { ...summary, generated_at: observedAt, checkout: undefined, notices: baseNotes.length ? baseNotes : undefined, phases: undefined, derived: undefined, duration_ms: undefined } }));
    } else ctx.store.meta('map:last', '');
    appendEvent(ctx, { type: 'map.generation', run_id: run?.id, actor: 'runtime:mapper', payload: { ...summary, failures: undefined } });
    return summary;
  });
  onPhase?.('cleanup');
  dropHistoryCache(ctx, replacedHistory);
  // Fold the write-ahead log into the database, so the store on disk is its size and not its size plus a log.
  try { ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* another process reads the store: the log is folded in later */ }
  return result;
}

/**
 * The last map's extraction profile travels with each retained census entry. A profile holds
 * one character per adapter for an empty or positive result. Its token binds it to the published
 * adapter configuration and the census row already verifies the blob and classification.
 * Coverage values are shared by files with the same adapter, parse quality and analyses.
 */
function cacheRefs(store, key, adapters, files, censusEntries) {
  const stamp = () => `${store.meta('generation')}|${store.meta(KEYS_STAMP)}`;
  const read = () => {
    const row = store.get("SELECT blob, facts FROM file_index WHERE path='' AND adapter='cache:refs.chunked' AND adapter_version='3' AND config_digest=?", key);
    if (!row) return null;
    try {
      const { token, coverage } = JSON.parse(row.facts);
      return typeof token === 'string' && Array.isArray(coverage) ? { stamp: row.blob, token, coverage } : null;
    } catch { return null; }
  };
  const head = read();
  const published = head?.stamp === stamp();
  const token = published ? head.token : randomUUID();
  const profilesAt = token.length + 1;
  const coverageAt = profilesAt + adapters.length;
  const next = new Map();
  const readers = new Map();
  const patterns = new Map();
  const prefix = (file) => token + (file.context ? '1' : '0');
  const recordFor = (path) => next.get(path) ?? next.set(path, { results: Object.create(null) }).get(path);
  const coverageKey = (file) => `${key}|${file.kind}|${file.language}|${file.is_test ? 1 : 0}|${file.context ? 1 : 0}`;
  let coverageRead, coverageWrite;
  return {
    published,
    reuse(file) {
      const profile = file.extractionProfile;
      if (!published || !profile || profile.length < coverageAt || profile[token.length] !== (file.context ? '1' : '0') || !profile.startsWith(token)) return null;
      const code = profile.slice(profilesAt);
      let pattern = patterns.get(code);
      if (!pattern) {
        const coverage = code.length > adapters.length ? head.coverage[Number.parseInt(code.slice(adapters.length), 36)] : undefined;
        if (!coverage && coveredSource(file)) return null;
        pattern = { readers: adapters.filter((_, i) => code[i] !== '0'), positive: adapters.filter((_, i) => code[i] === '2'), coverage, count: 0 };
        patterns.set(code, pattern);
      }
      pattern.count++;
      return pattern;
    },
    counts() {
      const counts = new Map();
      for (const { readers, count } of patterns.values()) {
        for (const id of readers) counts.set(id, (counts.get(id) ?? 0) + count);
      }
      return counts;
    },
    reader: (path) => readers.set(path, (readers.get(path) ?? 0) + 1),
    keep(path, adapter, positive, paged = true) {
      recordFor(path).results[adapter] = positive ? (paged ? '2' : 'u') : '1';
    },
    // Worktree files and files with an unpaged result may need extraction lookups
    // despite retaining coverage for this exact blob and classification.
    cachedCoverage(file) {
      if (!file.blob) return null;
      coverageRead ??= store.db.prepare(`SELECT facts FROM file_index_by_path WHERE path_id=${storePathId}
        AND adapter='coverage:unprofiled' AND config_digest=? AND blob=?`);
      const row = coverageRead.get(file.path, coverageKey(file), file.blob);
      try { return row && JSON.parse(row.facts); } catch { return null; }
    },
    // Rewritten cache rows outdate the published profiles until this map publishes its own: an interrupted one never does.
    outdate() { store.run("DELETE FROM file_index WHERE path='' AND adapter='cache:refs.chunked'"); },
    cover(path, coverage, unchanged) { Object.assign(recordFor(path), { coverage, unchanged }); },
    save(drop) {
      store.tx(() => {
        const current = read();
        const coverage = (current?.token === token ? current : published ? head : null)?.coverage ?? [];
        const ids = new Map(coverage.map((value, i) => [JSON.stringify(value), i]));
        const updates = [];
        for (const [path, { results, coverage: value, unchanged }] of next) {
          if (drop.has(path) || Object.keys(results).length !== (readers.get(path) ?? 0)) continue;
          const file = files.get(path);
          if (!file?.blob) continue;
          if (!file.blob.startsWith('git:') || Object.values(results).includes('u')) {
            if (value && !unchanged) {
              coverageWrite ??= store.db.prepare("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,'coverage:unprofiled','1',?,?,?)");
              coverageWrite.run(path, coverageKey(file), file.blob, JSON.stringify(value));
            }
            continue;
          }
          let id = '';
          if (value) {
            const text = JSON.stringify(value);
            if (!ids.has(text)) {
              ids.set(text, coverage.length);
              coverage.push(value);
            }
            id = ids.get(text).toString(36);
          }
          updates.push([file, prefix(file) + adapters.map((a) => results[a] ?? '0').join('') + id]);
        }
        for (const path of drop) if (files.has(path)) updates.push([files.get(path), '1']);
        censusEntries.saveExtractionProfiles(updates);
        store.run("DELETE FROM file_index WHERE adapter IN ('cache:refs','coverage:files','coverage:files.chunked') OR (adapter='cache:refs.chunked' AND adapter_version<>'3')");
        store.run("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES('','cache:refs.chunked','3',?,?,?)",
          key, stamp(), JSON.stringify({ token, coverage }));
      });
    },
  };
}

/**
 * What coverage counts of one source file: its module adapter, parse quality and analyses.
 * The census profile retains this result under the same validity conditions as extraction.
 */
function coverageOf(f, byFile) {
  const facts = byFile.of(f.path);
  const mod = facts.find((x) => x.kind === 'node' && x.type === 'module');
  const pq = mod?.attrs?.parse_quality;
  const { ran, candidates } = fileAnalysis(facts, f.language);
  const quality = !mod ? 'not analysed' : pq === 'lexical' ? 'lexical' : pq === 'degraded' ? 'degraded' : pq === 'semantic' ? 'semantic' : 'syntax_tree';
  return { adapter: byFile.moduleAdapter(f.path) ?? 'none', quality, ran, candidates };
}

/** Write sparse extraction pages' members to fresh pages, so the sparse pages are released. */
function repack(store, members) {
  if (!members.length) return;
  // A published fact still reads its original slot. Copying active members
  // out of such a page would pin both copies until each fact was rewritten.
  const pinned = store.db.prepare('SELECT 1 FROM fact_block_sources WHERE page=? LIMIT 1');
  const pages = new Map();
  const movable = members.filter(({ page }) => {
    if (!pages.has(page)) pages.set(page, !pinned.get(page));
    return pages.get(page);
  });
  const by = Map.groupBy(movable, (m) => m.adapter);
  for (const [adapter, rows] of by) {
    const batch = extractionBatch(store, adapter);
    for (const r of rows) batch.add(r);
    batch.flush();
  }
}

/**
 * Source files per language with the adapter that handled them and how: `semantic` (resolved by
 * a compiler's index), `syntax_tree` (parsed), `degraded` (parsed with fallbacks) or `lexical`
 * (name matching only). Most files first. `qualities` (files per quality) is present when a language
 * is mixed or semantic. `covered` is coverageFiles' result; `semantic` the files a SCIP index resolved.
 */
export function languageCoverage(files, covered, semantic) {
  const by = new Map();
  const templates = templateLanguageIds();
  const isTemplate = (f) => f.kind === 'other' && templates.includes(f.language);
  for (const f of files) {
    if (!coveredSource(f)) continue;
    const c = covered.get(f.path);
    const quality = semantic.has(f.path) && c.quality !== 'not analysed' ? 'semantic' : c.quality;
    const g = by.get(f.language) ?? { language: f.language, template: isTemplate(f), files: 0, adapters: new Map(), quals: new Map() };
    g.files++;
    const a = c.adapter;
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

// An extension must leave the order and membership of the old listing intact. A linear
// chain does so even with equal or skewed timestamps. For a merge, every incoming branch
// must join the old graph at the old HEAD and sort ahead of its listed commits.
function historyExtension(root, head, inputs, start, previous, maxBuffer, collectAuthors) {
  if (!head || previous?.inputs !== inputs || previous.head === head || !(previous.windowOldest >= start)
    || !previous.windowShas || !previous.touches) return null;
  // One git process lists the new commits with their parents and reads their changes (#483), with their hunks (#527).
  // Merges carry no numstat or patch; the format adds parents after the fields parseGitLog reads.
  const format = `--format=%x1e%H%x1f%ct%x1f${collectAuthors ? '%ae' : ''}%x1f%P`;
  const patch = GIT_PATCH_ARGS.slice(GIT_PATCH_ARGS.indexOf('log') + 1).filter((a) => a !== '-M' && !a.startsWith('--format='));
  const range = git(root, [...GIT_LOG_ARGS.filter((a) => a !== '--no-merges' && !a.startsWith('--format=')), ...patch, format, `${previous.head}..${head}`], { check: false, maxBuffer });
  if (range.status !== 0 || !range.stdout) return null;
  const rows = range.stdout.split('\x1e').filter((c) => c.trim()).map((c) => {
    const [sha, time, , parents = ''] = c.slice(0, c.indexOf('\n') === -1 ? undefined : c.indexOf('\n')).split('\x1f');
    return [time, sha.trim(), ...parents.trim().split(' ').filter(Boolean)];
  });
  if (rows.some(([time]) => +time * 1000 < start)) return null;
  const linear = rows.every(([, , parent, extra], i) => !extra && parent === (rows[i + 1]?.[1] ?? previous.head));
  if (!linear) {
    if (!Number.isFinite(previous.newest) || rows.some(([time]) => +time <= previous.newest)) return null;
    const newShas = new Set(rows.map(([, sha]) => sha));
    const oldParents = new Set(rows.flatMap(([, , ...parents]) => parents.length ? parents.filter((sha) => !newShas.has(sha)) : ['']));
    if (oldParents.size !== 1 || !oldParents.has(previous.head)) return null;
  }
  const single = new Set(rows.filter((row) => row.length === 3).map(([, sha]) => sha));
  const patches = parsePatches(range.stdout);
  return {
    shas: [...single],
    commits: parseGitLog(range.stdout).filter((c) => single.has(c.sha)).map((c) => ({ ...c, patch: patches.get(c.sha) ?? [] })),
    walked: rows.length,
    oldest: rows.reduce((time, [at]) => Math.min(time, +at * 1000), previous.windowOldest),
  };
}

const PARTIAL_CLONE = '^(extensions\\.partialclone|remote\\..*\\.promisor)$';

/**
 * Whether the clone is partial (extensions.partialclone or a promisor remote), read from the
 * repository's config files rather than a git process on every re-map after a commit (#483).
 * A layout or config this cannot read alone (no .git here, an include) asks git.
 */
export function partialClone(root) {
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  };
  let dir = join(root, '.git');
  let stat = null;
  try {
    stat = statSync(dir);
  } catch {
    // not the top of a repository: git knows where its config is
  }
  if (stat?.isFile()) {
    const pointer = /^gitdir:\s*(.+)$/m.exec(read(dir) ?? '')?.[1]?.trim();
    dir = pointer ? (isAbsolute(pointer) ? pointer : join(root, pointer)) : null;
  }
  const common = stat && dir ? (read(join(dir, 'commondir'))?.trim() ?? '.') : null;
  const commonDir = common && (isAbsolute(common) ? common : join(dir, common));
  const text = commonDir && read(join(commonDir, 'config'));
  if (text === null || text === undefined || /^\s*\[include/mi.test(text)) {
    return git(root, ['config', '--get-regexp', PARTIAL_CLONE], { check: false }).status !== 1;
  }
  const worktree = read(join(dir, 'config.worktree')) ?? '';
  if (/^\s*\[include/mi.test(worktree)) return git(root, ['config', '--get-regexp', PARTIAL_CLONE], { check: false }).status !== 1;
  return /^\s*(partialclone|promisor)\s*=/mi.test(`${text}\n${worktree}`);
}

// A commit estimated (from its numstat) above this much patch text is not read at all.
const PATCH_BATCH_BYTES = 64 * 1024 * 1024;
// Commits are packed into reads of a quarter of that: the estimate runs about 2x low, and parsing a
// read holds its text and every line at once (a 64 MiB batch peaked at 1.7 GiB on a busy year).
const PATCH_READ_BYTES = PATCH_BATCH_BYTES / 4;

/**
 * Which hunks function churn reads (#527): files with a mapped source extension (or name), and no
 * commit whose patch would exceed one batch. `keep(c)` is that commit's patch as a read would leave it.
 */
function patchPlan(sourcePaths) {
  const exts = new Set();
  const names = new Set();
  for (const path of sourcePaths) {
    const ext = /\.[^./]+$/.exec(path)?.[0];
    if (ext) exts.add(ext);
    else names.add(path);
  }
  // shortcut: extensionless sources are named one by one only while few; name them all if a repository needs it.
  const named = names.size <= 200 ? names : new Set();
  const wanted = (path) => exts.has(/\.[^./]+$/.exec(path)?.[0]) || named.has(path);
  const spec = ['--', ...[...exts].sort().map((e) => `:(glob)**/*${e.replace(/[*?[\]\\]/g, '\\$&')}`), ...[...named].sort().map((n) => `:(literal)${n}`)];
  const size = (c) => c.files.reduce((n, f) => n + (wanted(f.path) ? 200 + 80 * (f.added + f.deleted) : 0), 0);
  // shortcut: a commit too big for one batch (an import of a whole tree) is not read, so the files it
  // changed get no function churn (lineTouches); read it alone if that loses too much.
  const keep = (c) => (size(c) > PATCH_BATCH_BYTES ? [] : c.patch.filter(([path]) => wanted(path)));
  return { exts, named, spec, size, keep };
}

/**
 * Attach each commit's source hunks (parsePatches) as `patch` (#527), as patchPlan says, in batches
 * sized from their numstat so a busy window never nears the output limit. A failed read leaves
 * `patch` unset: function churn is then unmeasured and diagnose falls back to file churn.
 */
function readPatches(root, commits, { exts, named, spec, size: sizeOf }, maxBuffer) {
  const batches = [[]];
  let bytes = 0;
  for (const c of commits) {
    const size = sizeOf(c);
    if (!size || size > PATCH_BATCH_BYTES) { c.patch = []; continue; }
    if (bytes + size > PATCH_READ_BYTES && batches.at(-1).length) { batches.push([]); bytes = 0; }
    batches.at(-1).push(c);
    bytes += size;
  }
  for (const batch of batches) {
    if (!batch.length || exts.size + named.size === 0) continue;
    const result = git(root, [...GIT_PATCH_ARGS, '--no-walk=unsorted', '--stdin', ...spec], { check: false, maxBuffer, input: `${batch.map((c) => c.sha).join('\n')}\n` });
    if (result.status !== 0) return;
    const patches = parsePatches(result.stdout);
    for (const c of batch) c.patch = patches.get(c.sha) ?? [];
  }
}

function historyFacts(ctx, config, sourcePaths, shallow, cached, head, inputs, previous, previousStats) {
  const { root } = ctx;
  const d = config.decomposition;
  const maxBuffer = 512 * 1024 * 1024;
  const collectAuthors = contributorAnalysisEnabled(config);
  const logArgs = collectAuthors ? GIT_LOG_ARGS : [...GIT_LOG_ARGS, '--format=%x1e%H%x1f%ct'];
  const list = (args) => head ? git(root, [...GIT_LIST_ARGS, ...args, head], { check: false, maxBuffer }).stdout.trim().split('\n').filter(Boolean) : [];
  // The window starts at a UTC day boundary, the day the history cache is keyed by, so a re-map
  // later the same day counts the same commits as a cold map (#469).
  const start = Math.floor(now().getTime() / 86_400_000) * 86_400_000 - d.history_days * 86_400_000;
  const completeClone = !partialClone(root);
  const range = !shallow && completeClone && cached && historyExtension(root, head, inputs, start, previous, maxBuffer, collectAuthors);
  const extension = range?.shas;
  // Large commit batches remain sealed while small batches are consolidated.
  const keepCommitBatches = extension && cached.bytes >= 64 * 1024 && (cached.bases?.length ?? 0) < 64;
  const known = keepCommitBatches ? new Map() : readHistoryCommits(ctx, cached);
  for (const c of range?.commits ?? []) known.set(c.sha, c);
  // Keep the oldest walked timestamp including merges: when one expires, Git may prune
  // its parents even if all the non-merge commits we actually measured still fit.
  const recentRows = !range && head
    ? git(root, ['log', '--format=%ct%x1f%H%x1f%P', `--since=${new Date(start).toISOString()}`, head], { check: false, maxBuffer })
      .stdout.trimEnd().split('\n').filter(Boolean).map((r) => r.split('\x1f'))
    : [];
  const recentShas = extension ? [...extension, ...previous.shas]
    : recentRows.filter(([, , parents]) => !parents.includes(' ')).map(([, sha]) => sha);
  const windowOldest = range?.oldest ?? recentRows.reduce((time, [at]) => Math.min(time, +at * 1000), Infinity);
  let shas = recentShas;
  // A quiet repository has too few recent commits for co-change to say anything (an
  // unknown-repository test: 116 commits in a year, no pairs). Read the most recent
  // history_min_commits instead, and say so.
  const floor = d.history_min_commits ?? 0;
  let extended = false;
  if (!extension && floor > shas.length) {
    const more = list([`-n${floor}`]);
    if (more.length > shas.length) {
      shas = more;
      extended = true;
    }
  }
  const listed = extended ? [...new Set([...shas, ...recentShas])] : shas;
  // A shallow boundary's changes list every file as added and are never counted (`eligible` below): only its time
  // is read, from the listing, not its changes, which on a large repository took most of a re-map's history (#569).
  const boundaryTimes = new Map(recentRows.filter(([, sha]) => shallow?.includes(sha)).map(([at, sha]) => [sha, +at]));
  for (const [sha, time] of boundaryTimes) if (!known.has(sha)) known.set(sha, { sha, time, files: [] });
  const missing = (keepCommitBatches ? extension : listed).filter((sha) => !known.has(sha));
  let promisor = false;
  let gitError = null;
  if (missing.length) {
    const result = git(root, [...logArgs, '--no-walk=unsorted', '--stdin'], { check: false, maxBuffer, input: `${missing.join('\n')}\n` });
    if (result.status !== 0) {
      if (extension) return historyFacts(ctx, config, sourcePaths, shallow, cached, head, inputs, null, null);
      // Missing history degrades co-change to unmeasured with the reason; it never fails the map.
      if (/from promisor remote/.test(result.stderr)) promisor = true;
      else gitError = result.stderr.trim().split('\n').pop() || `git exited with ${result.status}`;
    }
    const parsed = parseGitLog(result.stdout);
    if (result.status !== 0) parsed.pop(); // The final record may be incomplete.
    for (const c of parsed) known.set(c.sha, c);
  }
  const commitsOf = (ids) => ids.map((sha) => known.get(sha)).filter(Boolean);
  const unreadable = (keepCommitBatches ? extension : listed).filter((sha) => !known.has(sha)).length;
  if (extension && unreadable) return historyFacts(ctx, config, sourcePaths, shallow, cached, head, inputs, null, null);
  const commits = commitsOf(keepCommitBatches ? extension : shas);
  const commitCount = keepCommitBatches ? shas.length : commits.length;
  const recent = extended ? commitsOf(recentShas) : commits;
  const pv = historyProvenance;
  const preface = [];
  // A shallow clone cut inside the window, or a history too short for any pair, measures nothing: its pairs would read as no coupling (#78).
  // A boundary commit older than the window start (a fetch with --shallow-since before it) leaves the window whole.
  const boundary = new Set(shallow ?? []);
  const cut = commits.filter((c) => boundary.has(c.sha) && c.time * 1000 >= start);
  // A boundary within the last tenth of the window still covers it: co-change is measured over the commits present (#337).
  const partial = cut.length > 0 && Math.min(...cut.map((c) => c.time)) * 1000 <= start + 0.1 * d.history_days * 86_400_000;
  const eligible = commits.filter((c) => !boundary.has(c.sha));
  const delta = extension ? commitsOf(extension) : eligible;
  let coupling;
  const cc = coChange(delta, { maxChangeset: d.max_changeset, minSharedCommits: d.min_shared_commits,
    pathFilter: (p) => sourcePaths.has(p), keepChanges: true, previous: extension ? previous.coupling : undefined,
    save: (state) => { coupling = state; } });
  const need = d.min_shared_commits ?? 0;
  const since = new Date(start - 30 * 86_400_000).toISOString().slice(0, 10);
  const unmeasured = unreadable && !promisor ? `git could not read the changes of ${unreadable} of ${listed.length} listed commits (${gitError ?? 'no output for them'}), so co-change is unmeasured`
    : unreadable ? `the repository is a partial clone with missing Git objects: ${listed.length} commits listed, changes for ${unreadable} commits unreadable offline, so co-change is unmeasured. Remove the remote's partial clone filter and run \`git fetch --refetch\`, or clone again with full blobs`
    : cut.length && !partial ? `the history is shallow (${commits.length} commit(s) read, cut inside the ${d.history_days}-day window), so co-change is unmeasured; fetch it with \`git fetch --shallow-since=${since}\` or \`git fetch --unshallow\``
    : cc.consideredCommits < need ? `the history is too short: ${cc.consideredCommits} commits touch mapped source files, fewer than the ${need} two files must share to co-change (decomposition.min_shared_commits), so co-change is unmeasured` : null;
  for (const p of unmeasured ? [] : cc.pairs) {
    preface.push(edgeFact('CO_CHANGES', `module:${p.a}`, `module:${p.b}`, { shared: p.shared, degree: +p.degree.toFixed(3) }, pv));
  }
  // Keep the requested calendar window separate from the extended co-change window.
  const window = (extension ? delta : recent).filter((c) => !boundary.has(c.sha) && !largeChangeset(c.files, d.max_changeset)
    && c.files.some((f) => sourcePaths.has(f.path)));
  const windowShas = extension ? [...window.map((c) => c.sha), ...previous.windowShas] : window.map((c) => c.sha);
  const windowGap = unmeasured ?? (windowShas.length < need ? `only ${windowShas.length} eligible commits in the ${d.history_days}-day window` : null);
  const windowActivity = churn(window, extension ? unpackChurn(previous.activity) : undefined, sourcePaths);
  const activity = windowGap ? new Map() : windowActivity;
  // Function churn (#527): the window's changed line ranges, carried to HEAD's line numbers.
  const plan = patchPlan(sourcePaths);
  // An extension read every file's hunks: keep what a cold read keeps, so both carry the same ranges.
  if (extension) for (const c of range.commits) c.patch = plan.keep(c);
  else if (!unreadable) readPatches(root, delta.filter((c) => !c.patch), plan, maxBuffer);
  const touches = delta.every((c) => c.patch)
    ? lineTouches(delta.toReversed(), new Set(window.map((c) => c.sha)), extension ? unpackTouches(previous.touches) : undefined, sourcePaths)
    : null;
  let contributors = new Map();
  let contributorGap = windowGap ?? (shallow ? 'shallow history omits earlier module contributors' : null);
  if (!contributorGap && collectAuthors) {
    if (keepCommitBatches && previous.windowShas.length) {
      for (const [sha, c] of readHistoryCommits(ctx, cached)) known.set(sha, c);
      if (previous.windowShas.some((sha) => !known.has(sha))) return historyFacts(ctx, config, sourcePaths, shallow, cached, head, inputs, null, null);
    }
    const contributorsWindow = extension ? commitsOf(windowShas) : window;
    const missing = contributorsWindow.filter((c) => !c.author);
    if (missing.length) {
      const authors = commitAuthors(git(root, ['log', '--no-walk=unsorted', '--format=%H%x1f%ae', '--stdin'],
        { maxBuffer, input: missing.map((c) => c.sha).join('\n') + '\n' }).stdout);
      for (const c of missing) c.author = authors.get(c.sha);
    }
    const quiet = new Set([...sourcePaths].filter((path) => !activity.has(path)));
    if (quiet.size) {
      try {
        const active = git(root, ['log', `--since-as-filter=${new Date(start).toISOString()}`, '--format=%ae'], { maxBuffer }).stdout;
        // The whole log, filtered to quiet paths in inactiveContributorCounts: a pathspec of every
        // quiet path makes git match each one against each commit, minutes on a large full clone (#509).
        const paths = git(root, ['log', '--no-merges', '--no-renames', '--format=%x00author:%ae', '--name-only', '-z'], { maxBuffer }).stdout;
        for (const [path, count] of inactiveContributorCounts(active, paths, quiet)) {
          preface.push(nodeFact('module', path, { path, attrs: { inactive_contributors: count, contributor_window_days: d.history_days } }, pv));
        }
      } catch {
        contributorGap = 'Git could not read complete contributor history';
      }
    }
    if (!contributorGap) contributors = contributorCounts(contributorsWindow);
  }
  // A boundary commit lists every file as added: it is no change.
  const total = churn(unreadable ? [] : delta, extension ? unpackChurn(previous.total) : undefined, sourcePaths);
  const oldest = commits.reduce((m, c) => Math.min(m, c.time ?? Infinity), extension ? previous.oldest / 1000 : Infinity);
  const newest = commits.reduce((m, c) => Math.max(m, c.time ?? -Infinity), extension ? (previous.newest ?? -Infinity) : -Infinity);
  const stats = {
    ...(collectAuthors && contributorGap && { contributor_gap: contributorGap }),
    window_days: d.history_days,
    window_measured: windowGap ? false : partial ? 'partial' : true,
    ...(windowGap && { window_gap: windowGap }),
    commits: commitCount,
    commits_listed: listed.length,
    commits_unreadable: unreadable,
    commits_read: missing.length + (range?.commits?.length ?? 0),
    commits_walked: range?.walked ?? recentRows.length + (listed.length - recentShas.length),
    ignored_large_commits: cc.ignoredCommits,
    co_change_pairs: unmeasured ? null : cc.pairs.length,
    ...(unmeasured && { unmeasured }),
    window: extended ? `extended to the latest ${shas.length} commits (fewer than ${floor} in ${d.history_days} days)` : `${d.history_days} days`,
    ...(Number.isFinite(oldest) && { oldest_commit_at: new Date(oldest * 1000).toISOString() }),
  };
  const state = !extended && !shallow && completeClone && !unreadable && Number.isFinite(oldest) && Number.isFinite(newest)
    ? { inputs, head, oldest: oldest * 1000, newest, windowOldest, shas, windowShas, coupling }
    : null;
  const snapshot = { format: 'history-paths-1', preface, ...state, total: packChurn(total), activity: packChurn(windowActivity),
    windowMeasured: !windowGap, contributors: [...contributors].filter(([p]) => sourcePaths.has(p)), touches: touches && packTouches(touches) };
  // When contributor evidence is measured, another author's activity can affect quiet paths.
  // Changing window availability can also add or remove attributes on any historic path.
  const changedPaths = extension && !unreadable && Boolean(windowGap) === Boolean(previousStats?.window_gap)
    && (!collectAuthors || (contributorGap && previousStats?.contributor_gap))
    ? new Set(delta.flatMap((c) => c.files.filter((f) => sourcePaths.has(f.path)).map((f) => f.path)))
    : null;
  return { snapshot, aggregate: { total, window: activity, contributors, touches }, commits, keepCommitBatches,
    changes: unmeasured ? null : cc.changes, stats, changedPaths };
}

// The most facts a projection's change adds, drops or recounts for it to narrow what it merges again (prepareProjection).
const SMALL_CHANGE = 20000;
// A change to more than 1/BULK_SHARE of the facts (and more than SMALL_CHANGE) is projected again whole (projectBulk).
// At 538k edges, a change to 56% of the facts took half the time it took incrementally.
const BULK_SHARE = 4;
// SQLite's page caches in a bulk projection (KiB): larger ones were no faster, and raised its peak above linking's.
const BULK_CACHE_KIB = 32 * 1024;
const BULK_TEMP_CACHE_KIB = 16 * 1024;
// SQLite's page cache while a projection writes (KiB): at 538k edges 64 MiB halved the system time of
// projection and took a third off its wall time; 256 MiB did no better (#622).
const PROJECTION_CACHE_KIB = 64 * 1024;
const PLACEHOLDER_TYPE = (id) => {
  const t = id.slice(0, id.indexOf(':'));
  return t !== 'constant' && NODE_TYPES.has(t) ? t : null; // a constant exists only if its adapter kept it (the cap)
};

// The node and edge counts of a generation (#145): counting a large graph's rows took seconds on every map.
const COUNTS = 'projection:counts';

const labelOf = (sources) => {
  if (sources.some((s) => s.contradicts?.length)) return 'contradicted';
  const kinds = new Set(sources.map((s) => s.source_type));
  if (kinds.size === 1 && kinds.has('inference')) return 'inferred';
  kinds.delete('inference');
  return kinds.size >= 2 ? 'corroborated' : 'observed';
};

/**
 * Bring the facts, nodes and edges tables to this fact set, writing only what differs.
 * Facts are matched by id and a signature of their content; nodes and edges merge several
 * facts, so only those a changed (inserted, updated or deleted) fact touches are recomputed
 * and compared with their stored rows. With nothing changed the tables are not written and
 * the generation stays; otherwise it advances. The result is the one a full rewrite gives
 * (spec §10.3): corroborated when independent source types agree, inferred when every source
 * is inference, contradicted when any fact declares a contradiction.
 */
export function project(ctx, input, options) {
  const versions = new Map();
  const result = projectFacts(ctx, bareInput(input, versions), options);
  saveExtractorVersions(ctx.store, versions);
  return result;
}

/**
 * The projection input with each fact's extractor version taken off and noted in `versions` (#622).
 * Each fact maps to one bare copy, so the projection's maps keyed by fact still see one object per fact.
 */
function bareInput(input, versions) {
  const copies = new WeakMap();
  const bare = (f) => {
    let b = copies.get(f);
    if (b) return b;
    b = bareFact(f);
    if (b !== f) versions.set(b.provenance.extractor, f.provenance.extractor.slice(b.provenance.extractor.length));
    copies.set(f, b);
    return b;
  };
  const each = (facts) => ({ *[Symbol.iterator]() { for (const f of facts) yield bare(f); } });
  if (Array.isArray(input)) return input.map(bare);
  const page = (p) => p && { ...p, facts: () => p.facts().map(bare) };
  const pages = (all) => all && {
    size: all.size,
    has: (path) => all.has(path),
    keys: () => all.keys(),
    get: (path) => page(all.get(path)),
    *[Symbol.iterator]() { for (const [path, p] of all) yield [path, page(p)]; },
  };
  return { ...input, sections: input.sections.map((s) => ({ ...s, pages: pages(s.pages), rest: s.rest && each(s.rest) })) };
}

function projectFacts(ctx, input, options) {
  const { store } = ctx;
  const prior = store.meta('generation');
  const rebind = Boolean(options.staged && prior !== null && store.meta(FACT_REBIND));
  if (rebind || (options.staged && prior === null
      && !store.get('SELECT 1 FROM fact_lookup UNION ALL SELECT 1 FROM node_rows UNION ALL SELECT 1 FROM edge_rows LIMIT 1'))) {
    return projectWhole(store, input, options, rebind);
  }
  compactPriorRuns(store);
  // A large change updates rows all over the fact and graph tables, one statement each. In the
  // default 2 MiB page cache each of them evicts, spills and reads again pages the next one needs (#622).
  const cacheSize = store.get('PRAGMA main.cache_size').cache_size;
  store.db.exec(`PRAGMA main.cache_size=-${PROJECTION_CACHE_KIB}`);
  try {
    const prepare = () => prepareProjection(store, input, options);
    // Run IDs, duplicate counts and digests must all describe one generation.
    // Plan under a read snapshot; another map can publish while we are planning.
    const plan = store.tx(prepare, { deferred: true });
    const current = () => (store.meta('generation') !== plan.gen0 || store.meta(KEYS_STAMP) !== plan.stamp ? prepare() : plan);
    if (plan.bulk) return projectBulk(store, () => projectWhole(store, input, options, true, current().known));
    return store.tx(() => {
      const now = current();
      return now.bulk ? projectWhole(store, input, options, true, now.known) : now.publish();
    });
  } finally {
    store.db.exec(`PRAGMA main.cache_size=${cacheSize}`);
  }
}

/** Every fact merged again in sorted order (cold-projection.mjs); `rebind` compares each row with the stored one. */
function projectWhole(store, input, options, rebind, known = null) {
  const prior = store.meta('generation');
  const next = Number(prior) + 1;
  options.commitEvidence?.();
  const sections = Array.isArray(input) ? { epoch: '', sections: [{ id: '', pages: null, rest: input }] } : input;
  const projected = projectCold(store, sections, {
    generation: next, labelOf, placeholderType: PLACEHOLDER_TYPE, rebind, known,
    payloads: factPageWriter(store, { ...options, generation: next, stagedRebind: rebind }),
  });
  const changed = projected.changed ?? true;
  const generation = changed ? next : Number(prior);
  const counts = { generation, nodes: store.get('SELECT COUNT(*) AS n FROM nodes').n, edges: store.get('SELECT COUNT(*) AS n FROM edge_rows').n };
  store.meta('generation', generation);
  store.meta(COUNTS, JSON.stringify(counts));
  store.meta('mapped_commit', options.commit ?? '');
  store.meta('mapped_at', options.observedAt);
  return { ...projected, ...counts, from: prior === null ? null : Number(prior), changed };
}

// A change to most facts is merged again whole: sorted on disk and compared set-based, in bounded memory (#622).
// Its temporary tables go to a file (SQLite switches that only outside a transaction; a staged map's already do).
function projectBulk(store, write) {
  const outside = !store.depth;
  const temp = store.get('PRAGMA temp_store').temp_store;
  const tempCache = store.get('PRAGMA temp.cache_size').cache_size;
  if (outside) store.db.exec('PRAGMA temp_store=FILE');
  store.db.exec(`PRAGMA main.cache_size=-${BULK_CACHE_KIB}; PRAGMA temp.cache_size=-${BULK_TEMP_CACHE_KIB}`);
  try {
    return store.tx(write);
  } finally {
    if (outside) store.db.exec(`PRAGMA temp_store=${temp}`);
    store.db.exec(`PRAGMA temp.cache_size=${tempCache}`);
  }
}

function prepareProjection(store, input, { commit, observedAt, commitEvidence }) {
  const stamp = store.meta(KEYS_STAMP);
  const gen0 = store.meta('generation');
  const generation0 = Number(gen0 ?? 0);
  const runs = projectionChanges(store, input, gen0, stamp, (changed, count) => changed > SMALL_CHANGE && changed * BULK_SHARE > count);
  if (runs.bulk) return { gen0, stamp, bulk: true, known: runs.known };
  const { fresh, staleIds, recount, matched } = runs;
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
  for (const { f } of fresh) touch(f.kind, f.kind === 'node' ? f.id : f.from, f.type, f.to);
  const getStale = store.db.prepare('SELECT kind, subject, predicate, object FROM facts_by_key WHERE id_key=?');
  for (const id of [...staleIds, ...recount]) {
    const r = getStale.get(factIdKey(id));
    if (r) touch(r.kind, r.subject, r.predicate, r.object);
  }
  const changed = Boolean(fresh.length || staleIds.length || recount.length);
  // Counted again when the kept counts are not this generation's (another release wrote it).
  let counts = null;
  try { counts = JSON.parse(store.meta(COUNTS) ?? 'null'); } catch { /* counted below */ }
  if (counts?.generation !== generation0) counts = null;
  const count = (generation) => ({ generation, nodes: store.get('SELECT COUNT(*) AS n FROM nodes').n, edges: store.get('SELECT COUNT(*) AS n FROM edge_rows').n });
  if (!changed) {
    return { gen0, stamp, publish() {
      commitEvidence?.();
      runs.save(generation0, factPageWriter(store, { generation: generation0, observedAt, commit }));
      if (!counts) store.meta(COUNTS, JSON.stringify((counts = count(generation0))));
      store.meta('mapped_commit', commit ?? '');
      store.meta('mapped_at', observedAt);
      return { generation: generation0, changed: false, hashed: runs.hashed, matched, metadataChunks: runs.metadataChunks, pages: runs.pages, facts: runs.count, nodes: counts.nodes, edges: counts.edges };
    } };
  }
  const generation = generation0 + 1;

  const invalidEnd = (id) => !PLACEHOLDER_TYPE(id); // an edge to one exists only while a real node does
  const stale = new Set(staleIds);
  // An edge into a touched node of that kind comes and goes with it: its evidence on unread pages is found by target.
  const into = store.db.prepare(`SELECT id, subject, predicate FROM facts_by_key WHERE object_key=${edgeNameId} AND kind = 'edge'`);
  // The narrowing below (#145) spares a small change reading every page of a project; a larger one (short of a bulk
  // projection) merges as before, without its lookups per node and edge or what they hold in memory.
  const small = fresh.length + staleIds.length + recount.length <= SMALL_CHANGE;
  // A node that was real and stays so (a fresh fact states it) keeps the edges into it: reading them again would read
  // every page holding such an edge's source, every file of a project for its CONTAINS edge.
  const stated = new Set(small ? fresh.filter(({ f }) => f.kind === 'node').map(({ f }) => f.id) : []);
  const real = store.db.prepare(`SELECT 1 AS ok FROM nodes WHERE ${textBind('id')}`);
  for (const id of [...touchedNodes]) if (invalidEnd(id) && !(stated.has(id) && real.get(id))) for (const r of into.all(id)) if (!stale.has(r.id)) touch('edge', r.subject, r.predicate, id);
  // Pass 2: merge the facts of every touched node and edge, in fact order (the merge depends on it).
  const nodes = new Map();
  const edges = new Map();
  const referenced = new Set(); // ids in `recheck` some edge fact (touched or not) still names
  // Nodes to rebuild and compare: the touched ones, and the ends of touched edges whose placeholder may come or go.
  // A real node no fact of which changed keeps its row whatever its edges do.
  const PLACEHOLDER = canonicalJSON({ placeholder: true });
  const rowAttrs = store.db.prepare(`SELECT attrs FROM nodes WHERE ${textBind('id')}`);
  const recheck = new Set([...touchedNodes, ...(small ? [...ends].filter((id) => touchedNodes.has(id) || (rowAttrs.get(id)?.attrs ?? PLACEHOLDER) === PLACEHOLDER) : ends)]);
  const touchedFrom = new Set([...touchedEdges.values()].map(([, from]) => from));
  // A source whose few touched edges have all their facts on pages read anyway needs no page listing it (projection-runs `each`).
  const edgeFacts = store.db.prepare(`SELECT id FROM facts_by_key WHERE object_key=${edgeNameId} AND subject_key=${edgeNameId} AND predicate = ? AND kind = 'edge'`);
  const near = new Set();
  if (small) {
    for (const [from, list] of Map.groupBy([...touchedEdges.values()], ([, f]) => f)) {
      if (!recheck.has(from) && list.length <= 64 && list.every(([type, , to]) => edgeFacts.all(to, from, type).every((r) => runs.lone(r.id)))) near.add(from);
    }
  }
  runs.each(new Set([...recheck, ...touchedFrom]), (f, key) => {
    if (f.kind === 'node') {
      if (!recheck.has(f.id)) return;
      let n = nodes.get(f.id);
      if (!n) nodes.set(f.id, (n = { id: f.id, type: f.type, name: f.name, path: f.path, attrs: {}, sources: [], fact_ids: [] }));
      Object.assign(n.attrs, f.attrs);
      if (!n.path && f.path) n.path = f.path;
      n.sources.push(f.provenance);
      n.fact_ids.push(key().slice(0, ID_LEN));
    } else {
      if (recheck.has(f.from)) referenced.add(f.from);
      if (recheck.has(f.to)) referenced.add(f.to);
      if (!touchedFrom.has(f.from) && !touchedNodes.has(f.from) && !touchedNodes.has(f.to)) return; // the common case, without building an id
      const eid = edgeId(f.type, f.from, f.to);
      if (!touchedEdges.has(eid) && !(touchedNodes.has(f.from) && invalidEnd(f.from)) && !(touchedNodes.has(f.to) && invalidEnd(f.to))) return;
      let e = edges.get(eid);
      if (!e) edges.set(eid, (e = { id: eid, type: f.type, from: f.from, to: f.to, attrs: {}, sources: [], fact_ids: [] }));
      const count = (e.attrs.count ?? 0) + (f.attrs?.count ?? 1);
      Object.assign(e.attrs, f.attrs, { count });
      e.sources.push(f.provenance);
      e.fact_ids.push(key().slice(0, ID_LEN));
    }
  }, near);
  // An edge into a node from a page not read names it in the facts table.
  for (const id of recheck) {
    if (nodes.has(id) || referenced.has(id) || !PLACEHOLDER_TYPE(id)) continue;
    for (const r of into.all(id)) if (!stale.has(r.id)) { referenced.add(id); break; }
  }
  const db = store.db;
  const getNode = db.prepare(`SELECT * FROM nodes WHERE ${textBind('id')}`);
  const putNode = db.prepare('INSERT OR REPLACE INTO nodes(id, type, name, path, attrs, label, fact_ids) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const exists = db.prepare(`SELECT 1 AS ok FROM nodes WHERE ${textBind('id')}`);
  let dn = 0; // nodes and edges added less those deleted
  let de = 0;
  const delta = { nodes: new Map(), edges: [] }; // rows written or deleted, with before and after values for derived facts
  return { gen0, stamp, publish() {
    commitEvidence?.();
    const removed = [];
    const delFact = db.prepare('DELETE FROM fact_lookup WHERE id_key = ? RETURNING subject_key,object_key');
    for (const id of staleIds) {
      const row = delFact.get(factIdKey(id));
      if (row) removed.push(row.subject_key, row.object_key);
    }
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
        if (have) { store.run(`DELETE FROM nodes WHERE ${textBind('id')}`, id); delta.nodes.set(id, [have, null]); dn--; }
      } else if (!have || have.type !== want.type || have.name !== want.name || have.path !== want.path || have.attrs !== want.attrs || have.label !== want.label || have.fact_ids !== want.fact_ids) {
        putNode.run(id, want.type, want.name, want.path, want.attrs, want.label, want.fact_ids);
        delta.nodes.set(id, [have ?? null, want]);
        if (!have) dn++;
      }
    }
    // Edges: those a changed fact touched, and those to a real node with an unprefixed id that came or went.
    const attributeKeys = graphAttributeKeys(db, fresh, edges, nodes);
    const writer = edgeWriter(db, attributeKeys, pagedGraphName);
    for (const n of removed) writer.forgetName(n);
    for (const eid of new Set([...touchedEdges.keys(), ...edges.keys()])) {
      const e = edges.get(eid);
      const [type, from, to] = e ? [e.type, e.from, e.to] : touchedEdges.get(eid);
      const have = writer.get(from, type, to);
      if (!e || !exists.get(e.from) || !exists.get(e.to)) {
        if (have) { writer.delete(from, type, to); delta.edges.push([type, from, to, have.attrs, null]); de--; }
        continue;
      }
      const want = { type: e.type, src: e.from, dst: e.to, attrs: canonicalJSON(e.attrs), label: labelOf(e.sources), fact_ids: JSON.stringify(e.fact_ids.slice(0, 50)) };
      if (!have || have.attrs !== want.attrs || have.label !== want.label || have.fact_ids !== want.fact_ids) {
        writer.put(want);
        delta.edges.push([type, from, to, have?.attrs ?? null, want.attrs]);
        if (!have) de++;
      }
    }
    runs.save(generation, factPageWriter(store, { generation, observedAt, commit }));
    writer.prune();
    store.meta('generation', generation);
    counts = counts ? { generation, nodes: counts.nodes + dn, edges: counts.edges + de } : count(generation);
    store.meta(COUNTS, JSON.stringify(counts));
    store.meta('mapped_commit', commit ?? '');
    store.meta('mapped_at', observedAt);
    return { generation, from: generation0, delta, changed: true, narrowed: small, hashed: runs.hashed, matched, metadataChunks: runs.metadataChunks, pages: runs.pages, facts: runs.count, nodes: counts.nodes, edges: counts.edges };
  } };
}

/** Instrumented entry point (spec §27); a no-op span when telemetry is disabled. */
export async function mapRepository(ctx, opts) {
  const { withSpan } = await import('../telemetry/otel.mjs');
  return withSpan('map', {}, async () => {
    let staged, result, cleanupMs;
    try {
      result = await mapRepositoryInner(ctx, opts, (files) => {
        if (!usesMapStaging(ctx.store, opts, files)) return null;
        const incremental = !opts.full && Boolean(ctx.store.meta('generation'));
        staged = mapStaging(ctx.store, { incremental });
        return staged;
      });
    } finally {
      if (staged) {
        const start = performance.now();
        staged.close();
        cleanupMs = Math.round(performance.now() - start);
      }
    }
    if (staged) result.staging_cleanup_ms = cleanupMs;
    if (result.unchanged) opts.onPhase?.('cleanup');
    ctx.store.compact();
    return result;
  });
}
