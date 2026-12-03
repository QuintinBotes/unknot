// Clone-detection adapter: tokenisation, fingerprints, and cross-file linking over real
// fixture files with a planted renamed duplicate and an unrelated file.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import generic from '../../../../adapters/language/generic/index.mjs';
import javascript from '../../../../adapters/language/javascript/index.mjs';
import adapter, { fingerprint, tokenize } from '../../../../adapters/quality/index.mjs';
import local from '../../../../runtime/diagnose/detectors/local.mjs';
import { assertFact } from '../../../../runtime/graph/facts.mjs';
import { Graph } from '../../../../runtime/graph/graph.mjs';
import { mkTmp } from '../../../helpers/tmp.mjs';

const DIR = new URL('../../../fixtures/detectors/clones/', import.meta.url);
const read = (name) => readFileSync(new URL(name, DIR), 'utf8');
const FILES = ['orders.js', 'invoices.js', 'unrelated.js'];

function run(kinds = {}) {
  const factsByFile = new Map();
  const files = new Map();
  for (const name of FILES) {
    const entry = { path: name, kind: kinds[name] ?? 'source' };
    files.set(name, entry);
    factsByFile.set(name, adapter.extract(entry, read(name), {}));
  }
  return { factsByFile, linked: adapter.link({ files, factsByFile, options: {} }) };
}

test('descriptor', () => {
  assert.equal(adapter.id, 'quality');
  assert.equal(adapter.version, '0.1.4');
  assert.equal(adapter.kind, 'language');
  assert.deepEqual(adapter.capabilities.executes, []);
  assert.equal(adapter.capabilities.network, false);
  assert.ok(adapter.capabilities.files[0].includes('py') && adapter.capabilities.files[0].includes('rs'));
});

test('tokenizer strips comments and strings and collapses identifiers and literals', () => {
  const js = tokenize('// note\nconst a = "x" + 1; /* c\n c */ if (a) return foo(a);', 'c').map((t) => t.t).join(' ');
  assert.equal(js, 'const I = L + L ; if ( I ) return I ( I ) ;');
  assert.equal(tokenize('a\n/* x\ny */\nb', 'c').map((t) => t.line).join(','), '1,4');
  const py = tokenize('# c\nx = """doc\nstring"""\ndef f(): pass', 'python').map((t) => t.t).join(' ');
  assert.equal(py, 'I = L def I ( ) : pass');
  const rb = tokenize('=begin\nx\n=end\nputs "hi" # tail', 'ruby').map((t) => t.t).join(' ');
  assert.equal(rb, 'I L');
  const rs = tokenize("fn f<'a>(x: &'a str) -> char { 'z' }", 'rust').map((t) => t.t);
  assert.ok(rs.includes("'") && rs[rs.length - 2] === 'L');
});

test('renaming identifiers does not change fingerprints', () => {
  const a = fingerprint(tokenize(read('orders.js'), 'c')).fingerprints.map((f) => f[0]);
  const b = fingerprint(tokenize(read('invoices.js'), 'c')).fingerprints.map((f) => f[0]);
  const shared = a.filter((h) => b.includes(h));
  assert.ok(shared.length >= 8, `shared ${shared.length}`);
});

test('extract emits one module fact with capped fingerprints and medium confidence', () => {
  const [f] = adapter.extract({ path: 'orders.js', kind: 'source' }, read('orders.js'), {});
  assertFact(f);
  assert.equal(f.id, 'module:orders.js');
  assert.equal(f.provenance.source_type, 'ast');
  assert.equal(f.provenance.extractor, 'quality@0.1.0');
  assert.equal(f.provenance.confidence, 'medium');
  assert.ok(f.attrs.fingerprints.length > 0 && f.attrs.fingerprints.length <= 2000);
  const [hash, s, e] = f.attrs.fingerprints[0];
  assert.ok(Number.isInteger(hash) && s >= 1 && e >= s);
  assert.deepEqual(adapter.extract({ path: 'x.js', kind: 'generated' }, read('orders.js'), {}), []);
  assert.deepEqual(adapter.extract({ path: 'notes.txt', kind: 'source' }, 'hello', {}), []);
  const big = Array.from({ length: 6000 }, (_, i) => `v${i} = f(${i}) + g(h[${i % 7}]) * k${i};`).join('\n');
  const [bf] = adapter.extract({ path: 'big.js', kind: 'source' }, big, {});
  assert.ok(bf.attrs.fingerprints.length <= 2000);
  assert.ok(bf.attrs.fp_truncated.dropped > 0);
});

test('link finds the planted near-duplicate and ignores the unrelated file', () => {
  const { linked } = run();
  linked.forEach(assertFact);
  const by = new Map(linked.map((f) => [f.id, f]));
  assert.deepEqual([...by.keys()].sort(), ['module:invoices.js', 'module:orders.js']);
  const [clone] = by.get('module:orders.js').attrs.clones;
  assert.equal(clone.other, 'invoices.js');
  assert.ok(clone.similarity > 0.4 && clone.similarity <= 1, `similarity ${clone.similarity}`);
  assert.ok(clone.lines >= 15, `lines ${clone.lines}`);
  const [sa, ea, sb, eb] = clone.ranges[0];
  assert.ok(sa <= 8 && ea >= 25 && sb <= 8 && eb >= 25, JSON.stringify(clone.ranges));
  const back = by.get('module:invoices.js').attrs.clones[0];
  assert.equal(back.other, 'orders.js');
  assert.equal(back.similarity, clone.similarity);
  assert.deepEqual(back.ranges[0], [sb, eb, sa, ea]);
  assert.equal(by.get('module:orders.js').provenance.confidence, 'medium');
});

test('link output merges into a Graph and is deterministic', () => {
  const a = run();
  const b = run();
  assert.deepEqual(a.linked, b.linked);
  const g = Graph.fromFacts([...[...a.factsByFile.values()].flat(), ...a.linked]);
  assert.equal(g.node('module:orders.js').attrs.clones.length, 1);
  assert.equal(g.node('module:unrelated.js').attrs.clones, undefined);
});

test('test-to-test and generated pairs are skipped', () => {
  assert.deepEqual(run({ 'orders.js': 'test', 'invoices.js': 'test' }).linked, []);
  assert.equal(run({ 'orders.js': 'test' }).linked.length, 2); // a test copying source is still a clone
  assert.deepEqual(run({ 'invoices.js': 'generated' }).linked, []);
});

test('boilerplate shared by many files is ignored; clones per module are capped', () => {
  const body = read('orders.js');
  const make = (n) => {
    const factsByFile = new Map();
    const files = new Map();
    for (let i = 0; i < n; i++) {
      const entry = { path: `copy${String(i).padStart(2, '0')}.js`, kind: 'source' };
      files.set(entry.path, entry);
      factsByFile.set(entry.path, adapter.extract(entry, body, {}));
    }
    return adapter.link({ files, factsByFile, options: {} });
  };
  assert.deepEqual(make(40), []); // every hash is in 40 files: above the posting limit
  const linked = make(15);
  assert.equal(linked.length, 15);
  assert.ok(linked.every((f) => f.attrs.clones.length === 14));
});

test('data-only blocks (style sheets, option objects) do not fingerprint as clones; repeated logic still does', async () => {
  const { fingerprint, tokenize, dropBoilerplate } = await import('../../../../adapters/quality/index.mjs');
  const fp = (t) => fingerprint(dropBoilerplate(tokenize(t, 'c'), 'c')).fingerprints.length;
  const styles = `const styles = StyleSheet.create({\n${Array.from({ length: 40 }, (_, i) => `  s${i}: { flex: 1, padding: ${i}, color: 'red', margin: 2 },`).join('\n')}\n});\n`;
  const logic = `export function f(a, b) {\n${Array.from({ length: 30 }, (_, i) => `  if (a > ${i}) { b = g(b, a - ${i}); } else { b = h(b); }`).join('\n')}\n  return b;\n}\n`;
  assert.ok(fp(styles) <= 2, `style data produced ${fp(styles)} fingerprints`);
  assert.ok(fp(logic) > 10);
});

test('package, namespace and using directives are plumbing like imports; using statements are code', async () => {
  const { tokenize, dropBoilerplate } = await import('../../../../adapters/quality/index.mjs');
  const kept = (t) => dropBoilerplate(tokenize(t, 'c'), 'c').map((x) => x.t).join(' ');
  assert.equal(kept('package com.example.orders;\nclass A {}\n'), 'class I { }');
  assert.equal(kept('package orders\n\nfunc f() {}\n'), kept('func f() {}\n'));
  assert.equal(kept('using System.Linq;\nusing Alias = Shop.Orders;\nusing static Shop.Util;\nnamespace Shop.Orders;\nclass A {}\n'), 'class I { }');
  assert.equal(kept('namespace Shop.Orders\n{\n    class A {}\n}\n'), '{ class I { } }');
  assert.match(kept('void F() { using (var s = Open()) { } using var t = Open(); }'), /using \( var .* using var/);
});

test('two classes that share only their header and injected-constructor shape are no clone', () => {
  const header = (pkg) => `package com.example.${pkg};\n\n${Array.from({ length: 12 }, (_, i) => `import com.example.lib${i}.Type${i};`).join('\n')}\n\n`;
  const body = (name, dep) => `public class ${name} {\n    private final ${dep} dep;\n\n    public ${name}(${dep} dep) {\n        this.dep = dep;\n    }\n`;
  const orders = `${header('orders')}${body('OrderService', 'Gateway')}\n    public long total(long id) {\n        return dep.find(id).sum();\n    }\n}\n`;
  const ledger = `${header('ledger')}${body('LedgerController', 'LedgerService')}\n    public String show(String key) {\n        return dep.lookup(key).render();\n    }\n}\n`;
  const factsByFile = new Map();
  const files = new Map();
  for (const [path, text] of [['orders/OrderService.java', orders], ['ledger/LedgerController.java', ledger]]) {
    const entry = { path, kind: 'source' };
    files.set(path, entry);
    factsByFile.set(path, adapter.extract(entry, text, {}));
  }
  const clones = adapter.link({ files, factsByFile, options: {} }).flatMap((f) => f.attrs.clones ?? []);
  assert.ok(clones.every((c) => c.lines < 20), `header and constructor shape counted as ${Math.max(0, ...clones.map((c) => c.lines))} duplicated lines`);
});

// The real path from source to finding (#524): extract (quality and the language adapter), link
// over files on disk, then the duplicated-code detector with its default thresholds.
async function duplicatedCode(sources) {
  const root = mkTmp('unknot-clones-');
  const factsByFile = new Map();
  const files = new Map();
  const all = [];
  for (const [path, text] of Object.entries(sources)) {
    writeFileSync(join(root, path), text);
    const entry = { path, kind: 'source' };
    files.set(path, entry);
    factsByFile.set(path, adapter.extract(entry, text, {}));
    all.push(...await (path.endsWith('.cs') ? generic : javascript).extract(entry, text, { options: {} }));
  }
  const linked = adapter.link({ root, files, factsByFile, options: {} });
  const detector = local.find((d) => d.id === 'local.duplicated-code');
  return detector.detect({ graph: Graph.fromFacts([...all, ...linked]), options: {} });
}

test('interface bodies and abstract signatures are not fingerprinted; bodies and Python names stay', async () => {
  const { tokenize, dropBoilerplate } = await import('../../../../adapters/quality/index.mjs');
  const kept = (t, f = 'c') => dropBoilerplate(tokenize(t, f), f).map((x) => x.t).join(' ');
  assert.equal(kept('interface IFoo<T> : IBar where T : new() { Task<int> A(int x); int P { get; } }\nclass B { void F() { g(); } }'), 'class I { void I ( ) { I ( ) ; } }');
  assert.equal(kept('abstract class S { abstract Task<X> Get(int id); void Run() { x = 1; } }'), 'abstract class I { void I ( ) { I = L ; } }');
  // Braces and defaults inside a TypeScript generic are not the body.
  for (const head of ['interface Foo<T extends {a:1}>', 'interface Foo extends Bar<{x:1}>', 'interface Foo<T = {}, F extends () => void = () => void>']) {
    assert.equal(kept(`${head} { m(): void; n: T }\nclass B { f() { g(); } }`, 'javascript'), 'class I { I ( ) { I ( ) ; } }', head);
  }
  assert.equal(kept('interface = 3\nd = { "a": 1 }', 'python'), 'interface = L I = { L : L }');
  assert.equal(kept('\uFEFFusing System.Linq;\nclass A {}'), 'class I { }'); // a byte-order mark is not part of the first word
});

test('two interfaces with identical doc comments and different members are no clone', async () => {
  const doc = '    /// <summary>\n    /// Gets the item for the given key\n    /// </summary>\n    /// <param name="key">The key</param>\n    /// <param name="ct">A cancellation token</param>\n    /// <returns>A task that completes with the result</returns>\n';
  const iface = (name, verbs) => `namespace Shop;\n\npublic interface ${name}\n{\n${verbs.map((v) => `${doc}    Task<bool> ${v}Async(string key, int ct);\n`).join('\n')}}\n`;
  const out = await duplicatedCode({
    'IFileProvider.cs': iface('IFileProvider', ['Read', 'Write', 'Delete', 'Exists', 'Copy', 'Move', 'Touch', 'Lock', 'Unlock', 'Hash']),
    'IImportManager.cs': iface('IImportManager', ['Import', 'Export', 'Validate', 'Queue', 'Cancel', 'Resume', 'Retry', 'Archive', 'Restore', 'Purge']),
  });
  assert.deepEqual(out.map((d) => d.title), []);
});

test('two functions differing in one literal: the finding names both and the literal as a parameter candidate', async () => {
  const body = (name, limit) => `export function ${name}(items, taxRate) {\n  let subtotal = 0;\n  for (const item of items) {\n    if (item.quantity <= 0) {\n      continue;\n    }\n    const line = item.price * item.quantity;\n    if (item.taxable) {\n      subtotal += line + line * taxRate;\n    } else {\n      subtotal += line;\n    }\n  }\n  if (subtotal > ${limit}) {\n    subtotal = subtotal - 5;\n  }\n  if (subtotal < 0) {\n    subtotal = 0;\n  }\n  // rounded to cents\n  return Math.round(subtotal * 100) / 100;\n}\n`;
  const [d, ...rest] = await duplicatedCode({ 'orders.js': body('orderTotal', 10), 'invoices.js': body('invoiceTotal', 20) });
  assert.equal(rest.length, 0);
  assert.equal(d.smallest_simplification, 'Merge invoiceTotal (invoices.js) and orderTotal (orders.js) into one function taking `20`/`10` as parameters.');
  assert.match(d.evidence[0].summary, /cloned code: invoiceTotal ~ orderTotal; differs in `20` vs `10` \(parameter candidate\)$/);
  assert.match(d.verification.join(' '), /listed differences/);
});
