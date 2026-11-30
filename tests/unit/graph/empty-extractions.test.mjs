// Empty extraction results share storage but keep independent cache identities (#145).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import javascript from '../../../adapters/language/javascript/index.mjs';
import { graphPair } from '../../../runtime/verify/checks.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { nodeFact, prov } from '../../../runtime/graph/facts.mjs';

after(K.cleanup);
const path = 'src/a.js';
const config = K.cfg({ mode: 'plan' });
const adapter = (id, extract = () => []) => ({ id, version: '1', capabilities: { files: [path] }, extract });
const map = (p, adapters, extra = {}) => mapRepository(p.ctx, { config, configDigest: 'd', history: false, adapters, ...extra });
const tokens = (store) => JSON.parse(store.get("SELECT config_digest FROM file_index WHERE adapter='cache:empty' AND path=?", path).config_digest);

test('empty results share a row, survive scoped reuse and invalidate independently on version or options changes', async () => {
  const p = K.makeProject();
  const a = adapter('a');
  const b = adapter('b');
  const first = await map(p, [a, b]);
  assert.equal(first.cache.extracted, 2);
  assert.deepEqual(Object.keys(tokens(p.ctx.store)).sort(), ['a', 'b']);
  const scoped = await map(p, [a, b], { scope: ['src/'] });
  assert.equal(scoped.cache.hits, 2);
  const changedVersion = await map(p, [{ ...a, version: '2' }, b]);
  assert.equal(changedVersion.adapters.a.extracted, 1);
  assert.equal(changedVersion.adapters.b.cached, 1);
  const options = K.cfg({ adapters: { b: { threshold: 2 } } });
  const changedOption = await map(p, [a, b], { config: options });
  assert.equal(changedOption.cache.extracted, 2, 'returning to a previous version also revalidates its result');
});

test('a positive result replaces the old empty result when a file changes and its contents are reverted', async () => {
  const p = K.makeProject({ files: { [path]: '// empty\n' } });
  const a = adapter('a', (f, text) => text.includes('export') ? [nodeFact('module', f.path, { path: f.path },
    prov({ source_type: 'ast', source_ref: f.path, extractor: 'a@1', confidence: 'high' }))] : []);
  await map(p, [a]);
  writeFileSync(join(p.dir, path), 'export const x = 1;\n');
  const positive = await map(p, [a]);
  assert.equal(positive.adapters.a.extracted, 1);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM nodes WHERE id=?", 'module:' + path).n, 1);
  writeFileSync(join(p.dir, path), '// empty\n');
  const reverted = await map(p, [a]);
  assert.equal(reverted.adapters.a.extracted, 1);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM file_index WHERE path=? AND adapter='a'", path).n, 0);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM nodes WHERE id=?", 'module:' + path).n, 0);
});

test('a changed map migrates a legacy empty result without another extraction', async () => {
  const p = K.makeProject();
  const a = adapter('a');
  await map(p, [a]);
  const store = p.ctx.store;
  const row = store.get("SELECT adapter_version AS kind, blob FROM file_index WHERE adapter='cache:empty' AND path=?", path);
  // As a store from before kept cache references: they describe the cache as the last map left it.
  store.run("DELETE FROM file_index WHERE adapter IN ('cache:empty','cache:empty-profile','cache:refs','cache:refs.chunked')");
  store.run("INSERT INTO file_index(path, adapter, adapter_version, config_digest, blob, facts) VALUES(?,'a','1',?,?,'[]')",
    path, K.canonical.digest({ v: '1', options: {} }) + '|' + row.kind, row.blob);
  store.meta('map:last', '');
  assert.equal((await map(p, [a])).adapters.a.cached, 1);
  assert.ok(tokens(store).a);
  assert.equal(store.get("SELECT count(*) AS n FROM file_index WHERE adapter='a'").n, 0);
});

test('the same blob is extracted again after the census changes its classification', async () => {
  const p = K.makeProject();
  const kinds = [];
  const a = adapter('a', (f) => { kinds.push(f.kind); return []; });
  a.capabilities.generated_evidence = [path];
  await map(p, [a]);
  await map(p, [a], { config: K.cfg({ generated_paths: [path] }) });
  assert.deepEqual(kinds, ['source', 'generated']);
});

test('verification resolves an import whose target only has an empty extraction result', async () => {
  const p = K.makeProject({ files: { [path]: "import './b.js';\n", 'src/b.js': '' } });
  const importer = { ...javascript, capabilities: { files: [path] } };
  const target = { ...adapter('empty'), capabilities: { files: ['src/b.js'] } };
  await map(p, [importer, target]);
  const pair = await graphPair(p.ctx, { config, base: p.commit, worktree: p.dir, changes: [] });
  for (const graph of [pair.before, pair.after]) {
    assert.deepEqual(graph.out('module:' + path, 'IMPORTS').map((e) => e.to), ['module:src/b.js']);
  }
});
