import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { removeDeadCode } from '../../../runtime/recipes/remove-dead-code.mjs';

const fixture = (p) => readFileSync(new URL(`../../fixtures/${p}`, import.meta.url), 'utf8');

test('removes a decorated or exported TS declaration and its doc comment, keeping the shebang', () => {
  const src = `#!/usr/bin/env node
import x from 'y';

/** doc */
export function dead(a: number): { v: number } {
  return { v: a };
}

@dec
export class Foo {
  m() { return 2; }
}
export const keep = x;
`;
  assert.equal(removeDeadCode('a.ts', src, ['dead', 'Foo']), "#!/usr/bin/env node\nimport x from 'y';\n\nexport const keep = x;\n");
});

test('refuses what it cannot remove exactly', () => {
  const src = 'function used() { return 1 }\nexport const v = used();\nconst a = 1, b = () => {};\nfoo(); function shared() {}\n';
  for (const [name, why] of [['used', /still referenced/], ['b', /not a plain declaration/], ['shared', /not a plain declaration/], ['nope', /no top-level/], ['x;y', /not a declaration name/]]) {
    assert.throws(() => removeDeadCode('a.js', src, [name]), why, name);
  }
  assert.throws(() => removeDeadCode('a.go', 'func x() {}\n', ['x']), /only JavaScript, TypeScript and Python/);
});

test('removes a top-level Python function with its decorators and comment, from the fixture', () => {
  const src = fixture('python/misc/metrics.py');
  const out = removeDeadCode('metrics.py', src, ['simple']);
  assert.ok(out.startsWith('def branchy(a, b):\n'), out.slice(0, 40));
  assert.equal(out, src.split('\n').slice(4).join('\n'));
  const decorated = '#!/usr/bin/env python\nimport os\n\n# helper\n@cache\ndef unused(a):\n    return a\n\n\ndef keep():\n    return os\n';
  assert.equal(removeDeadCode('m.py', decorated, ['unused']), '#!/usr/bin/env python\nimport os\n\n\ndef keep():\n    return os\n');
  assert.throws(() => removeDeadCode('m.py', 'def a():\n    return b()\n\ndef b():\n    pass\n', ['b']), /b is still referenced/);
});
