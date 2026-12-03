// Each incremental linker publishes its own result and the exact input snapshot it used.
// Linkers in the same map share the snapshot, but can have different previous snapshots
// after a partial map. A missing artifact means that linker must recompute its result.
import { storePathId, textBind } from '../state/dictionary-keys.mjs';
import { brotliDecompressSync } from 'node:zlib';
import { BoundedMap } from '../core/bounded-map.mjs';
import { sha256 } from '../core/canonical.mjs';
import { casDrop, casGet, casPut } from '../state/cas.mjs';
import { readExtraction, storedExtractions } from '../state/extraction-cache.mjs';
import { writeRefGroups } from '../state/link-refs.mjs';
import { UNUSED_PATH } from '../state/store-keys.mjs';
import { cacheJSONBytes, packCacheJSON, putCacheJSON } from './cache-json.mjs';
import { linkFileCache } from './link-file-cache.mjs';

// Bound the extra memory retained until publication when a linker can reuse a compressed state.
const MAX_REUSE_BYTES = 8 * 1024 * 1024;
const INPUTS_LABEL = 'link.inputs.v3';

function keptReader(cache, key, stamp, publication) {
  return (path) => publication.committed && !publication.stamp
    ? undefined : cache.get(path, key, publication.committed ? publication.stamp : stamp);
}

// Projection pages retain the keyed reader and decoder. Once a linker returns,
// its index and the other files it read can be collected.
export function keptPage(get, id, path, decode) {
  return () => {
    const row = get(path);
    if (row === undefined) throw new Error(`the kept ${id} link of ${path} changed during the map: map again`);
    return decode(row, path);
  };
}

/** A linker's newly linked pages overlay the previous publication without opening its rows. */
export function linkedPages(fresh, kept, changed, id, decode) {
  const carried = (path, count) => count > 0 && !changed.has(path);
  return {
    fresh,
    get size() {
      let n = fresh.size;
      for (const [path, count] of kept.index) if (carried(path, count)) n++;
      return n;
    },
    get(path) {
      return fresh.get(path) ?? (carried(path, kept.index.get(path)) ? keptPage(kept.get, id, path, decode) : undefined);
    },
    *keys() {
      const paths = [...fresh.keys()];
      for (const [path, count] of kept.index) if (carried(path, count)) paths.push(path);
      yield* paths.sort(cmp);
    },
    *values() { for (const path of this.keys()) yield this.get(path); },
    *[Symbol.iterator]() { for (const path of this.keys()) yield [path, this.get(path)]; },
  };
}

// changed includes additions, removals, reclassifications and files freshly extracted
// in this run. A null set requests a full link. previous and files() belong to the
// same publication. A linker can stage data with save()/saveFiles(), and the mapper
// commits it only after that linker succeeds.
export function linkStates(ctx, key, { perFile, filesByPath, extractedPaths, staleRows, staged }) {
  const { store } = ctx;
  const diffs = new Map();
  const before = new Map(); // inputs ref → the signatures it holds
  let signatures, packed;
  function inputs(visit) {
    if (signatures) return signatures;
    signatures = Object.create(null);
    for (const path of perFile.keys()) {
      const f = filesByPath.get(path);
      signatures[path] = f ? `${f.blob}|${f.kind}|${f.is_test ? 1 : 0}|${f.context ? 1 : 0}` : '';
      visit?.(path, signatures[path]);
    }
    return signatures;
  }
  function changedSince(ref, format) {
    if (!diffs.has(ref)) {
      const bytes = casGet(ctx, ref);
      const prev = JSON.parse(format === 1 ? cacheJSONBytes(bytes) : brotliDecompressSync(bytes));
      before.set(ref, prev);
      const paths = new Set(extractedPaths);
      const check = (path, sig) => { if (sig !== prev[path]) paths.add(path); };
      if (signatures) for (const path of perFile.keys()) check(path, signatures[path]);
      const current = inputs(check);
      for (const path of Object.keys(prev)) if (!Object.hasOwn(current, path)) paths.add(path);
      diffs.set(ref, paths);
    }
    // Adapter code owns its copy of the set.
    return new Set(diffs.get(ref));
  }
  return function forAdapter(id, { single = id === 'inputs', indexed = false } = {}) {
    const metaKey = `link:${id}`;
    const label = `link.${id}`;
    const fileCache = linkFileCache(store, id, key);
    let summaryCache;
    const summaries = () => (summaryCache ??= linkFileCache(store, id + ':summaries', key));
    let loaded = false, stamp, stored, previous = null, changed = null;
    let reusable, pageIndex;
    const indexOf = () => (pageIndex ??= fileCache.single.index(metaKey, stamp));
    function load() {
      if (loaded) return;
      loaded = true;
      stamp = store.meta(metaKey);
      try {
        stored = JSON.parse(stamp ?? 'null');
        if ((staged && !staged.incremental) || stored?.key !== key) return;
        const bytes = casGet(ctx, stored.ref);
        const json = cacheJSONBytes(bytes);
        const state = JSON.parse(json.toString('utf8'));
        if (state.adapter !== id) return;
        changed = changedSince(stored.inputs, stored.inputsFormat);
        previous = state.data;
        if (indexed && state.pages) pageIndex = new Map(state.pages);
        if (json !== bytes && json.length + bytes.length <= MAX_REUSE_BYTES) reusable = { json, bytes };
      } catch { /* missing or unreadable cache: link in full */ }
    }
    let next, nextFiles, nextCounts, nextRefs, nextSummaries, replaceSummaries;
    let refReaders;
    let selective = false;
    const publication = { stamp: null, committed: false };
    const singleUsable = () => stored?.single === true || fileCache.single.usable();
    return {
      // Summary chunks and link results belong to the same publication.
      summaries(destination) {
        load();
        if (!changed) return new Map();
        if (!destination) return summaries().read(metaKey, stamp);
        for (const [path, data] of summaries().entries(metaKey, stamp)) destination.set(path, data);
        return destination;
      },
      saveSummaries(entries, replace) { nextSummaries = entries; replaceSummaries = replace; },
      files({ stream = false } = {}) {
        load();
        // Rows of another layout than `single` asks for are rewritten whole.
        selective = Boolean(changed) && (!single || singleUsable());
        if (!selective) return new Map();
        return stream ? fileCache.entries(metaKey, stamp) : fileCache.read(metaKey, stamp);
      },
      saveFiles(entries, counts) { nextFiles = entries; nextCounts = counts; },
      // A full replacement also drops old adapter-owned rows that are not source paths.
      resetFiles() { selective = false; },
      // One-row-per-file results (`single`, #145 M4): `index` maps each kept file to its page's fact count,
      // `get(path)` reads one. Null when they cannot be reused; asking for them links selectively.
      kept() {
        load();
        if (!changed || !single || !singleUsable()) return null;
        selective = true;
        // Read after commit too (projection): the rows of files not linked again stay, under the stamp published.
        // `index` reads every row's count: built only when asked for.
        return {
          get index() { return indexOf(); },
          get: keptReader(fileCache.single, metaKey, stamp, publication),
        };
      },
      // link_refs (#145): the paths, and `dir/` probes, each kept file's link read. The files whose
      // link read any of `keys` in the previous publication, or null to link everything (no rows,
      // or another map published meanwhile).
      refsTo(keys) {
        load();
        try {
          if (!store.get(`SELECT 1 AS x FROM link_ref_groups WHERE path=${storePathId} AND adapter=${KEY_ID}`, '', id)) return null;
          refReaders ??= store.db.prepare(`SELECT f.path AS from_p FROM link_ref_dependents r
            CROSS JOIN json_each(unknot_ref_ids(r.refs)) ids CROSS JOIN store_paths f ON f.id=ids.value
            WHERE r.path=${storePathId} AND r.adapter=${KEY_ID} AND EXISTS (SELECT 1 FROM meta WHERE key=? AND value=?)`);
          const from = new Set();
          for (const k of keys) for (const r of refReaders.iterate(k, id, metaKey, stamp)) from.add(r.from_p);
          return store.meta(metaKey) === stamp ? from : null;
        } catch {
          return null;
        }
      },
      saveRefs(entries) { nextRefs = entries; },
      get changed() { load(); return changed; },
      // Whether `path`'s census entry other than its blob (kind, test, context) is the one the last publication read (#569).
      sameEntry(path) {
        load();
        const was = changed && before.get(stored.inputs)?.[path];
        const now = inputs()[path];
        return Boolean(was && now) && was.slice(was.indexOf('|')) === now.slice(now.indexOf('|'));
      },
      // The files linked again (null: all of them), and the publication their kept results came from
      // and the one this link made (null when another map published meanwhile): what projection reuses (#145 M4).
      get relinked() { return selective ? new Set([...changed, ...(nextFiles?.keys() ?? [])]) : null; },
      get stamps() { return { was: stamp ?? null, now: publication.stamp }; },
      get previous() { load(); return previous; },
      previousFacts(path) {
        load();
        const rows = staleRows.get(path);
        if (rows) return rows.flatMap(readExtraction);
        return perFile.has(path) ? [] : [...storedExtractions(store, path)].flatMap(([, facts]) => facts);
      },
      save(data) { next = data; },
      commit() {
        publication.committed = true;
        if (next === undefined) {
          publication.stamp = loaded ? stamp ?? null : null;
          return;
        }
        load();
        packed ??= packCacheJSON(Buffer.from(JSON.stringify(inputs())));
        let pages;
        if (indexed && nextFiles) {
          // Keep the index in the same publication as the results. Only the changed
          // paths' counts are replaced, so reading the index never scans the link rows.
          const index = selective ? new Map(indexOf()) : new Map();
          if (selective) for (const path of changed) index.delete(path);
          for (const path of nextFiles.keys()) index.set(path, nextCounts?.get(path) ?? 0);
          pages = [...index];
        }
        const json = Buffer.from(JSON.stringify({ adapter: id, data: next, pages }));
        const data = reusable?.json.equals(json) ? reusable.bytes : packCacheJSON(json);
        const writeSummaries = nextSummaries?.size || replaceSummaries;
        // The metadata must change even if only summary chunks changed.
        const summaryRevision = (stored?.summaryRevision ?? 0) + (writeSummaries ? 1 : 0);
        const done = store.tx(() => {
          if (store.meta(metaKey) !== stamp) return null;
          if (nextFiles && single) fileCache.single.write(nextFiles, nextCounts, selective ? new Set([...changed, ...nextFiles.keys()]) : null);
          else if (nextFiles) fileCache.write(nextFiles, inputs());
          if (writeSummaries) summaries().write(nextSummaries, inputs(), replaceSummaries);
          if (nextRefs) writeRefs(store, id, nextRefs, selective ? new Set([...changed, ...nextRefs.keys()]) : null, staged);
          // Another map can retire a shared blob between two linker commits. Ensure it
          // exists under the writer lock each time we publish a reference to it.
          const inputRef = casPut(ctx, packed, { label: INPUTS_LABEL });
          const ref = putCacheJSON(ctx, data, label);
          const nextStamp = JSON.stringify({
            key, ref, inputs: inputRef, inputsFormat: 1,
            ...(single && nextFiles && { single: true }),
            ...(summaryRevision && { summaryRevision }),
          });
          store.meta(metaKey, nextStamp);
          return { ref, inputRef, nextStamp };
        });
        publication.stamp = done?.nextStamp ?? null;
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

// link_refs holds interned ids (store-keys.mjs, #145 M5).
const KEY_ID = '(SELECT id FROM store_keys WHERE key=?)';

// Replace the rows of `stale` paths (null: every row of the adapter) with `entries`. The ids the
// replaced rows named are dropped afterwards when nothing names them any more.
function writeRefs(store, id, entries, stale, staged) {
  const { db } = store;
  db.prepare('INSERT OR IGNORE INTO store_keys(key) VALUES (?)').run(id);
  const adapter = db.prepare('SELECT id FROM store_keys WHERE key=?').get(id).id;
  const dropped = new Set();
  const add = db.prepare('INSERT INTO store_paths(path) VALUES (?)');
  const get = db.prepare(`SELECT id FROM store_paths WHERE ${textBind('path')}`);
  const ids = staged ? new BoundedMap(8192) : new Map();
  const idOf = (p, create = true) => {
    let n = ids.get(p);
    if (n === undefined) {
      n = get.get(p)?.id;
      if (n === undefined && create) n = add.run(p).lastInsertRowid;
      if (n !== undefined) ids.set(p, n);
    }
    return n;
  };
  writeRefGroups(store, adapter, entries, stale, idOf, dropped);
  const unused = db.prepare(`DELETE FROM store_paths WHERE id=? AND ${UNUSED_PATH}`);
  for (const n of dropped) unused.run(n);
}

// Bump when what linkInputs keeps per file changes.
const INPUTS_VERSION = 2;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * What each linker reads of each file (#145 M4), kept between maps so a re-map reads only the changed
 * files' facts. An adapter declares `linkInput`: `reads(f)` a fact its link reads, so the link sees only
 * the files with one (every file without it); `gate(f)` its link makes nothing unless some file has such a
 * fact; `copy` its link mutates nothing, so it gets just the facts it reads, as kept from the last map;
 * `own` its link reads the files its adapter extracted facts from (with those `reads` names); `part` only its own
 * facts of them, which it mutates only by drops it also registers (`finish`); `single` it keeps one result row per file;
 * `changed(incremental)` (with `reads`) the files changed since its own last result it can build on, which it reads
 * too, or null: it reads every file.
 * Predicates must not read attributes a linker drops. `state` is a linkStates entry; the result gives
 * each adapter's `factsByFile`, worked out when asked, after the linkers before it ran.
 */
export function linkInputs(state, perFile, adapters, staged, counts = { checked: 0, loaded: 0 }) {
  const specs = adapters.filter((a) => a.link && a.linkInput).map((a) => [a.id, a.linkInput]);
  if (!specs.length) return () => perFile.every();
  // Keep the path lists in the publication and the copied facts in keyed rows.
  // Updating the lists needs only changed paths. The row is read only if a linker asks for its copy.
  const v = sha256(JSON.stringify([INPUTS_VERSION, specs.map(([id, s]) => [id, String(s.reads ?? ''), String(s.gate ?? ''), Boolean(s.copy)])])).slice(0, 16);
  const previous = state.previous;
  const kept = previous?.v === v && state.kept();
  const changed = kept ? state.changed : null;
  const tagged = new Map(Object.entries(changed ? previous.tags : {}).map(([tag, paths]) => [tag, new Set(paths)]));
  const tag = (id, path) => (tagged.get(id) ?? tagged.set(id, new Set()).get(id)).add(path);
  const now = staged?.records('inputs') ?? new Map();
  if (!changed) state.resetFiles();
  for (const path of changed ?? perFile.keys()) {
    for (const paths of tagged.values()) paths.delete(path);
    if (!perFile.has(path)) continue;
    counts.checked++;
    const facts = perFile.get(path);
    let copies;
    for (const [id, spec] of specs) {
      if (spec.gate && facts.some(spec.gate)) tag(id + '!', path);
      if (!spec.reads) continue;
      if (spec.copy) {
        const picked = facts.filter(spec.reads);
        if (!picked.length) continue;
        (copies ??= {})[id] = staged ? picked : structuredClone(picked);
      } else if (!facts.some(spec.reads)) continue;
      tag(id, path);
    }
    if (copies) now.set(path, copies);
  }
  state.saveFiles(now);
  state.save({ v, tags: Object.fromEntries([...tagged].map(([id, paths]) => [id, [...paths]])) });
  const copied = (path, id) => {
    counts.loaded++;
    const entry = kept.get(path);
    if (!entry || !Object.hasOwn(entry, id)) throw new Error(`the kept ${id} link input of ${path} changed during the map: map again`);
    return perFile.finishing(path, entry[id]);
  };
  return function factsFor(adapter, incremental) {
    const spec = adapter.linkInput;
    if (!spec) return perFile.every();
    const id = adapter.id;
    // A file a linker replaced or extended (in place, or as a page rewritten when read) is read again: its facts can
    // differ from the kept inputs. A rewrite that only adds facts at the end is read from them instead (#569).
    const mutated = perFile.mutated();
    const appended = new Map();
    for (const p of perFile.rewritten?.() ?? []) {
      const added = mutated.has(p) ? null : perFile.appendsOf(p);
      if (added) appended.set(p, added);
      else mutated.add(p);
    }
    const adds = (p, test) => appended.get(p)?.some(test) ?? false;
    if (spec.gate && ![...(tagged.get(`${id}!`) ?? [])].some((p) => !mutated.has(p)) && ![...mutated].some((p) => perFile.get(p).some(spec.gate))
      && ![...appended.keys()].some((p) => adds(p, spec.gate))) return new Map();
    if (!spec.reads && !spec.own) return perFile.every();
    const since = spec.changed && incremental ? spec.changed(incremental) : null;
    if (spec.changed && !since) return perFile.every();
    if (spec.own && !spec.reads && !since) return perFile.subset(perFile.extractedBy(id), spec.part && id);
    const paths = new Set(spec.own ? perFile.extractedBy(id) : []);
    for (const p of since ?? []) if (perFile.has(p)) paths.add(p);
    if (spec.reads) {
      for (const p of tagged.get(id) ?? []) if (!mutated.has(p)) paths.add(p);
      for (const p of mutated) if (perFile.get(p).some(spec.reads)) paths.add(p);
      for (const p of appended.keys()) if (adds(p, spec.reads)) paths.add(p);
    }
    const sorted = [...paths].sort(cmp);
    if (!spec.copy) return perFile.subset(sorted, spec.part && id);
    const read = (path) => {
      if (mutated.has(path) || !changed || changed.has(path)) return perFile.get(path).filter(spec.reads);
      if (!appended.has(path)) return copied(path, id);
      const extra = perFile.finishing(path, structuredClone(appended.get(path).filter(spec.reads)));
      return tagged.get(id)?.has(path) ? [...copied(path, id), ...extra] : extra;
    };
    return perFile.subset(sorted, null, read);
  };
}

/**
 * Every file's summary for a linker that reads a little of every file (#569): the summaries of the files
 * that changed (`summaryOf(facts, path)`), or whose facts a linker rewrote or replaced differently since the last link, and the kept
 * summaries of the others; every file's when there is no kept state of `version`. `save(state)` publishes
 * them with the linker's state.
 */
export function fileSummaries(ctx, version, summaryOf) {
  const inc = ctx.incremental;
  const files = ctx.factsByFile;
  const mutated = files.mutated?.() ?? new Set();
  // A summary holds `sig`: how the facts it was made from were rewritten, so it is made again when that changes.
  const sig = (path) => `${files.pageSignature?.(path) ?? ''}${mutated.has(path) ? '!' : ''}`;
  const make = (path) => {
    const s = summaryOf(files.get(path), path);
    const at = sig(path);
    return at ? { ...s, sig: at } : s;
  };
  let sums = inc?.changed && inc.previous?.v === version ? inc.summaries() : null;
  let updates, replace = false;
  if (!sums || sums.size !== inc.previous.count) {
    sums = updates = new Map();
    replace = true;
    for (const path of files.keys()) {
      const s = make(path);
      if (s) sums.set(path, s);
    }
  } else {
    updates = new Map();
    const again = new Set([...inc.changed, ...mutated, ...(files.rewritten?.() ?? [])]);
    for (const [path, s] of sums) if (s.sig) again.add(path);
    for (const path of again) {
      if (!inc.changed.has(path) && files.has(path) && (sums.get(path)?.sig ?? '') === sig(path)) continue;
      const s = files.has(path) ? make(path) : null;
      updates.set(path, s);
      if (s) sums.set(path, s);
      else sums.delete(path);
    }
  }
  return {
    sums,
    save(state) {
      inc?.save({ ...state, v: version, count: sums.size });
      inc?.saveSummaries(updates, replace);
    },
  };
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

export { packFact, unpackFact } from './packed-link-facts.mjs';
