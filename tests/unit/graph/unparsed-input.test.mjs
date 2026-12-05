import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => K.cleanup());

const files = {
  'testdata/invalid-duplicate-field.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 3\n  replicas: 2\n',
  'main.go': 'package main\n\nfunc main() {}\n',
  'go.mod': 'module example.com/app\n\ngo 1.22\n',
};

for (const staged of [false, true]) {
  test(`a malformed file is unparsed input: the map stays complete and is reused (#589, staged ${staged})`, async () => {
    const p = K.makeProject({ files });
    const config = K.cfg({ mode: 'plan', map: { staged } });
    const map = () => mapRepository(p.ctx, { config, configDigest: 'd', history: false });
    const first = await map();
    assert.equal(first.status, 'complete', JSON.stringify(first.failures));
    assert.equal(first.failure_count, 0);
    assert.equal(first.unparsed_count, 1);
    assert.deepEqual(first.unparsed.map((u) => [u.path, u.adapter]), [['testdata/invalid-duplicate-field.yaml', 'k8s']]);
    assert.match(first.unparsed[0].reason, /duplicate key "replicas"/);
    const second = await map();
    assert.equal(second.mode, 'reused');
    assert.equal(second.unchanged, true);
    assert.equal(second.status, 'complete');
    // Another file changes: the malformed one is read again and still reported, never cached as parsed.
    writeFileSync(join(p.dir, 'main.go'), 'package main\n\nfunc main() { println(1) }\n');
    K.git(p.dir, 'commit', '-qam', 'edit');
    const third = await map();
    assert.equal(third.mode, 'incremental');
    assert.equal(third.status, 'complete');
    assert.deepEqual(third.unparsed.map((u) => u.path), ['testdata/invalid-duplicate-field.yaml']);
    // Fixed: its facts appear and it is no longer listed.
    writeFileSync(join(p.dir, 'testdata/invalid-duplicate-field.yaml'), files['testdata/invalid-duplicate-field.yaml'].replace('  replicas: 2\n', ''));
    K.git(p.dir, 'commit', '-qam', 'fix');
    const fixed = await map();
    assert.equal(fixed.unparsed, undefined);
    assert.ok(p.ctx.store.get("SELECT 1 FROM nodes WHERE id LIKE '%Deployment%web%'"), 'the fixed manifest is mapped');
  });
}

test('an adapter crash that is not a parse error still makes the map partial', async () => {
  const fake = (error) => ({
    id: 'fake', version: '1', kind: 'language', capabilities: { files: ['**/*.js'] },
    extract(file) {
      if (file.path === 'src/b.js') throw error;
      return [];
    },
  });
  const p = K.makeProject();
  const run = (error) => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false, adapters: [fake(error)] });
  const crashed = await run(new TypeError("Cannot read properties of null (reading 'split')"));
  assert.equal(crashed.status, 'partial');
  assert.deepEqual(crashed.failures.map((f) => f.path), ['src/b.js']);
  assert.equal(crashed.unparsed, undefined);
  const unparsed = await run(new SyntaxError('Expected double-quoted property name in JSON at position 2'));
  assert.equal(unparsed.status, 'complete');
  assert.deepEqual(unparsed.unparsed.map((u) => [u.path, u.adapter]), [['src/b.js', 'fake']]);
});
