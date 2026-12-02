import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { generateObligations } from '../../../runtime/plan/obligations.mjs';
import { currentCommand } from '../../../runtime/verify/verify.mjs';

test('obligations name their configured command, and verify runs its current form (#499)', () => {
  const planned = K.cfg({ mode: 'plan' });
  planned.commands = { build: ['dotnet', 'build', 'A.csproj'], test_unit: ['dotnet', 'test', 'A.csproj'] };
  const obs = generateObligations({ id: 'UK-1', kind: 'code', scope: { include: ['src/a.cs'] }, sources: ['F-1'], budgets: { max_changed_files: 5, max_diff_lines: 100 } }, { config: planned, risk: { risk: 'low', specialists: [] } });
  const byKind = Object.fromEntries(obs.filter((o) => o.command).map((o) => [o.kind, o]));
  assert.equal(byKind.parse.command_name, 'build');
  assert.equal(byKind.unit.command_name, 'test_unit');
  assert.equal(byKind.characterization.command_name, 'test_unit');

  // The person changed the commands and accepted the config after planning.
  const now = K.cfg({ mode: 'assist' });
  now.commands = { build: ['dotnet', 'build', 'A.csproj', '--no-restore'], test_unit: ['dotnet', 'test', 'A.csproj', '--no-restore'] };
  const run = (o) => currentCommand(now, { kind: o.kind, body: o });
  assert.deepEqual(run(byKind.parse), now.commands.build);
  assert.deepEqual(run(byKind.unit), now.commands.test_unit);

  // Planned before #499: no name, resolved by kind.
  assert.deepEqual(currentCommand(now, { kind: 'unit', body: { command: planned.commands.test_unit } }), now.commands.test_unit);
  assert.deepEqual(currentCommand(now, { kind: 'parse', body: { command: planned.commands.build } }), now.commands.build);
  // Hook checks and built-ins keep theirs; no command stays none; a command removed from the config keeps the stored one.
  assert.equal(currentCommand(now, { kind: 'lint', body: { command: ['npx', 'lint-staged'], hook: 'husky' } }), null);
  assert.equal(currentCommand(now, { kind: 'no-new-cycles', body: { command: null, builtin: 'cycles' } }), null);
  assert.equal(currentCommand(now, { kind: 'unit', body: { command: null, requires_human: true } }), null);
  assert.equal(currentCommand({ ...now, commands: {} }, { kind: 'unit', body: { command: ['x'] } }), null);
});
