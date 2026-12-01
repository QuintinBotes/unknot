import { casDrop, casGet } from '../state/cas.mjs';
import { encodeCacheJSON, putCacheJSON, readCacheJSON } from './cache-json.mjs';
export { readCacheJSON as readHistoryCache } from './cache-json.mjs';

export function saveHistoryCache(ctx, { key, history, shallow, version, priorFacts, priorCommits }) {
  const facts = encodeCacheJSON(history.facts);
  // The commit cache only needs the parsed changes. A shallow boundary can
  // acquire parents after a fetch, so its changes must be read again.
  const commits = encodeCacheJSON(history.commits.filter((c) => !shallow?.includes(c.sha)).map(({ sha, time, files }) => ({ sha, time, files })));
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
    ctx.store.meta('history:commits', JSON.stringify({ v: version, ref: commitRef }));
    if (oldFacts?.ref && oldFacts.ref !== ref) stale.push([oldFacts.ref, 'history']);
    if (oldCommits?.ref && oldCommits.ref !== commitRef) stale.push([oldCommits.ref, 'history.commits']);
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
