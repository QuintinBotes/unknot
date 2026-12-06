import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { extractParallel } from '../../../runtime/graph/pool.mjs';
import hang from '../../fixtures/extraction-hang/adapter.mjs';

Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false' });
after(() => K.cleanup());
const moduleURL = new URL('../../fixtures/extraction-hang/adapter.mjs', import.meta.url).href;

test('a file whose extract never returns times out alone; every other file keeps its facts (#618)', { timeout: 30_000 }, async () => {
  const dir = mkTmp(join(tmpdir(), 'uk-pool-'));
  mkdirSync(join(dir, 'src'));
  const files = [];
  for (let i = 0; i < 40; i++) {
    const name = i === 13 ? 'hang.js' : `f${i}.js`;
    writeFileSync(join(dir, 'src', name), String(i));
    files.push({ path: `src/${name}` });
  }
  const out = await extractParallel({ moduleURL, root: dir, files, commit: null, options: {}, workers: 2, batch: 8, fileMs: 300 });
  assert.deepEqual(out.map((r) => r.path), files.map((f) => f.path));
  assert.deepEqual(out.filter((r) => r.error), [{ path: 'src/hang.js', error: 'timed out after 0.3 s' }]);
  assert.ok(out.filter((r) => !r.error).every((r) => r.facts.length === 1));
});

test('map with a hanging adapter ends partial, naming the file and adapter, and stores the rest (#618)', { timeout: 60_000 }, async () => {
  const files = {};
  for (let i = 0; i < 420; i++) files[`src/m${i}.js`] = `export const v${i} = ${i};\n`;
  files['src/hang.js'] = 'x';
  const p = K.makeProject({ files });
  const config = K.cfg({ mode: 'plan', limits: { workers: 2 } });
  process.env.UNKNOT_EXTRACT_TIMEOUT_MS = '300';
  try {
    const r = await mapRepository(p.ctx, { config, configDigest: 'd', adapters: [{ ...hang, moduleURL }], history: false });
    assert.equal(r.status, 'partial');
    assert.deepEqual(r.failures, [{ path: 'src/hang.js', adapter: 'hang-js', error: 'timed out after 0.3 s' }]);
    assert.ok(p.ctx.store.get("SELECT 1 FROM nodes WHERE id='module:src/m419.js'"), 'other files were extracted');
  } finally {
    delete process.env.UNKNOT_EXTRACT_TIMEOUT_MS;
  }
});
