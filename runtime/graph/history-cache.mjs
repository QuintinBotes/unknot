import { casDrop } from '../state/cas.mjs';
import { encodeCacheJSON, putCacheJSON } from './cache-json.mjs';
export { readCacheJSON as readHistoryCache } from './cache-json.mjs';

export function saveHistoryCache(ctx, { key, history, shallow, version, priorFacts, priorCommits }) {
  const facts = encodeCacheJSON(history.facts);
  // The commit cache only needs the parsed changes. A shallow boundary can
  // acquire parents after a fetch, so its changes must be read again.
  const commits = encodeCacheJSON(history.commits.filter((c) => !shallow?.includes(c.sha)).map(({ sha, time, files }) => ({ sha, time, files })));
  const published = ctx.store.tx(() => {
    if (ctx.store.meta('history:cache') !== priorFacts || ctx.store.meta('history:commits') !== priorCommits) return false;
    const ref = putCacheJSON(ctx, facts, 'history');
    const commitRef = putCacheJSON(ctx, commits, 'history.commits');
    ctx.store.meta('history:cache', JSON.stringify({ key, ref, stats: history.stats }));
    ctx.store.meta('history:commits', JSON.stringify({ v: version, ref: commitRef }));
    return { ref, commitRef };
  });
  if (published && (priorFacts || priorCommits)) ctx.store.tx(() => {
    // The replacement is durable. casDrop retains blobs still referenced by
    // either cache or another publication, including a competing writer.
    const oldFacts = priorFacts && JSON.parse(priorFacts).ref;
    const oldCommits = priorCommits && JSON.parse(priorCommits).ref;
    if (oldFacts && oldFacts !== published.ref) casDrop(ctx, oldFacts, 'history');
    if (oldCommits && oldCommits !== published.commitRef) casDrop(ctx, oldCommits, 'history.commits');
  });
}
