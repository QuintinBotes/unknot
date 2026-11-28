import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { createCampaign } from '../../../runtime/plan/campaign.mjs';
import { plannedKinds } from '../../../runtime/policy/kinds.mjs';

after(() => K.cleanup());

test('a current import puts a test-only slice ahead of refactoring uncovered code', () => {
  const p = K.makeProject({ files: { 'tests/price.test.js': "import { a } from '../src/a.js';\nconsole.log(a);\n", 'src/price.go': 'package shop\nfunc Price() int { return 2 }\n' } });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', p.dir, '--json'], { encoding: 'utf8' }));
  cli('map');
  writeFileSync(join(p.dir, 'lcov.info'), 'SF:src/a.js\nDA:1,0\nend_of_record\nSF:src/b.js\nDA:1,1\nend_of_record\nSF:src/price.go\nDA:2,0\nend_of_record\n');
  cli('import', 'coverage', 'lcov.info');
  const config = K.cfg();
  const plan = (scope, options = {}) => createCampaign(p.ctx, { config, actor: 'model:main', objective: 'Simplify pricing', proposal: { slices: [
    { kind: 'code', objective: 'Refactor calculation', scope, ...options },
  ] } }).slices;
  const [pin, change] = plan({ include: ['src/**'], exclude: ['src/*.go'] });
  assert.match(pin.objective, /src\/a\.js/);
  assert.match(pin.rationale, /1 unexecuted line/);
  assert.deepEqual(pin.scope.include, ['tests/price.test.js']);
  assert.deepEqual(plannedKinds(p.ctx, pin).shape, ['tests']);
  assert.deepEqual(change.preconditions, [pin.id]);
  const [goPin, goChange] = plan({ include: ['src/price.go'] }, { preconditions: [change.id] });
  assert.deepEqual(goPin.scope.include, ['**/price_test.go']);
  assert.deepEqual(plannedKinds(p.ctx, goPin).shape, ['tests']);
  assert.deepEqual(goPin.preconditions, [change.id]);
  assert.ok(goChange.preconditions.includes(goPin.id));
  assert.equal(plan({ include: ['src/**'] }, { changes: [{ path: 'src/b.js', operation: 'modify', description: 'Refactor covered module' }] }).length, 1);
  assert.equal(plan({ include: ['tests/**'] }).length, 1);
  assert.equal(plan({ include: ['src/unreported.js'] }).length, 1);
  const draft = { objective: 'Simplify the calculation again', scope: { include: ['src/a.js'] } };
  const repeated = createCampaign(p.ctx, { config, actor: 'model:main', objective: draft.objective, proposal: { slices: [draft, draft] } }).slices;
  assert.equal(repeated.length, 3);
  assert.deepEqual(repeated[2].preconditions, [repeated[1].id, repeated[0].id]);
  // A rejected refactor must not leave its generated test slice in the queue or on disk.
  const before = p.ctx.store.get('SELECT count(*) AS n FROM slices').n;
  const stored = readdirSync(p.ctx.paths.slices).sort();
  assert.throws(() => plan({ include: ['src/a.js'] }, { budgets: { max_changed_files: 0 }, changes: [{ path: 'src/a.js', operation: 'modify', description: 'Change pricing' }] }), /over max_changed_files/);
  assert.equal(p.ctx.store.get('SELECT count(*) AS n FROM slices').n, before);
  assert.deepEqual(readdirSync(p.ctx.paths.slices).sort(), stored);
  const report = JSON.parse(p.ctx.store.meta('coverage_report'));
  for (const changed of [{ ...report, expires_at: '2020-01-01T00:00:00Z' }, { ...report, commit: '0'.repeat(40) }]) {
    p.ctx.store.meta('coverage_report', JSON.stringify(changed));
    assert.equal(plan({ include: ['src/a.js'] }).length, 1);
  }
});
