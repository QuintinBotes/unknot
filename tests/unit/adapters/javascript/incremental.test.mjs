// Randomized differential test of the incremental JavaScript link (#145): over random edits (files
// added, deleted and rewritten, exports renamed, re-export chains and cycles, imports of files that
// do not exist yet), linking with the kept per-file results and link_refs returns exactly what a
// cold link of the same facts returns, and leaves the same input facts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../../../../adapters/language/javascript/index.mjs';
import { censusEntry } from './helpers.mjs';

/** In-memory stand-in for runtime/graph/link-state.mjs: one publication, replaced on commit. */
function memory() {
  let state = null;
  return (factsByFile) => {
    const inputs = new Map([...factsByFile].map(([p, f]) => [p, JSON.stringify(f)]));
    const changed = state && new Set([...inputs.keys(), ...state.inputs.keys()].filter((p) => inputs.get(p) !== state.inputs.get(p)));
    const copy = (v) => JSON.parse(JSON.stringify(v));
    let next, files, refs, selective = false;
    return {
      inc: {
        previous: state?.data ?? null,
        changed,
        files: () => { selective = true; return new Map([...state.files].map(([p, r]) => [p, copy(r)])); },
        save: (d) => { next = d; },
        saveFiles: (m) => { files = m; },
        saveRefs: (m) => { refs = m; },
        refsTo: (keys) => new Set([...state.refs].filter(([, tos]) => tos.some((t) => keys.includes(t))).map(([from]) => from)),
      },
      commit() {
        const kept = selective ? [...state.files].filter(([p]) => inputs.has(p)) : [];
        const read = selective ? [...state.refs].filter(([p]) => !changed.has(p) && !refs.has(p)) : [];
        state = { data: copy(next), inputs, files: new Map([...kept, ...[...files].map(([p, r]) => [p, copy(r)])]), refs: new Map([...read, ...refs]) };
      },
    };
  };
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DIRS = ['a', 'a/b', 'c'];
const STEMS = DIRS.flatMap((d) => [0, 1, 2, 3].map((n) => `${d}/m${n}`));

const rel = (fromDir, to) => {
  const f = fromDir ? fromDir.split('/') : [];
  const t = to.split('/');
  let i = 0;
  while (i < f.length && i < t.length - 1 && f[i] === t[i]) i++;
  return (f.length > i ? '../'.repeat(f.length - i) : './') + t.slice(i).join('/');
};

function source(path, r) {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  // A stem, the same with `.js` (resolved to .ts too), a directory holding an index, or an asset.
  const spec = () => rel(dir, pick([...STEMS, ...STEMS.map((s) => `${s}.js`), ...DIRS, ...DIRS.map((d) => `${d}/style0.css`)]));
  const lines = [];
  const n = 1 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) lines.push(`import { e${Math.floor(r() * 3)} as v${i} } from '${spec()}';`);
  if (r() < 0.4) lines.push(`export * from '${spec()}';`);
  if (r() < 0.3) lines.push(`export { e${Math.floor(r() * 3)} } from '${spec()}';`);
  for (let e = 0; e < 3; e++) if (r() < 0.6) lines.push(`export function e${e}() { return v${Math.floor(r() * n)}(); }`);
  if (r() < 0.3) lines.push('export class K extends v0 {}');
  return lines.join('\n') + '\n';
}

function link(texts, inc, stats = {}) {
  const files = new Map();
  const factsByFile = new Map();
  for (const [path, text] of [...texts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    files.set(path, censusEntry(path, text));
    if (!path.endsWith('.css')) factsByFile.set(path, adapter.extract(files.get(path), text, { options: {} }));
  }
  const parsed = JSON.parse(JSON.stringify([...factsByFile]));
  const run = inc?.(new Map(parsed));
  const facts = new Map(parsed);
  const out = adapter.link({ files, factsByFile: facts, options: {}, stats, incremental: run?.inc });
  run?.commit();
  return JSON.stringify([out, [...facts]]);
}

test('an incremental JavaScript link equals a cold link over random edits (#145)', () => {
  let relinked = 0, linked = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const r = rng(seed);
    const texts = new Map();
    const inc = memory();
    const pathOf = () => {
      const stem = STEMS[Math.floor(r() * STEMS.length)];
      return r() < 0.15 ? `${stem.slice(0, stem.lastIndexOf('/'))}/index.js` : `${stem}${r() < 0.5 ? '.js' : '.ts'}`;
    };
    for (let i = 0; i < 10; i++) texts.set(pathOf(), '');
    for (const p of texts.keys()) texts.set(p, source(p, r));
    for (let step = 0; step < 25; step++) {
      const edits = 1 + Math.floor(r() * 3);
      for (let e = 0; e < edits; e++) {
        const roll = r();
        const existing = [...texts.keys()];
        const p = roll < 0.25 && existing.length > 3 ? existing[Math.floor(r() * existing.length)] : pathOf();
        if (roll < 0.25 && existing.length > 3) texts.delete(p);
        else if (roll < 0.3) texts.set(`${DIRS[Math.floor(r() * DIRS.length)]}/style${Math.floor(r() * 2)}.css`, '');
        else texts.set(p, source(p, r));
      }
      const stats = {};
      assert.equal(link(texts, inc, stats), link(texts), `seed ${seed}, step ${step}`);
      relinked += stats.link.javascript.relinked;
      linked += stats.link.javascript.files;
    }
  }
  assert.ok(relinked < linked, `some files keep their link (${relinked} of ${linked} linked again)`);
});
