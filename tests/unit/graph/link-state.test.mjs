import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import * as K from '../../helpers/kernel.mjs';
import { linkStates } from '../../../runtime/graph/link-state.mjs';
import { casGet, casPut } from '../../../runtime/state/cas.mjs';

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

test('linkers that validate their own inputs can publish file pages without a census snapshot', () => {
  const { state, meta } = setup();
  const read = () => state([['a', 'a-blob']])('bindings');
  const save = (linker, n) => {
    linker.saveFiles(new Map([['a', n]]));
    linker.save({ layout: 'same' }, { trackChanges: false });
    linker.commit();
  };
  save(read(), 1);
  assert.equal(meta('bindings').inputs, undefined);
  const stale = read();
  assert.equal(stale.files().get('a'), 1);
  assert.equal(stale.changed, null);
  save(read(), 2);
  save(stale, 3);
  assert.equal(read().files().get('a'), 2);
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
  assert.deepEqual(read().previous, payload);
  assert.equal(ctx.store.get('SELECT digest FROM artifacts WHERE digest=?', old), null);
});
