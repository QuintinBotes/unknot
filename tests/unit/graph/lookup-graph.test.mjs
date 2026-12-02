import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { lookupGraph } from '../../../runtime/graph/derived.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { explainRef, neighbourhood } from '../../../runtime/graph/algorithms.mjs';
import { resolveScope } from '../../../runtime/core/scope.mjs';

after(() => K.cleanup());

const FILES = {
  'src/a.js': "import { b } from './b.js';\nimport { c } from './c.js';\nexport class Alpha { run() { return b() + c(); } }\n",
  'src/b.js': "import { c } from './c.js';\nexport function b() { return c(); }\n",
  'src/c.js': "export function c() { return 1; }\n",
  'src/ünï/d.js': "import { Alpha } from '../a.js';\nexport const d = new Alpha();\n",
  'lib/e.js': "import { d } from '../src/ünï/d.js';\nexport const e = d;\n",
  'test/a.test.js': "import { Alpha } from '../src/a.js';\nnew Alpha().run();\n",
};

test('lookupGraph answers node, scope and neighbourhood questions exactly as the loaded graph does (#473)', async () => {
  const p = K.makeProject({ files: FILES });
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd' });
  const full = Graph.fromStore(p.ctx.store);
  const lazy = lookupGraph(p.ctx.store);
  assert.ok(full.nodes().length > 10 && full.edges().length > 10 && full.in('module:src/c.js', 'IMPORTS').length === 2, 'a graph worth comparing');

  for (const n of full.nodes()) {
    assert.deepEqual(lazy.node(n.id), n, n.id);
    assert.deepEqual(lazy.out(n.id), full.out(n.id), `out ${n.id}`);
    assert.deepEqual(lazy.in(n.id), full.in(n.id), `in ${n.id}`);
    assert.deepEqual(lazy.out(n.id, ['IMPORTS', 'CONTAINS']), full.out(n.id, ['IMPORTS', 'CONTAINS']), `out types ${n.id}`);
    assert.deepEqual(lazy.in(n.id, 'IMPORTS'), full.in(n.id, 'IMPORTS'), `in type ${n.id}`);
  }
  assert.equal(lazy.node('module:nope'), null);
  assert.deepEqual(lazy.nodes('module'), full.nodes('module'));

  const refs = ['module:src/a.js', 'src/b.js', 'Alpha', 'c.js', 'c', 'src/ünï/d.js', 'file:src/a.js', 'src/a.jss', 'nothing/here.js'];
  for (const ref of refs) assert.deepEqual(explainRef(lazy, ref), explainRef(full, ref), ref);
  for (const entry of ['src/**', 'lib', 'src/ünï/*.js']) assert.deepEqual(resolveScope(lazy, [entry]), resolveScope(full, [entry]), entry);
  for (const root of ['module:src/a.js', 'module:src/c.js', 'module:lib/e.js']) {
    for (const depth of [1, 2, 3]) {
      assert.deepEqual(neighbourhood(lazy, [root], { depth }), neighbourhood(full, [root], { depth }), `${root} ${depth}`);
      assert.deepEqual(neighbourhood(lazy, [root], { depth, edgeTypes: ['IMPORTS'] }), neighbourhood(full, [root], { depth, edgeTypes: ['IMPORTS'] }));
    }
  }
});
