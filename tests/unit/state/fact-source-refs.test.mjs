import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema18Store } from '../../helpers/schema-18-store.mjs';
import { packEdgeEndpoints } from '../../../runtime/state/edge-endpoints.mjs';
import { packFactObjects } from '../../../runtime/state/fact-objects.mjs';
import { packSourceRefs, sourceTail } from '../../../runtime/state/fact-source-refs.mjs';

test('source references survive interrupted conversion and earlier writers editing the subject or reference', (t) => {
  const store = new Schema18Store(':memory:');
  t.after(() => store.close());
  packEdgeEndpoints(store);
  packFactObjects(store);
  const path = 'lib/🪢/名:thing.ts';
  const subject = 'function:' + path + '#parse';
  const add = store.db.prepare("INSERT OR REPLACE INTO fact_rows(id,generation,kind,subject,source_ref,source_type,extractor,confidence,observed_at) VALUES(?,1,'node',?,?,'ast','test','high','then')");
  const refs = [path, path + ':001:7', path + '.other:1', null, path + '\0:1', Buffer.from(path)];
  const tails = ['', ':001:7', null, null, null, null];
  for (const [i, ref] of refs.entries()) {
    assert.equal(sourceTail(subject, ref), tails[i]);
    add.run(String(i), subject, ref);
  }
  store.tx(() => {
    for (let i = 6; i < 5005; i++) add.run(String(i), subject, path + ':42');
  });
  const read = () => store.all('SELECT id, subject, typeof(source_ref) AS type,hex(source_ref) AS bytes FROM facts ORDER BY id');
  const original = read();
  store.db.exec("CREATE TRIGGER interrupt BEFORE UPDATE OF source_tail ON fact_rows WHEN OLD.id='0' BEGIN SELECT RAISE(ABORT,'interrupt'); END");
  assert.throws(() => packSourceRefs(store), /interrupt/);
  assert.equal(store.get('SELECT count(source_tail) AS n FROM fact_rows').n, 4999);
  assert.deepEqual(read(), original);
  store.db.exec('DROP TRIGGER interrupt');
  packSourceRefs(store);
  assert.deepEqual(read(), original);
  const packed = store.all("SELECT source_tail FROM fact_rows WHERE id IN ('0','1','2','3','4','5') ORDER BY id");
  assert.deepEqual(packed.map((r) => r.source_tail), tails);

  const ref = (id) => store.get('SELECT source_ref FROM facts WHERE id=?', id).source_ref;
  store.run("UPDATE fact_rows SET subject='renamed' WHERE id='0'");
  assert.equal(ref('0'), path);
  store.run("UPDATE fact_rows SET source_ref=NULL WHERE id='1'");
  assert.equal(ref('1'), null);
  store.run("UPDATE fact_rows SET source_ref='new',subject='another' WHERE id='6'");
  assert.equal(ref('6'), 'new');
  store.run("UPDATE fact_rows SET subject='another',source_ref=NULL WHERE id='7'");
  assert.equal(ref('7'), null);
  add.run('8', subject, 'older writer');
  assert.equal(ref('8'), 'older writer');
});
