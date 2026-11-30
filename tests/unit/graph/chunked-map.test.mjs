// A path-keyed map kept in chunks (#145): each save, written over what the last one read, reads
// back as exactly the map saved, through random additions, changes and removals; a save after
// another writer's rewrites every chunk.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { rng } from '../../helpers/incremental-link.mjs';
import { readChunked, writeChunked } from '../../../runtime/graph/chunked-map.mjs';

after(() => K.cleanup());

test('a chunked map reads back as saved across random edits, and after another writer', () => {
  const { store } = K.makeProject().ctx;
  const r = rng(9);
  let map = new Map();
  for (let i = 0; i < 400; i++) map.set(`src/f${i}.ts`, [i, `sig${i}`]);
  writeChunked(store, 't', 'k', 's0', map);
  for (let step = 1; step <= 30; step++) {
    const prior = readChunked(store, 't', 'k', `s${step - 1}`);
    assert.deepEqual(prior.entries, map, `step ${step}: reads back as saved`);
    map = new Map(map);
    for (let n = 0; n < 1 + Math.floor(r() * 6); n++) {
      const path = `src/f${Math.floor(r() * 450)}.ts`;
      if (r() < 0.3) map.delete(path);
      else map.set(path, [step, `sig${Math.floor(r() * 3)}`]);
    }
    if (step % 10 === 0) writeChunked(store, 't', 'k', 'other', new Map([['x', 1]])); // another writer
    writeChunked(store, 't', 'k', `s${step}`, map, prior);
  }
  assert.equal(readChunked(store, 't', 'k', 'stale'), null);
  assert.equal(readChunked(store, 't', 'other-key', 's30'), null);
});
