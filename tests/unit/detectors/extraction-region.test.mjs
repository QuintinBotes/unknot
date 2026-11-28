import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import js from '../../../adapters/language/javascript/index.mjs';
import py from '../../../adapters/language/python/index.mjs';
import { hasPython, realExec } from '../adapters/python/helpers.mjs';
import { extractionRegion } from '../../../runtime/graph/extraction-region.mjs';

after(() => K.cleanup());
const fixture = (ext) => readFileSync(join(K.REPO_ROOT, 'tests/fixtures/extraction-region/billing.' + ext), 'utf8');
const config = JSON.stringify({ version: 1, detectors: { 'local.long-function': { lines: 3 } } });
const result = (facts) => facts.find((f) => f.kind === 'node' && f.name === 'quote').attrs.extraction_region;
const factsJS = (text) => js.extract({ path: 'billing.js' }, text);
const factsPy = async (text) => (await py.extractBatch([{ file: { path: 'billing.py' }, text }], { exec: realExec })).get('billing.py');

test('map, diagnose and explain preserve the finding and show exactly the calculation with its live inputs and output', { skip: !hasPython }, () => {
  const files = { 'billing.js': fixture('js'), 'billing.py': fixture('py') };
  const p = K.makeProject({ files, config });
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  cli('map');
  const findings = () => cli('diagnose', '--only', 'local').findings.filter((f) => f.kind === 'code.long-function');
  for (const [path, start, end] of [['billing.js', 4, 5], ['billing.py', 6, 7]]) {
    const f = findings().find((f) => f.key === 'function:' + path + '#quote');
    assert.ok(f, path);
    const region = { start, end, inputs: ['price', 'quantity'], outputs: ['subtotal'] };
    assert.deepEqual(f.measurements['function.extraction'], region);
    assert.equal(f.fingerprint, K.canonical.digest({ kind: f.kind, key: f.key }));
    const explanation = cli('explain', f.id);
    assert.match(explanation['4_smallest_simplification'], new RegExp('lines ' + start + '–' + end));
    assert.match(explanation['4_smallest_simplification'], /price, quantity.*return subtotal/);
    assert.deepEqual(findings().find((row) => row.id === f.id).measurements['function.extraction'], region);
    assert.equal(readFileSync(join(p.dir, path), 'utf8'), files[path]);
  }
  assert.equal(p.ctx.store.get('SELECT COUNT(*) AS n FROM proof_obligations').n, 0);
});

test('JavaScript rejects nonlocal control, alias writes, calls, implicit coercion and finally', () => {
  const original = fixture('js');
  for (const [stmt, reason] of [
    ['if (quantity) return price;', /conditional|early/i],
    ['alias.total = price;', /alias|mutation/i],
    ['const gross = transform(price);', /call|effect/i],
    ['try { return price; } finally { clean(); }', /cleanup/i],
  ]) assert.match(result(factsJS(original.replace('const gross = price * quantity;', stmt))).reason, reason);
  assert.match(result(factsJS(original.replace("  if (typeof price !== 'number') throw 'price must be numeric';", ''))).reason, /coercion/);
});

test('Python rejects control exits, overloaded arithmetic, shadowed guard builtins and unknown effects', { skip: !hasPython }, async () => {
  const original = fixture('py');
  for (const [stmt, reason] of [
    ['if quantity:\n        return price', /early exit/i],
    ['alias.total = price', /alias/i],
    ['gross = transform(price)', /call/i],
    ['try:\n        gross = price\n    finally:\n        clean()', /finally/i],
  ]) assert.match(result(await factsPy(original.replace('gross = price * quantity', stmt))).reason, reason);
  assert.match(result(await factsPy(original.replace('    if type(price) is not int:\n        raise TypeError("price must be an integer")\n', ''))).reason, /overloaded/);
  assert.ok(result(await factsPy('type = other\n' + original)).reason);
});

test('lexical-only Python keeps its long-function finding and explains the evidence gap', async () => {
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const { diagnose } = await import('../../../runtime/diagnose/engine.mjs');
  const p = K.makeProject();
  const graph = Graph.fromFacts(py.extract({ path: 'billing.py' }, fixture('py')));
  const { findings } = await diagnose(p.ctx, { graph, config: K.cfg(JSON.parse(config)), only: ['local'] });
  const f = findings.find((row) => row.kind === 'code.long-function');
  assert.ok(f);
  assert.match(f.measurements['function.extraction'].reason, /No parser-backed/);
});

test('a binding needed after the candidate is a second output even when the next statement reads another value', () => {
  const rows = [['first', ['x']], ['second', ['first']], ['third', ['second']], [null, ['first', 'second', 'third']]];
  const flow = { parameters: ['x'], statements: rows.map(([write, reads], i) => ({ write, reads, start: i + 1, end: i + 1, effect: 'local', exit: write ? 'next' : 'return' })) };
  assert.ok(extractionRegion(flow).reason);
});

test('the selected bindings belong to the nested function even when the outer scope has the same names', { skip: !hasPython }, async () => {
  const jsBody = fixture('js').split('\n\n')[0].replace('export ', '');
  const pyBody = fixture('py').split('\n\n')[0].split('\n').map((line) => '    ' + line).join('\n');
  const jsFacts = factsJS('function outer(gross, subtotal) {\n' + jsBody + '\nreturn quote;\n}');
  const pyFacts = await factsPy('def outer(gross, subtotal):\n' + pyBody + '\n    return quote\n');
  for (const [facts, start] of [[jsFacts, 5], [pyFacts, 7]]) {
    const inner = facts.find((f) => f.name === 'outer.quote' || f.subject?.endsWith('#outer.quote'));
    assert.deepEqual(inner?.attrs.extraction_region, { start, end: start + 1, inputs: ['price', 'quantity'], outputs: ['subtotal'] });
  }
});

test('compound JavaScript guards with a throwing constructor refine both parameters', () => {
  const src = fixture('js').split('\n');
  src.splice(1, 2, "  if (typeof price !== 'number' || typeof quantity !== 'number') throw new TypeError('numeric inputs required');");
  assert.deepEqual(result(factsJS(src.join('\n').replaceAll(';', ''))), { start: 3, end: 4, inputs: ['price', 'quantity'], outputs: ['subtotal'] });
});

test('incomplete or unresolved adapter binding evidence suppresses the proposal', () => {
  const row = { start: 2, end: 2, reads: ['outer'], write: 'value', effect: 'local', exit: 'next' };
  assert.match(extractionRegion({ parameters: [], statements: [row] }).reason, /unresolved/);
  assert.match(extractionRegion({ parameters: [], statements: [null] }).reason, /incomplete/);
});

test('an adapter for another language can supply statement flow directly on its function fact', async () => {
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const { nodeFact, prov } = await import('../../../runtime/graph/facts.mjs');
  const { diagnose } = await import('../../../runtime/diagnose/engine.mjs');
  const path = 'orders.example';
  const source = prov({ source_type: 'ast', source_ref: path, extractor: 'fixture@1', confidence: 'high' });
  const rows = [
    { write: 'gross', reads: ['price', 'quantity'], exit: 'next' },
    { write: 'subtotal', reads: ['gross'], exit: 'next' },
    { write: null, reads: ['subtotal'], exit: 'return' },
  ];
  const statement_flow = {
    parameters: ['price', 'quantity'],
    statements: rows.map((row, i) => ({ ...row, start: i + 2, end: i + 2, effect: 'local' })),
  };
  const graph = Graph.fromFacts([
    nodeFact('module', path, { name: path, path, attrs: { language: 'example' } }, source),
    nodeFact('function', path + '#quote', { name: 'quote', path, attrs: { start_line: 1, end_line: 5, lines: 5, statement_flow } }, source),
  ]);
  const p = K.makeProject();
  const { findings } = await diagnose(p.ctx, { graph, config: K.cfg(JSON.parse(config)), only: ['local'] });
  const long = findings.find((f) => f.kind === 'code.long-function');
  assert.deepEqual(long.measurements['function.extraction'], { start: 2, end: 3, inputs: ['price', 'quantity'], outputs: ['subtotal'] });
});
