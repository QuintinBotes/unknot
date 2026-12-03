// C# member access from a SCIP index (#562): the index says which members each method reads and
// writes and which fields of a parameter's class it uses, so large-class names a split, and
// feature-envy, data-clump and data-class run for C# as they do for TS/JS and Python.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../../helpers/kernel.mjs';
import * as S from '../../../helpers/scip.mjs';
import { mapRepository } from '../../../../runtime/graph/builder.mjs';
import { Graph } from '../../../../runtime/graph/graph.mjs';
import local from '../../../../runtime/diagnose/detectors/local.mjs';

after(() => K.cleanup());

const CART = `namespace Shop
{
    public class Cart
    {
        private int _items;
        private int _total;
        private string _user;
        private string _session;
        public Cart() { _items = 0; _total = 0; _user = null; _session = null; }
        public void Add(int count, int price) { _items = _items + count; _total = _total + price; }
        public void Remove(int count) { _items = _items - count; Recount(); }
        public void Recount() { _total = _items; }
        public void Login(string name) { _user = name; _session = name; }
        public void Logout() { _user = null; _session = null; }
        public int Price(Order order) { return order.Amount + order.Tax + order.Discount + order.Shipping; }
        public int Ship(Order order) { return order?.Tax + order
            .Shipping; }
    }
}
`;
const ORDER = `namespace Shop
{
    public class Order
    {
        public int Amount { get; set; }
        public int Tax { get; set; }
        public int Discount { get; set; }
        public int Shipping { get; set; }
    }
}
`;

const sym = (...parts) => S.sym('Shop', ...parts);
const D = S.ROLE.Definition;

/**
 * Every occurrence of `name` (a whole word) in `text` as scip-dotnet would write it: no access roles.
 * With `definition`, the one on the line that declares it (`public`/`private` before it) is the definition.
 */
function occurrences(text, name, symbol, { definition = false } = {}) {
  const out = [];
  text.split('\n').forEach((line, n) => {
    const declares = definition && new RegExp(`(public|private|class)\\s+(\\w+\\s+)?${name}\\b`).test(line);
    for (const m of line.matchAll(new RegExp(`(?<![\\w])${name}(?![\\w])`, 'g'))) out.push({ range: [n, m.index, m.index + name.length], symbol, roles: declares && m.index === line.search(new RegExp(`\\b${name}\\b`)) ? D : 0 });
  });
  return out;
}

function index() {
  const cart = sym('Cart');
  const fields = ['_items', '_total', '_user', '_session'];
  const methods = ['Add', 'Remove', 'Recount', 'Login', 'Logout', 'Price', 'Ship'];
  const params = [['Add', 'count'], ['Add', 'price'], ['Remove', 'count'], ['Login', 'name'], ['Price', 'order'], ['Ship', 'order']];
  const props = ['Amount', 'Tax', 'Discount', 'Shipping'];
  const cartOcc = [
    ...occurrences(CART, 'Cart', cart, { definition: true }),
    ...fields.flatMap((f) => occurrences(CART, f, sym('Cart', `${f}.`), { definition: true })),
    ...methods.flatMap((m) => occurrences(CART, m, sym('Cart', `${m}().`), { definition: true })),
    ...occurrences(CART, 'Order', sym('Order')),
    ...props.flatMap((p) => occurrences(CART, p, sym('Order', `${p}.`))),
  ];
  // A parameter's definition is its first occurrence inside its method's line; later ones are reads.
  CART.split('\n').forEach((line, n) => {
    for (const [method, param] of params) {
      if (!line.includes(` ${method}(`)) continue;
      let first = true;
      for (const m of line.matchAll(new RegExp(`(?<![\\w.])${param}(?![\\w])`, 'g'))) {
        cartOcc.push({ range: [n, m.index, m.index + param.length], symbol: `${sym('Cart', `${method}().`)}(${param})`, roles: first ? D : 0 });
        first = false;
      }
    }
  });
  return {
    documents: [
      S.document({ path: 'Shop/Cart.cs', occurrences: cartOcc }),
      S.document({ path: 'Shop/Order.cs', occurrences: [...occurrences(ORDER, 'Order', sym('Order'), { definition: true }), ...props.flatMap((p) => occurrences(ORDER, p, sym('Order', `${p}.`), { definition: true }))] }),
    ],
  };
}

const detector = (id) => local.find((d) => d.id === id);

test('C#: the index gives each method its member access; large-class names the two disjoint groups', async () => {
  const p = K.makeProject({ files: { 'Shop/Cart.cs': CART, 'Shop/Order.cs': ORDER } });
  S.writeIndex(join(p.dir, 'index.scip'), index());
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  const graph = Graph.fromStore(p.ctx.store);
  const method = (name) => graph.nodes('method').find((m) => m.name === name && m.path === 'Shop/Cart.cs');
  assert.deepEqual(method('Remove').attrs.member_access, { reads: ['Recount', '_items'], writes: ['_items'] });
  assert.deepEqual(method('Add').attrs.param_names, ['count', 'price']);
  assert.deepEqual(method('Price').attrs.member_access, { foreign: { Order: ['Amount', 'Discount', 'Shipping', 'Tax'] } });
  assert.deepEqual(method('Ship').attrs.member_access, { foreign: { Order: ['Shipping', 'Tax'] } }, 'a member on the line after its parameter');
  assert.equal(method('Cart').attrs.member_access, undefined, 'the constructor touches every field and is left out');

  const [f] = detector('local.large-class').detect({ graph, options: { methods: 3 } });
  assert.deepEqual(f.measurements['class.method_groups'], [
    { methods: ['Add', 'Recount', 'Remove'], fields: ['_items', '_total'] },
    { methods: ['Login', 'Logout'], fields: ['_session', '_user'] },
  ]);
  assert.match(f.smallest_simplification, /2 groups that share no field: \(1\) Add, Recount, Remove \(fields _items, _total\); \(2\) Login, Logout \(fields _session, _user\)/);

  // Re-mapping an unchanged tree keeps the facts (the SCIP rows are reused, not recomputed).
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  assert.deepEqual(Graph.fromStore(p.ctx.store).nodes('method').find((m) => m.name === 'Remove').attrs.member_access, { reads: ['Recount', '_items'], writes: ['_items'] });

  // An edit sets the file aside (read lexically): its index-derived facts go with it, and a revert brings them back.
  writeFileSync(join(p.dir, 'Shop/Cart.cs'), CART.replace('Recount(); }', 'Recount(); }\n'));
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  assert.equal(Graph.fromStore(p.ctx.store).nodes('method').find((m) => m.name === 'Remove').attrs.member_access, undefined);
  writeFileSync(join(p.dir, 'Shop/Cart.cs'), CART);
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  assert.deepEqual(Graph.fromStore(p.ctx.store).nodes('method').find((m) => m.name === 'Remove').attrs.member_access, { reads: ['Recount', '_items'], writes: ['_items'] });
});

// A reads X, inherited from B, and Y, inherited through B from C: its own members as far as the index's
// supertypes reach. Editing B.cs or C.cs sets that file aside, and with it a link of A's supertype chain.
const INHERIT = {
  'Shop/A.cs': 'namespace Shop\n{\n    public class A : B\n    {\n        public int M() { return X + Y; }\n    }\n}\n',
  'Shop/B.cs': 'namespace Shop\n{\n    public class B : C\n    {\n        public int X { get; set; }\n    }\n}\n',
  'Shop/C.cs': 'namespace Shop\n{\n    public class C\n    {\n        public int Y { get; set; }\n    }\n}\n',
};

function inheritIndex() {
  const doc = (path, occ, bases = []) => S.document({ path, occurrences: occ.flatMap(([name, symbol, definition]) => occurrences(INHERIT[path], name, symbol, { definition })), symbols: bases.map(([t, b]) => ({ symbol: sym(t), kind: S.KIND.Class, relationships: [{ symbol: sym(b), implementation: true }] })) });
  return {
    documents: [
      doc('Shop/A.cs', [['A', sym('A'), true], ['B', sym('B')], ['M', sym('A', 'M().'), true], ['X', sym('B', 'X.')], ['Y', sym('C', 'Y.')]], [['A', 'B']]),
      doc('Shop/B.cs', [['B', sym('B'), true], ['C', sym('C')], ['X', sym('B', 'X.'), true]], [['B', 'C']]),
      doc('Shop/C.cs', [['C', sym('C'), true], ['Y', sym('C', 'Y.'), true]]),
    ],
  };
}

test('C#: a re-map after an edit to a supertype\'s file stores the member access a cold map stores', async () => {
  const map = (p) => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  const facts = (p) => p.ctx.store.all("SELECT id, subject, attrs, path FROM facts WHERE subject LIKE 'method:%' ORDER BY id").map((r) => ({ ...r }));
  const reads = (p) => Graph.fromStore(p.ctx.store).nodes('method').find((m) => m.name === 'M').attrs.member_access?.reads;
  const p = K.makeProject({ files: INHERIT });
  S.writeIndex(join(p.dir, 'index.scip'), inheritIndex());
  await map(p);
  assert.deepEqual(reads(p), ['X', 'Y']);
  const work = { ...INHERIT };
  for (const [path, text, want] of [
    ['Shop/B.cs', INHERIT['Shop/B.cs'].replace('B : C', 'B'), undefined],
    ['Shop/B.cs', INHERIT['Shop/B.cs'], ['X', 'Y']],
    ['Shop/C.cs', INHERIT['Shop/C.cs'].replace('class C', 'class C : D'), ['X']],
    ['Shop/C.cs', INHERIT['Shop/C.cs'], ['X', 'Y']],
  ]) {
    work[path] = text;
    writeFileSync(join(p.dir, path), text);
    const got = await map(p);
    assert.notEqual(got.scip?.analysed_again, undefined, `${path}: the re-map is incremental`);
    assert.deepEqual(reads(p), want, path);
    const cold = K.makeProject({ files: INHERIT });
    for (const [q, t] of Object.entries(work)) writeFileSync(join(cold.dir, q), t);
    S.writeIndex(join(cold.dir, 'index.scip'), inheritIndex());
    await map(cold);
    assert.deepEqual(facts(p), facts(cold), `${path}: the incremental re-map stores what a cold map stores`);
  }
});
