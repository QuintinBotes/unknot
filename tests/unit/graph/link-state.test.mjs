import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import { linkInputs, linkStates } from '../../../runtime/graph/link-state.mjs';
import { casGet, casPut } from '../../../runtime/state/cas.mjs';
import { lazyExtractions } from '../../../runtime/state/extraction-cache.mjs';
import { mapStaging } from '../../../runtime/state/map-staging.mjs';

after(() => K.cleanup());

function setup() {
  const { ctx } = K.makeProject({ files: {} });
  const state = (paths, extracted = []) => {
    const files = new Map(paths.map(([path, blob]) => [path, { blob, kind: 'code' }]));
    return linkStates(ctx, 'test-key', { perFile: files, filesByPath: files, extractedPaths: extracted, staleRows: new Map() });
  };
  const meta = (id) => JSON.parse(ctx.store.meta('link:' + id));
  return { ctx, state, meta };
}
function publish(linker, data) { linker.save(data); linker.commit(); }

test('each incremental linker compares to its own last successful publication', () => {
  const { ctx, state, meta } = setup();
  const paths = [['__proto__', 'old'], ['constructor', 'kept'], ['removed', 'old']];
  const initial = state(paths);
  publish(initial('one'), [1]);
  publish(initial('two'), [2]);
  assert.equal(meta('one').inputs, meta('two').inputs);
  const older = meta('one').inputs;
  const nextPaths = [['__proto__', 'changed'], ['constructor', 'kept'], ['new', 'v1']];
  const next = state(nextPaths, ['constructor']);
  const first = next('one'), second = next('two');
  assert.deepEqual(first.changed, new Set(['__proto__', 'constructor', 'removed', 'new']));
  first.changed.clear();
  assert.equal(second.changed.size, 4);
  publish(first, [3]); // the second linker fails before publication
  assert.deepEqual(first.previous, [1]);
  assert.equal(meta('two').inputs, older);
  assert.ok(casGet(ctx, older).length);
  const retry = state(nextPaths);
  assert.deepEqual(retry('one').changed, new Set());
  const lagging = retry('two');
  assert.deepEqual(lagging.changed, new Set(['__proto__', 'removed', 'new']));
  assert.deepEqual(lagging.previous, [2]);
  publish(lagging, [4]);
  assert.equal(meta('one').inputs, meta('two').inputs);
  assert.throws(() => casGet(ctx, older), /no artifact/);
});

test('a stale linker cannot publish over a newer result and missing snapshots force a full link', () => {
  const { ctx, state, meta } = setup();
  publish(state([['a', 'initial']])('one'), { time: 0 });
  const stale = state([['a', 'stale']])('one');
  assert.deepEqual(stale.previous, { time: 0 });
  publish(state([['a', 'latest']])('one'), { time: 1 });
  const latest = meta('one');
  publish(stale, { time: 2 });
  assert.deepEqual(meta('one'), latest);
  const hex = latest.inputs.slice('sha256:'.length);
  rmSync(join(ctx.paths.cas, 'sha256', hex.slice(0, 2), hex.slice(2)));
  const recovering = state([['a', 'latest']])('one');
  assert.equal(recovering.previous, null);
  assert.equal(recovering.changed, null);
  publish(recovering, { time: 3 });
  assert.deepEqual(state([['a', 'latest']])('one').previous, { time: 3 });
});

test('a later linker can publish its snapshot after another map has retired the blob', () => {
  const { ctx, state, meta } = setup();
  const olderMap = state([['a', 'old']]);
  publish(olderMap('one'), {});
  const previous = meta('one').inputs;
  publish(state([['a', 'new']])('one'), {});
  assert.throws(() => casGet(ctx, previous), /no artifact/);
  publish(olderMap('two'), {});
  assert.equal(meta('two').inputs, previous);
  assert.deepEqual(state([['a', 'old']])('two').changed, new Set());
});

test('a summary-only publication invalidates concurrent readers of the old chunks', () => {
  const { state, meta } = setup();
  const read = () => state([['a', 'same-blob']], ['a'])('one');
  const first = read();
  first.saveSummaries(new Map([['a', 1]]), true);
  publish(first, {});
  const before = meta('one');
  const stale = read();
  const newer = read();
  assert.equal(stale.summaries().get('a'), 1);
  assert.equal(newer.summaries().get('a'), 1);
  newer.saveSummaries(new Map([['a', 2]]));
  publish(newer, {});
  assert.equal(meta('one').ref, before.ref);
  assert.equal(meta('one').inputs, before.inputs);
  assert.equal(stale.summaries().size, 0);
  stale.saveSummaries(new Map([['a', 3]]));
  publish(stale, {});
  assert.equal(read().summaries().get('a'), 2);
});

test('staged incremental inputs keep copies without decoding unchanged files', () => {
  const { ctx } = setup();
  const adapter = { id: 'test', link() {}, linkInput: { copy: true, reads: (f) => f.kind === 'wanted' } };
  function run(rows, staged) {
    const filesByPath = new Map(rows.map(([path, blob]) => [path, { blob, kind: 'source' }]));
    const source = lazyExtractions(ctx.store.db, { staged });
    for (const [path, , facts] of rows) source.add(path, adapter.id, { json: JSON.stringify(facts) });
    const perFile = source.facts();
    const state = linkStates(ctx, 'test-key', { perFile, filesByPath, extractedPaths: [], staleRows: new Map(), staged })('inputs');
    const factsFor = linkInputs(state, perFile, [adapter], staged);
    state.commit();
    return { facts: [...factsFor(adapter)], reads: source.counts.files };
  }
  const kept = { kind: 'wanted', value: 'kept' };
  const added = { kind: 'wanted', value: 'added' };
  const before = [
    ['keep', 'a', [kept]],
    ['edit', 'a', [added]],
    ['delete', 'a', [added]],
  ];
  assert.equal(run(before).reads, 3);
  const after = [
    ['keep', 'a', [kept]],
    ['edit', 'b', [{ kind: 'ignored' }]],
    ['add', 'a', [added]],
  ];
  const expected = [['add', [added]], ['keep', [kept]]];
  const staged = mapStaging(ctx.store, { incremental: true });
  try {
    assert.deepEqual(run(after, staged), { facts: expected, reads: 2 });
  } finally { staged.close(); }
  assert.deepEqual(run(after), { facts: expected, reads: 0 });
});

test('a large raw JSON linker publication is reused and replaced by a compressed artifact', () => {
  const { ctx, state, meta } = setup();
  const read = () => state([['a', 'old']])('one');
  publish(read(), {});
  const payload = { names: Array(1000).fill('same-name') };
  const raw = JSON.stringify({ adapter: 'one', data: payload });
  const old = casPut(ctx, raw, { label: 'link.one', mediaType: 'application/json' });
  ctx.store.meta('link:one', JSON.stringify({ ...meta('one'), ref: old }));
  const upgrading = read();
  assert.deepEqual(upgrading.previous, payload);
  assert.equal(upgrading.changed.size, 0);
  publish(upgrading, payload);
  const bytes = casGet(ctx, meta('one').ref);
  assert.equal(bytes.readUInt16BE(), 0x1f8b);
  assert.ok(bytes.length < Buffer.byteLength(raw));
  const hit = read();
  assert.deepEqual(hit.previous, payload);
  const ref = meta('one').ref;
  publish(hit, payload);
  assert.equal(meta('one').ref, ref);
  publish(read(), { names: ['changed', ...payload.names] });
  assert.notEqual(meta('one').ref, ref);
  assert.equal(read().previous.names[0], 'changed');
  assert.equal(ctx.store.get('SELECT digest FROM artifacts WHERE digest=?', old), null);
});
