import { casDrop, casGet } from '../state/cas.mjs';
import { encodeCacheJSON, putCacheJSON, readCacheJSON } from './cache-json.mjs';
import { nodeFact, prov } from './facts.mjs';

export const historyProvenance = prov({ source_type: 'vcs', source_ref: 'git log', extractor: 'history@0.2.0', confidence: 'high' });
export const packChurn = (rows) => Array.from(rows, ([path, c]) => [path, c.commits, c.added, c.deleted, c.last_time]);
export const unpackChurn = (rows) => rows.map(([path, commits, added, deleted, last_time]) => [path, { commits, added, deleted, last_time }]);
export const packTouches = (touches) => Array.from(touches, ([path, t]) => [path, t.indent, t.commits]);
export const unpackTouches = (rows) => new Map(rows?.map(([path, indent, commits]) => [path, { indent, commits }]));

export function readHistorySnapshot(ctx, ref) {
  const data = readCacheJSON(ctx, ref);
  return data.format === 'history-paths-1' ? data : { legacyFacts: data };
}

// window_lines: per window commit, the [start, end, ...] line ranges it changed at HEAD's line numbers;
// window_indent_delta: their net change of indentation complexity, in spaces (#527). Neither when unmeasured (lineTouches).
function historyModule(path, c, w, contributors, t) {
  const attrs = {
    churn_commits: c.commits, churn_lines: c.added + c.deleted, last_change: new Date(c.last_time * 1000).toISOString(),
    ...(w && { window_commits: w.commits, window_last_change: new Date(w.last_time * 1000).toISOString() }),
    ...(w && t?.commits && { window_lines: t.commits, window_indent_delta: t.indent }),
    ...contributors,
  };
  return nodeFact('module', path, { path, attrs }, historyProvenance);
}

export function readHistoryCache(ctx, ref) {
  const { legacyFacts, preface, total, activity, windowMeasured, contributors, touches } = readHistorySnapshot(ctx, ref);
  if (legacyFacts) return legacyFacts;
  const window = new Map(windowMeasured ? unpackChurn(activity) : []);
  const owners = new Map(contributors);
  const lines = unpackTouches(touches);
  return [...preface, ...unpackChurn(total).map(([path, c]) => historyModule(path, c, window.get(path), owners.get(path), lines.get(path)))];
}

export function historyPages(snapshot, aggregate, changed) {
  const before = new Map(), rest = [];
  for (const f of snapshot.legacyFacts ?? snapshot.preface) {
    if (f.kind === 'node') (before.get(f.path) ?? before.set(f.path, []).get(f.path)).push(f);
    else rest.push(f);
  }
  const total = aggregate?.total ?? new Map(snapshot.total ? unpackChurn(snapshot.total) : []);
  const window = aggregate?.window ?? new Map(snapshot.windowMeasured ? unpackChurn(snapshot.activity) : []);
  const owners = aggregate?.contributors ?? new Map(snapshot.contributors);
  const lines = aggregate ? aggregate.touches ?? new Map() : unpackTouches(snapshot.touches);
  return {
    rest,
    pages: {
      get size() { return total.size || before.size; },
      *keys() {
        yield* total.keys();
        for (const path of before.keys()) if (!total.has(path)) yield path;
      },
      has: (path) => total.has(path) || before.has(path),
      get(path) {
        return { sig: 'history', dirty: !changed || changed.has(path), facts() {
          const c = total.get(path);
          const earlier = before.get(path) ?? [];
          return c ? [...earlier, historyModule(path, c, window.get(path), owners.get(path), lines.get(path))] : earlier;
        } };
      },
      *[Symbol.iterator]() { for (const path of this.keys()) yield [path, this.get(path)]; },
    },
  };
}

const commitRefs = (meta) => meta?.ref ? [...(meta.bases ?? []), meta.ref] : [];

export function readHistoryCommits(ctx, meta) {
  const known = new Map();
  for (const ref of commitRefs(meta)) {
    try {
      for (const c of readCacheJSON(ctx, ref)) known.set(c.sha, c);
    } catch { /* an absent batch is read from Git again */ }
  }
  return known;
}

export function saveHistoryCache(ctx, { key, history, shallow, version, priorFacts, priorCommits }) {
  const facts = encodeCacheJSON(history.snapshot ?? history.facts);
  // The commit cache only needs the parsed changes. A shallow boundary can
  // acquire parents after a fetch, so its changes must be read again.
  const commits = encodeCacheJSON(history.commits.filter((c) => !shallow?.includes(c.sha)).map(({ sha, time, files, patch }) => ({ sha, time, files, patch })));
  const changes = history.changes && encodeCacheJSON(history.changes);
  const stale = [];
  ctx.store.tx(() => {
    if (ctx.store.meta('history:cache') !== priorFacts || ctx.store.meta('history:commits') !== priorCommits) return false;
    const oldFacts = JSON.parse(priorFacts || 'null');
    const oldCommits = JSON.parse(priorCommits || 'null');
    const ref = putCacheJSON(ctx, facts, 'history');
    const commitRef = putCacheJSON(ctx, commits, 'history.commits');
    const changesRef = changes && putCacheJSON(ctx, changes, 'history.changes');
    ctx.store.meta('history:cache', JSON.stringify({ key, ref, changesRef, stats: history.stats }));
    const bases = history.keepCommitBatches ? commitRefs(oldCommits) : [];
    ctx.store.meta('history:commits', JSON.stringify({ v: version, ref: commitRef,
      bytes: (history.keepCommitBatches ? oldCommits.bytes : 0) + commits.length, ...(bases.length && { bases }) }));
    if (oldFacts?.ref && oldFacts.ref !== ref) stale.push([oldFacts.ref, 'history']);
    if (!history.keepCommitBatches) {
      for (const ref of commitRefs(oldCommits)) if (ref !== commitRef) stale.push([ref, 'history.commits']);
    }
    if (oldFacts?.changesRef && oldFacts.changesRef !== changesRef) stale.push([oldFacts.changesRef, 'history.changes']);
  });
  dropHistoryCache(ctx, stale);
  return changes;
}

export const readHistoryChangesCache = (ctx, ref) => ref ? casGet(ctx, ref) : null;

export function publishHistoryChanges(ctx, stats, packedChanges, replaced) {
  // A concurrent map may have retired a cached ref since we read it.
  const ref = packedChanges && putCacheJSON(ctx, packedChanges, 'history.changes');
  const previous = JSON.parse(ctx.store.meta('mapped_history') || 'null')?.changes_ref;
  ctx.store.meta('mapped_history', JSON.stringify({ ...stats, ...(ref && { changes_ref: ref }) }));
  if (previous && previous !== ref) replaced.push([previous, 'history.changes']);
}

export function dropHistoryCache(ctx, replaced) {
  if (replaced.length) ctx.store.tx(() => {
    for (const [ref, label] of replaced) casDrop(ctx, ref, label);
  });
}

export function mappedHistoryChanges(ctx, history = JSON.parse(ctx.store.meta('mapped_history') || 'null')) {
  return history?.changes_ref ? readCacheJSON(ctx, history.changes_ref) : null;
}
