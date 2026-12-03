// Randomized differential test of the incremental JavaScript link (#145): over random edits (files
// added, deleted and rewritten, exports renamed, re-export chains and cycles, imports of files that
// do not exist yet), linking with the kept per-file results and link_refs returns exactly what a
// cold link of the same facts returns, and leaves the same input facts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../../../../adapters/language/javascript/index.mjs';
import { censusEntry } from './helpers.mjs';
import { Finishing, memory, rng, withPages } from '../../../helpers/incremental-link.mjs';

const DIRS = ['a', 'a/b', 'c'];
const STEMS = DIRS.flatMap((d) => [0, 1, 2, 3].map((n) => `${d}/m${n}`));

const rel = (fromDir, to) => {
  const f = fromDir ? fromDir.split('/') : [];
  const t = to.split('/');
  let i = 0;
  while (i < f.length && i < t.length - 1 && f[i] === t[i]) i++;
  return (f.length > i ? '../'.repeat(f.length - i) : './') + t.slice(i).join('/');
};

function source(path, r, members) {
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
  // Unused-member evidence (#569): a member held through an imported type, and member reads in any file.
  if (members && path.endsWith('.ts') && r() < 0.3) lines.push(`import { K as Held } from '${spec()}';`, 'export class S {\n  constructor(private readonly held: Held) {}\n}');
  if (members && path.endsWith('.ts') && r() < 0.15) lines.push(`export function use(x: ${pick(['S', 'K'])}) { return x.held; }`);
  return lines.join('\n') + '\n';
}

function link(texts, inc, stats = {}, semantic = new Map()) {
  const files = new Map();
  const factsByFile = new Map();
  for (const [path, text] of [...texts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    files.set(path, censusEntry(path, text));
    if (!path.endsWith('.css')) factsByFile.set(path, adapter.extract(files.get(path), text, { options: {} }));
  }
  const parsed = JSON.parse(JSON.stringify([...factsByFile]));
  const run = (inc ?? memory())(new Map(parsed));
  const facts = new Finishing(parsed);
  const out = adapter.link({ files, factsByFile: facts, options: {}, stats, semantic, incremental: run.inc });
  run.commit();
  return JSON.stringify([withPages(out), [...facts.done()]]);
}

test('an incremental JavaScript link equals a cold link over random edits (#145)', () => {
  const semantic = new Map([['Foreign.cs', { declared: new Map() }]]);
  let relinked = 0, linked = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const r = rng(seed);
    const members = seed > 5;
    const texts = new Map();
    const inc = memory();
    const pathOf = () => {
      const stem = STEMS[Math.floor(r() * STEMS.length)];
      return r() < 0.15 ? `${stem.slice(0, stem.lastIndexOf('/'))}/index.js` : `${stem}${r() < 0.5 ? '.js' : '.ts'}`;
    };
    for (let i = 0; i < 10; i++) texts.set(pathOf(), '');
    for (const p of texts.keys()) texts.set(p, source(p, r, members));
    for (let step = 0; step < 25; step++) {
      const edits = 1 + Math.floor(r() * 3);
      for (let e = 0; e < edits; e++) {
        const roll = r();
        const existing = [...texts.keys()];
        const p = roll < 0.25 && existing.length > 3 ? existing[Math.floor(r() * existing.length)] : pathOf();
        if (roll < 0.25 && existing.length > 3) texts.delete(p);
        else if (roll < 0.3) texts.set(`${DIRS[Math.floor(r() * DIRS.length)]}/style${Math.floor(r() * 2)}.css`, '');
        else texts.set(p, source(p, r, members));
      }
      const stats = {};
      assert.equal(link(texts, inc, stats, semantic), link(texts), `seed ${seed}, step ${step}`);
      relinked += stats.link.javascript.relinked;
      linked += stats.link.javascript.files;
    }
  }
  assert.ok(relinked < linked, `some files keep their link (${relinked} of ${linked} linked again)`);
});

test('JavaScript relinks when a local SCIP verdict appears or disappears without a source edit', () => {
  const texts = new Map([['a.ts', 'export const a = 1;'], ['b.ts', 'export class Held {}']]);
  const foreign = new Map([['Foreign.cs', { declared: new Map() }]]);
  const local = new Map([...foreign, ['a.ts', {
    declared: new Map([['b.ts', { members: ['held'], visibility: 'public', line: 1, type: 'Held' }]]),
  }]]);
  const inc = memory();
  const lexical = link(texts);
  const indexed = link(texts, null, {}, local);
  assert.notEqual(indexed, lexical);
  assert.equal(link(texts, inc, {}, foreign), lexical);
  assert.equal(link(texts, inc, {}, local), indexed);
  assert.equal(link(texts, inc, {}, foreign), lexical);
  const stats = {};
  assert.equal(link(texts, inc, stats, foreign), lexical);
  assert.equal(stats.link.javascript.relinked, 0);
});
