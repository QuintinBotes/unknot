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

test('a # or the name inside a string does not hide a reference (#559 review)', () => {
  const dead = 'def dead():\n    return 1\n\n\n';
  for (const rest of ['def keep(): print("#"); return dead()\n', 'X = "a#b" if dead() else 0\n', 'S = f"{dead()}"\n', '__all__ = ["dead"]\n', 'HOOK = "pkg.mod.dead"\n']) {
    assert.throws(() => removeDeadCode('m.py', dead + rest, ['dead']), /dead is still referenced/, rest);
  }
  assert.equal(removeDeadCode('m.py', `${dead}def keep():\n    return "dead # not code"  # dead()\n`, ['dead']), 'def keep():\n    return "dead # not code"  # dead()\n', 'prose and comments are not uses');
  assert.throws(() => removeDeadCode('a.js', 'function dead() {}\nexport const s = "#" + `${dead()}`; // dead\n', ['dead']), /dead is still referenced/);
});

test('a file header on the declaration stays (#559 review)', () => {
  const tail = 'def dead():\n    return 1\n\n\ndef keep():\n    return 2\n';
  assert.equal(removeDeadCode('m.py', `# Copyright ACME\n# SPDX-License-Identifier: MIT\n${tail}`, ['dead']), '# Copyright ACME\n# SPDX-License-Identifier: MIT\n\n\ndef keep():\n    return 2\n');
  assert.equal(removeDeadCode('m.py', `import os\n\n# Licensed under MIT\n${tail}`, ['dead']), 'import os\n\n# Licensed under MIT\n\n\ndef keep():\n    return 2\n');
  assert.equal(removeDeadCode('a.js', '// helper header\nfunction dead() {}\nexport const k = 1;\n', ['dead']), '// helper header\nexport const k = 1;\n');
  assert.equal(removeDeadCode('a.js', 'export const k = 1;\n// helper\nfunction dead() {}\n', ['dead']), 'export const k = 1;\n');
});
