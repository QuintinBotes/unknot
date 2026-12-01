// Node 22.13's node:sqlite throws "column index out of range" when a numbered parameter (`?1`)
// is bound twice, and CI runs 22.13: keep SQL to plain `?` placeholders.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('../../../', import.meta.url).pathname;
const files = (dir) => readdirSync(join(root, dir), { recursive: true }).filter((f) => f.endsWith('.mjs')).map((f) => join(dir, f));

test('no SQL in runtime/ or adapters/ uses numbered parameters', () => {
  const hits = [...files('runtime'), ...files('adapters')].flatMap((f) =>
    readFileSync(join(root, f), 'utf8').split('\n').flatMap((line, i) => (/[=(,\s]\?\d/.test(line) ? [`${f}:${i + 1}`] : [])));
  assert.deepEqual(hits, []);
});
