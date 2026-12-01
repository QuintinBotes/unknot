import { textBind } from '../state/dictionary-keys.mjs';
import { canonicalJSON } from '../core/canonical.mjs';
import { graphAttributeKeys } from '../state/graph-attributes.mjs';
import { edgeWriter } from '../state/edge-endpoints.mjs';
import { pagedGraphName } from '../state/fact-pages.mjs';
import { edgeId, ID_LEN } from './facts.mjs';
import { writeColdRuns } from './projection-runs.mjs';

/**
 * Sort observations on disk and merge one node or edge at a time, keeping
 * source order within each group. A schema upgrade compares the results with
 * the prior publication and preserves observations whose digest still matches.
 */
export function projectCold(store, input, { generation, labelOf, placeholderType, payloads, rebind = false }) {
  const { db } = store;
  db.exec(`CREATE TEMP TABLE map_projection(
    seq INTEGER PRIMARY KEY, kind INTEGER NOT NULL, entity TEXT NOT NULL,
    id TEXT NOT NULL, sig TEXT NOT NULL, fact TEXT NOT NULL)`);
  const put = db.prepare('INSERT INTO temp.map_projection(kind,entity,id,sig,fact) VALUES(?,?,?,?,?)');
  const cold = {
    add(f, key, json = JSON.stringify(f)) {
      const node = f.kind === 'node';
      put.run(node ? 0 : 1, node ? f.id : edgeId(f.type, f.from, f.to), key.slice(0, ID_LEN), key.slice(ID_LEN), json);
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
  const runs = writeColdRuns(store, input, cold.add, cold.duplicates, payloads);
  if (rebind) db.exec(`CREATE TEMP TABLE map_rebind_nodes(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE map_rebind_edges(src INTEGER,type INTEGER,dst INTEGER,PRIMARY KEY(src,type,dst)) WITHOUT ROWID`);
  const markNode = rebind && db.prepare('INSERT INTO temp.map_rebind_nodes VALUES(?)');
  const markEdge = rebind && db.prepare(`INSERT OR IGNORE INTO temp.map_rebind_edges
    VALUES(?,(SELECT id FROM edge_types WHERE name=?),?)`);
  const putNode = db.prepare(`INSERT ${rebind ? 'OR REPLACE ' : ''}INTO nodes(id,type,name,path,attrs,label,fact_ids) VALUES (?,?,?,?,?,?,?)`);
  const getNode = rebind && db.prepare(`SELECT type,name,path,attrs,label,fact_ids FROM nodes WHERE ${textBind('id')}`);
  const hasNode = rebind ? db.prepare('SELECT 1 FROM temp.map_rebind_nodes WHERE id=?')
    : db.prepare(`SELECT 1 FROM nodes WHERE ${textBind('id')}`);
  let changed = false;
  function node(id, type, name, path, attrs, label, ids) {
    if (rebind) {
      markNode.run(id);
      const old = getNode.get(id);
      if (old && old.type === type && old.name === name && old.path === path && old.attrs === attrs && old.label === label && old.fact_ids === ids) return;
      changed = true;
    }
    putNode.run(id, type, name, path, attrs, label, ids);
  }
  function ensureNode(id) {
    if (hasNode.get(id)) return true;
    const type = placeholderType(id);
    if (!type) return false;
    node(id, type, id.slice(type.length + 1), null, '{"placeholder":true}', 'inferred', '[]');
    return true;
  }

  const stride = Math.max(1, Math.ceil(runs.count / 4096));
  const sample = store.all('SELECT fact FROM temp.map_projection WHERE (seq-1)%?=0 AND length(CAST(fact AS BLOB))<=8192', stride)
    .map(({ fact }) => ({ f: JSON.parse(fact) }));
  const keys = graphAttributeKeys(db, sample, new Map(), new Map());
  const writer = edgeWriter(db, keys, pagedGraphName, 8192);
  function emit({ kind, entity, first, path, attrs, sources, ids }) {
    if (!kind) {
      node(entity, first.type, first.name ?? null, path ?? null, canonicalJSON(attrs), labelOf([...sources.values()]), JSON.stringify(ids));
      return;
    }
    const from = ensureNode(first.from);
    const to = ensureNode(first.to);
    if (!from || !to) return;
    const edge = {
      type: first.type, src: first.from, dst: first.to, attrs: canonicalJSON(attrs),
      label: labelOf([...sources.values()]), fact_ids: JSON.stringify(ids),
    };
    if (rebind) {
      const old = writer.get(edge.src, edge.type, edge.dst);
      if (!old || old.attrs !== edge.attrs || old.label !== edge.label || old.fact_ids !== edge.fact_ids) {
        writer.put(edge);
        changed = true;
      }
      markEdge.run(writer.findName(edge.src), edge.type, writer.findName(edge.dst));
    } else writer.put(edge);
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
  if (rebind) {
    const edges = store.run(`DELETE FROM edge_records WHERE NOT EXISTS (SELECT 1 FROM temp.map_rebind_edges AS next
      WHERE next.src=edge_records.src_key AND next.type=edge_records.type AND next.dst=edge_records.dst_key)`).changes;
    const nodes = store.run(`DELETE FROM node_rows WHERE NOT EXISTS (SELECT 1 FROM edge_names n
      JOIN temp.map_rebind_nodes next ON next.id=n.name WHERE n.n=node_rows.name_key)`).changes;
    const facts = payloads.publishRebind();
    changed ||= Boolean(edges || nodes || facts);
    if (changed) db.exec(`DELETE FROM edge_names WHERE ${pagedGraphName}`);
  }
  payloads.prune();
  runs.stamp(rebind && !changed ? generation - 1 : generation);
  return { facts: runs.count, hashed: runs.hashed, matched: runs.matched, pages: runs.pages, ...(rebind && { changed }) };
}
