// Extraction often produces no facts for several adapters on the same file. Keep its
// path, blob and census classification once, with one token for each such adapter.
// Both the tokens and the entries live in file_index so a baseline store can copy them together.
import { storePathId } from '../state/dictionary-keys.mjs';

const EMPTY = 'cache:empty';
const PROFILE = 'cache:empty-profile';

export function emptyExtractions(store, scoped) {
  const db = store.db;
  const byPath = new Map();
  const decode = (r) => r && { blob: r.blob, kind: r.adapter_version, tokens: JSON.parse(r.config_digest) };
  const select = 'SELECT path, blob, adapter_version, config_digest FROM file_index WHERE adapter=?';
  if (!scoped) for (const r of store.iterate(select, EMPTY)) byPath.set(r.path, decode(r));
  const get = db.prepare(`SELECT path, blob, adapter_version, config_digest FROM file_index_by_path WHERE adapter=? AND path_id=${storePathId}`);
  const profile = db.prepare(`SELECT blob, facts FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=?`);
  const putProfile = db.prepare("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1','',?,?)");
  // file_index is a view (no upsert): a row of the same blob and kind keeps its other adapters' tokens.
  // Plain `?` only: Node 22.13's node:sqlite cannot bind a repeated numbered parameter.
  const upsert = db.prepare(`INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,?,
    coalesce((SELECT CASE WHEN blob=? AND adapter_version=? THEN json_patch(config_digest,?) END FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=?),?),?,'[]')`);
  const put = { run: (path, adapter, kind, patch, blob) => upsert.run(path, adapter, kind, blob, kind, patch, path, adapter, patch, blob) };
  const drop = db.prepare(`DELETE FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=?`);
  const legacy = db.prepare(`SELECT 1 AS ok FROM file_index_by_path WHERE path_id=${storePathId} AND adapter=? AND blob=? AND config_digest=? AND facts='[]'`);
  const clear = db.prepare(`UPDATE file_index_by_path SET config_digest=json_patch(config_digest,?) WHERE path_id=${storePathId} AND adapter=? AND config_digest!=json_patch(config_digest,?)`);
  return {
    forAdapter(id, digest) {
      // Changing the adapter version or its options invalidates only that adapter's empty results.
      const token = store.tx(() => {
        const kept = profile.get(id, PROFILE);
        if (kept?.blob === digest) return Number(kept.facts);
        const next = Number(kept?.facts ?? 0) + 1;
        putProfile.run(id, PROFILE, digest, String(next));
        return next;
      });
      const patch = JSON.stringify({ [id]: token });
      const removal = JSON.stringify({ [id]: null });
      return {
        has(path, blob, kind) {
          if (scoped && !byPath.has(path)) byPath.set(path, decode(get.get(EMPTY, path)));
          const r = byPath.get(path);
          return r && r.blob === blob && r.kind === kind && r.tokens[id] === token;
        },
        // Keep positive and empty results mutually exclusive in the extraction transaction.
        put(path, blob, kind) {
          drop.run(path, id);
          put.run(path, EMPTY, kind, patch, blob);
        },
        clear(path) {
          clear.run(removal, path, EMPTY, removal);
        },
        promote(path, blob, kind, key) {
          if (!legacy.get(path, id, blob, key)) return;
          drop.run(path, id);
          put.run(path, EMPTY, kind, patch, blob);
        },
      };
    },
  };
}
