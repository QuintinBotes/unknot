import { canonicalJSON } from '../core/canonical.mjs';
import { graphAttributeKeys } from '../state/graph-attributes.mjs';
import { edgeWriter } from '../state/edge-endpoints.mjs';
import { MIN_NODE_ATTR_BYTES } from '../state/node-fact-attributes.mjs';
import { edgeId } from './facts.mjs';
import { ID_LEN, projectionChanges } from './projection-runs.mjs';

/**
 * An empty graph needs no reconciliation with a previous generation. Sort its
 * observations on disk and merge one node or edge at a time, keeping source
 * order within each group. The caller publishes this and derived data together.
 */
export function projectCold(store, input, { generation, labelOf, placeholderType, writeFact }) {
  const { db } = store;
  db.exec(`CREATE TEMP TABLE map_projection(
    seq INTEGER PRIMARY KEY, kind INTEGER NOT NULL, entity TEXT NOT NULL,
    id TEXT NOT NULL, sig TEXT NOT NULL, fact TEXT NOT NULL)`);
  const put = db.prepare('INSERT INTO temp.map_projection(kind,entity,id,sig,fact) VALUES(?,?,?,?,?)');
  let count = 0;
  let superseded;
  const cold = {
    add(f, key) {
      const node = f.kind === 'node';
      put.run(node ? 0 : 1, node ? f.id : edgeId(f.type, f.from, f.to), key.slice(0, ID_LEN), key.slice(ID_LEN), JSON.stringify(f));
      count++;
    },
    duplicates() {
      db.exec('CREATE INDEX temp.map_projection_id ON map_projection(id,seq)');
      superseded = new Uint8Array(Math.ceil(count / 8));
      const copies = db.prepare('SELECT seq,sig FROM temp.map_projection WHERE id=? ORDER BY seq DESC');
      const dup = new Map();
      // The index scan finds duplicate IDs without reading the full payload
      // in random order. Only those IDs need a second lookup.
      for (const { id, n } of store.iterate('SELECT id,count(*) AS n FROM temp.map_projection GROUP BY id HAVING count(*)>1')) {
        let sig, mixed = false;
        for (const row of copies.iterate(id)) {
          if (sig === undefined) sig = row.sig;
          else {
            const i = row.seq - 1;
            superseded[Math.floor(i / 8)] |= 1 << (i & 7);
            mixed ||= sig !== row.sig;
          }
        }
        dup.set(id, mixed ? -n : n);
      }
      return dup;
    },
  };
  const runs = projectionChanges(store, input, null, null, cold);
  const putNode = db.prepare('INSERT INTO nodes(id,type,name,path,attrs,label,fact_ids) VALUES (?,?,?,?,?,?,?)');
  const getNode = db.prepare('SELECT attrs,fact_ids FROM nodes WHERE id=?');
  const hasNode = db.prepare('SELECT 1 FROM nodes WHERE id=?');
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
  const writer = edgeWriter(db, keys, undefined, 8192);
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
  if (runs.count) {
    const insert = writeFact(writer, keys);
    for (const r of store.iterate('SELECT seq,id,sig,fact FROM temp.map_projection ORDER BY seq')) {
      const i = r.seq - 1;
      if (superseded[Math.floor(i / 8)] & (1 << (i & 7))) continue;
      const f = JSON.parse(r.fact);
      const attrs = canonicalJSON(f.attrs ?? {});
      const node = f.kind === 'node' && Buffer.byteLength(attrs) >= MIN_NODE_ATTR_BYTES ? getNode.get(f.id) : null;
      insert(f, r.id, r.sig, attrs, node?.attrs === attrs && node.fact_ids === JSON.stringify([r.id]));
    }
  }
  runs.save(generation);
  return { facts: runs.count, hashed: runs.hashed, matched: runs.matched, pages: runs.pages };
}
