// History facts and parsed commits are disposable CAS artifacts. Existing projects
// have raw JSON arrays. A gzip member is distinguishable from any UTF-8 JSON text.
import { gzipSync, gunzipSync } from 'node:zlib';
import { casDrop, casGet, casPut } from '../state/cas.mjs';

const MAX_PACKED_BYTES = 256 * 1024 * 1024;
const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

export function readHistoryCache(ctx, ref) {
  const bytes = casGet(ctx, ref);
  const json = isGzip(bytes) ? gunzipSync(bytes, { maxOutputLength: MAX_PACKED_BYTES }) : bytes;
  return JSON.parse(json.toString('utf8'));
}

function encode(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  // Larger histories keep their existing representation and remain readable.
  if (bytes.length < 1024 || bytes.length > MAX_PACKED_BYTES) return bytes;
  const packed = gzipSync(bytes, { level: 1 });
  return packed.length < bytes.length ? packed : bytes;
}

export function saveHistoryCache(ctx, { key, history, shallow, version, priorFacts, priorCommits }) {
  const facts = encode(history.facts);
  // The commit cache only needs the parsed changes. A shallow boundary can
  // acquire parents after a fetch, so its changes must be read again.
  const commits = encode(history.commits.filter((c) => !shallow?.includes(c.sha)).map(({ sha, time, files }) => ({ sha, time, files })));
  const put = (bytes, label) => casPut(ctx, bytes, { label, mediaType: isGzip(bytes) ? 'application/gzip' : 'application/json' });
  const published = ctx.store.tx(() => {
    if (ctx.store.meta('history:cache') !== priorFacts || ctx.store.meta('history:commits') !== priorCommits) return false;
    const ref = put(facts, 'history');
    const commitRef = put(commits, 'history.commits');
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
