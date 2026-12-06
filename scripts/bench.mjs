#!/usr/bin/env node
// Published benchmark (spec §28): deterministic fixture repositories, cold and incremental
// supervised maps, with peak RSS, store size and time per phase. Numbers come from
// running this script on a stated machine; docs/benchmarks.md records one such run and how to
// reproduce it.
//
//   node scripts/bench.mjs [--quick] [--large] [--sizes 1k,50k,250k,1m] [--csharp-scip|--dense] [--touch-files <n>] [--repeat <n>] [--full] [--staged|--ordinary] [--heap-mb <MiB>] [--verify] [--verify-incremental] [--gate] [--release-gate] [--vacuum] [--max-map-rss-mb <MiB>] [--out <dir>] [--work <dir>] [--keep]
//
// Each map has its own process, so its OS high-water mark excludes fixture setup and other maps.
// Fixtures are generated under --work (default: the system temp directory) and removed
// afterwards unless --keep is given.
// 1m (a million files) runs only when named in --sizes.
// --csharp-scip uses a C#-heavy fixture with a synthetic SCIP index and working-tree edits.
// --dense is that fixture with about 40 edges per file: more calls between classes, each resolved by the index (#622).

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAP_PHASES } from '../runtime/graph/map-memory.mjs';
import { canonicalJSON } from '../runtime/core/canonical.mjs';
import { document, KIND, ROLE, sym, writeIndex } from '../tests/helpers/scip.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SHAPE = JSON.parse(readFileSync(join(here, '..', 'tests', 'fixtures', 'bench', 'shape.json'), 'utf8'));
const SCIP_SHAPE = { ...SHAPE, languageMix: { cs: 0.9, ts: 0.1 }, incrementalTouchedFiles: 1 };
// About 40 edges per file, as a C# monolith with a SCIP index has (#622): many calls between classes, each resolved by the index.
export const DENSE_SHAPE = { ...SCIP_SHAPE, importsPerFile: [12, 18], scipReferences: true };

/** mulberry32: a small seeded PRNG so every machine generates identical repositories. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n, w = 3) => String(n).padStart(w, '0');
const EXT = { ts: 'ts', py: 'py', go: 'go', cs: 'cs', java: 'java' };

/** Where file `f` lives and what it is called; every tenth file of a module is a test. */
function layout(f) {
  const isTest = f.idx % 10 === 9;
  const dir = `mod${pad(f.m)}/sub${f.sub}`;
  const stem = `f${pad(f.idx)}`;
  const cls = `C${pad(f.m)}x${f.sub}x${pad(f.idx)}`;
  const file = { ts: isTest ? `${stem}.test` : stem, py: isTest ? `test_${stem}` : stem, go: isTest ? `${stem}_test` : stem, cs: isTest ? `${cls}Tests` : cls, java: isTest ? `${cls}Test` : cls }[f.lang];
  return { isTest, dir, stem, cls, rel: `${dir}/${file}.${EXT[f.lang]}`, ns: { cs: `Bench.Mod${pad(f.m)}.Sub${f.sub}`, java: `bench.mod${pad(f.m)}.sub${f.sub}` }[f.lang] };
}

function body(f, rnd, deps) {
  const branches = 1 + Math.floor(rnd() * 4);
  const name = `run${pad(f.m)}x${f.sub}x${pad(f.idx)}`;
  const Name = `${name[0].toUpperCase()}${name.slice(1)}`;
  if (f.lang === 'ts') {
    const imports = deps.map((d, i) => `import { fn${i} as dep${i} } from '${d.spec}';`).join('\n');
    const calls = deps.map((_, i) => `  total += dep${i}(input + ${i});`).join('\n');
    const ifs = Array.from({ length: branches }, (_, i) => `  if (input % ${i + 2} === 0) total += ${i};`).join('\n');
    return `${imports}\n\nexport function ${name}(input: number): number {\n  let total = 0;\n${calls}\n${ifs}\n  return total;\n}\n\nexport function fn0(input: number): number {\n  return ${name}(input) + 1;\n}\n\nexport function fn1(input: number): number {\n  return ${name}(input) * 2;\n}\n`;
  }
  if (f.lang === 'py') {
    const imports = deps.map((d, i) => `from ${d.spec} import fn${i} as dep${i}`).join('\n');
    const calls = deps.map((_, i) => `    total += dep${i}(value + ${i})`).join('\n');
    const ifs = Array.from({ length: branches }, (_, i) => `    if value % ${i + 2} == 0:\n        total += ${i}`).join('\n');
    return `${imports}\n\n\ndef ${name}(value):\n    total = 0\n${calls}\n${ifs}\n    return total\n\n\ndef fn0(value):\n    return ${name}(value) + 1\n\n\ndef fn1(value):\n    return ${name}(value) * 2\n`;
  }
  if (f.lang === 'go') {
    const imports = deps.length ? `import (\n${deps.map((d) => `\t"${d.spec}"`).join('\n')}\n)\n\n` : '';
    const calls = deps.map((d) => `\ttotal += ${d.pkg}.Fn0(input)`).join('\n');
    const ifs = Array.from({ length: branches }, (_, i) => `\tif input%${i + 2} == 0 {\n\t\ttotal += ${i}\n\t}`).join('\n');
    return `package sub${f.sub}\n\n${imports}func ${Name}(input int) int {\n\ttotal := 0\n${calls}\n${ifs}\n\treturn total\n}\n\nfunc Fn0(input int) int { return ${Name}(input) + 1 }\n`;
  }
  const ifs = Array.from({ length: branches }, (_, i) => `        if (input % ${i + 2} == 0) total += ${i};`).join('\n');
  const self = layout(f);
  if (f.lang === 'cs') {
    const usings = [...new Set(deps.map((d) => d.ns))].map((n) => `using ${n};`).join('\n');
    const calls = deps.map((d) => `        total += ${d.cls}.Fn0(input);`).join('\n');
    const test = self.isTest ? '\n    [Fact]\n    public void Runs() { Assert.True(Fn0(1) >= 0); }\n' : '';
    return `${usings}${usings ? '\n\n' : ''}namespace ${self.ns};\n\npublic static class ${self.cls}${self.isTest ? 'Tests' : ''}\n{\n    public static int ${Name}(int input)\n    {\n        var total = 0;\n${calls}\n${ifs}\n        return total;\n    }\n\n    public static int Fn0(int input) { return ${Name}(input) + 1; }\n${test}}\n`;
  }
  const imports = [...new Set(deps.map((d) => `import ${d.ns}.${d.cls};`))].join('\n');
  const calls = deps.map((d) => `        total += ${d.cls}.fn0(input);`).join('\n');
  const test = self.isTest ? '\n    @Test\n    public void runs() { assert fn0(1) >= 0; }\n' : '';
  return `package ${self.ns};\n\n${imports}${imports ? '\n\n' : ''}public class ${self.cls}${self.isTest ? 'Test' : ''} {\n    public static int ${name}(int input) {\n        int total = 0;\n${calls}\n${ifs}\n        return total;\n    }\n\n    public static int fn0(int input) { return ${name}(input) + 1; }\n${test}}\n`;
}

/** Append a small function to a generated file, in the file's own language. */
export function touch(rel, text) {
  const ext = rel.slice(rel.lastIndexOf('.') + 1);
  const add = {
    py: '\n\ndef touched(value):\n    return value\n',
    go: '\nfunc Touched(input int) int { return input }\n',
    ts: '\nexport function touched(input: number): number {\n  return input;\n}\n',
  };
  if (add[ext]) return text + add[ext];
  const at = text.lastIndexOf('}');
  const method = ext === 'cs' ? '\n    public static int Touched(int input) { return input; }\n' : '\n    public static int touched(int input) { return input; }\n';
  return text.slice(0, at) + method + text.slice(at);
}

/**
 * Generate a repository of about `count` files at `dir`; returns the list of relative paths.
 * Modules are single-language (a seeded mix of TypeScript, Python, C#, Java and Go), each with
 * tests, mostly in-module imports, some cross-module ones, and a three-file import cycle
 * (not in Go, where import cycles do not compile).
 */
export function generateFixture(dir, count, shape = SHAPE) {
  const rnd = prng(shape.seed);
  const modules = Math.max(1, Math.ceil(count / shape.filesPerModule));
  const langs = Array.from({ length: modules }, () => {
    const r = rnd();
    let acc = 0;
    for (const [lang, p] of Object.entries(shape.languageMix)) {
      acc += p;
      if (r < acc) return lang;
    }
    return 'ts';
  });
  const meta = [];
  for (let i = 0; i < count; i++) {
    const m = Math.floor(i / shape.filesPerModule);
    const f = { lang: langs[m], m, sub: i % shape.subdirsPerModule, idx: i % shape.filesPerModule };
    f.lay = layout(f);
    f.rel = f.lay.rel;
    meta.push(f);
  }
  const byModule = new Map();
  const pool = new Map(); // module → importable (non-test) files
  for (const f of meta) {
    if (!byModule.has(f.m)) byModule.set(f.m, []);
    byModule.get(f.m).push(f);
    if (!f.lay.isTest) {
      if (!pool.has(f.m)) pool.set(f.m, []);
      pool.get(f.m).push(f);
    }
  }
  const [lo, hi] = shape.importsPerFile;
  const dirs = new Set();
  const dep = (f, target) => {
    const t = target.lay;
    if (f.lang === 'ts') return { spec: relativeSpec(f.rel, `${t.dir}/${t.stem}`) };
    if (f.lang === 'py') return { spec: `${t.dir}/${t.stem}`.replace(/\//g, '.') };
    if (f.lang === 'go') return { spec: `example.com/bench/${t.dir}`, pkg: `sub${target.sub}` };
    return { ns: t.ns, cls: t.cls };
  };
  for (const f of meta) {
    const peers = pool.get(f.m);
    const n = lo + Math.floor(rnd() * (hi - lo + 1));
    const targets = [];
    for (let k = 0; k < n; k++) {
      const cross = rnd() < 0.15 && modules > 1;
      const from = cross ? pool.get(Math.floor(rnd() * modules)) : peers;
      const target = from?.[Math.floor(rnd() * from.length)];
      if (target && target !== f && target.lang === f.lang) targets.push(target);
    }
    // A test imports the code under test; files 0 to 2 of a module import each other in a ring.
    if (f.lay.isTest) targets.push(peers[f.idx % peers.length]);
    if (f.idx < 3 && f.lang !== 'go' && byModule.get(f.m).length > 3) targets.push(byModule.get(f.m)[(f.idx + 1) % 3]);
    const seen = new Set();
    const deps = [];
    for (const t of targets) {
      const d = dep(f, t);
      const key = d.cls ? `${d.ns}.${d.cls}` : d.spec;
      if (t === f || seen.has(key) || (f.lang === 'go' && t.m === f.m && t.sub === f.sub)) continue;
      seen.add(key);
      deps.push(d);
    }
    const abs = join(dir, f.rel);
    const d = dirname(abs);
    if (!dirs.has(d)) {
      mkdirSync(d, { recursive: true });
      dirs.add(d);
    }
    let source = body(f, rnd, deps);
    if ((shape === SCIP_SHAPE || shape === DENSE_SHAPE) && f.lang === 'cs') {
      const metric = `Module${f.m}Metric`;
      if (f.idx === 0) source = source.replace('{\n', `{\n    public const string ${metric} = "bench.module.${f.m}";\n`);
      if (f.idx === 1) source = source.replace('{\n', `{\n    public static string MetricName() { return ${peers[0].lay.cls}.${metric}; }\n`);
    }
    writeFileSync(abs, source);
  }
  writeFileSync(join(dir, 'go.mod'), 'module example.com/bench\n\ngo 1.22\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'bench-fixture', type: 'module' }));
  return meta.map((f) => f.rel);
}

/** `references`: the index also resolves each `Cls.Fn0(` call, to the class and to its method. */
export function writeCsharpIndex(dir, paths, { references = false } = {}) {
  const documents = paths.filter((p) => p.endsWith('.cs')).map((path) => {
    const [, mod, sub, cls] = /^mod(\d+)\/sub(\d+)\/(\w+)\.cs$/.exec(path);
    const lines = readFileSync(join(dir, path), 'utf8').split('\n');
    const symbol = sym(`Bench.Mod${mod}.Sub${sub}`, cls);
    const method = symbol + 'Fn0().';
    const declaration = (prefix, name, symbol) => {
      const line = lines.findIndex((l) => l.includes(prefix + name));
      const start = lines[line].indexOf(name);
      return { range: [line, start, start + name.length], symbol, roles: ROLE.Definition };
    };
    const uses = [];
    if (references) lines.forEach((l, line) => {
      for (const m of l.matchAll(/\b(C(\d+)x(\d+)x(\d+))\.Fn0\(/g)) {
        const target = sym(`Bench.Mod${m[2]}.Sub${m[3]}`, m[1]);
        const at = m.index + m[1].length + 1;
        uses.push({ range: [line, m.index, at - 1], symbol: target, roles: ROLE.ReadAccess }, { range: [line, at, at + 3], symbol: target + 'Fn0().' });
      }
    });
    return document({
      path,
      occurrences: [declaration('class ', cls, symbol), declaration('int ', 'Fn0', method), ...uses],
      symbols: [
        { symbol, kind: KIND.Class, displayName: cls },
        { symbol: method, kind: KIND.Method, displayName: 'Fn0', enclosing: symbol },
      ],
    });
  });
  writeIndex(join(dir, 'index.scip'), { documents });
  return documents.length;
}

function relativeSpec(fromRel, toStem) {
  const from = dirname(fromRel).split('/');
  const to = toStem.split('/');
  while (from.length && to.length > 1 && from[0] === to[0]) {
    from.shift();
    to.shift();
  }
  const up = from.map(() => '..');
  return (up.length ? up : ['.']).concat(to).join('/');
}

const g = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.email=bench@example.com', '-c', 'user.name=bench',
  '-c', 'core.hooksPath=.git/unknot-bench-no-hooks', '-c', 'commit.gpgsign=false',
  ...args,
], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });

function dirSize(dir, skip = []) {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (skip.includes(e.name)) continue;
    const p = join(dir, e.name);
    n += e.isDirectory() ? dirSize(p) : statSync(p).size;
  }
  return n;
}

/**
 * The acceptance ratios of #88 and their bounds: a re-map with no change takes at most 10% of the
 * cold map, one with files changed at most twice the no-change re-map, and the store is at most
 * three times the source tree. Ratios, not times, so the gate holds across machines.
 */
export const GATES = Object.freeze({ unchanged_vs_cold: 0.1, changed_vs_unchanged: 2, store_vs_tree: 3 });

const RELEASE_CHANGED_VS_COLD = 0.5;

/**
 * The bounds `--gate` applies to the synthetic tiers (#467). Their files are a few hundred bytes,
 * so the graph outweighs the source whatever the store does (about 14 times the tree at every
 * tier) and `store_vs_tree` is reported, not gated. The store is bounded per mapped file instead:
 * about 6.7–7.3 KB on main at 1k, 10k and 50k, so 8 KiB fails when it grows by an eighth.
 */
export const SYNTHETIC_GATES = Object.freeze({ unchanged_vs_cold: 0.1, changed_vs_unchanged: 2, store_bytes_per_file: 8192 });

/**
 * Below 50k files a no-change re-map is mostly process start and census (about 265 ms at 10k), so fixed
 * per-change costs decide `changed_vs_unchanged` and machine load moved it across 2 (1.92–2.06 at 10k,
 * #483). Those tiers gate the changed re-map against the cold map instead, as a release does.
 */
export const SMALL_TIER_GATES = Object.freeze({ unchanged_vs_cold: 0.1, changed_vs_cold: RELEASE_CHANGED_VS_COLD, store_bytes_per_file: 8192 });
export const syntheticGates = (files) => (files < 50_000 ? SMALL_TIER_GATES : SYNTHETIC_GATES);

/**
 * What a release is gated on (`--release-gate`, release.yml, #154): only bounds main meets on a
 * GitHub runner at the 10k tier, a no-change re-map at most 0.1 of the cold map and a re-map
 * after a 10-file change at most half of it. `changed_vs_unchanged` is reported, not gated: on a
 * quiet machine main meets it (1.88 at 50k, #145), but a loaded one goes over; the store's bound
 * does not apply to a release.
 */
export const RELEASE_GATES = Object.freeze({ unchanged_vs_cold: 0.1, changed_vs_cold: RELEASE_CHANGED_VS_COLD });

const RATIOS = {
  unchanged_vs_cold: (r) => r.unchanged.wall_ms / r.cold.wall_ms,
  changed_vs_unchanged: (r) => r.incremental.wall_ms / r.unchanged.wall_ms,
  store_vs_tree: (r) => r.store_bytes / r.tree_bytes,
  store_bytes_per_file: (r) => r.store_bytes / r.files,
  changed_vs_cold: (r) => r.incremental.wall_ms / r.cold.wall_ms,
};

/** The ratios `bounds` names for one result (`cold`, `unchanged`, `incremental` wall times; `store_bytes`, `tree_bytes`) and those over their bound. */
export function gate(r, bounds = GATES) {
  const ratios = Object.fromEntries(Object.keys(bounds).map((k) => [k, +RATIOS[k](r).toFixed(3)]));
  return { ratios, over: Object.keys(bounds).filter((k) => !(ratios[k] <= bounds[k])) };
}

const log = (msg) => process.stderr.write(`  ${new Date().toISOString().slice(11, 19)} ${msg}\n`);

// Measure SQLite's compaction separately, after measuring the real store and map times.
function measureVacuum(store) {
  const snapshot = () => ({
    pages: store.get('PRAGMA page_count').page_count,
    free_pages: store.get('PRAGMA freelist_count').freelist_count,
    bytes: statSync(store.file).size,
  });
  const pageSize = store.get('PRAGMA page_size').page_size;
  const { pages } = snapshot();
  const mib = 2 ** 20;
  // Free at least 2/7 of the pages by writing and dropping 40% of the current allocation.
  store.tx(() => {
    store.run('CREATE TABLE vacuum_probe(payload BLOB)');
    const pad = store.db.prepare('INSERT INTO vacuum_probe VALUES(zeroblob(?))');
    for (let i = 0; i < Math.ceil(pages * pageSize * 0.4 / mib); i++) pad.run(mib);
    store.run('DROP TABLE vacuum_probe');
  });
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const before = snapshot();
  const start = performance.now();
  if (!store.compact()) throw new Error('benchmark did not compact its freelist');
  return { wall_ms: Math.round(performance.now() - start), before, after: snapshot() };
}

function hashRows(rows) {
  const hash = createHash('sha256');
  for (const row of rows) hash.update(canonicalJSON(row)).update('\n');
  return hash.digest('hex');
}

function graphRows(store) {
  return {
    facts: hashRows(store.iterate(`SELECT id,kind,subject,predicate,object,attrs,source_type,source_ref,extractor,
      confidence,scope,contradicts,path,expires_at,digest FROM facts ORDER BY id`)),
    nodes: hashRows(store.iterate('SELECT * FROM nodes ORDER BY id')),
    edges: hashRows(store.iterate('SELECT * FROM edges ORDER BY id')),
  };
}

/** Hash the logical output, including fact order independently of its storage encoding. */
async function graphDigests(ctx, config) {
  const { diagnose } = await import('../runtime/diagnose/engine.mjs');
  const { findings, errors } = await diagnose(ctx, { config });
  if (errors.length) throw new Error(`benchmark diagnose failed: ${JSON.stringify(errors)}`);
  const { store } = ctx;
  return {
    ...graphRows(store),
    fact_order: hashRows(store.iterate('SELECT id FROM fact_lookup ORDER BY rowid')),
    derived: hashRows(store.iterate('SELECT kind,key,body FROM derived ORDER BY rowid')),
    findings: hashRows(findings.map(({ id, ...f }) => f).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))),
  };
}

/** Rebuild the edited tree in an empty store and compare every current graph row by logical key. */
export async function verifyIncremental(ctx, options, work) {
  const { openStore } = await import('../runtime/state/store.mjs');
  const { superviseMap } = await import('../runtime/graph/map-supervisor.mjs');
  const dir = mkdtempSync(join(work, 'uk-bench-reference-'));
  const store = openStore(join(dir, 'reference.sqlite'));
  try {
    const cold = await superviseMap({ ...ctx, store, paths: { ...ctx.paths, cas: join(dir, 'cas') } }, options);
    if (cold.status !== 'complete' || cold.failure_count) {
      throw new Error(`reference cold map was incomplete: ${JSON.stringify(cold.failures)}`);
    }
    const rows = (state) => {
      const generation = Number(state.meta('generation'));
      const { rows, ...done } = JSON.parse(state.get("SELECT body FROM derived WHERE kind='_done' AND generation=?", generation).body);
      return {
        ...graphRows(state),
        derived: hashRows(state.iterate("SELECT kind,key,body FROM derived WHERE generation=? AND kind!='_done' ORDER BY kind,key", rows ?? generation)),
        derived_config: hashRows([done]),
      };
    };
    const reference = rows(store);
    const incremental = rows(ctx.store);
    const differences = Object.keys(reference).filter((key) => reference[key] !== incremental[key]);
    if (differences.length) throw new Error(`incremental map differs from a cold map of the edited tree: ${differences.join(', ')}`);
    return incremental;
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Child mode: build one fixture, time cold, unchanged and changed maps, print JSON on stdout. */
async function runOne(label, count, work, vacuum, budget, staged, verify, verifyEdited, csharpScip, touchFiles, full, repeat = 1) {
  const home = mkdtempSync(join(work, 'uk-bench-home-'));
  process.env.UNKNOT_HOME = home;
  if (csharpScip) {
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  }
  delete process.env.CLAUDECODE;
  if (verify) {
    // Both mapper modes use the same commits on a benchmark day.
    const date = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
    process.env.GIT_AUTHOR_DATE ??= date;
    process.env.GIT_COMMITTER_DATE ??= date;
  }
  const dir = mkdtempSync(join(work, 'uk-bench-repo-'));
  let failed = false;
  try {
    const t0 = Date.now();
    const shape = csharpScip ?? SHAPE;
    const paths = generateFixture(dir, count, shape);
    const generateMs = Date.now() - t0;
    log(`generated ${count} files in ${(generateMs / 1000).toFixed(0)} s`);
    g(dir, 'init', '-q');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'fixture');
    const { openProject } = await import('../runtime/context.mjs');
    const { loadConfig } = await import('../runtime/policy/config.mjs');
    const { superviseMap } = await import('../runtime/graph/map-supervisor.mjs');
    mkdirSync(join(dir, '.unknot'));
    const ctx = openProject(dir, { create: true });
    writeFileSync(join(dir, '.unknot', 'config.yaml'), 'version: 1\nmode: assist\n' +
      (budget === null ? '' : `limits:\n  max_map_rss_mb: ${budget}\n`));
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'config');
    const cfg = loadConfig(ctx);
    const covered = csharpScip ? writeCsharpIndex(dir, paths, { references: csharpScip.scipReferences }) : 0;
    const setupMs = Date.now() - t0;
    log(`setup (generate, git) ${(setupMs / 1000).toFixed(0)} s`);

    const config = staged === undefined ? cfg.config : { ...cfg.config, map: { staged } };
    const options = { config, configDigest: cfg.digest };
    const stage = async (name, expectedCoverage = covered, rebuild = false) => {
      const s0 = Date.now();
      const r = await superviseMap(ctx, { ...options, full: rebuild });
      const wall = Date.now() - s0;
      log(`${name}: ${(wall / 1000).toFixed(1)} s, OS peak RSS ${r.memory.os_peak_rss_mb.toFixed(1)} MiB`);
      if (csharpScip && (r.failure_count || r.scip?.covered !== expectedCoverage)) {
        throw new Error(`expected ${expectedCoverage} SCIP-covered files for ${name}: ${JSON.stringify(r.failures?.length ? r.failures : r.scip)}`);
      }
      return { wall_ms: wall, peak_rss_mb: Math.round(r.memory.os_peak_rss_mb), memory: r.memory, nodes: r.nodes, edges: r.edges, extracted: r.cache?.extracted, reused: r.cache?.hits, phases: r.phases, link: r.link, link_inputs: r.link_inputs, facts_read: r.facts_read, projection: r.projection, history: r.history, discovery_files: r.discover_files, scip: r.scip, status: r.status, failures: r.failure_count,
        ...(r.staging_bytes !== undefined && { staging_bytes: r.staging_bytes, staging_cleanup_ms: r.staging_cleanup_ms }) };
    };
    const cold = await stage('cold map');
    if (verify) cold.graph_digests = await graphDigests(ctx, cfg.config);
    const rebuilt = full ? await stage('full map on the populated store', covered, true) : undefined;
    if (verify && rebuilt) rebuilt.graph_digests = await graphDigests(ctx, cfg.config);
    // A 10k re-map takes a few hundred ms, so one sample is at the mercy of the machine: repeated
    // runs report the median one (#483).
    const median = (runs) => ({ ...[...runs].sort((a, b) => a.wall_ms - b.wall_ms)[(runs.length - 1) >> 1], samples_ms: runs.map((r) => r.wall_ms) });
    const unchangedRuns = [];
    for (let i = 0; i < repeat; i++) unchangedRuns.push(await stage('re-map, no change'));
    const unchanged = repeat > 1 ? median(unchangedRuns) : unchangedRuns[0];

    // Leave the SCIP edit in the working tree so only the edited file goes lexical.
    const rnd = prng(shape.seed + 1);
    const editable = csharpScip ? paths.filter((p) => p.endsWith('.cs') && !p.endsWith('Tests.cs')) : paths;
    const edits = touchFiles ?? shape.incrementalTouchedFiles;
    if (edits > editable.length) throw new Error(`only ${editable.length} fixture files can be edited`);
    const changedRuns = [];
    // The SCIP fixture leaves its edits in the working tree, so its expected coverage allows one round.
    for (let i = 0; i < (csharpScip ? 1 : repeat); i++) {
      const touched = new Set();
      while (touched.size < edits) touched.add(editable[Math.floor(rnd() * editable.length)]);
      for (const rel of touched) {
        const abs = join(dir, rel);
        writeFileSync(abs, touch(rel, readFileSync(abs, 'utf8')));
      }
      if (!csharpScip) {
        g(dir, 'add', '-A');
        g(dir, 'commit', '-qm', 'small change');
      }
      changedRuns.push(await stage(`re-map, ${edits} files changed`, csharpScip ? covered - edits : covered));
    }
    const changed = changedRuns.length > 1 ? median(changedRuns) : changedRuns[0];
    const storeBytes = dirSize(join(dir, '.unknot'));
    if (verifyEdited) {
      if (changed.status !== 'complete' || changed.failures) throw new Error('incremental map was incomplete');
      changed.graph_digests = await verifyIncremental(ctx, options, work);
      log('incremental graph rows match a cold map of the edited tree');
    }
    // shortcut: node:sqlite builds without SQLITE_ENABLE_DBSTAT_VTAB (Node 22.13) have no dbstat, so the breakdown is omitted there.
    let sqliteBytes;
    try {
      sqliteBytes = Object.fromEntries(ctx.store.all('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name')
        .map(({ name, bytes }) => [name, bytes]));
    } catch (error) {
      if (!/no such table: dbstat/.test(error.message)) throw error;
    }
    return {
      label,
      ...(cold.staging_bytes !== undefined && { staged: true }),
      files: count,
      setup_ms: setupMs,
      store_mb: Math.round(storeBytes / 2 ** 20),
      store_bytes: storeBytes,
      sqlite_bytes: sqliteBytes,
      tree_bytes: dirSize(dir, ['.git', '.unknot', ...(csharpScip ? ['index.scip'] : [])]),
      cold,
      ...(rebuilt && { full: rebuilt }),
      unchanged,
      incremental: { ...changed, touched_files: edits },
      ...(vacuum && { vacuum: measureVacuum(ctx.store) }),
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (!process.env.UNKNOT_BENCH_KEEP) {
      for (const path of [dir, home]) {
        try {
          rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch (error) {
          if (!failed) throw error;
          log(`cleanup failed: ${error.message}`);
        }
      }
    }
  }
}

export function machineDescription() {
  return { cpu: os.cpus()[0]?.model ?? 'unknown', cores: os.cpus().length, ram_gb: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.arch()}`, node: process.version };
}

const PHASES = ['census_ms', 'extraction_ms', 'all_facts_ms', 'link_ms', 'discovery_ms', 'history_ms', 'coverage_ms', 'projection_ms', 'derived_ms'];

export function toMarkdown(machine, results) {
  const sec = (ms) => (ms === undefined ? 'n/a' : `${(ms / 1000).toFixed(1)} s`);
  const rows = results.map((r) => {
    const peak = Math.max(r.cold.peak_rss_mb, r.full?.peak_rss_mb ?? 0, r.unchanged?.peak_rss_mb ?? 0, r.incremental.peak_rss_mb);
    return `| ${r.label} | ${r.files.toLocaleString('en-US')} | ${sec(r.cold.wall_ms)} | ${sec(r.full?.wall_ms)} | ${sec(r.unchanged?.wall_ms)} | ${sec(r.incremental.wall_ms)} | ${peak} MiB | ${r.store_mb ?? 'n/a'} MB |`;
  });
  const phaseRows = [];
  const linkRows = [];
  const memoryRows = [];
  const mb = (value) => value == null ? '—' : value.toFixed(1);
  for (const r of results) {
    for (const [id, ms] of Object.entries(r.incremental.phases?.link_adapters ?? {})) {
      linkRows.push(`| ${r.label} | ${id} | ${ms.toFixed(1)} | ${r.incremental.link?.[id]?.relinked ?? '—'} |`);
    }
    for (const [name, run] of [['cold', r.cold], ['full', r.full], ['no change', r.unchanged], [`${r.incremental.touched_files} changed`, r.incremental]]) {
      if (run?.phases) phaseRows.push(`| ${r.label} ${name} | ${PHASES.map((p) => sec(run.phases[p])).join(' | ')} |`);
      if (run?.memory) {
        const m = run.memory;
        memoryRows.push(`| ${r.label} ${name} | ${m.sample_interval_ms} | ${MAP_PHASES.map((p) => mb(m.phases[p]?.peak_rss_mb)).join(' | ')} | ${mb(m.sampled_peak_rss_mb)} | ${mb(m.os_peak_rss_mb)} | ${mb(m.os_minus_sampled_rss_mb)} |`);
      }
    }
  }
  const gateRows = results.filter((r) => r.gate).map((r) => { const g = syntheticGates(r.files); return `| ${r.label} | ${Object.keys(g).map((k) => `${k} ${r.gate.ratios[k]} (${r.gate.over.includes(k) ? 'over' : 'within'} ${g[k]})`).join('; ')} | ${gate(r, { changed_vs_unchanged: 2 }).ratios.changed_vs_unchanged} | ${r.store_vs_tree} |`; });
  const vacuumRows = results.filter((r) => r.vacuum).map(({ label, vacuum: { wall_ms, before, after } }) =>
    `| ${label} | ${(wall_ms / 1000).toFixed(3)} s | ${before.free_pages} | ${after.free_pages} | ${before.bytes} | ${after.bytes} |`);
  return [
    `Machine: ${machine.cpu}, ${machine.cores} cores, ${machine.ram_gb} GB RAM, ${machine.platform}, Node ${machine.node}.`,
    '',
    '| Fixture | Files | Cold map | Full map | Re-map, no change | Re-map, files changed | Highest OS peak RSS | Store size |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows,
    '',
    ...(gateRows.length ? ['| Fixture | Gated ratios | Changed / no change (reported) | Store / tree (reported) |', '| --- | --- | ---: | ---: |', ...gateRows, ''] : []),
    '| Run | Census | Extraction | All facts | Link | Discovery | History | Coverage | Projection | Derived |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...phaseRows,
    '',
    ...(linkRows.length ? ['| Fixture | Link step after edit | ms | Files relinked |', '| --- | --- | ---: | ---: |', ...linkRows, ''] : []),
    ...(memoryRows.length ? [
      'Peak RSS by phase in MiB. The OS high-water mark covers the map process alone.',
      '',
      `| Run | Interval (ms) | ${MAP_PHASES.join(' | ')} | Sampled peak | OS peak | OS − sampled |`,
      `| --- |${' ---: |'.repeat(MAP_PHASES.length + 4)}`,
    ...memoryRows,
    ...results.filter((r) => r.cold.staging_bytes !== undefined).map((r) => `\n${r.label} SQLite temporary allocation was ${(r.cold.staging_bytes / 2 ** 20).toFixed(1)} MiB at publication. Cleanup took ${sec(r.cold.staging_cleanup_ms)}.`),
      '',
    ] : []),
    ...(vacuumRows.length ? ['| Fixture | Compaction | Free pages before | Free pages after | DB bytes before | DB bytes after |',
      '| --- | ---: | ---: | ---: | ---: | ---: |', ...vacuumRows, ''] : []),
  ].join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (k) => args.includes(k);
  // --dense: the C# SCIP fixture at about 40 edges per file (#622); never in the default tiers.
  const scipShape = flag('--dense') ? DENSE_SHAPE : flag('--csharp-scip') ? SCIP_SHAPE : null;
  const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
  const work = opt('--work') ?? os.tmpdir();
  const budget = flag('--max-map-rss-mb') ? Number(opt('--max-map-rss-mb')) : null;
  const touchFiles = flag('--touch-files') ? Number(opt('--touch-files')) : null;
  if (touchFiles !== null && (!Number.isSafeInteger(touchFiles) || touchFiles < 1)) throw new Error('--touch-files needs a positive integer');
  // A gated run takes the median of three re-maps of each kind unless told otherwise (#483).
  const repeat = flag('--repeat') ? Number(opt('--repeat')) : flag('--gate') || flag('--release-gate') ? 3 : 1;
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error('--repeat needs a positive integer');
  if (budget !== null && (!Number.isFinite(budget) || budget < 0)) throw new Error('--max-map-rss-mb needs a nonnegative number');
  if (flag('--staged') && flag('--ordinary')) throw new Error('choose either --staged or --ordinary');
  const staged = flag('--staged') ? true : flag('--ordinary') ? false : undefined;
  if (flag('--keep')) process.env.UNKNOT_BENCH_KEEP = '1';
  if (flag('--child')) {
    const label = opt('--child');
    process.stdout.write(`${JSON.stringify(await runOne(label, SHAPE.sizes[label], work, flag('--vacuum'), budget, staged, flag('--verify'), flag('--verify-incremental'), scipShape, touchFiles, flag('--full'), repeat))}\n`);
    return;
  }
  let labels = opt('--sizes') ? opt('--sizes').split(',') : ['1k', '10k'];
  if (flag('--quick')) labels = ['quick'];
  else if (flag('--large') && !labels.includes('100k')) labels.push('100k');
  const out = opt('--out') ?? join(os.tmpdir(), 'unknot-bench');
  mkdirSync(out, { recursive: true });
  mkdirSync(work, { recursive: true });
  const results = [];
  const machine = machineDescription();
  let md;
  for (const label of labels) {
    if (!SHAPE.sizes[label]) throw new Error(`unknown size ${label}`);
    process.stderr.write(`bench ${label} (${SHAPE.sizes[label]} files)...\n`);
    const heap = opt('--heap-mb');
    const childArgs = [
      ...(heap ? [`--max-old-space-size=${Number(heap)}`] : []),
      fileURLToPath(import.meta.url), '--child', label, '--work', work,
      ...['--keep', '--vacuum', '--staged', '--ordinary', '--verify', '--verify-incremental', '--csharp-scip', '--dense', '--full'].filter(flag),
      ...(touchFiles !== null ? ['--touch-files', String(touchFiles)] : []),
      '--repeat', String(repeat),
      ...(budget !== null ? ['--max-map-rss-mb', String(budget)] : []),
    ];
    const child = spawnSync(process.execPath, childArgs, {
      encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'inherit'],
    });
    if (child.status !== 0) throw new Error(`bench ${label} failed`);
    const result = JSON.parse(child.stdout.trim().split('\n').at(-1));
    result.gate = gate(result, syntheticGates(result.files));
    result.store_vs_tree = gate(result, { store_vs_tree: GATES.store_vs_tree }).ratios.store_vs_tree;
    if (flag('--release-gate')) result.release_gate = gate(result, RELEASE_GATES);
    results.push(result);
    // Keep completed tiers available even if a later tier exceeds its budget.
    writeFileSync(join(out, 'results.json'), `${JSON.stringify({ machine, shape: scipShape ?? SHAPE, gates: { small_tiers: SMALL_TIER_GATES, from_50k: SYNTHETIC_GATES }, results }, null, 2)}\n`);
    md = toMarkdown(machine, results);
    writeFileSync(join(out, 'results.md'), md);
  }
  process.stdout.write(`${md}\nresults written to ${out}\n`);
  // --gate: fail when a ratio is over its bound (#88, FR-004).
  const over = results.filter((r) => r.gate.over.length);
  if (flag('--gate') && over.length) {
    for (const r of over) process.stderr.write(`bench gate: ${r.label} ${r.gate.over.map((k) => `${k} ${r.gate.ratios[k]} > ${syntheticGates(r.files)[k]}`).join(', ')}\n`);
    process.exitCode = 1;
  }
  // --release-gate: fail when a ratio of RELEASE_GATES is over its bound.
  for (const r of results.filter((x) => x.release_gate)) {
    const line = Object.keys(RELEASE_GATES).map((k) => `${k} ${r.release_gate.ratios[k]} (bound ${RELEASE_GATES[k]})`).join(', ');
    process.stdout.write(`release gate ${r.label}: ${r.release_gate.over.length ? 'FAILED' : 'ok'}: ${line}\n`);
    if (r.release_gate.over.length) process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`bench: ${err.message}\n`);
    process.exit(1);
  });
}
