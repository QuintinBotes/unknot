import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { Schema18Store } from '../../helpers/schema-18-store.mjs';
import * as K from '../../helpers/kernel.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { packGraphAttributes } from '../../../runtime/state/graph-attributes.mjs';
import { packFactObjects } from '../../../runtime/state/fact-objects.mjs';
import { packSourceRefs } from '../../../runtime/state/fact-source-refs.mjs';
import { packEdgeEvidence } from '../../../runtime/state/edge-evidence.mjs';
import { packEdgeEndpoints } from '../../../runtime/state/edge-endpoints.mjs';

after(() => K.cleanup());

test('full and filtered traversals keep SQLite edge ID order across a packed-store upgrade', (t) => {
  const store = new Schema18Store(':memory:');
  t.after(() => store.close());
  const add = store.db.prepare("INSERT INTO edges(type,src,dst,attrs,label,fact_ids) VALUES(?,?,?,?,'observed','[]')");
  for (const [type, src, dst] of [
    ['CALLS', 'module:A', 'module:終'], ['CALLS', 'module:A', 'module:🪢'],
    ['CALLS', 'module:A', 'module:\uE000'], ['CALLS', 'module:A!', 'module:終'],
    ['A', 'B|c', 'd'], ['A|B', 'c', 'd'], ['A|B', 'a', 'd'], ['A', 'B', 'q'],
    ['A!', 'c', 'd'], ['CONTAINS', 'module:parent', 'module:child'],
  ]) add.run(type, src, dst, '{"nested":{"count":1}}');
  const snapshot = (types) => {
    const g = Graph.fromStore(store, { edgeTypes: types });
    return { edges: [...g.edgeMap], incoming: [...g.inIdx], outgoing: [...g.outIdx], parents: [...g.parentIdx] };
  };
  const full = snapshot(null), filtered = snapshot(['CALLS', 'A|B']);
  packEdgeEndpoints(store);
  assert.deepEqual(snapshot(null), full);
  assert.deepEqual(snapshot(['CALLS', 'A|B']), filtered);
  packEdgeEvidence(store);
  assert.deepEqual(snapshot(null), full);
  assert.deepEqual(snapshot(['CALLS', 'A|B']), filtered);
  packFactObjects(store);
  packSourceRefs(store);
  packGraphAttributes(store);
  assert.equal(store.get('SELECT count(attr_key) AS n FROM edge_records').n, 10);
  assert.deepEqual(snapshot(null), full);
  assert.deepEqual(snapshot(['CALLS', 'A|B']), filtered);
  const [first, second] = Graph.fromStore(store).edgeMap.values();
  first.attrs.nested.count++;
  assert.equal(second.attrs.nested.count, 1);
  assert.equal(Graph.fromStore(store, { edgeTypes: [] }).edgeMap.size, 0);
});

test('a writer can replace endpoints while a graph reader holds its snapshot', () => {
  const { ctx: { store } } = K.makeProject({ files: {} });
  packEdgeEndpoints(store);
  const insert = "INSERT INTO edges(type,src,dst,attrs,label,fact_ids) VALUES('CALLS',?,?,'{}','observed','[]')";
  store.run(insert, 'old source', 'old destination');
  const writer = new DatabaseSync(store.file);
  let replaced = false;
  const reader = {
    tx: store.tx.bind(store),
    get: store.get.bind(store),
    *iterate(sql, ...params) {
      yield* store.iterate(sql, ...params);
      if (sql.includes('FROM edge_names')) {
        writer.exec('BEGIN IMMEDIATE; DELETE FROM edges');
        writer.prepare(insert).run('new source', 'new destination');
        writer.exec('COMMIT');
        replaced = true;
      }
    },
  };
  try {
    assert.deepEqual([...Graph.fromStore(reader).edgeMap.keys()], ['CALLS|old source|old destination']);
    assert.equal(replaced, true);
    assert.deepEqual([...Graph.fromStore(store).edgeMap.keys()], ['CALLS|new source|new destination']);
  } finally {
    writer.close();
  }
});
