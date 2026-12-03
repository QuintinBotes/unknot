// `unknot learn propose` end to end on mapped C# (#529): long-parameter-list findings on methods of
// container-registered services rejected as wrong become one scoped exclusion in config.proposed.yaml,
// left for a person to accept; over-injected constructors rejected as wrong do not, since every
// constructor-over-injection finding has their traits.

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
const SELF = 'Reviews'; // registered as itself: no RESOLVES_TO edge, still the container's
const args = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `IDep${i} d${i}`).join(', ');
const values = 'int a, int b, int c, int d, int e, int f, int g, int h';
const service = (n) => `namespace Shop.Services\n{\n    public interface I${n}Service { void Run(); }\n    public class ${n}Service : I${n}Service\n    {\n        public ${n}Service(${args}) { }\n        public void Run() { }\n        public void Handle(${values}) { }\n    }\n}\n`;
const plain = (n) => `namespace Shop.Jobs\n{\n    public class ${n}\n    {\n        public void Run(${values}) { }\n    }\n}\n`;
const register = (n) => (n === SELF ? `services.AddScoped<${n}Service>();` : `services.AddScoped<I${n}Service, ${n}Service>();`);
const startup = `using Microsoft.Extensions.DependencyInjection;\nnamespace Shop.Services\n{\n    public static class Registrations\n    {\n        public static void Add(IServiceCollection services)\n        {\n${NAMES.map((n) => `            ${register(n)}`).join('\n')}\n        }\n    }\n}\n`;

test('learn propose writes one scoped exclusion for wrong rejections of methods on DI-registered classes, none for constructor over-injection', async () => {
  const extra = { 'src/Services/Registrations.cs': startup, ...Object.fromEntries(NAMES.map((n) => [`src/Services/${n}Service.cs`, service(n)])), ...Object.fromEntries(['Report', 'Export'].map((n) => [`src/Jobs/${n}.cs`, plain(n)])) };
  const { ctx, dir, findings } = await analyse('equivalent-csharp', { extra });
  const ctors = ofKind(findings, 'code.constructor-over-injection').filter((f) => f.scope[0].startsWith('src/Services/'));
  assert.equal(ctors.length, 6, ctors.map((f) => f.title).join('\n'));
  assert.equal(ofKind(findings, 'code.long-parameter-list').filter((f) => f.key.endsWith('Service')).length, 0, 'DI constructors are not long parameter lists');
  const handles = ofKind(findings, 'code.long-parameter-list').filter((f) => f.key.endsWith('.Handle'));
  assert.equal(handles.length, 6, handles.map((f) => f.title).join('\n'));
  const notSelf = (f) => !f.key.includes(`#${SELF}Service.`);
  for (const f of [...ctors.filter(notSelf), ...handles.filter(notSelf)]) recordDecision(ctx, { finding: f, decision: 'reject', reason: 'wrong', rationale: 'an orchestrator; it needs every collaborator', actor: 'human:test', days: 90 });

  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../../../bin/unknot'), 'learn', 'propose', '--cwd', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const lines = r.stdout.split('\n').filter((l) => /^local\.[\w-]+\.exclude: /.test(l));
  assert.deepEqual(lines.length, 1, r.stdout);
  // The self-registered service is registered by the same test constructor-over-injection uses, so the rule hides its Handle.
  assert.match(lines[0], /^local\.long-parameter-list\.exclude: \+ \{"di_registered":true\} — 5 of 5 .* hides 1 open finding/);
  assert.match(r.stdout, /unknot config accept/, 'a person accepts it');
  const proposed = parseYAML(readFileSync(join(dir, '.unknot/config.proposed.yaml'), 'utf8'));
  assert.deepEqual(proposed.detectors['local.long-parameter-list'], { exclude: [{ di_registered: true }] }, 'no threshold change beside it');
  assert.equal(proposed.detectors['local.constructor-over-injection']?.exclude, undefined, 'a rule every finding matches would turn the detector off');
  assert.ok(validateArtifact('config', proposed).valid);
  assert.equal(parseYAML(readFileSync(join(dir, '.unknot/config.yaml'), 'utf8')).detectors, undefined, 'the accepted configuration is untouched');
});
