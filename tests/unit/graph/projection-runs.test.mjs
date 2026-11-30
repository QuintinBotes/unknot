// Projection keeps each run of facts' keys (#145): a re-map hashes only the runs a change reached and,
// while the kept keys describe the facts table, finds new and stale facts from those runs alone. Every
// step here is compared, row by row, with the same facts projected into an empty store, including the
// cases the runs cannot decide (a fact id held with two signatures, a store written without the stamp).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Schema18Store } from '../../helpers/schema-18-store.mjs';
import { packEdgeEndpoints } from '../../../runtime/state/edge-endpoints.mjs';
import { packFactObjects } from '../../../runtime/state/fact-objects.mjs';
import { factIdKey } from '../../../runtime/state/compact-graph.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-runs-home-'));
const { openProject } = await import('../../../runtime/context.mjs');
const { project } = await import('../../../runtime/graph/builder.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');

const at = (path, confidence = 'high') => prov({ source_type: 'ast', source_ref: `${path}:1`, extractor: 'test', confidence });
const mod = (i, attrs = {}, confidence) => nodeFact('module', `m${i}.x`, { path: `m${i}.x`, attrs }, at(`m${i}.x`, confidence));
const imp = (i, j) => edgeFact('IMPORTS', `module:m${i}.x`, `module:m${j}.x`, {}, at(`m${i}.x`));

/** 400 modules in a ring of imports, with `edit` applied to the list. */
const factsOf = (edit = (l) => l) => edit(Array.from({ length: 400 }, (_, i) => [mod(i, { n: i }), imp(i, (i + 1) % 400)]).flat());

const rows = (ctx) => {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, path, digest FROM facts ORDER BY id'),
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
  };
};

test('a re-map finds new and stale facts from the runs a change reached, and stores what projecting from empty stores', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-runs-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-01-01T00:00:00Z' };
  const first = project(ctx, factsOf(), opts);
  assert.equal(first.hashed, 800);
  const step = (name, edit, matched) => {
    const facts = factsOf(edit);
    const r = project(ctx, facts, opts);
    const cold = openProject(mkTmp(join(tmpdir(), 'uk-runs-cold-')), { create: true });
    project(cold, facts, opts);
    assert.deepEqual(rows(ctx), rows(cold), `${name}: the same rows as projecting from empty`);
    assert.equal(r.matched, matched, `${name}: matched by ${matched}`);
    const n = (t) => ctx.store.get(`SELECT COUNT(*) AS n FROM ${t}`).n;
    assert.deepEqual([r.nodes, r.edges], [n('nodes'), n('edges')], `${name}: the kept counts are the rows'`);
    cold.store.close();
    return r;
  };
  const none = step('nothing changed', (l) => l, 'runs');
  assert.equal(none.hashed, 0);
  assert.equal(none.changed, false);
  const one = step('an attribute changed', (l) => l.map((f) => (f.id === 'module:m7.x' ? mod(7, { n: 70 }) : f)), 'runs');
  assert.ok(one.hashed > 0 && one.hashed < 100, `few facts hashed (${one.hashed})`);
  step('a signature changed, the id kept', (l) => l.map((f) => (f.id === 'module:m9.x' ? mod(9, { n: 9 }, 'low') : f)), 'runs');
  step('facts removed and added', (l) => [...l.filter((f) => f.id !== 'module:m30.x' && f.from !== 'module:m31.x'), mod(900), imp(900, 1)], 'runs');
  step('a fact repeated in another run', (l) => [...l, mod(200, { n: 200 })], 'runs');
  step('one copy of the repeated fact removed', (l) => l, 'runs');
  // Whole runs repeated: the same content held by more runs, then fewer, and a new content held twice.
  step('a block of facts repeated', (l) => [...l, ...l.slice(0, 300)], 'runs');
  step('and repeated once more', (l) => [...l, ...l.slice(0, 300), ...l.slice(0, 300)], 'runs');
  step('down to one copy', (l) => l, 'runs');
  step('a new block held twice', (l) => { const extra = [mod(950), imp(950, 2), mod(951), imp(951, 3)]; return [...l, ...extra, ...extra]; }, 'runs');
  // The facts table holds one row per id: an id held with two signatures cannot be told from the runs.
  step('an id held with two signatures', (l) => [...l, mod(5, { n: 5 }, 'low')], 'store');
  step('and gone again', (l) => l, 'store');
  step('back to runs', (l) => l.map((f) => (f.id === 'module:m11.x' ? mod(11, { n: 110 }) : f)), 'runs');
  // A store written without the stamp (an older release, or the stamp of another generation) is matched fact by fact.
  ctx.store.meta('projection:keys', '');
  ctx.store.meta('projection:counts', '');
  step('no stamp', (l) => l.map((f) => (f.id === 'module:m12.x' ? mod(12, { n: 120 }) : f)), 'store');
  step('stamped again', (l) => l.map((f) => (f.id === 'module:m13.x' ? mod(13, { n: 130 }) : f)), 'runs');
  ctx.store.close();
});

test('each surviving fact retains the observation from its last change and unused observations are removed', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-observations-')), { create: true });
  const first = { observedAt: '2026-01-01', commit: null };
  const next = { observedAt: '2026-01-02', commit: 'abc' };
  project(ctx, [mod(1), mod(2)], first);
  project(ctx, [mod(1), mod(3)], next);
  const observations = () => ctx.store.all('SELECT subject, generation, observed_at, commit_sha FROM facts ORDER BY subject').map((r) => ({ ...r }));
  const retained = { subject: 'module:m1.x', generation: 1, observed_at: first.observedAt, commit_sha: null };
  const added = { subject: 'module:m3.x', generation: 2, observed_at: next.observedAt, commit_sha: 'abc' };
  assert.deepEqual(observations(), [retained, added]);
  ctx.store.db.exec("CREATE TRIGGER stop_publish BEFORE INSERT ON fact_rows BEGIN SELECT RAISE(ABORT,'interrupted projection'); END;");
  assert.throws(() => project(ctx, [mod(4)], { observedAt: 'aborted', commit: 'other' }), /interrupted projection/);
  assert.deepEqual(observations(), [retained, added]);
  assert.equal(ctx.store.get('SELECT count(*) AS n FROM fact_observations').n, 2);
  ctx.store.db.exec('DROP TRIGGER stop_publish');
  project(ctx, [mod(3)], { observedAt: 'unused', commit: 'def' });
  assert.deepEqual(observations(), [added]);
  assert.equal(ctx.store.get('SELECT count(*) AS n FROM fact_observations').n, 1);
  project(ctx, [], next);
  assert.equal(ctx.store.get('SELECT count(*) AS n FROM fact_observations').n, 0);
  ctx.store.close();
});

test('a repeated ID keeps the final observation when the stored digest already matches it', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-repeat-')), { create: true });
  const cold = openProject(mkTmp(join(tmpdir(), 'uk-repeat-cold-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-01-01' };
  try {
    project(ctx, [mod(1)], opts);
    const mixed = [mod(1, {}, 'low'), mod(1)];
    project(ctx, mixed, { ...opts, observedAt: '2026-01-02' });
    assert.equal(ctx.store.get('SELECT observed_at FROM facts').observed_at, opts.observedAt);
    project(cold, mixed, opts);
    assert.deepEqual(rows(ctx), rows(cold));
    assert.equal(ctx.store.get("SELECT blob FROM file_index WHERE adapter='projection:copies'").blob, '-2');
    project(ctx, [mod(1)], opts);
    assert.equal(ctx.store.get("SELECT count(*) AS n FROM file_index WHERE adapter='projection:copies'").n, 0);
    assert.equal(ctx.store.get("SELECT length(facts) AS bytes FROM file_index WHERE adapter='projection:keys'").bytes, 6);
  } finally {
    ctx.store.close();
    cold.store.close();
  }
});

test('a projection planned before a competing publication uses the committed generation and runs', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-project-race-')), { create: true });
  const cold = openProject(mkTmp(join(tmpdir(), 'uk-project-race-cold-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-01-01' };
  try {
    project(ctx, [mod(1)], opts);
    const tx = ctx.store.tx.bind(ctx.store);
    let intervened = false;
    ctx.store.tx = (fn, options) => {
      const result = tx(fn, options);
      if (options?.deferred && !intervened) {
        intervened = true;
        project(ctx, [mod(4), mod(4), mod(5), imp(4, 5)], opts);
      }
      return result;
    };
    let publications = 0;
    const final = [mod(3), mod(2), imp(2, 3)];
    const r = project(ctx, final, { ...opts, commitEvidence() { publications++; } });
    project(cold, final, opts);
    assert.deepEqual(rows(ctx), rows(cold));
    assert.equal(r.generation, 3);
    assert.equal(publications, 1);
  } finally {
    ctx.store.close();
    cold.store.close();
  }
});

test('a colliding run prefix triggers full ID matching before deleting facts', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-prefix-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-01-01' };
  try {
    project(ctx, [mod(1), mod(2)], opts);
    const [{ id: first }, { id: second }] = ctx.store.all('SELECT id FROM facts ORDER BY id');
    // Stand in for a second 96-bit ID in the same 48-bit lookup range.
    ctx.store.run('UPDATE fact_rows SET id_key=? WHERE id=?', factIdKey(first.slice(0, 14) + second.slice(14)), second);
    const result = project(ctx, [mod(3)], opts);
    assert.equal(result.matched, 'store');
    assert.deepEqual(ctx.store.all('SELECT subject FROM facts').map((r) => r.subject), ['module:m3.x']);
  } finally {
    ctx.store.close();
  }
});

test('upgrading a full-key run preserves repeated observations on the first edit', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-legacy-run-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-01-01' };
  try {
    project(ctx, [mod(1), mod(1)], opts);
    const { id, digest } = ctx.store.get('SELECT id, digest FROM facts');
    const key = Buffer.concat([Buffer.from(id.slice(2), 'hex'), Buffer.from(digest, 'base64')]);
    ctx.store.run("UPDATE file_index SET config_digest='1', facts=? WHERE adapter='projection:keys'", Buffer.concat([key, key]));
    ctx.store.run("DELETE FROM file_index WHERE adapter='projection:copies'");
    ctx.store.meta('projection:keys', '1:1');
    const r = project(ctx, [mod(1)], opts);
    assert.equal(r.matched, 'runs');
    assert.deepEqual(JSON.parse(ctx.store.get('SELECT fact_ids FROM nodes').fact_ids), [id]);
    assert.equal(ctx.store.get("SELECT count(*) AS n FROM file_index WHERE adapter='projection:copies'").n, 0);
    // Losing both old metadata sets still permits recovery from the projected graph.
    project(ctx, [mod(1), mod(1)], opts);
    ctx.store.run("DELETE FROM file_index WHERE adapter IN ('projection:copies','projection:keys')");
    assert.equal(project(ctx, [mod(1)], opts).matched, 'store');
    assert.deepEqual(JSON.parse(ctx.store.get('SELECT fact_ids FROM nodes').fact_ids), [id]);
  } finally {
    ctx.store.close();
  }
});

test('reordering observations keeps the attribute precedence and fact order of a cold projection', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-merge-order-')), { create: true });
  const cold = openProject(mkTmp(join(tmpdir(), 'uk-merge-order-cold-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-01-01' };
  try {
    // One edited run, then two complete 256-fact runs swapped without changing their contents.
    for (const size of [1, 256]) {
      const a = Array.from({ length: size }, (_, i) => mod(1, { value: i }));
      const b = Array.from({ length: size }, (_, i) => mod(1, { value: -i - 1 }));
      project(ctx, [...a, ...b], opts);
      project(ctx, [...b, ...a], opts);
      project(cold, [], opts);
      project(cold, [...b, ...a], opts);
      assert.deepEqual(rows(ctx), rows(cold));
    }
  } finally {
    ctx.store.close();
    cold.store.close();
  }
});

test('single-source attributes stay with their original fact when other evidence changes the node', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-node-attrs-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-11-01' };
  const attrs = { description: '測試🪢'.repeat(50) };
  const first = mod(1, attrs);
  const second = nodeFact('module', 'm1.x', { attrs: { extra: true } }, at('other.x'));
  const facts = () => ctx.store.all('SELECT id, attrs, observed_at FROM facts ORDER BY id');
  try {
    project(ctx, [first], opts);
    const [original] = facts();
    assert.equal(original.attrs, JSON.stringify(attrs));
    assert.deepEqual({ ...ctx.store.get('SELECT attrs,node_attrs FROM fact_rows') }, { attrs: null, node_attrs: 1 });
    project(ctx, [first, second], { ...opts, observedAt: '2026-11-02' });
    assert.deepEqual(facts().find((f) => f.id === original.id), original);
    assert.deepEqual(JSON.parse(ctx.store.get('SELECT attrs FROM nodes').attrs), { ...attrs, extra: true });
    project(ctx, [first], opts);
    assert.deepEqual(facts(), [original]);
    assert.equal(ctx.store.get('SELECT node_attrs FROM fact_rows').node_attrs, 1, 'the surviving source shares its attributes again');
    // A raw SQLite writer can replace a node without running its delete trigger.
    ctx.store.db.exec('PRAGMA recursive_triggers=OFF');
    for (const sql of [
      "INSERT OR REPLACE INTO nodes SELECT id,type,name,path,'{}',label,'[]' FROM nodes",
      "UPDATE nodes SET attrs='{}',fact_ids='a non-JSON legacy value'",
      "DELETE FROM nodes",
      "INSERT OR REPLACE INTO node_rows(rowid,type,attrs,label,fact_ids) SELECT rowid,'module','{}',label,'[]' FROM node_rows",
    ]) {
      project(ctx, [], opts);
      project(ctx, [first], opts);
      assert.equal(ctx.store.get('SELECT node_attrs FROM fact_rows').node_attrs, 1);
      ctx.store.run(sql);
      assert.deepEqual(facts(), [original]);
    }
  } finally {
    ctx.store.close();
  }
});

test('projection preserves custom extractors and explicit evidence after the source dictionary fills', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-source-profiles-')), { create: true });
  const opts = { commit: 'c', observedAt: '2026-11-01' };
  const source = (i) => prov({ source_type: 'ast', source_ref: 'sample:1', confidence: 'high',
    extractor: i === 0 ? '測'.repeat(200) : 'custom:' + i,
    scope: i === 1 ? ['group'] : [], contradicts: i === 2 ? ['previous'] : [] });
  const facts = Array.from({ length: 305 }, (_, i) => nodeFact('module', String(i), {}, source(i)));
  const check = () => {
    const rows = ctx.store.all('SELECT subject,extractor,source_type,confidence,scope,contradicts FROM facts');
    assert.equal(rows.length, facts.length);
    for (const row of rows) {
      const p = source(Number(row.subject.slice('module:'.length)));
      assert.deepEqual([row.extractor,row.source_type,row.confidence,JSON.parse(row.scope),JSON.parse(row.contradicts)],
        [p.extractor,p.source_type,p.confidence,p.scope,p.contradicts]);
    }
  };
  try {
    project(ctx, facts, opts);
    check();
    assert.equal(ctx.store.get('SELECT count(*) AS n FROM fact_source_profiles').n, 256);
    assert.equal(ctx.store.get('SELECT count(*) AS n FROM fact_rows WHERE source_profile IS NULL').n, 49);
    facts.shift();
    project(ctx, facts, opts);
    check();
  } finally { ctx.store.close(); }
});

test('schema 19 retains edge evidence and its indexed lookup when a projected edge is deleted', () => {
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-fact-object-')), { create: true });
  const { store } = ctx;
  const target = 'module:名|🪢';
  const opts = { commit: 'c', observedAt: 'then' };
  const facts = [edgeFact('IMPORTS', 'module:source', target, {}, at('source')),
    edgeFact('IMPORTS', 'module:source', 'absent', {}, at('source'))];
  const query = 'SELECT * FROM facts WHERE object=?';
  try {
    project(ctx, facts, opts);
    const evidence = store.all(query, target);
    assert.equal(evidence.length, 1);
    assert.equal(store.get("SELECT object FROM fact_rows WHERE object_key IS NULL").object, 'absent');
    const plan = store.all('EXPLAIN QUERY PLAN ' + query, target).map((r) => r.detail).join('\n');
    assert.match(plan, /USING INDEX facts_object \(object=/);
    assert.match(plan, /USING INDEX facts_object_key \(object_key=/);
    const key = store.get('SELECT object_key FROM fact_rows WHERE id=?', evidence[0].id).object_key;
    store.run('DELETE FROM edges WHERE dst=?', target);
    store.run('DELETE FROM nodes WHERE id=?', target);
    assert.deepEqual(store.all(query, target), evidence);
    assert.equal(store.get('SELECT object_key FROM fact_rows WHERE id=?', evidence[0].id).object_key, key);
    project(ctx, [], opts);
    assert.equal(store.get('SELECT n FROM edge_names WHERE name=?', target), null);
  } finally { store.close(); }
});

test('schema 18 edge evidence keeps its target after pruning, renaming or replacing a dictionary row', () => {
  const store = new Schema18Store(':memory:');
  const target = 'module:名|🪢';
  const query = 'SELECT * FROM facts WHERE object=?';
  try {
    packEdgeEndpoints(store);
    store.run("INSERT INTO edges(src,type,dst,attrs,label,fact_ids) VALUES('module:source','IMPORTS',?,'{}','observed','[]')", target);
    const add = store.db.prepare(`INSERT INTO fact_rows(id,generation,kind,subject,predicate,object,source_type,extractor,confidence,observed_at)
      VALUES(?,1,'edge','module:source','IMPORTS',?,'ast','test','high','then')`);
    add.run('evidence', target);
    add.run('missing', 'absent');
    packFactObjects(store);
    const evidence = store.all(query, target);
    assert.equal(evidence.length, 1);
    assert.equal(store.get("SELECT object FROM fact_rows WHERE object_key IS NULL").object, 'absent');
    const plan = store.all('EXPLAIN QUERY PLAN ' + query, target).map((r) => r.detail).join('\n');
    assert.match(plan, /USING INDEX facts_object \(object=/);
    assert.match(plan, /USING INDEX facts_object_key \(object_key=/);
    store.db.exec('PRAGMA recursive_triggers=OFF');
    for (const change of [
      () => store.run('DELETE FROM edges WHERE dst=?', target),
      () => store.run("UPDATE edge_names SET name='renamed' WHERE name=?", target),
      () => store.run('UPDATE edge_names SET rowid=n+30 WHERE name=?', target),
      () => store.run("INSERT OR REPLACE INTO edge_names(n,name) SELECT n,'replaced' FROM edge_names WHERE name=?", target),
      () => store.run("INSERT OR REPLACE INTO edge_names(name) VALUES(?)", target),
    ]) {
      store.db.exec('SAVEPOINT change_target');
      change();
      assert.deepEqual(store.all(query, target), evidence);
      assert.equal(store.get('SELECT object,object_key FROM fact_rows WHERE id=?', evidence[0].id).object, target);
      store.db.exec('ROLLBACK TO change_target; RELEASE change_target');
    }
    assert.equal(store.get('SELECT object FROM fact_rows WHERE id=?', evidence[0].id).object, null);
  } finally { store.close(); }
});
