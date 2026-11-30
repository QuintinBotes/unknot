// Projection by pages (#145 M4): a re-map projects again only the pages that changed and merges a
// node or edge again from the pages that hold its facts. Random edit sequences over pages that share
// nodes (a table several files declare, a package containing modules, constants that come and go,
// repeated facts and an id held with two signatures) are compared, row by row, with projecting the
// same input into an empty store.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkTmp } from '../../helpers/tmp.mjs';
import { rng } from '../../helpers/incremental-link.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-pages-home-'));
const { openProject } = await import('../../../runtime/context.mjs');
const { project } = await import('../../../runtime/graph/builder.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');

const rows = (ctx) => {
  const all = (sql) => ctx.store.all(sql).map((r) => ({ ...r }));
  return {
    facts: all('SELECT id, kind, subject, predicate, object, attrs, source_type, source_ref, extractor, confidence, scope, contradicts, digest FROM facts ORDER BY id'),
    nodes: all('SELECT * FROM nodes ORDER BY id'),
    edges: all('SELECT * FROM edges ORDER BY id'),
  };
};

const PATHS = Array.from({ length: 12 }, (_, i) => `src/p${i}.x`);

/** One page's facts: mostly about its own path, some about shared nodes and other pages. */
function pageFacts(r, path, salt) {
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const at = (conf = 'high') => prov({ source_type: r() < 0.2 ? 'inference' : 'ast', source_ref: `${path}:${1 + Math.floor(r() * 3)}`, extractor: 'test', confidence: conf });
  const out = [nodeFact('module', path, { path, attrs: { v: salt % 3 } }, at())];
  const n = Math.floor(r() * 6);
  for (let i = 0; i < n; i++) {
    const roll = r();
    const other = pick(PATHS);
    if (roll < 0.25) out.push(nodeFact('function', `${path}#f${Math.floor(r() * 3)}`, { attrs: { n: Math.floor(r() * 3) } }, at()));
    else if (roll < 0.45) out.push(edgeFact('IMPORTS', `module:${path}`, `module:${other}`, { line: Math.floor(r() * 2) }, at()));
    else if (roll < 0.55) out.push(nodeFact('table', pick(['t1', 't2']), { attrs: { from: path, w: Math.floor(r() * 2) } }, at()));
    else if (roll < 0.62) out.push(edgeFact('CONTAINS', 'package:pkg', `module:${path}`, {}, at()));
    else if (roll < 0.7) out.push(edgeFact('DEFINES', `module:${path}`, `constant:${pick(['c1', 'c2'])}`, {}, at()));
    else if (roll < 0.76) out.push(nodeFact('constant', pick(['c1', 'c2']), {}, at()));
    else if (roll < 0.82) out.push(edgeFact('CALLS', `function:${other}#f0`, `function:${path}#f1`, {}, at()));
    else if (roll < 0.88) out.push(edgeFact('QUERIES', `module:${path}`, `table:${pick(['t1', 't2'])}`, {}, at()));
    else if (roll < 0.94 && out.length) out.push(out[Math.floor(r() * out.length)]); // a repeated observation
    else out.push(nodeFact('module', other, { attrs: { seen_from: path } }, at(r() < 0.5 ? 'high' : 'low')));
  }
  return out;
}

function state(r) {
  const files = new Map();
  for (const p of PATHS) if (r() < 0.8) files.set(p, { salt: Math.floor(r() * 1000), facts: null });
  const linked = new Map();
  for (const p of files.keys()) if (r() < 0.5) linked.set(p, { salt: Math.floor(r() * 1000), facts: null });
  return { files, linked, rest: Math.floor(r() * 1000), was: 0, now: 0 };
}

const factsOf = (path, e, tag) => (e.facts ??= pageFacts(rng(e.salt * 7919 + tag), path, e.salt));
const restOf = (s) => pageFacts(rng(s.rest), 'src/rest.x', s.rest).concat([nodeFact('package', 'pkg', { attrs: { r: s.rest % 2 } }, prov({ source_type: 'config', source_ref: 'package.json:1', extractor: 'test' }))]);

/** The projection input, with pages' signatures standing for their content (and `dirty` when told so). */
function input(s, { forget = false } = {}) {
  const pages = (m, tag) => new Map([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, e]) => [p, { sig: forget ? 'same' : `${e.salt}`, dirty: forget && e.changed, facts: () => factsOf(p, e, tag) }]));
  return { epoch: 'e', sections: [
    { id: '', pages: pages(s.files, 1), rest: [] },
    { id: 'linker', pages: pages(s.linked, 2), rest: restOf(s).slice(0, 2), stamp: { was: s.was, now: s.now } },
    { id: null, pages: null, rest: restOf(s).slice(2) },
  ] };
}

function edit(r, s) {
  for (const e of [...s.files.values(), ...s.linked.values()]) e.changed = false;
  const n = 1 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const roll = r();
    const p = PATHS[Math.floor(r() * PATHS.length)];
    if (roll < 0.5) s.files.set(p, { salt: Math.floor(r() * 1000), changed: true });
    else if (roll < 0.65) { s.files.delete(p); s.linked.delete(p); }
    else if (roll < 0.85) { if (s.files.has(p)) s.linked.set(p, { salt: Math.floor(r() * 1000), changed: true }); }
    else if (roll < 0.92) s.linked.delete(p);
    else s.rest = Math.floor(r() * 1000);
  }
  // The linker published (its kept results came from the last publication), or another map published meanwhile.
  s.now = s.was + 1;
  if (r() < 0.1) s.was = -1;
}

test('projecting changed pages stores what projecting every page into an empty store stores (#145 M4)', () => {
  const opts = { commit: 'c', observedAt: '2026-01-01T00:00:00Z' };
  for (let seed = 1; seed <= 12; seed++) {
    const r = rng(seed);
    const ctx = openProject(mkTmp(join(tmpdir(), 'uk-pages-')), { create: true });
    const s = state(r);
    project(ctx, input(s), opts);
    for (let step = 0; step < 15; step++) {
      edit(r, s);
      // Half the steps state the change with `dirty` instead of a new signature.
      const forget = r() < 0.5;
      const got = project(ctx, input(s, { forget }), opts);
      s.was = s.now;
      const cold = openProject(mkTmp(join(tmpdir(), 'uk-pages-cold-')), { create: true });
      const want = project(cold, input(s), opts);
      assert.deepEqual(rows(ctx), rows(cold), `seed ${seed} step ${step}`);
      assert.deepEqual([got.facts, got.nodes, got.edges], [want.facts, want.nodes, want.edges], `seed ${seed} step ${step}: counts`);
      cold.store.close();
    }
    ctx.store.close();
  }
});

test('an unchanged re-map reads no page, and an edit reads the pages holding what it merges again', () => {
  const opts = { commit: 'c', observedAt: '2026-01-01T00:00:00Z' };
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-pages-read-')), { create: true });
  const s = state(rng(99));
  const read = new Set();
  const counted = (inp) => {
    for (const sec of inp.sections) for (const [p, page] of sec.pages ?? []) { const facts = page.facts; page.facts = () => { read.add(`${sec.id}:${p}`); return facts(); }; }
    return inp;
  };
  project(ctx, input(s), opts);
  read.clear();
  const none = project(ctx, counted(input(s)), opts);
  assert.equal(none.changed, false);
  assert.equal(none.matched, 'runs');
  assert.deepEqual([...read], []);
  const p = [...s.files.keys()][0];
  s.files.get(p).salt += 1;
  s.files.get(p).facts = null;
  project(ctx, counted(input(s)), opts);
  assert.ok(read.has(`:${p}`) && read.size < s.files.size + s.linked.size, `reads the edited page and few others (${[...read]})`);
  ctx.store.close();
});
