// Each incremental linker publishes its own result and the exact input snapshot it used.
// Linkers in the same map share the snapshot, but can have different previous snapshots
// after a partial map. A missing artifact means that linker must recompute its result.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { sha256 } from '../core/canonical.mjs';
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
    let next, nextFiles, nextRefs, selective = false, published = null;
    return {
      files() {
        load();
        selective = Boolean(changed);
        return changed ? fileCache.read(metaKey, stamp) : new Map();
      },
      saveFiles(entries) { nextFiles = entries; },
      // link_refs (#145): the paths, and `dir/` probes, each kept file's link read. The files whose
      // link read any of `keys` in the previous publication, or null to link everything (no rows,
      // or another map published meanwhile).
      refsTo(keys) {
        load();
        try {
          if (!store.get('SELECT 1 AS x FROM link_refs WHERE adapter=? LIMIT 1', id)) return null;
          const q = store.db.prepare('SELECT from_p FROM link_refs WHERE adapter=? AND to_p=? AND EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?)');
          const from = new Set();
          for (const k of keys) for (const r of q.all(id, k, metaKey, stamp)) from.add(r.from_p);
          return store.meta(metaKey) === stamp ? from : null;
        } catch {
          return null;
        }
      },
      saveRefs(entries) { nextRefs = entries; },
      get changed() { load(); return changed; },
      // The files linked again (null: all of them), and the publication their kept results came from
      // and the one this link made (null when another map published meanwhile): what projection reuses (#145 M4).
      get relinked() { return selective ? new Set(nextFiles?.keys() ?? []) : null; },
      get stamps() { return { was: stamp ?? null, now: published }; },
      get previous() { load(); return previous; },
      previousFacts(path) {
        load();
        const rows = staleRows.get(path);
        if (rows) return rows.flatMap(readExtraction);
        return perFile.has(path) ? [] : [...storedExtractions(store, path)].flatMap(([, facts]) => facts);
      },
      save(data) { next = data; },
      commit() {
        if (next === undefined) {
          published = loaded ? stamp ?? null : null;
          return;
        }
        load();
        packed ??= brotliCompressSync(Buffer.from(JSON.stringify(inputs())), compress);
        const json = Buffer.from(JSON.stringify({ adapter: id, data: next }));
        const data = reusable?.json.equals(json) ? reusable.bytes : packCacheJSON(json);
        const done = store.tx(() => {
          if (store.meta(metaKey) !== stamp) return null;
          if (nextFiles) fileCache.write(nextFiles, inputs());
          if (nextRefs) writeRefs(store, id, nextRefs, selective ? new Set([...changed, ...nextRefs.keys()]) : null);
          // Another map can retire a shared blob between two linker commits. Ensure it
          // exists under the writer lock each time we publish a reference to it.
          const inputRef = casPut(ctx, packed, { label: INPUTS_LABEL });
          const ref = putCacheJSON(ctx, data, label);
          store.meta(metaKey, JSON.stringify({ key, ref, inputs: inputRef }));
          return { ref, inputRef };
        });
        published = done ? store.meta(metaKey) : null;
        if (!done || !stored) return;
        // Retire old refs after commit, under a writer lock. casDrop preserves blobs
        // another linker's current metadata still references.
        store.tx(() => {
          if (stored.ref && stored.ref !== done.ref) casDrop(ctx, stored.ref, label);
          if (stored.inputs && stored.inputs !== done.inputRef) casDrop(ctx, stored.inputs, INPUTS_LABEL);
        });
      },
    };
  };
}

// Replace the rows of `stale` paths (null: every row of the adapter) with `entries`.
function writeRefs(store, id, entries, stale) {
  if (!stale) store.run('DELETE FROM link_refs WHERE adapter=?', id);
  else {
    const drop = store.db.prepare('DELETE FROM link_refs WHERE adapter=? AND from_p=?');
    for (const p of stale) drop.run(id, p);
  }
  const put = store.db.prepare('INSERT OR IGNORE INTO link_refs(adapter, from_p, to_p) VALUES (?, ?, ?)');
  for (const [from, tos] of entries) for (const to of tos) put.run(id, from, to);
}

/** directory -> signature of the paths in it: where files came or went since the last link. */
export function directories(paths) {
  const names = new Map();
  for (const p of paths) {
    const d = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    (names.get(d) ?? names.set(d, []).get(d)).push(p);
  }
  const out = {};
  for (const [d, ps] of names) out[d] = sha256(ps.sort().join('\0')).slice(0, 16);
  return out;
}

// A kept edge as a row: what prov() and edgeFact always set (the extractor, empty scope and
// contradictions, the file's own module as source, the file's own path in `path:line`) is left out.
const lineOf = (ref, path) => (ref?.startsWith(`${path}:`) && /^\d+$/.test(ref.slice(path.length + 1)) ? Number(ref.slice(path.length + 1)) : ref);
export const packFact = (f, path, extractor) => (f.kind === 'edge' && f.provenance.extractor === extractor && !f.provenance.scope.length && !f.provenance.contradicts.length
  ? [f.type, f.from === `module:${path}` ? 0 : f.from, f.to, f.attrs, f.provenance.source_type, lineOf(f.provenance.source_ref, path), f.provenance.confidence]
  : f);
export const unpackFact = (e, path, extractor) => (Array.isArray(e)
  ? { kind: 'edge', type: e[0], from: e[1] === 0 ? `module:${path}` : e[1], to: e[2], attrs: e[3], provenance: { source_type: e[4], source_ref: typeof e[5] === 'number' ? `${path}:${e[5]}` : e[5], extractor, confidence: e[6], scope: [], contradicts: [] } }
  : e);
