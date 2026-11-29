// Each incremental linker publishes its own result and the exact input snapshot it used.
// Linkers in the same map share the snapshot, but can have different previous snapshots
// after a partial map. A missing artifact means that linker must recompute its result.
import { randomUUID } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { casDrop, casGet, casPut } from '../state/cas.mjs';
import { readExtraction, storedExtractions } from '../state/extraction-cache.mjs';
import { encodeCacheJSON, putCacheJSON, readCacheJSON } from './cache-json.mjs';
import { linkFileCache } from './link-file-cache.mjs';

const INPUTS_LABEL = 'link.inputs.v3';
const compress = { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } };

// changed includes additions, removals, reclassifications and files freshly extracted
// in this run. A null set requests a full link. previous and files() belong to the
// same publication. A linker can stage data with save()/saveFiles(), and the mapper
// commits it only after that linker succeeds.
export function linkStates(ctx, key, { perFile, filesByPath, extractedPaths, staleRows }) {
  const { store } = ctx;
  const diffs = new Map();
  let signatures, packed;
  function inputs() {
    if (signatures) return signatures;
    signatures = Object.create(null);
    for (const path of perFile.keys()) {
      const f = filesByPath.get(path);
      signatures[path] = f ? `${f.blob}|${f.kind}|${f.is_test ? 1 : 0}|${f.context ? 1 : 0}` : '';
    }
    return signatures;
  }
  function changedSince(ref) {
    if (!diffs.has(ref)) {
      const prev = JSON.parse(brotliDecompressSync(casGet(ctx, ref)));
      const current = inputs();
      const paths = new Set(extractedPaths);
      for (const path of perFile.keys()) if (current[path] !== prev[path]) paths.add(path);
      for (const path of Object.keys(prev)) if (!Object.hasOwn(current, path)) paths.add(path);
      diffs.set(ref, paths);
    }
    // Adapter code owns its copy of the set.
    return new Set(diffs.get(ref));
  }
  return function forAdapter(id) {
    const metaKey = `link:${id}`;
    const label = `link.${id}`;
    const fileCache = linkFileCache(store, id, key);
    let loaded = false, stamp, stored, previous = null, changed = null;
    function load() {
      if (loaded) return;
      loaded = true;
      stamp = store.meta(metaKey);
      try {
        stored = JSON.parse(stamp ?? 'null');
        if (stored?.key !== key) return;
        const state = readCacheJSON(ctx, stored.ref);
        if (state.adapter !== id) return;
        if (!stored.fileRevision) changed = changedSince(stored.inputs);
        previous = state.data;
      } catch { /* missing or unreadable cache: link in full */ }
    }
    let next, nextFiles, trackChanges = true;
    return {
      files() {
        load();
        return previous !== null ? fileCache.read(metaKey, stamp) : new Map();
      },
      saveFiles(entries) { nextFiles = entries; },
      get changed() { load(); return changed; },
      get previous() { load(); return previous; },
      previousFacts(path) {
        load();
        const rows = staleRows.get(path);
        if (rows) return rows.flatMap(readExtraction);
        return perFile.has(path) ? [] : [...storedExtractions(store, path)].flatMap(([, facts]) => facts);
      },
      // A linker that validates each result against its own inputs can omit the
      // repository-wide file snapshot. Its pages still share one atomic publication.
      save(data, options) { next = data; trackChanges = options?.trackChanges !== false; },
      commit() {
        if (next === undefined) return;
        load();
        if (trackChanges) packed ??= brotliCompressSync(Buffer.from(JSON.stringify(inputs())), compress);
        const data = encodeCacheJSON({ adapter: id, data: next });
        const published = store.tx(() => {
          if (store.meta(metaKey) !== stamp) return null;
          if (nextFiles) fileCache.write(nextFiles, inputs());
          // Another map can retire a shared blob between two linker commits. Ensure it
          // exists under the writer lock each time we publish a reference to it.
          const inputRef = trackChanges ? casPut(ctx, packed, { label: INPUTS_LABEL }) : null;
          const ref = putCacheJSON(ctx, data, label);
          // The data and layout can be identical while individual pages change.
          const version = trackChanges ? { inputs: inputRef } : { fileRevision: randomUUID() };
          store.meta(metaKey, JSON.stringify({ key, ref, ...version }));
          return { ref, inputRef };
        });
        if (!published || !stored) return;
        // Retire old refs after commit, under a writer lock. casDrop preserves blobs
        // another linker's current metadata still references.
        store.tx(() => {
          if (stored.ref && stored.ref !== published.ref) casDrop(ctx, stored.ref, label);
          if (stored.inputs && stored.inputs !== published.inputRef) casDrop(ctx, stored.inputs, INPUTS_LABEL);
        });
      },
    };
  };
}
