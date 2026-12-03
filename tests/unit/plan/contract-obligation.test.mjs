// A split-out path item or schema is told to belong to a contract without listing the directory it sits in (#571).
import '../../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { generateObligations } from '../../../runtime/plan/obligations.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

after(() => K.cleanup());

test('a path item in a directory of split files gets the contract obligation without that directory being read', () => {
  const root = mkTmp(join(tmpdir(), 'uk-contract-plan-'));
  mkdirSync(join(root, 'api/paths'), { recursive: true });
  writeFileSync(join(root, 'api/openapi.yaml'), "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths:\n  /u: {$ref: './paths/u.yaml'}\n");
  for (let i = 0; i < 50; i++) writeFileSync(join(root, `api/paths/p${i}.yaml`), `get:\n  operationId: p${i}\n`);
  writeFileSync(join(root, 'api/paths/u.yaml'), 'get:\n  responses: {"200": {description: ok}}\npost:\n  responses: {"200": {description: ok}}\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const listed = [];
  const original = fs.readdirSync;
  const spy = mock.method(fs, 'readdirSync', (p, ...rest) => {
    listed.push(String(p));
    return original(p, ...rest);
  });
  syncBuiltinESMExports();
  let obligations;
  try {
    obligations = generateObligations({ kind: 'refactor', budgets: { max_changed_files: 5, max_diff_lines: 100 }, scope: { include: ['api/paths/u.yaml'] }, changes: [{ path: 'api/paths/u.yaml' }] }, { config: K.cfg(), risk: { risk: 'low', specialists: [] }, root });
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(obligations.filter((o) => o.builtin === 'contract-breaking').length, 1);
  assert.deepEqual(listed.filter((p) => p.includes(join('api', 'paths')) || p.endsWith('api')), []);
});
