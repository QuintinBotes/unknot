// Hub modules are not ranked on raw reach (#558): impact is log-scaled, a stable base class or
// interface is scored as essential, and a hub that changes with its dependents ranks above one that does not.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import local from '../../../runtime/diagnose/detectors/local.mjs';
import module_ from '../../../runtime/diagnose/detectors/module.mjs';
import { priority } from '../../../runtime/diagnose/engine.mjs';
import { changeFrequency, impactRank } from '../../../runtime/diagnose/impact.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { sharedKernelSuggestions } from '../../../runtime/graph/shared-kernel.mjs';
import { Store } from '../../../runtime/state/store.mjs';

const P = prov({ source_type: 'ast', source_ref: 't.py:1', extractor: 'test@0.0.1', confidence: 'high' });
const HISTORY = { window_measured: true, co_change_pairs: 0 };
const mod = (path, attrs = {}) => nodeFact('module', path, { name: path, path, attrs: { language: 'python', loc: 400, sloc: 350, is_test: false, parse_quality: 'ast', churn_commits: 5, ...attrs } }, P);
const cls = (path, name) => nodeFact('class', `${path}#${name}`, { name, path, attrs: { start_line: 1, end_line: 50, lines: 50 } }, P);
const edge = (type, from, to) => edgeFact(type, from, to, {}, P);

/** A 400-line base class imported and subclassed by 500 modules, importing 15; `coChange` dependents change with it. */
function hubGraph(coChange = 0) {
  const facts = [mod('core/base.py', { window_commits: coChange ? 40 : 0 }), cls('core/base.py', 'Base')];
  for (let i = 0; i < 500; i++) {
    const p = `app/m${i}.py`;
    facts.push(mod(p), cls(p, `M${i}`), edge('IMPORTS', `module:${p}`, 'module:core/base.py'), edge('EXTENDS', `class:${p}#M${i}`, 'class:core/base.py#Base'));
    if (i < coChange) facts.push(edgeFact('CO_CHANGES', 'module:core/base.py', `module:${p}`, { shared: 10, degree: 0.5 }, P));
  }
  for (let i = 0; i < 15; i++) facts.push(mod(`util/u${i}.py`), edge('IMPORTS', 'module:core/base.py', `module:util/u${i}.py`));
  return Graph.fromFacts(facts);
}

/** A draft as diagnose ranks it: priority from its factors and churn measured from the graph. */
function ranked(d, graph) {
  const f = { ...d, priority: priority(d.factors) };
  f.measurements = { ...d.measurements, ...changeFrequency(d.scope, graph, HISTORY) };
  return f;
}
const detectHub = (graph, history = HISTORY) => module_.find((x) => x.id === 'module.hub-module').detect({ graph, options: {}, history });
const hub = (coChange) => {
  const g = hubGraph(coChange);
  const [d] = detectHub(g);
  return ranked(d, g);
};

function longFunction() {
  const g = Graph.fromFacts([
    mod('app/orders.py', { window_commits: 10 }),
    nodeFact('function', 'app/orders.py#place', { name: 'place', path: 'app/orders.py', attrs: { start_line: 10, end_line: 69, lines: 60, params: 2, cyclomatic: 4, cognitive: 4, max_nesting: 2, exported: true, kind: 'function' } }, P),
    edge('CONTAINS', 'module:app/orders.py', 'function:app/orders.py#place'),
  ]);
  const [d] = local.find((x) => x.id === 'local.long-function').detect({ graph: g, options: { lines: 50 } });
  return ranked(d, g);
}

test('a stable base class used by 500 modules ranks below a churning 60-line function', () => {
  const stable = hub(0);
  assert.equal(stable.measurements['module.base_dependents'], 500);
  assert.equal(stable.measurements['module.co_changing_dependents'], 0);
  assert.equal(stable.measurements['module.stable_abstraction'], true);
  assert.match(stable.essential_considerations.join(' '), /stable base or interface/);
  const fn = longFunction();
  assert.equal(fn.measurements['module.churn'], 10);
  assert.ok(impactRank(fn) > impactRank(stable), `function ${impactRank(fn)} vs stable hub ${impactRank(stable)}`);
});

test('a hub that changes with its dependents ranks above the stable one', () => {
  const stable = hub(0);
  const moving = hub(30);
  assert.equal(moving.measurements['module.co_changing_dependents'], 30);
  assert.equal(moving.measurements['module.stable_abstraction'], false);
  assert.ok(impactRank(moving) > impactRank(stable), `co-changing ${impactRank(moving)} vs stable ${impactRank(stable)}`);
});

test('a hub whose history is unmeasured is not called stable', () => {
  const facts = [mod('core/base.py', { churn_commits: undefined }), cls('core/base.py', 'Base')];
  for (let i = 0; i < 15; i++) {
    facts.push(mod(`app/m${i}.py`, { churn_commits: undefined }), cls(`app/m${i}.py`, `M${i}`), edge('IMPORTS', `module:app/m${i}.py`, 'module:core/base.py'), edge('EXTENDS', `class:app/m${i}.py#M${i}`, 'class:core/base.py#Base'));
    facts.push(mod(`util/u${i}.py`), edge('IMPORTS', 'module:core/base.py', `module:util/u${i}.py`));
  }
  const [d] = detectHub(Graph.fromFacts(facts));
  assert.equal(d.measurements['module.base_dependents'], 15);
  assert.equal(d.measurements['module.stable_abstraction'], false);
});

test('a hub whose co-change is unmeasured is not called stable: no co-change edges are not no co-change', () => {
  const g = hubGraph(0);
  assert.equal(detectHub(g)[0].measurements['module.stable_abstraction'], true);
  for (const history of [{ window_measured: false, co_change_pairs: null, unmeasured: 'the history is shallow' }, null]) {
    const [d] = detectHub(g, history);
    assert.equal(d.measurements['module.base_dependents'], 500);
    assert.equal(d.measurements['module.stable_abstraction'], false, JSON.stringify(history));
  }
});

/** core/api.ts imported by 15 modules, none implementing it; it declares an interface and `extra` declarations. */
function interfaceHub(extra) {
  const facts = [mod('core/api.ts'), nodeFact('interface', 'core/api.ts#Api', { name: 'Api', path: 'core/api.ts', attrs: { start_line: 1 } }, P),
    edge('CONTAINS', 'module:core/api.ts', 'interface:core/api.ts#Api')];
  for (const [type, name] of extra) facts.push(nodeFact(type, `core/api.ts#${name}`, { name, path: 'core/api.ts', attrs: { start_line: 5 } }, P), edge('CONTAINS', 'module:core/api.ts', `${type}:core/api.ts#${name}`));
  for (let i = 0; i < 15; i++) facts.push(mod(`app/m${i}.ts`), edge('IMPORTS', `module:app/m${i}.ts`, 'module:core/api.ts'), mod(`util/u${i}.ts`), edge('IMPORTS', 'module:core/api.ts', `module:util/u${i}.ts`));
  return detectHub(Graph.fromFacts(facts))[0].measurements;
}

test('only a file of interfaces and type aliases counts every importer as a base user', () => {
  const pure = interfaceHub([['type', 'Id']]);
  assert.equal(pure['module.base_dependents'], 15);
  assert.equal(pure['module.stable_abstraction'], true);
  const mixed = interfaceHub([['function', 'makeApi']]);
  assert.equal(mixed['module.base_dependents'], 0);
  assert.equal(mixed['module.stable_abstraction'], false);
});

test('shared-kernel suggestions put stable hubs first, then the rest by priority', () => {
  const store = new Store(':memory:');
  const add = (id, path, priority, stable) => store.run(
    `INSERT INTO findings (id, fingerprint, schema_version, kind, category, status, priority, body, created_at, updated_at)
     VALUES (?, ?, '1', 'module.hub-module', 'module', 'open', ?, ?, 'now', 'now')`,
    id, id, priority, JSON.stringify({ scope: [path], measurements: stable === undefined ? {} : { 'module.stable_abstraction': stable } }));
  add('F-1', 'a.py', 0.09, false);
  add('F-2', 'b.py', 0.017, true);
  add('F-3', 'c.py', 0.05, undefined);
  add('F-4', 'd.py', 0.02, true);
  const eligible = new Set(['a.py', 'b.py', 'c.py', 'd.py'].map((p) => `module:${p}`));
  assert.deepEqual(sharedKernelSuggestions(store, eligible), ['module:d.py', 'module:b.py', 'module:a.py', 'module:c.py']);
});
