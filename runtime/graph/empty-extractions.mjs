// Extraction often produces no facts for several adapters on the same file. Keep its
// path, blob and census classification once, with one token for each such adapter.
// Both the tokens and the entries live in file_index so a baseline store can copy them together.
const EMPTY = 'cache:empty';
const PROFILE = 'cache:empty-profile';

export function emptyExtractions(store, scoped) {
  const db = store.db;
  const byPath = new Map();
  const decode = (r) => r && { blob: r.blob, kind: r.adapter_version, tokens: JSON.parse(r.config_digest) };
  const select = 'SELECT path, blob, adapter_version, config_digest FROM file_index WHERE adapter=?';
  if (!scoped) for (const r of store.iterate(select, EMPTY)) byPath.set(r.path, decode(r));
  const get = db.prepare(select + ' AND path=?');
  const profile = db.prepare('SELECT blob, facts FROM file_index WHERE path=? AND adapter=?');
  const putProfile = db.prepare("INSERT OR REPLACE INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,'1','',?,?)");
  const put = db.prepare(`INSERT INTO file_index(path,adapter,adapter_version,config_digest,blob,facts) VALUES(?,?,?,?,?,'[]')
    ON CONFLICT(path,adapter) DO UPDATE SET adapter_version=excluded.adapter_version, blob=excluded.blob,
    config_digest=CASE WHEN file_index.blob=excluded.blob AND file_index.adapter_version=excluded.adapter_version
      THEN json_patch(file_index.config_digest,excluded.config_digest) ELSE excluded.config_digest END`);
  const drop = db.prepare('DELETE FROM file_index WHERE path=? AND adapter=?');
  const dropLegacy = db.prepare("DELETE FROM file_index WHERE path=? AND adapter=? AND blob=? AND config_digest=? AND facts='[]'");
  const clear = db.prepare('UPDATE file_index SET config_digest=json_patch(config_digest,?) WHERE path=? AND adapter=? AND config_digest!=json_patch(config_digest,?)');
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
          if (dropLegacy.run(path, id, blob, key).changes) put.run(path, EMPTY, kind, patch, blob);
        },
      };
    },
  };
}
