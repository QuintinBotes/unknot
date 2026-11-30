import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema18Store } from '../../helpers/schema-18-store.mjs';
import { edgeWriter, packEdgeEndpoints } from '../../../runtime/state/edge-endpoints.mjs';
import { packEdgeEvidence } from '../../../runtime/state/edge-evidence.mjs';

test('packing edge provenance preserves legacy values and rolls back an interrupted conversion', (t) => {
  const store = new Schema18Store(':memory:');
  t.after(() => store.close());
  packEdgeEndpoints(store);
  const id = 'f-00aabbccddeeff0011223344';
  const canonical = JSON.stringify([id]);
  const values = [canonical, JSON.stringify([id, id]), JSON.stringify([id.toUpperCase()]),
    ' ' + canonical, '[]', 'bad JSON', Buffer.from(canonical)];
  const add = store.db.prepare("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES(?,'USES','target','{}','observed',?)");
  for (const [i, ids] of values.entries()) add.run(String(i), ids);
  const read = () => store.all('SELECT * FROM edges ORDER BY id');
  const original = read();
  store.db.exec("CREATE TRIGGER interrupt BEFORE DELETE ON meta WHEN OLD.key='edges:pack-evidence' BEGIN SELECT RAISE(ABORT,'interrupt'); END");
  assert.throws(() => packEdgeEvidence(store), /interrupt/);
  assert.deepEqual(read(), original);
  assert.equal(store.get("SELECT type FROM sqlite_schema WHERE name='edge_rows'").type, 'table');

  store.db.exec('DROP TRIGGER interrupt');
  packEdgeEvidence(store);
  packEdgeEvidence(store);
  assert.deepEqual(read(), original);
  assert.deepEqual(store.all('SELECT lower(hex(single_id)) AS id FROM edge_records WHERE single_id IS NOT NULL').map((r) => r.id), [id.slice(2)]);
  const lookupPlan = (where) => store.all('EXPLAIN QUERY PLAN SELECT fact_ids FROM edge_rows WHERE ' + where).map((r) => r.detail).join(' ');
  assert.match(lookupPlan("src_key=1 AND type='USES' AND dst_key=2"), /SEARCH .*PRIMARY KEY/);
  assert.match(lookupPlan("dst_key=2 AND type='USES'"), /SEARCH .*edge_rows_dst/);

  // Existing writers can replace rows, move endpoints and delete using the same relations.
  const writer = edgeWriter(store.db);
  writer.put({ src: 'new', dst: 'target', type: 'USES', attrs: '{}', label: 'observed', fact_ids: canonical });
  assert.equal(writer.get('new', 'USES', 'target').fact_ids, canonical);
  assert.equal(store.get('SELECT count(single_id) AS n FROM edge_records').n, 2);
  store.run("INSERT OR REPLACE INTO edge_rows SELECT src_key,type,dst_key,attrs,'inferred','[]' FROM edge_rows WHERE src_key=?", writer.findName('new'));
  assert.equal(writer.get('new', 'USES', 'target').fact_ids, '[]');
  store.run("UPDATE edges SET src='moved',fact_ids='[1,2]' WHERE src='0'");
  assert.equal(store.get("SELECT fact_ids FROM edges WHERE src='moved'").fact_ids, '[1,2]');
  assert.equal(store.get("SELECT n FROM edge_names WHERE name='0'"), null);
  assert.throws(() => add.run('invalid', null));
  store.run('DELETE FROM edges');
  assert.equal(store.get('SELECT count(*) AS n FROM edge_names').n, 0);
});
