// `unknot learn propose` end to end on mapped C# (#529): container-registered service constructors
// rejected as wrong become one scoped exclusion in config.proposed.yaml, left for a person to accept.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyse, ofKind } from '../../golden/_harness.mjs';

const { recordDecision } = await import('../../../runtime/diagnose/engine.mjs');
const { parseYAML } = await import('../../../runtime/core/yaml.mjs');
const { validateArtifact } = await import('../../../runtime/core/schema.mjs');

const NAMES = ['Billing', 'Catalog', 'Shipping', 'Pricing', 'Returns', 'Reviews'];
const args = 'int a, int b, int c, int d, int e, int f, int g, int h';
const service = (n) => `namespace Shop.Services\n{\n    public interface I${n}Service { void Run(); }\n    public class ${n}Service : I${n}Service\n    {\n        public ${n}Service(${args}) { }\n        public void Run() { }\n    }\n}\n`;
const startup = `using Microsoft.Extensions.DependencyInjection;\nnamespace Shop.Services\n{\n    public static class Registrations\n    {\n        public static void Add(IServiceCollection services)\n        {\n${NAMES.map((n) => `            services.AddScoped<I${n}Service, ${n}Service>();`).join('\n')}\n        }\n    }\n}\n`;

test('learn propose writes one scoped exclusion for wrong rejections of DI-registered constructors', async () => {
  const extra = { 'src/Services/Registrations.cs': startup, ...Object.fromEntries(NAMES.map((n) => [`src/Services/${n}Service.cs`, service(n)])) };
  const { ctx, dir, findings } = await analyse('equivalent-csharp', { extra });
  const ctors = ofKind(findings, 'code.long-parameter-list').filter((f) => f.scope[0].startsWith('src/Services/'));
  assert.equal(ctors.length, 6, ctors.map((f) => f.title).join('\n'));
  for (const f of ctors.slice(0, 5)) recordDecision(ctx, { finding: f, decision: 'reject', reason: 'wrong', rationale: 'the container supplies every argument', actor: 'human:test', days: 90 });

  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../../../bin/unknot'), 'learn', 'propose', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('local.'));
  assert.deepEqual(lines.length, 1, r.stdout);
  assert.match(lines[0], /^local\.long-parameter-list\.exclude: \+ \{"member_kind":"constructor","di_registered":true\} — 5 of 5 .* hides 1 open finding/);
  assert.match(r.stdout, /unknot config accept/, 'a person accepts it');
  const proposed = parseYAML(readFileSync(join(dir, '.unknot/config.proposed.yaml'), 'utf8'));
  assert.deepEqual(proposed.detectors['local.long-parameter-list'], { exclude: [{ member_kind: 'constructor', di_registered: true }] }, 'no threshold change beside it');
  assert.ok(validateArtifact('config', proposed).valid);
  assert.equal(parseYAML(readFileSync(join(dir, '.unknot/config.yaml'), 'utf8')).detectors, undefined, 'the accepted configuration is untouched');
});
