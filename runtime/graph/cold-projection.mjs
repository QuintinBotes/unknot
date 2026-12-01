import { textBind } from '../state/dictionary-keys.mjs';
import { canonicalJSON } from '../core/canonical.mjs';
import { graphAttributeKeys } from '../state/graph-attributes.mjs';
import { edgeWriter } from '../state/edge-endpoints.mjs';
import { pagedGraphName } from '../state/fact-pages.mjs';
import { edgeId, ID_LEN } from './facts.mjs';
import { writeColdRuns } from './projection-runs.mjs';

/**
 * An empty graph needs no reconciliation with a previous generation. Sort its
 * observations on disk and merge one node or edge at a time, keeping source
 * order within each group. The caller publishes this and derived data together.
 */
export function projectCold(store, input, { generation, labelOf, placeholderType, payloads }) {
  const { db } = store;
  db.exec(`CREATE TEMP TABLE map_projection(
    seq INTEGER PRIMARY KEY, kind INTEGER NOT NULL, entity TEXT NOT NULL,
    id TEXT NOT NULL, sig TEXT NOT NULL, fact TEXT NOT NULL)`);
  const put = db.prepare('INSERT INTO temp.map_projection(kind,entity,id,sig,fact) VALUES(?,?,?,?,?)');
  const cold = {
    add(f, key) {
      const node = f.kind === 'node';
      put.run(node ? 0 : 1, node ? f.id : edgeId(f.type, f.from, f.to), key.slice(0, ID_LEN), key.slice(ID_LEN), JSON.stringify(f));
    },
    *duplicates() {
      db.exec('CREATE INDEX temp.map_projection_id ON map_projection(id,seq)');
      const copies = db.prepare('SELECT sig FROM temp.map_projection WHERE id=? ORDER BY seq DESC');
      // The index scan finds duplicate IDs without reading the full payload
      // in random order. Only those IDs need a second lookup.
      for (const { id, n } of store.iterate('SELECT id,count(*) AS n FROM temp.map_projection GROUP BY id HAVING count(*)>1')) {
        let sig, mixed = false;
        for (const row of copies.iterate(id)) {
          if (sig === undefined) sig = row.sig;
          else mixed ||= sig !== row.sig;
        }
        yield [id, mixed ? -n : n];
      }
    },
  };
  const runs = writeColdRuns(store, input, generation, cold.add, cold.duplicates, payloads);
  const putNode = db.prepare('INSERT INTO nodes(id,type,name,path,attrs,label,fact_ids) VALUES (?,?,?,?,?,?,?)');
  const hasNode = db.prepare(`SELECT 1 FROM nodes WHERE ${textBind('id')}`);
  const putPlaceholder = db.prepare('INSERT INTO nodes(id,type,name,attrs,label,fact_ids) VALUES (?,?,?,\'{"placeholder":true}\',\'inferred\',\'[]\')');
  function ensureNode(id) {
    if (hasNode.get(id)) return true;
    const type = placeholderType(id);
    if (!type) return false;
    putPlaceholder.run(id, type, id.slice(type.length + 1));
    return true;
  }

  const stride = Math.max(1, Math.ceil(runs.count / 4096));
  const sample = store.all('SELECT fact FROM temp.map_projection WHERE (seq-1)%?=0', stride).map(({ fact }) => ({ f: JSON.parse(fact) }));
  const keys = graphAttributeKeys(db, sample, new Map(), new Map());
  const writer = edgeWriter(db, keys, pagedGraphName, 8192);
  function emit({ kind, entity, first, path, attrs, sources, ids }) {
    if (!kind) {
      putNode.run(entity, first.type, first.name ?? null, path ?? null, canonicalJSON(attrs), labelOf([...sources.values()]), JSON.stringify(ids));
      return;
    }
    const from = ensureNode(first.from);
    const to = ensureNode(first.to);
    if (from && to) writer.put({
      type: first.type, src: first.from, dst: first.to, attrs: canonicalJSON(attrs),
      label: labelOf([...sources.values()]), fact_ids: JSON.stringify(ids),
    });
  }
  let group;
  // Let SQLite sort the rows together with their payload. An index of only the
  // merge keys would require a random read of the payload for every row.
  for (const r of store.iterate('SELECT kind,entity,id,fact FROM temp.map_projection ORDER BY kind,entity,seq')) {
    const f = JSON.parse(r.fact);
    if (group?.kind !== r.kind || group.entity !== r.entity) {
      if (group) emit(group);
      group = { kind: r.kind, entity: r.entity, first: f, path: f.path, attrs: {}, sources: new Map(), ids: [] };
    }
    if (!group.path && f.path) group.path = f.path;
    if (r.kind && f.from !== group.first.from) ensureNode(f.from);
    if (r.kind && f.to !== group.first.to) ensureNode(f.to);
    const p = f.provenance;
    if (!group.sources.has(p.source_type) || p.contradicts?.length) group.sources.set(p.source_type, p);
    if (group.ids.length < 50) group.ids.push(r.id);
    const count = (group.attrs.count ?? 0) + (f.attrs?.count ?? 1);
    Object.assign(group.attrs, f.attrs);
    if (r.kind) group.attrs.count = count;
  }
  if (group) emit(group);
  payloads.prune();
  return { facts: runs.count, hashed: runs.hashed, matched: runs.matched, pages: runs.pages };
}
