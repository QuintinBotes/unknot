// Member-access facts (#531): the JS/TS and Python adapters record which own fields a method
// reads or writes and which fields of a typed parameter it reads; large-class names the
// disjoint method/field groups and feature-envy flags a method living away from its data;
// data-clump flags parameter names that travel together.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractFile } from '../../../adapters/language/javascript/extract.mjs';
import python from '../../../adapters/language/python/index.mjs';
import local from '../../../runtime/diagnose/detectors/local.mjs';
import { edgeFact } from '../../../runtime/graph/facts.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { hasPython, realExec } from '../adapters/python/helpers.mjs';

const detector = (id) => local.find((d) => d.id === id);
const run = (id, facts, options = {}) => detector(id).detect({ graph: Graph.fromFacts(facts), options });
const ts = (files) => Object.entries(files).flatMap(([path, text]) => extractFile({ path }, text, {}));
// What linking would add: the importing module's IMPORTS edge to the module defining the class.
const imports = (facts, from, to) => [...facts, edgeFact('IMPORTS', `module:${from}`, `module:${to}`, {}, facts[0].provenance)];

const ORDER = `export class Order {
  amount = 0; tax = 0; discount = 0; currency = 'EUR';
  ship() { return this.amount; }
}
`;

test('TS: a class with two disjoint method/field groups names both in its large-class finding', () => {
  const facts = ts({
    'src/cart.ts': `export class Cart {
  constructor() { this.items = []; this.total = 0; this.user = null; this.session = null; }
  add(i) { this.items.push(i); this.total += i.price; }
  remove(i) { this.items = this.items.filter((x) => x !== i); this.recount(); }
  recount() { this.total = this.items.length; }
  login(u) { this.user = u; this.session = {}; }
  logout() { this.user = null; this.session = null; }
  helper(x) { return x + 1; }
}
`,
  });
  const method = facts.find((f) => f.id === 'method:src/cart.ts#Cart.remove');
  assert.deepEqual(method.attrs.member_access, { reads: ['items', 'recount'], writes: ['items'] });
  const [f] = run('local.large-class', facts, { methods: 3 });
  assert.deepEqual(f.measurements['class.method_groups'], [
    { methods: ['add', 'recount', 'remove'], fields: ['items', 'total'] },
    { methods: ['login', 'logout'], fields: ['session', 'user'] },
  ]);
  assert.match(f.smallest_simplification, /2 groups that share no field: \(1\) add, recount, remove \(fields items, total\); \(2\) login, logout \(fields session, user\)\. Extract the second/);
  assert.match(f.evidence[0].summary, /2 method groups share no field/);

  // One group joined through a shared field: no split is claimed.
  const joined = ts({ 'src/c.ts': 'export class C { a() { this.x; } b() { this.x; this.y; } c() { this.y; } d() {} }\n' });
  const [g] = run('local.large-class', joined, { methods: 3 });
  assert.equal(g.measurements['class.method_groups'].length, 1);
  assert.match(g.smallest_simplification, /no disjoint split is evident/);
});

test('TS: a method reading four fields of another class and none of its own is feature envy', () => {
  const facts = imports(ts({
    'src/order.ts': ORDER,
    'src/invoice.ts': `import { Order } from './order';
export class Invoice {
  lines = [];
  price(o: Order) { return o.amount + o.tax - o.discount + o.currency + o.ship(); }
  near(o: Order) { return o.amount + o.tax + this.lines.length; }
  owned(o: Order) { return o.amount + o.tax - o.discount + o.currency + this.lines.length + this.round(); }
  round() { return 1; }
  toDto(o: Order) { return { a: o.amount, t: o.tax, d: o.discount, c: o.currency }; }
}
export class OrderMapper { map2(o: Order) { return o.amount + o.tax - o.discount + o.currency; } }
`,
  }), 'src/invoice.ts', 'src/order.ts');
  const out = run('local.feature-envy', facts);
  assert.deepEqual(out.map((f) => f.key), ['method:src/invoice.ts#Invoice.price']);
  const [f] = out;
  assert.equal(f.kind, 'code.feature-envy');
  assert.equal(f.title, 'Invoice.price uses 4 fields of Order and 0 members of its own class');
  assert.deepEqual(f.scope, ['src/invoice.ts', 'src/order.ts']);
  assert.match(f.smallest_simplification, /onto Order \(src\/order\.ts\)/);
  assert.deepEqual(f.measurements, { 'tests.present': 0, 'method.foreign_fields': 4, 'method.own_members': 0 });
  // Thresholds are options.
  assert.equal(run('local.feature-envy', facts, { foreign: 5 }).length, 0);
  assert.equal(run('local.feature-envy', facts, { own: 2 }).length, 2);
});

test('TS: a class name resolves only in the method module or a module it imports', () => {
  const envious = `import { Order } from './order';
export class Invoice { price(o: Order) { return o.amount + o.tax - o.discount + o.currency; } }
`;
  assert.equal(run('local.feature-envy', ts({ 'lib/order.ts': ORDER, 'src/invoice.ts': envious })).length, 0, 'one Order class, but not imported: someone else\'s Order');
  const facts = ts({ 'src/order.ts': ORDER, 'lib/order.ts': ORDER, 'src/invoice.ts': envious });
  assert.equal(run('local.feature-envy', facts).length, 0, 'two Order classes and no IMPORTS edge: unresolved');
  assert.deepEqual(run('local.feature-envy', imports(facts, 'src/invoice.ts', 'src/order.ts')).map((f) => f.scope), [['src/invoice.ts', 'src/order.ts']]);
});

test('Python: member-access facts and feature envy through an annotated parameter', { skip: !hasPython && 'python3 not available' }, async () => {
  const items = [
    { file: { path: 'shop/order.py' }, text: 'class Order:\n    def ship(self):\n        return self.amount\n' },
    {
      file: { path: 'shop/invoice.py' },
      text: `from .order import Order


class Invoice:
    def price(self, order: "Order", line: Optional[Order] = None):
        return order.amount + order.tax - order.discount + order.currency + order.ship()

    def keep(self, order: Order | None):
        self.last = order.amount + order.tax + order.discount + order.currency + self.base
`,
    },
  ];
  const facts = [...(await python.extractBatch(items, { exec: realExec, options: {} })).values()].flat();
  const keep = facts.find((f) => f.id === 'method:shop/invoice.py#Invoice.keep');
  assert.deepEqual(keep.attrs.member_access, { reads: ['base'], writes: ['last'], foreign: { Order: ['amount', 'currency', 'discount', 'tax'] } });
  const out = run('local.feature-envy', imports(facts, 'shop/invoice.py', 'shop/order.py'));
  assert.deepEqual(out.map((f) => f.title), ['Invoice.price uses 4 fields of Order and 0 members of its own class']);
});

test('data-clump: three names shared by four differently named functions; framework parameters and GraphQL resolvers ignored', () => {
  const facts = ts({
    'src/geo.ts': `export function area(lat, lng, radius) { return lat + lng + radius; }
export function bbox(lat, lng, radius, unit) { return [lat, lng, radius, unit]; }
export function near(radius, lng, lat) { return lat + lng + radius; }
export function label(lat, lng, radius, unit) { return [lat, lng, radius, unit]; }
export function handler(req, res, next, user) { return [req, res, next, user]; }
export function guard(req, res, next, role) { return [req, res, next, role]; }
export function audit(req, res, next, log) { return [req, res, next, log]; }
export function trace(req, res, next, span) { return [req, res, next, span]; }
export function resolveAvatar(root, info, size, rounding, format) { return [size, rounding, format]; }
export function resolveLogo(root, info, size, rounding, format) { return [size, rounding, format]; }
export function resolveThumb(_root, info, size, rounding, format) { return [size, rounding, format]; }
export function resolveImage(root, _info, size, rounding, format) { return [size, rounding, format]; }
`,
    'src/a.ts': 'export class A { draw(lat, lng, radius) { return lat; } }\nexport class B { draw(lat, lng, radius) { return lng; } }\n',
  });
  const out = run('local.data-clump', facts);
  assert.deepEqual(out.map((f) => f.key), ['data-clump:lat,lng,radius']);
  const [f] = out;
  assert.equal(f.kind, 'code.data-clump');
  assert.equal(f.title, 'lat, lng, radius travel together through 6 functions');
  assert.deepEqual(f.scope, ['src/a.ts', 'src/geo.ts']);
  assert.deepEqual(f.measurements, { 'tests.present': 0, 'clump.params': 3, 'clump.functions': 6 });
  // A.draw and B.draw count once (one signature): five distinct names, not six.
  assert.equal(run('local.data-clump', facts, { functions: 6 }).length, 0);
  // The four-name set (two functions) folds into the wider three-name clump unless asked for directly.
  assert.deepEqual(run('local.data-clump', facts, { params: 4, functions: 2 }).map((g) => g.key), ['data-clump:lat,lng,radius,unit']);
});

test('data-clump: implementations of a hook defined in many files are not a clump (#614)', () => {
  const files = {};
  for (const x of ['hue', 'deconz', 'zha', 'tplink', 'shelly', 'tuya']) files[`integrations/${x}/light.ts`] = 'export async function setupEntry(hass, entry, addEntities) { return [hass, entry, addEntities]; }\n';
  const helpers = (names) => names.map((h) => `export function ${h}(hass, entry, addEntities) { return [hass, entry, addEntities]; }\n`).join('');
  assert.deepEqual(run('local.data-clump', ts({ ...files, 'src/helpers.ts': helpers(['setupA', 'setupB', 'setupC']) })), []);
  const out = run('local.data-clump', ts({ ...files, 'src/helpers.ts': helpers(['setupA', 'setupB', 'setupC', 'setupD', 'setupE', 'setupF', 'setupG']) }));
  assert.deepEqual(out.map((f) => [f.key, f.measurements['clump.functions']]), [['data-clump:addEntities,entry,hass', 7]]);
});

test('data-clump: a cancellation token or abort signal is conventional, not part of a clump (#620)', () => {
  const fns = (params) => ['load', 'save', 'sync', 'audit'].map((f) => `export async function ${f}(${params.join(', ')}) { return [${params.join(', ')}]; }\n`).join('');
  assert.deepEqual(run('local.data-clump', ts({ 'src/a.ts': fns(['client', 'enterprise', 'cancellationToken']) })), []);
  assert.deepEqual(run('local.data-clump', ts({ 'src/a.ts': fns(['client', 'enterprise', 'signal']) })), []);
  assert.deepEqual(run('local.data-clump', ts({ 'src/a.ts': fns(['client', 'enterprise', 'region', 'cancellationToken']) })).map((f) => f.key), ['data-clump:client,enterprise,region']);
});

test('feature-envy: a data carrier target (DTO, input, payload) is not where behaviour belongs', () => {
  const facts = imports(ts({
    'src/input.ts': 'export class CreateOrderInput { amount = 0; tax = 0; discount = 0; currency = "EUR"; }\n',
    'src/svc.ts': 'export class OrderService { create(i: CreateOrderInput) { return i.amount + i.tax - i.discount + i.currency; } }\n',
  }), 'src/svc.ts', 'src/input.ts');
  assert.deepEqual(run('local.feature-envy', facts), []);
});
