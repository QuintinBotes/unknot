import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import { diagnose } from '../../../runtime/diagnose/engine.mjs';
import { hashAuthor } from '../../../runtime/graph/history.mjs';

after(() => K.cleanup());

test('a frequently changed module ranks first and only aggregate contributor counts are exposed', async () => {
  const code = `export function amount(n) {\n${'  n += 1;\n'.repeat(90)}  return n;\n}\n`;
  const p = K.makeProject({ files: { 'src/a.js': code, 'src/b.js': code, 'src/shared.js': 'export const s = 1;\n' } });
  const cfg = K.cfg({ decomposition: { min_shared_commits: 2, max_changeset: 2 }, detectors: { 'module.knowledge-concentration': { min_commits: 4 } } });
  const edits = (file, author) => {
    appendFileSync(join(p.dir, file), '// change\n');
    K.git(p.dir, '-c', `user.email=${author}`, 'commit', '-qm', 'edit', '--', file);
  };
  const map = () => mapRepository(p.ctx, { config: cfg, configDigest: K.canonical.digest(cfg) });
  // Initial commit exceeds max_changeset. The three other authors divide history on shared.js.
  for (let i = 0; i < 4; i++) {
    edits('src/a.js', 'solo@example.test');
    edits('src/shared.js', `shared${i}@example.test`);
  }
  edits('src/b.js', 'solo@example.test');
  await map();
  // Exercise the incremental history cache, which strips author identities from stored diffs.
  edits('src/a.js', 'solo@example.test');
  await map();
  const res = await diagnose(p.ctx, { config: cfg });
  assert.deepEqual(res.errors, []);
  const long = res.findings.filter((f) => f.kind === 'code.long-function');
  assert.deepEqual(long.map((f) => [f.scope[0], f.measurements['module.churn']]), [['src/a.js', 5], ['src/b.js', 1]]);
  assert.ok(long[0].impact > long[1].impact);
  assert.ok(long[0].measurements['module.last_change']);
  const concentrated = res.findings.filter((f) => f.kind === 'module.knowledge-concentration');
  assert.deepEqual(concentrated.map((f) => f.scope), [['src/a.js']]);
  assert.equal(concentrated[0].measurements['contributors.effective'], 1);
  for (const identity of ['solo@example.test', ...Array.from({ length: 4 }, (_, i) => `shared${i}@example.test`)]) {
    for (const json of [JSON.stringify(res.findings), JSON.stringify(p.ctx.store.all('SELECT attrs FROM nodes'))]) {
      assert.ok(!json.includes(identity) && !json.includes(hashAuthor(identity)));
    }
  }
  cfg.detectors['module.knowledge-concentration'].enabled = false;
  await map();
  assert.ok(!p.ctx.store.get("SELECT id FROM nodes WHERE json_extract(attrs, '$.effective_contributors') IS NOT NULL"));
  assert.ok(!(await diagnose(p.ctx, { config: cfg })).findings.some((f) => f.kind === 'module.knowledge-concentration'));
  await mapRepository(p.ctx, { config: cfg, configDigest: 'disabled', history: false });
  const quiet = (await diagnose(p.ctx, { config: cfg })).findings.filter((f) => f.kind === 'code.long-function');
  assert.equal(quiet[0].impact, quiet[1].impact);
  assert.ok(quiet.every((f) => f.measurements['module.churn'] === null));
});
