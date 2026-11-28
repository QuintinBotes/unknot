// Exercise real TLS and the normal CLI. The child trusts only the temporary test certificate in addition to its usual roots.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as K from '../../helpers/kernel.mjs';
import runtime from '../../../adapters/runtime/index.mjs';
import { TEMPO_KEY, tempoSnapshot } from '../../../runtime/graph/tempo-import.mjs';

const exec = promisify(execFile);
const data = JSON.parse(readFileSync(new URL('../../fixtures/runtime/traces.otlp.json', import.meta.url), 'utf8'));
// The base64 encodings of these two trace IDs differ only in case.
for (const r of data.resourceSpans) for (const g of r.scopeSpans) for (const s of g.spans) {
  if (s.traceId.endsWith('1')) s.traceId = '04' + '00'.repeat(15);
  if (s.traceId.endsWith('2')) s.traceId = '6c' + '00'.repeat(15);
}
const ids = [...new Set(data.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((g) => g.spans.map((s) => s.traceId))))].slice(0, 2);
const forTrace = (id) => data.resourceSpans.map((r) => ({ ...r, scopeSpans: r.scopeSpans.map((g) => ({ ...g, spans: g.spans.filter((s) => s.traceId === id) })) }));

test('Tempo uses accepted policy for every HTTPS GET and publishes only OTLP-derived facts', async (t) => {
  const p = K.makeProject();
  t.after(K.cleanup);
  const cert = join(p.home, 'tempo-test.crt');
  const key = join(p.home, 'tempo-test.key');
  const conf = join(p.home, 'cert.conf');
  writeFileSync(conf, '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
  execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=tempo-test', '-config', conf, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const token = randomBytes(24).toString('hex');
  const calls = [];
  let behavior = 'complete';
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    const url = new URL(req.url, 'https://localhost');
    calls.push({ path: url.pathname, query: url.searchParams, method: req.method, authenticated: req.headers.authorization === 'Bearer ' + token });
    if (behavior === 'redirect') {
      res.writeHead(302, { Location: 'https://unlisted.example/path' });
      return res.end();
    }
    if (url.pathname === '/api/search') return res.end(JSON.stringify({ traces: behavior === 'empty' ? [] : ids.map((traceID) => ({ traceID })) }));
    const resourceSpans = structuredClone(forTrace(url.pathname.split('/').pop()));
    for (const r of resourceSpans) for (const g of r.scopeSpans) for (const s of g.spans) {
      for (const k of ['traceId', 'spanId', 'parentSpanId']) if (s[k]) s[k] = Buffer.from(s[k], 'hex').toString('base64');
    }
    res.end(JSON.stringify({ trace: { resourceSpans }, status: behavior === 'partial' ? 'PARTIAL' : 'COMPLETE' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const host = '127.0.0.1:' + server.address().port;
  const expected = await runtime.discover({
    evidence: { traces: ['reference'] }, readText: () => JSON.stringify({ resourceSpans: ids.flatMap(forTrace) }),
  });
  const window = expected[0].attrs.observed_window;
  const config = (domain = '127.0.0.1', budget = 3, cap = 3) => JSON.stringify({
    version: 1, mode: 'plan', limits: { max_network_requests: budget }, network: { allowed_domains: [domain] },
    connectors: { tempo: { origin: 'https://' + host, token_env: 'TEMPO_FIXTURE_TOKEN', window: window.start + '/' + window.end, max_traces: cap } },
  });
  const set = (text, accept = true) => {
    writeFileSync(p.ctx.paths.config, text);
    if (accept) K.configMod.recordAcceptedConfig(p.ctx, text, 'human:test');
  };
  const cli = async (args, options = {}, project = p) => {
    const { stdout } = await exec(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', project.dir, '--json'], {
      env: { ...process.env, TEMPO_FIXTURE_TOKEN: token, NODE_EXTRA_CA_CERTS: cert, ...options },
    });
    return JSON.parse(stdout);
  };
  const collect = (env) => cli(['import', 'tempo'], env);
  const saved = () => p.ctx.store.meta(TEMPO_KEY);
  const refusal = (code, message) => (err) => {
    const output = err.stderr + err.stdout;
    assert.ok(output.includes(code), output);
    if (message) assert.ok(output.includes(message), output);
    assert.ok(!output.includes(token));
    return true;
  };
  set(config(), false);
  await assert.rejects(collect(), refusal('UK_POLICY_DENIED', 'accepted'));
  set(config('unlisted.example'));
  await assert.rejects(collect(), refusal('UK_POLICY_DENIED', '127.0.0.1'));
  set(config('127.0.0.1', 0));
  await assert.rejects(collect(), refusal('UK_POLICY_DENIED', 'disabled'));
  assert.equal(calls.length, 0);
  set(config());
  await assert.rejects(collect({ NODE_EXTRA_CA_CERTS: '' }), refusal('UK_TOOL_FAILED', 'HTTPS'));
  assert.equal(calls.length, 0);
  behavior = 'redirect';
  await assert.rejects(collect(), refusal('UK_POLICY_DENIED', 'unlisted.example'));
  assert.equal(calls.length, 1);
  behavior = 'complete';
  set(config('127.0.0.1', 2));
  await assert.rejects(collect(), refusal('UK_BUDGET_EXCEEDED', 'max_network_requests'));
  assert.equal(calls.length, 3);
  assert.equal(saved(), null);
  set(config());
  const report = await collect();
  assert.equal(report.partial, false);
  assert.deepEqual(calls.slice(-3).map((c) => c.path), ['/api/search', ...ids.sort().map((id) => '/api/v2/traces/' + id)]);
  assert.ok(calls.every((c) => c.method === 'GET' && c.authenticated));
  assert.equal(calls.at(-3).query.get('start'), String(Math.floor(Date.parse(window.start) / 1000)));
  assert.equal(report.source, 'tempo:' + host);
  assert.deepEqual(report.window, window);
  const stored = JSON.parse(saved());
  assert.ok(!saved().includes(token));
  const normalized = stored.facts.map((f) => ({ ...f, provenance: { ...f.provenance, source_ref: f.provenance.source_ref.replace(report.source + '#', 'reference#') } }));
  assert.deepEqual(normalized, [...expected]);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM facts WHERE source_ref LIKE ?", report.source + '#%').n, expected.length);
  const file = K.makeProject({
    files: { 'reference.json': JSON.stringify({ resourceSpans: ids.flatMap(forTrace) }) },
    config: JSON.stringify({ version: 1, mode: 'plan', evidence: { traces: ['reference.json'] } }),
  });
  await cli(['map'], {}, file);
  const projection = (project, source) => project.ctx.store.all("SELECT kind,subject,predicate,object,attrs,confidence FROM facts WHERE source_ref LIKE ? ORDER BY kind,subject,predicate,object,attrs,confidence", source + '#%');
  assert.deepEqual(projection(p, report.source), projection(file, 'reference.json'));
  const status = (await cli(['status'])).tempo;
  assert.equal(status.collected_at, report.collected_at);
  assert.equal(status.expires_at, expected[0].attrs.expires_at);
  const prior = saved();
  set(config('elsewhere.example'), false);
  await assert.rejects(collect(), refusal('UK_POLICY_DENIED', 'accepted'));
  assert.equal(saved(), prior);
  assert.equal(calls.length, 6);
  set(config());
  behavior = 'partial';
  assert.equal((await collect()).partial, true);
  assert.ok(JSON.parse(saved()).facts.every((f) => f.attrs.truncated));
  set(config('127.0.0.1', 3, 2));
  behavior = 'complete';
  assert.equal((await collect()).partial, true);
  const snapshot = tempoSnapshot(p.ctx.store);
  behavior = 'empty';
  const empty = await collect();
  assert.equal(empty.traces, 0);
  assert.equal(empty.fact_count, 0);
  assert.equal(p.ctx.store.get("SELECT count(*) AS n FROM facts WHERE source_ref LIKE ?", report.source + '#%').n, 0);
  assert.throws(() => snapshot.commit(), (e) => e.code === 'UK_STATE_CONFLICT');
  assert.throws(() => tempoSnapshot(p.ctx.store, { previous: snapshot.entry.digest, entry: stored }), (e) => e.code === 'UK_STATE_CONFLICT');
  const count = calls.length;
  await cli(['map']);
  assert.equal(calls.length, count, 'ordinary maps stay offline');
});
