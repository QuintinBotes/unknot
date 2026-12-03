// The clone linker re-pairs only modules a change can reach, and its result equals a full link
// (#88, FR-001/FR-002). Random fingerprints over a small hash alphabet put many posting lists
// around MAX_POSTINGS (20), the bound a change can push a list over or under.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter, { EXTRACTOR as EX } from '../../../../adapters/quality/index.mjs';
import { prov } from '../../../../runtime/graph/facts.mjs';

/** mulberry32, so a failure reproduces. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const moduleFact = (path, fps) => ({ kind: 'node', id: `module:${path}`, type: 'module', name: path, path, attrs: { fingerprints: fps, fp_lines: 400 }, provenance: prov({ source_type: 'ast', source_ref: `${path}:1`, extractor: EX, confidence: 'medium' }) });
// A module is three segments drawn from a shared pool; a segment is ten consecutive hashes, so two
// modules holding one share a run of lines (a clone), and each hash's posting list is about as long
// as the number of modules holding its segment.
const fpsOf = (rnd, n, pool) => Array.from({ length: n }, () => Math.floor(rnd() * pool)).flatMap((seg, s) => Array.from({ length: 10 }, (_, i) => [seg * 100 + i, (s * 10 + i) * 2 + 1, (s * 10 + i) * 2 + 6]));

/** The files whose facts a link read one by one. */
class Reads extends Map {
  read = new Set();
  get(path) { this.read.add(path); return super.get(path); }
}

/** One link over `tree` (path → fingerprints), with or without incremental state. */
function link(tree, incremental) {
  const factsByFile = new Reads(Object.entries(tree).map(([p, fps]) => [p, [moduleFact(p, fps.map((x) => [...x]))]]));
  // Every seventh module is a test: test-to-test pairs are skipped.
  const files = new Map(Object.keys(tree).map((p) => [p, { path: p, kind: Number(p.slice(1, -3)) % 7 === 0 ? 'test' : 'source' }]));
  const stats = {};
  const out = adapter.link({ files, factsByFile, options: {}, stats, incremental });
  return { out: JSON.parse(JSON.stringify(out)), stats, read: factsByFile.read };
}

/** An incremental state as linkStates gives it: the previous publication's state and kept rows, which `saveFiles` updates. */
function stateFrom(saved, rows, changed, { stale = false } = {}) {
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  let selective = false;
  return {
    changed,
    previous: saved,
    // `stale`: another map published since, so no kept row reads.
    kept() { if (!changed) return null; selective = true; return { get: (k) => (stale ? undefined : clone(rows.get(k))) }; },
    save(d) { this.data = clone(d); },
    saveFiles(entries) {
      const next = selective ? new Map(rows) : new Map();
      if (selective) for (const k of [...changed, ...entries.keys()]) next.delete(k);
      for (const [k, v] of entries) next.set(k, clone(v));
      this.rows = next;
    },
  };
}

test('an incremental clone link equals a full one across random edits, deletions and additions', () => {
  let clones = 0;
  let relinked = 0;
  for (let seed = 1; seed <= 25; seed++) {
    const rnd = prng(seed);
    const pool = 8 + Math.floor(rnd() * 6);
    let tree = {};
    for (let i = 0; i < 60; i++) tree[`m${i}.js`] = fpsOf(rnd, 3, pool);
    let saved = null;
    let rows = null;
    for (let round = 0; round < 6; round++) {
      const next = { ...tree };
      const changed = new Set();
      for (let k = 0; k < 1 + Math.floor(rnd() * 4); k++) {
        const p = `m${Math.floor(rnd() * 70)}.js`;
        changed.add(p);
        if (rnd() < 0.2 && next[p]) delete next[p];
        else next[p] = fpsOf(rnd, 3, pool);
      }
      const full = link(next, stateFrom(null, new Map(), null));
      if (saved) {
        // From the last publication: kept rows (read by key) when they can tell, else every file.
        const state = stateFrom(saved, rows, changed, { stale: rnd() < 0.15 });
        const got = link(next, state);
        assert.deepEqual(got.out, full.out, `seed ${seed} round ${round}`);
        assert.ok(got.stats.link.quality.relinked <= full.stats.link.quality.relinked);
        relinked += got.stats.link.quality.relinked;
        // The rows it kept are those a full link of this tree keeps.
        const fresh = stateFrom(null, new Map(), null);
        link(next, fresh);
        const norm = (m) => [...m].filter(([, v]) => !(v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)).sort(([a], [b]) => (a < b ? -1 : 1));
        assert.deepEqual(norm(state.rows), norm(fresh.rows), `seed ${seed} round ${round}: kept rows`);
        assert.deepEqual(new Map(state.data.boilerplate.map((h, i) => [h, state.data.counts[i]])), new Map(fresh.data.boilerplate.map((h, i) => [h, fresh.data.counts[i]])));
        saved = state.data;
        rows = state.rows;
      } else {
        const state = stateFrom(null, new Map(), null);
        link(next, state);
        saved = state.data;
        rows = state.rows;
      }
      clones += full.out.length;
      tree = next;
    }
  }
  assert.ok(clones > 100, `the fixture makes clones (${clones})`);
  assert.ok(relinked > 0);
});

test('kept rows of another publication link every file again', () => {
  const rnd = prng(3);
  const tree = {};
  for (let i = 0; i < 30; i++) tree[`m${i}.js`] = fpsOf(rnd, 3, 10);
  tree['lonely.js'] = Array.from({ length: 12 }, (_, i) => [900000 + i, i * 2 + 1, i * 2 + 6]);
  const first = stateFrom(null, new Map(), null);
  link(tree, first);
  const next = { ...tree };
  delete next['lonely.js'];
  // Deleting a file that had no clone reads no posting row: only the kept head tells the rows are not this publication's.
  const state = stateFrom(first.data, first.rows, new Set(['lonely.js']), { stale: true });
  const got = link(next, state);
  const fresh = stateFrom(null, new Map(), null);
  const full = link(next, fresh);
  assert.deepEqual(got.out, full.out);
  assert.deepEqual([...state.rows].sort(), [...fresh.rows].sort());
});

test('a changed file with the fingerprints it had writes no posting bucket again (#567)', () => {
  const rnd = prng(7);
  const tree = {};
  for (let i = 0; i < 30; i++) tree[`m${i}.js`] = fpsOf(rnd, 3, 10);
  const first = stateFrom(null, new Map(), null);
  link(tree, first);
  // A comment edit: the file is linked again, its hashes and their files are as they were.
  const state = stateFrom(first.data, first.rows, new Set(['m4.js']));
  let written;
  const save = state.saveFiles;
  state.saveFiles = function (entries) { written = [...entries.keys()]; save.call(this, entries); };
  const got = link(tree, state);
  assert.deepEqual(written, ['m4.js']);
  assert.deepEqual(got.out, link(tree, stateFrom(null, new Map(), null)).out);
  assert.deepEqual([...state.rows].sort(), [...first.rows].sort());
});

// Segments `ids` in slots 0, 1, …: modules holding a segment share its ten hashes, a clone.
const segments = (ids) => ids.flatMap((seg, s) => Array.from({ length: 10 }, (_, i) => [seg * 100 + i, (s * 10 + i) * 2 + 1, (s * 10 + i) * 2 + 6]));

test('a change reads the changed files and their clone peers, not the peers of those (#569)', () => {
  // m1 shares segment 1 with m2; m2 shares segment 2 with m15..m19, which m1 does not hold.
  const tree = { 'm1.js': segments([1, 3]), 'm2.js': segments([1, 2]) };
  for (let i = 15; i < 20; i++) tree[`m${i}.js`] = segments([2, i]);
  const first = stateFrom(null, new Map(), null);
  link(tree, first);
  const next = { ...tree, 'm1.js': segments([1, 4]) };
  const state = stateFrom(first.data, first.rows, new Set(['m1.js']));
  const got = link(next, state);
  assert.deepEqual([...got.read].sort(), ['m1.js', 'm2.js']);
  assert.deepEqual(got.out, link(next, stateFrom(null, new Map(), null)).out);
  // m2's pairs with m15..m19 are kept from its last list.
  assert.equal(got.out.find((f) => f.path === 'm2.js').attrs.clones.length, 6);
});

test('clone lists cut at fifty entries equal a full link across random edits (#569)', () => {
  let cut = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const rnd = prng(seed);
    // About seventeen holders per segment, six segments a module: some modules have more than fifty clones.
    let tree = {};
    for (let i = 0; i < 200; i++) tree[`m${i}.js`] = segments(Array.from({ length: 6 }, () => Math.floor(rnd() * 70)));
    let state = stateFrom(null, new Map(), null);
    link(tree, state);
    for (let round = 0; round < 4; round++) {
      const next = { ...tree };
      const changed = new Set();
      for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) {
        const p = `m${Math.floor(rnd() * 200)}.js`;
        changed.add(p);
        next[p] = segments(Array.from({ length: 6 }, () => Math.floor(rnd() * 70)));
      }
      const inc = stateFrom(state.data, state.rows, changed);
      const got = link(next, inc);
      const full = link(next, stateFrom(null, new Map(), null));
      assert.deepEqual(got.out, full.out, `seed ${seed} round ${round}`);
      cut += full.out.filter((f) => f.attrs.clones.length === 50).length;
      state = inc;
      tree = next;
    }
  }
  assert.ok(cut > 0, 'some lists are cut');
});

test('a changed file with the fingerprints and census entry it had reads no posting row (#569)', () => {
  const rnd = prng(11);
  const tree = {};
  for (let i = 0; i < 30; i++) tree[`m${i}.js`] = fpsOf(rnd, 3, 10);
  const first = stateFrom(null, new Map(), null);
  link(tree, first);
  // A comment edit: the file was extracted again, with the fingerprints it had.
  const state = stateFrom(first.data, first.rows, new Set(['m4.js']));
  state.sameEntry = () => true;
  state.previousFacts = (path) => [moduleFact(path, tree[path])];
  const kept = state.kept;
  const read = [];
  state.kept = function () { const k = kept.call(this); return { get: (key) => { read.push(key); return k.get(key); } }; };
  const got = link(tree, state);
  // Only the head row that tells the kept rows are this publication's.
  assert.deepEqual(read, ['//postings']);
  assert.deepEqual(got.out, link(tree, stateFrom(null, new Map(), null)).out);
  assert.deepEqual([...state.rows].sort(), [...first.rows].sort());
});
