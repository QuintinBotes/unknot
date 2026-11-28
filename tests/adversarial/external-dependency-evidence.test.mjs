import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { cleanup, makeProject, configMod } from '../helpers/kernel.mjs';
import { assertEvidence } from '../../runtime/policy/evidence.mjs';
import { mapRepository } from '../../runtime/graph/builder.mjs';
import { dependencyManifest } from '../../runtime/graph/dependency-imports.mjs';

after(cleanup);

test('additional producers reporting the same dependency cannot supply parser evidence for an edit', async () => {
  const p = makeProject({ files: { 'service.dsl': 'service\n', 'ledger.dsl': 'ledger\n' } });
  const cfg = configMod.loadConfig(p.ctx);
  const slice = { id: 'UK-1', campaign_id: 'CMP-1', body: { scope: { include: ['*.dsl'] } } };
  for (const producer of ['first', 'second']) {
    const entry = dependencyManifest({ version: 1, producer, revision: p.commit, modules: ['service.dsl', 'ledger.dsl'],
      edges: [{ from: 'service.dsl', to: 'ledger.dsl', evidence: 'reference', line: 1 }] }, 'graph.json', 'a'.repeat(64));
    await mapRepository(p.ctx, { config: cfg.config, configDigest: cfg.digest, history: false, dependencyImport: entry });
  }
  assert.throws(() => assertEvidence(p.ctx, slice, cfg.config), { code: 'UK_INSUFFICIENT_EVIDENCE' });
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM proof_obligations WHERE status = 'pass'").n, 0);
});
