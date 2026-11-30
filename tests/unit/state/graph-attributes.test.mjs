import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema18Store } from '../../helpers/schema-18-store.mjs';
import { edgeWriter, packEdgeEndpoints } from '../../../runtime/state/edge-endpoints.mjs';
import { packEdgeEvidence } from '../../../runtime/state/edge-evidence.mjs';
import { packFactObjects } from '../../../runtime/state/fact-objects.mjs';
import { packSourceRefs } from '../../../runtime/state/fact-source-refs.mjs';
import { graphAttributeKeys, packGraphAttributes } from '../../../runtime/state/graph-attributes.mjs';

function openPrevious(t) {
  const store = new Schema18Store(':memory:');
  t.after(() => store.close());
  packEdgeEndpoints(store);
  packEdgeEvidence(store);
  packFactObjects(store);
  packSourceRefs(store);
  return store;
}

test('fact and edge attributes share exact text through a failed upgrade, retry and previous writers', (t) => {
  const s = openPrevious(t);
  const json = '{"測試": "£"}';
  const fact = s.db.prepare("INSERT OR REPLACE INTO fact_rows(id,generation,kind,subject,attrs,source_type,extractor,confidence,observed_at) VALUES(?,1,'node','module:x',?,'ast','test','high','then')");
  const edge = s.db.prepare("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'USES','target',?,'observed','[]')");
  for (let i = 0; i < 4; i++) {
    fact.run(String(i), json);
    edge.run(String(i), json);
    fact.run('invalid'+i, 'temporary');
    s.run("UPDATE fact_rows SET attrs=CAST(x'3132333435363738ff' AS TEXT) WHERE id=?", 'invalid'+i);
    fact.run('nul'+i, 'longname\0tail');
  }
  fact.run('blob', Buffer.from(json));
  fact.run('null', null);
  const snapshot = () => [
    s.all('SELECT id,typeof(attrs) AS type,hex(attrs) AS bytes FROM facts ORDER BY id'),
    s.all('SELECT id,typeof(attrs) AS type,hex(attrs) AS bytes FROM edges ORDER BY id'),
  ];
  const original = snapshot();
  s.db.exec("CREATE TRIGGER stop BEFORE DELETE ON meta WHEN OLD.key='graph:share-attributes' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(() => packGraphAttributes(s), /interrupted/);
  assert.deepEqual(snapshot(), original);
  assert.equal(s.get("SELECT 1 FROM sqlite_schema WHERE name='graph_attr_values'"), null);
  s.db.exec('DROP TRIGGER stop');
  packGraphAttributes(s);
  packGraphAttributes(s);
  assert.deepEqual(snapshot(), original);
  const keys = graphAttributeKeys(s.db, [], [], new Map(), new Map());
  assert.equal(keys.has('longname\0tail'), true);
  assert.equal(keys.has('12345678�'), false);
  const key = keys.get(json);
  assert.equal(s.get("SELECT attr_key FROM fact_rows WHERE id='0'").attr_key, key);
  assert.equal(s.get('SELECT min(attr_key) AS n FROM edge_records').n, key);
  s.db.exec('PRAGMA recursive_triggers=OFF');
  assert.throws(() => s.run('INSERT OR REPLACE INTO graph_attr_values(id,attrs) VALUES(?,?)', key, 'replacement'), /immutable/);
  assert.throws(() => s.run('UPDATE graph_attr_values SET attrs=? WHERE id=?','replacement',key), /immutable/);
  assert.throws(() => s.run('DELETE FROM graph_attr_values WHERE id=?', key), /immutable/);
  const writer = edgeWriter(s.db, keys);
  const record = { src: 'new', dst: 'target', type: 'USES', attrs: json, label: 'observed', fact_ids: '[]' };
  writer.put(record);
  assert.equal(writer.get('new','USES','target').attrs, json);
  edgeWriter(s.db).put({ ...record, attrs: 'previous writer' });
  assert.equal(writer.get('new','USES','target').attrs, 'previous writer');
  s.run("UPDATE edges SET attrs='{}' WHERE src='0'");
  s.run("UPDATE fact_rows SET attrs=NULL WHERE id='0'");
  assert.equal(s.get("SELECT attrs FROM edges WHERE src='0'").attrs, '{}');
  assert.equal(s.get("SELECT attrs FROM facts WHERE id='0'").attrs, null);
  assert.equal(s.get("SELECT attrs FROM facts WHERE id='1'").attrs, json);
});

test('cold projection learns bounded values from both streams and leaves single-use and large values inline', (t) => {
  const s = openPrevious(t);
  packGraphAttributes(s);
  const facts = Array.from({ length: 600 }, (_, i) => ({ kind: 'edge', attrs: i % 2 ? { fact: 'common' } : { unique: i } }));
  const edges = new Map(facts.map((_, i) => [i, { attrs: i % 2 ? { edge: 'common' } : { large: 'x'.repeat(5000) } }]));
  const keys = graphAttributeKeys(s.db, facts.map((f) => ({ f })), edges, new Map());
  assert.deepEqual([...keys.keys()].sort(), ['{"edge":"common"}','{"fact":"common"}']);
  assert.deepEqual(graphAttributeKeys(s.db, [], new Map(), new Map()), keys);
});
