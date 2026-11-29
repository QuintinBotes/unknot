// Each incremental linker publishes its own result and the exact input snapshot it used.
// Linkers in the same map share the snapshot, but can have different previous snapshots
// after a partial map. A missing artifact means that linker must recompute its result.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { casDrop, casGet, casPut } from '../state/cas.mjs';
import { readExtraction, storedExtractions } from '../state/extraction-cache.mjs';
import { cacheJSONBytes, packCacheJSON, putCacheJSON } from './cache-json.mjs';
import { linkFileCache } from './link-file-cache.mjs';

// Bound the extra memory retained until publication when a linker can reuse a compressed state.
const MAX_REUSE_BYTES = 8 * 1024 * 1024;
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
    let reusable;
    function load() {
      if (loaded) return;
      loaded = true;
      stamp = store.meta(metaKey);
      try {
        stored = JSON.parse(stamp ?? 'null');
        if (stored?.key !== key) return;
        const bytes = casGet(ctx, stored.ref);
        const json = cacheJSONBytes(bytes);
        const state = JSON.parse(json.toString('utf8'));
        if (state.adapter !== id) return;
        changed = changedSince(stored.inputs);
        previous = state.data;
        if (json !== bytes && json.length + bytes.length <= MAX_REUSE_BYTES) reusable = { json, bytes };
      } catch { /* missing or unreadable cache: link in full */ }
    }
    let next, nextFiles;
    return {
      files() {
        load();
        return changed ? fileCache.read(metaKey, stamp) : new Map();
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
      save(data) { next = data; },
      commit() {
        if (next === undefined) return;
        load();
        packed ??= brotliCompressSync(Buffer.from(JSON.stringify(inputs())), compress);
        const json = Buffer.from(JSON.stringify({ adapter: id, data: next }));
        const data = reusable?.json.equals(json) ? reusable.bytes : packCacheJSON(json);
        const published = store.tx(() => {
          if (store.meta(metaKey) !== stamp) return null;
          if (nextFiles) fileCache.write(nextFiles, inputs());
          // Another map can retire a shared blob between two linker commits. Ensure it
          // exists under the writer lock each time we publish a reference to it.
          const inputRef = casPut(ctx, packed, { label: INPUTS_LABEL });
          const ref = putCacheJSON(ctx, data, label);
          store.meta(metaKey, JSON.stringify({ key, ref, inputs: inputRef }));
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
