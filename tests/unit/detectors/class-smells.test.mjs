// Data class and repeated switch (#562): a class with no behaviour whose fields other classes
// work on, and the same type code switched on in several functions.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractFile } from '../../../adapters/language/javascript/extract.mjs';
import generic from '../../../adapters/language/generic/index.mjs';
import { switchSites } from '../../../adapters/language/switches.mjs';
import { lex } from '../../../adapters/language/generic/lexer.mjs';
import local from '../../../runtime/diagnose/detectors/local.mjs';
import { edgeFact } from '../../../runtime/graph/facts.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

const detector = (id) => local.find((d) => d.id === id);
const run = (id, facts, options = {}) => detector(id).detect({ graph: Graph.fromFacts(facts), options });
const ts = (files) => Object.entries(files).flatMap(([path, text]) => extractFile({ path }, text, {}));
const imports = (facts, from, to) => [...facts, edgeFact('IMPORTS', `module:${from}`, `module:${to}`, {}, facts[0].provenance)];

const USERS = `import { Order } from './order';
export class Billing {
  total(o: Order) { return o.amount + o.tax - o.discount; }
  label(o: Order) { return o.currency + o.amount; }
}
export class Shipping {
  cost(o: Order) { return o.shipping * 2 + o.amount; }
}
`;
const dataClassFacts = (order, users = USERS) => imports(ts({ 'src/order.ts': order, 'src/billing.ts': users }), 'src/billing.ts', 'src/order.ts');

test('TS: a class with no behaviour whose fields methods of two other classes work on is a data class', () => {
  const out = run('local.data-class', dataClassFacts("export class Order { amount = 0; tax = 0; discount = 0; currency = 'EUR'; shipping = 0; }\n"));
  assert.equal(out.length, 1);
  const [f] = out;
  assert.equal(f.kind, 'code.data-class');
  assert.equal(f.key, 'class:src/order.ts#Order');
  assert.equal(f.title, 'Order holds data that 3 methods in 2 other classes work on; it has 0 methods of its own');
  assert.deepEqual(f.measurements, { 'tests.present': 0, 'class.methods': 0, 'class.used_fields': 5, 'class.foreign_users': 3 });
  assert.deepEqual(f.scope, ['src/billing.ts', 'src/order.ts']);
  assert.deepEqual(f.evidence.slice(1).map((e) => e.summary), ['Billing.label uses amount, currency', 'Billing.total uses amount, discount, tax', 'Shipping.cost uses amount, shipping']);

  // Behaviour of its own, a data-carrier name, or only one using class: not a data class.
  assert.equal(run('local.data-class', dataClassFacts("export class Order { amount = 0; tax = 0; discount = 0; currency = 'EUR'; shipping = 0; net() { return 1; } gross() { return 2; } }\n")).length, 0);
  assert.equal(run('local.data-class', imports(ts({ 'src/order.ts': 'export class OrderDto { amount = 0; }\n', 'src/billing.ts': USERS.replaceAll('Order', 'OrderDto') }), 'src/billing.ts', 'src/order.ts')).length, 0);
  assert.equal(run('local.data-class', dataClassFacts("export class Order { amount = 0; }\n", USERS.replace(/export class Shipping[\s\S]*/, ''))).length, 0);
});

test('C#: three methods switching on one enum are a repeated switch; type patterns and two places are not', () => {
  const cs = `namespace Shop
{
    public class Parser
    {
        public string Parse(AttributeControlType t)
        {
            switch (t)
            {
                case AttributeControlType.DropdownList:
                case AttributeControlType.RadioList:
                    return "one";
                case AttributeControlType.Checkboxes when t != null:
                    return "many";
                default:
                    return "";
            }
        }
        public int Weight(AttributeControlType t) => t switch { AttributeControlType.DropdownList => 1, AttributeControlType.RadioList or AttributeControlType.Checkboxes => 2, _ => 0 };
        public void Shape(object o) { switch (o) { case Foo f: break; case Bar b: break; case Baz z: break; } }
    }
    public class Formatter
    {
        public string Format(AttributeControlType t)
        {
            switch (t) { case AttributeControlType.DropdownList: return "d"; case AttributeControlType.Checkboxes: return "c"; case AttributeControlType.TextBox: return "t"; }
            return "";
        }
    }
}
`;
  const lx = lex(cs, 'csharp');
  assert.deepEqual(switchSites(lx), [
    { line: 7, on: 'AttributeControlType', labels: ['Checkboxes', 'DropdownList', 'RadioList'] },
    { line: 18, on: 'AttributeControlType', labels: ['Checkboxes', 'DropdownList', 'RadioList'] },
    { line: 25, on: 'AttributeControlType', labels: ['Checkboxes', 'DropdownList', 'TextBox'] },
  ]);
  const facts = generic.extract({ path: 'Shop/Parser.cs' }, cs, {});
  const [f] = run('local.repeated-switch', facts);
  assert.equal(f.kind, 'code.repeated-switch');
  assert.equal(f.title, '3 functions switch on AttributeControlType');
  assert.deepEqual(f.evidence.map((e) => e.source_ref), ['Shop/Parser.cs:7', 'Shop/Parser.cs:18', 'Shop/Parser.cs:25']);
  assert.deepEqual(f.measurements, { 'tests.present': 0, 'switch.places': 3, 'switch.labels': 4 });
  assert.deepEqual(f.patterns, ['code.replace-conditional-with-polymorphism', 'code.strategy']);
  assert.equal(run('local.repeated-switch', facts, { places: 4 }).length, 0);
});

test('Java: arrow cases are labels, in a switch statement and a switch expression', () => {
  const java = `class Shapes {
    int area(Kind k) {
        switch (k) {
            case CIRCLE -> { return 1; }
            case SQUARE -> { return 2; }
            default -> { return 0; }
        }
    }
    int sides(Kind k) { return switch (k) { case CIRCLE -> 0; case SQUARE -> k == null ? 1 : 4; default -> 3; }; }
}
`;
  assert.deepEqual(switchSites(lex(java, 'java')), [
    { line: 3, on: null, labels: ['CIRCLE', 'SQUARE'] },
    { line: 9, on: null, labels: ['CIRCLE', 'SQUARE'] },
  ]);
});

test('TS: the same literal label set switched on in three functions is a repeated switch; other sets are not', () => {
  const sw = (labels) => `switch (e.kind) { ${labels.map((l) => `case '${l}': return 1;`).join(' ')} default: return 0; }`;
  const facts = ts({
    'src/a.ts': `export function area(e) { ${sw(['circle', 'square', 'triangle'])} }\nexport function perimeter(e) { ${sw(['triangle', 'square', 'circle'])} }\n`,
    'src/b.ts': `export const draw = (e) => { ${sw(['circle', 'square', 'triangle'])} };\nexport function other(e) { ${sw(['circle', 'square', 'hexagon'])} }\n`,
  });
  const out = run('local.repeated-switch', facts);
  assert.deepEqual(out.map((f) => f.title), ['3 functions switch on the labels "circle", "square", "triangle"']);
  assert.deepEqual(out[0].scope, ['src/a.ts', 'src/b.ts']);
  // Test modules do not count.
  const tests = ts({ 'src/a.test.ts': `export function t1(e) { ${sw(['x', 'y', 'z'])} }\nexport function t2(e) { ${sw(['x', 'y', 'z'])} }\nexport function t3(e) { ${sw(['x', 'y', 'z'])} }\n` });
  assert.equal(run('local.repeated-switch', tests).length, 0);
});
