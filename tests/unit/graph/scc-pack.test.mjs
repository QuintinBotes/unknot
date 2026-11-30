// The stored scc body names edge ends by index into `members` (#145) and decodes to the old shape.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packScc, unpackScc } from '../../../runtime/graph/derived.mjs';

test('packed scc edges decode to the identifier form, key order included', () => {
  const edge = (from, to, x) => ({ from, to, declared_only: false, ...x });
  const old = {
    impossible_by_build: true, build_units: ['A', 'B'], members: ['module:a', 'module:b', 'module:c'], size: 3,
    closing_edges: [{ from: 'module:b', to: 'module:a', from_unit: 'B', to_unit: 'A', reason: 'x' }],
    cycles: [], truncated: false, cut: [edge('module:a', 'module:b', { line: 3, closes: 2 }), edge('module:c', 'module:a')],
    declared_only: 0, finding: true,
  };
  const packed = packScc(old);
  assert.deepEqual(packed.cut.map((e) => [e.from, e.to]), [[0, 1], [2, 0]]);
  assert.ok(JSON.stringify(packed).length < JSON.stringify(old).length);
  assert.equal(JSON.stringify(unpackScc(JSON.parse(JSON.stringify(packed)))), JSON.stringify(old));
  const { closing_edges, ...plain } = old;
  assert.equal(JSON.stringify(unpackScc(packScc(plain))), JSON.stringify(plain));
});
