// Randomized differential test of the incremental Python link (#145): over random edits (modules
// added, deleted and rewritten, `__init__` re-exports, absolute, relative and sibling imports,
// `import *`, namespace packages that come and go, imports of modules that do not exist yet,
// cycles, inheritance across modules, a manifest that moves the source roots), linking with the
// kept per-file results and link_refs returns exactly what a cold link of the same facts returns,
// and leaves the same input facts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../../../../adapters/language/python/index.mjs';
import { Finishing, memory, rng, withPages } from '../../../helpers/incremental-link.mjs';

const DIRS = ['pkg', 'pkg/sub', 'ns', 'other'];
const STEMS = DIRS.flatMap((d) => [0, 1, 2].map((n) => `${d}/m${n}`));
const dotted = (p) => p.replace(/\//g, '.');

function source(path, r, members) {
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const name = () => pick(['e0', 'e1', 'K']);
  const m = () => `m${Math.floor(r() * 3)}`;
  const lines = [];
  const n = 1 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const s = pick(STEMS);
    const roll = r();
    if (roll < 0.3) lines.push(`from ${dotted(s)} import ${name()} as v${i}`);
    else if (roll < 0.4) lines.push(`from ${dotted(s.slice(0, s.lastIndexOf('/')))} import ${pick([name(), m()])} as v${i}`);
    else if (roll < 0.5) lines.push(`from . import ${m()} as v${i}`);
    else if (roll < 0.6) lines.push(`from .. import ${m()} as v${i}`);
    else if (roll < 0.7) lines.push(`from .${pick([m(), `sub.${m()}`])} import ${name()} as v${i}`);
    else if (roll < 0.8) lines.push(`from ..${pick(['other', 'pkg', 'ns'])}.${m()} import ${name()} as v${i}`);
    else if (roll < 0.9) lines.push(`import ${m()} as v${i}`);
    else lines.push(`from ${dotted(s)} import *`, `import ${dotted(s)} as v${i}`);
  }
  if (r() < 0.2) lines.push(`import ${dotted(pick(STEMS))}`);
  const v = () => `v${Math.floor(r() * n)}`;
  for (const e of ['e0', 'e1']) if (r() < 0.6) lines.push(`def ${e}():`, `    return ${pick([`${v()}()`, `${v()}.${name()}()`, 'e0()'])}`);
  if (r() < 0.6) {
    lines.push(`class K(${pick([v(), `${v()}.K`])}):`, '    def run(self):', '        return self.base()');
    if (r() < 0.4) lines.push('    def base(self):', '        return 1');
  }
  // Unused-member evidence: a member held through an imported type, read (or not) in any module.
  if (members && r() < 0.3) lines.push(`from ${dotted(pick(STEMS))} import K as Held`, 'class S:', '    def __init__(self, held: Held) -> None:', '        self.held = held');
  if (r() < 0.06) lines.push(`def use(x: ${pick(['S', 'K'])}):`, '    return x.held');
  return lines.join('\n') + '\n';
}

// `tests` stands in for the census classifying a module as test code.
function link(texts, tests, inc, stats = {}, semantic = new Map()) {
  const files = new Map();
  const factsByFile = new Map();
  for (const [path, text] of [...texts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    files.set(path, { path });
    const facts = adapter.extract({ path }, text);
    for (const f of facts) if (tests.has(path) && f.type === 'module') f.attrs.is_test = true;
    factsByFile.set(path, facts);
  }
  const parsed = JSON.parse(JSON.stringify([...factsByFile]));
  const run = (inc ?? memory())(new Map(parsed));
  const facts = new Finishing(parsed);
  const out = adapter.link({ files, factsByFile: facts, options: {}, stats, semantic, incremental: run.inc });
  run.commit();
  // A page is read in path order, as projection merges pages before the rest.
  return JSON.stringify([out.filter((f) => !new Set([...out.pages.values()].flatMap((v) => (typeof v === 'function' ? [] : v))).has(f)), withPages(Object.assign([], { pages: out.pages })), [...facts.done()]]);
}

test('an incremental Python link equals a cold link over random edits (#145)', () => {
  const semantic = new Map([['Foreign.cs', { declared: new Map() }]]);
  let relinked = 0, linked = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const r = rng(seed);
    // Half the seeds have unused-member evidence, which reads every module; the others read only what a change reaches (#145 M4).
    const members = seed > 4;
    const texts = new Map();
    const tests = new Set();
    const inc = memory();
    const pathOf = () => {
      const stem = STEMS[Math.floor(r() * STEMS.length)];
      return r() < 0.15 ? `${stem.slice(0, stem.lastIndexOf('/'))}/__init__.py` : `${stem}.py${r() < 0.05 ? 'i' : ''}`;
    };
    for (let i = 0; i < 12; i++) texts.set(pathOf(), '');
    for (const p of texts.keys()) texts.set(p, source(p, r, members));
    for (let step = 0; step < 40; step++) {
      const edits = 1 + Math.floor(r() * 3);
      for (let e = 0; e < edits; e++) {
        const roll = r();
        const existing = [...texts.keys()];
        const p = roll < 0.3 && existing.length > 3 ? existing[Math.floor(r() * existing.length)] : pathOf();
        if (roll < 0.22 && existing.length > 3) texts.delete(p);
        else if (roll < 0.3 && existing.length > 3) {
          if (!tests.delete(p)) tests.add(p);
        } else if (roll < 0.33) {
          // A manifest moves the source roots: `other` (and `other/src`) become roots, or stop being ones.
          if (texts.has('other/pyproject.toml')) texts.delete('other/pyproject.toml');
          else texts.set('other/pyproject.toml', '[project]\nname = "other"\n');
        } else texts.set(p, source(p, r, members));
      }
      const stats = {};
      assert.equal(link(texts, tests, inc, stats, semantic), link(texts, tests), `seed ${seed}, step ${step}`);
      relinked += stats.link.python.relinked;
      linked += stats.link.python.files;
    }
  }
  assert.ok(relinked < linked * 0.7, `files keep their link (${relinked} of ${linked} linked again)`);
});

test('Python relinks when a local SCIP verdict appears or disappears without a source edit', () => {
  const texts = new Map([['a.py', 'a = 1\n'], ['b.py', 'class Held:\n    pass\n']]);
  const tests = new Set();
  const foreign = new Map([['Foreign.cs', { declared: new Map() }]]);
  const local = new Map([...foreign, ['a.py', {
    declared: new Map([['b.py', { members: ['held'], visibility: 'public', line: 1, type: 'Held' }]]),
  }]]);
  const inc = memory();
  const lexical = link(texts, tests);
  const indexed = link(texts, tests, null, {}, local);
  assert.notEqual(indexed, lexical);
  assert.equal(link(texts, tests, inc, {}, foreign), lexical);
  assert.equal(link(texts, tests, inc, {}, local), indexed);
  assert.equal(link(texts, tests, inc, {}, foreign), lexical);
  const stats = {};
  assert.equal(link(texts, tests, inc, stats, foreign), lexical);
  assert.equal(stats.link.python.relinked, 0);
});
