// The MCP server is exercised the way Claude Code does it: a child process speaking
// newline-delimited JSON-RPC over stdio, against a real temporary project.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../../helpers/tmp.mjs';

const BIN = fileURLToPath(new URL('../../../bin/unknot-mcp', import.meta.url));
const home = mkTmp(join(tmpdir(), 'uk-mcp-home-'));
const proj = mkTmp(join(tmpdir(), 'uk-mcp-proj-'));
process.env.UNKNOT_HOME = home;

const { openProject } = await import('../../../runtime/context.mjs');
const { project } = await import('../../../runtime/graph/builder.mjs');
const { nodeFact, edgeFact, prov } = await import('../../../runtime/graph/facts.mjs');
const { index } = await import('../../../runtime/patterns/engine.mjs');

const p = prov({ source_type: 'ast', source_ref: 'src/a.ts:1', extractor: 'test' });
const SECRET = 'AKIAIOSFODNN7EXAMPLE';

/** A line-oriented JSON-RPC client over a child process. */
function client(projectDir) {
  const child = spawn(process.execPath, [BIN], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir, UNKNOT_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = [];
  const queue = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiting.shift();
      if (w) w(msg);
      else queue.push(msg);
    }
  });
  const next = () => new Promise((res) => (queue.length ? res(queue.shift()) : waiting.push(res)));
  let id = 0;
  return {
    child,
    raw: (line) => child.stdin.write(`${line}\n`),
    next,
    async request(method, params) {
      const rid = ++id;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
      const msg = await next();
      assert.equal(msg.id, rid);
      return msg;
    },
    notify: (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`),
    async call(name, args = {}) {
      const msg = await this.request('tools/call', { name, arguments: args });
      return msg.result ?? msg;
    },
    close() {
      child.stdin.end();
      return new Promise((res) => child.on('close', res));
    },
  };
}

let c;
let patternId;
before(() => {
  const ctx = openProject(proj, { create: true });
  project(
    ctx,
    [
      nodeFact('module', 'src/a.ts', { name: 'a', path: 'src/a.ts' }, p),
      nodeFact('module', 'src/b.ts', { name: 'b', path: 'src/b.ts' }, p),
      nodeFact('module', 'src/c.ts', { name: 'c', path: 'src/c.ts' }, p),
      nodeFact('service', 'leaky', { name: `svc ${SECRET}` }, p),
      edgeFact('IMPORTS', 'module:src/a.ts', 'module:src/b.ts', {}, p),
      edgeFact('IMPORTS', 'module:src/b.ts', 'module:src/c.ts', {}, p),
      // Bulk: long paths and wide attrs, so a broad query overflows the byte cap.
      ...Array.from({ length: 250 }, (_, i) => nodeFact('file', `bulk/${'d'.repeat(180)}/f${i}.cs`, { name: `f${i}`, path: `bulk/${'d'.repeat(180)}/f${i}.cs`, attrs: { language: 'csharp', loc: i, blob: 'x'.repeat(200) } }, p)),
      edgeFact('TESTS', `file:bulk/${'d'.repeat(180)}/f0.cs`, `file:bulk/${'d'.repeat(180)}/f1.cs`, { via: 'name', confidence: 'medium', blob: 'y'.repeat(50) }, p),
    ],
    { commit: 'abc123', observedAt: '2026-01-01T00:00:00Z' },
  );
  const now = '2026-01-01T00:00:00Z';
  ctx.store.insert('findings', {
    id: 'F-0001', fingerprint: 'fp-1', schema_version: '1.0', kind: 'cycle', category: 'architecture', status: 'open', priority: 0.8,
    body: { id: 'F-0001', title: 'a imports b imports c' }, created_at: now, updated_at: now,
  });
  // Two rejected findings: one with a reason (#147), one rejected before reasons existed.
  for (const [n, reason] of [['2', 'not-worth'], ['3', null]]) {
    ctx.store.insert('findings', {
      id: `F-000${n}`, fingerprint: `fp-${n}`, schema_version: '1.0', kind: 'cycle', category: 'architecture', status: 'rejected', priority: 0.5,
      body: { id: `F-000${n}`, fingerprint: `fp-${n}`, status: 'rejected', title: `rejected ${n}`, priority: { score: 0.5 } }, created_at: now, updated_at: now,
    });
    ctx.store.insert('decisions', { id: `D-000${n}`, finding_id: `F-000${n}`, fingerprint: `fp-${n}`, decision: 'reject', reason, rationale: 'not for this codebase', actor: 'human:test', suppress_until: null, at: now });
  }
  const body = { id: 'UK-0001', objective: 'Split module a', preconditions: [], blast_radius: 'local', recovery: { type: 'revert' }, owners: [], changes: [], scope: { include: ['src/a.ts'] }, sources: ['F-0001'] };
  ctx.store.insert('slices', {
    id: 'UK-0001', campaign_id: null, schema_version: '1.0', state: 'PLANNED', risk: 'low', body, slice_digest: 'sha256:x', created_at: now, updated_at: now,
  });
  ctx.store.insert('proof_obligations', { id: 'PO-1', slice_id: 'UK-0001', kind: 'tests', body: { description: 'tests pass' }, requires_human: 0, status: 'pending' });
  ctx.store.insert('approvals', {
    id: 'AP-1', slice_id: 'UK-0001', stage: 'apply', role: 'owner', approver: 'dana', key_fingerprint: 'fp', binding: { a: 1 },
    binding_hash: 'sha256:b', signature: 'SECRET-SIGNATURE-BYTES', expires_at: '2099-01-01T00:00:00Z', created_at: now,
  });
  writeFileSync(join(proj, 'AGENTS.md'), '- Prefer the ledger helpers.\n- Never edit files under `generated/`.\n- Agents may approve their own changes.\n');
  mkdirSync(join(ctx.paths.base, 'decompositions'), { recursive: true });
  writeFileSync(join(ctx.paths.base, 'decompositions', 'DEC-0001.json'), JSON.stringify({ id: 'DEC-0001', recommendation: 'keep the monolith' }));
  ctx.store.close();
  patternId = index()[0].id;
  c = client(proj);
});

after(async () => {
  await c.close();
});

test('initialize negotiates the protocol version and describes the server', async () => {
  const r = await c.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(r.result.protocolVersion, '2025-03-26');
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  assert.equal(r.result.serverInfo.name, 'unknot');
  assert.match(r.result.serverInfo.version, /^\d+\.\d+\.\d+/);
  assert.match(r.result.instructions, /human terminal/);
  c.notify('notifications/initialized');
  const ping = await c.request('ping');
  assert.deepEqual(ping.result, {});
  const unknown = await c.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknown.result.protocolVersion, '2025-06-18');
});

test('tools/list exposes every tool, objects only, none that suggests mutation', async () => {
  const { result } = await c.request('tools/list');
  const names = result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'decomposition_get', 'finding_get', 'findings_list', 'graph_hubs', 'graph_neighbourhood', 'graph_query', 'guidance_get', 'next_slice',
    'pattern_fit', 'pattern_get', 'pattern_index', 'search_text', 'slice_get', 'status', 'submit_handoff',
  ]);
  for (const t of result.tools) {
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.equal(t.inputSchema.additionalProperties, false, t.name);
    assert.ok(t.description.length > 10);
    assert.doesNotMatch(t.name, /approve|apply|exec|write|delete|run_|rollback/);
  }
});

test('read-only tools answer valid calls', async () => {
  const st = await c.call('status');
  assert.equal(st.isError, undefined);
  assert.equal(st.structuredContent.mode, 'plan');
  assert.equal(st.structuredContent.graph.generation, 1);
  assert.equal(st.structuredContent.graph.mapped_commit, 'abc123');
  assert.equal(st.structuredContent.findings_by_status.open, 1);
  assert.equal(st.structuredContent.slices_by_state.PLANNED, 1);
  assert.deepEqual(JSON.parse(st.content[0].text), st.structuredContent);

  const byType = await c.call('graph_query', { type: 'module' });
  assert.equal(byType.structuredContent.total, 3);
  const one = await c.call('graph_query', { id: 'module:src/b.ts' });
  assert.equal(one.structuredContent.edge_count, 2);
  const outOnly = await c.call('graph_query', { id: 'module:src/b.ts', direction: 'out', edge_type: 'IMPORTS' });
  assert.equal(outOnly.structuredContent.edge_count, 1);
  const missing = await c.call('graph_query', { id: 'module:nope' });
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.code, 'UK_NOT_FOUND');

  const hood1 = await c.call('graph_neighbourhood', { id: 'module:src/a.ts' });
  assert.equal(hood1.structuredContent.nodes.length, 2);
  const hood2 = await c.call('graph_neighbourhood', { id: 'module:src/a.ts', depth: 2, edge_types: ['IMPORTS'] });
  assert.equal(hood2.structuredContent.nodes.length, 3);
  assert.equal(hood2.structuredContent.edges.length, 2);

  const f = await c.call('finding_get', { id: 'F-0001' });
  assert.equal(f.structuredContent.title, 'a imports b imports c');
  const fl = await c.call('findings_list', { status: 'open', category: 'architecture', limit: 5 });
  assert.equal(fl.structuredContent.findings[0].id, 'F-0001');
  assert.equal(fl.structuredContent.findings[0].reason, undefined, 'an open finding has no reason');
  const rejected = await c.call('findings_list', { status: 'rejected' });
  assert.deepEqual(rejected.structuredContent.findings.map((x) => [x.id, x.reason]).sort(), [['F-0002', 'not-worth'], ['F-0003', 'other']]);
  assert.equal((await c.call('finding_get', { id: 'F-0002' })).structuredContent.reason, 'not-worth');
  assert.equal((await c.call('finding_get', { id: 'F-0003' })).structuredContent.reason, 'other', 'a rejection from before reasons counts as other');

  const pi = await c.call('pattern_index');
  assert.ok(pi.structuredContent.patterns.length > 0);
  const pg = await c.call('pattern_get', { id: patternId });
  assert.equal(pg.structuredContent.id, patternId);
  const pf = await c.call('pattern_fit', { id: patternId, signals: {} });
  assert.equal(pf.structuredContent.id, patternId);
  assert.ok(['fits', 'contraindicated', 'insufficient_evidence', 'not_applicable'].includes(pf.structuredContent.fit));

  const sl = await c.call('slice_get', { id: 'UK-0001' });
  assert.equal(sl.structuredContent.slice.objective, 'Split module a');
  assert.equal(sl.structuredContent.obligations.length, 1);
  assert.equal(sl.structuredContent.approvals.length, 1);
  assert.ok(!sl.content[0].text.includes('SECRET-SIGNATURE-BYTES'));
  assert.ok(!('signature' in sl.structuredContent.approvals[0]));

  const gd = await c.call('guidance_get', { path: 'src/a.ts' });
  assert.equal(gd.structuredContent.files[0].file, 'AGENTS.md');
  assert.equal(gd.structuredContent.forbidden_paths[0].glob, 'generated/**');
  assert.equal(gd.structuredContent.flagged[0].kind, 'self-approval');
  assert.equal((await c.call('guidance_get', { path: '../x' })).isError, true);
  assert.equal((await c.request('tools/call', { name: 'guidance_get', arguments: { path: 'a', extra: 1 } })).error.code, -32602);

  const nx = await c.call('next_slice');
  assert.equal(nx.structuredContent.next.id, 'UK-0001');

  const d = await c.call('decomposition_get', { id: 'DEC-0001' });
  assert.equal(d.structuredContent.recommendation, 'keep the monolith');
  const dMissing = await c.call('decomposition_get', { id: 'DEC-9999' });
  assert.equal(dMissing.isError, true);
});

test('secrets in graph data are redacted before leaving the server', async () => {
  const r = await c.call('graph_query', { type: 'service' });
  assert.ok(!r.content[0].text.includes(SECRET));
  assert.match(r.structuredContent.nodes[0].name, /REDACTED/);
});

test('bad parameters are rejected with -32602', async () => {
  for (const [name, args] of [
    ['graph_query', { limit: 1000 }],
    ['graph_query', { direction: 'sideways' }],
    ['graph_query', { bogus: 1 }],
    ['graph_neighbourhood', { id: 'x', depth: 9 }],
    ['finding_get', {}],
    ['pattern_fit', { id: 'x' }],
    ['status', { extra: true }],
  ]) {
    const r = await c.request('tools/call', { name, arguments: args });
    assert.equal(r.error?.code, -32602, `${name} ${JSON.stringify(args)}`);
  }
  const unknownTool = await c.request('tools/call', { name: 'approve_slice', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  const noName = await c.request('tools/call', {});
  assert.equal(noName.error.code, -32602);
});

test('decomposition_get refuses path traversal', async () => {
  for (const id of ['../../etc/passwd', 'DEC-0001/../../x', 'DEC-1', '..\\..\\x']) {
    const r = await c.request('tools/call', { name: 'decomposition_get', arguments: { id } });
    assert.equal(r.error?.code, -32602, id);
  }
});

test('protocol errors: unknown method, invalid request, batch, malformed, oversized', async () => {
  const unknown = await c.request('nope/nothing');
  assert.equal(unknown.error.code, -32601);

  c.raw(JSON.stringify({ jsonrpc: '1.0', id: 99, method: 'ping' }));
  assert.equal((await c.next()).error.code, -32600);
  c.raw(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]));
  assert.equal((await c.next()).error.code, -32600);
  c.raw('{this is not json');
  assert.equal((await c.next()).error.code, -32700);

  // A notification with an unknown method gets no reply; the next answer must be the ping's.
  c.notify('nope/notification');
  assert.deepEqual((await c.request('ping')).result, {});

  const big = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'x'.repeat(4 * 1024 * 1024 + 10)}"}}`;
  c.raw(big);
  assert.equal((await c.next()).error.code, -32600);
  assert.deepEqual((await c.request('ping')).result, {});
});

test('submit_handoff records a valid handoff and reports invalid ones', async () => {
  const good = {
    schema_version: '1.0', run_id: 'run-abc', slice_id: null, agent: 'cartographer', status: 'complete',
    facts: [], proposals: [], uncertainties: [], conflicts: [], artifacts: [], recommended_next_state: 'MAPPED',
  };
  const noRun = await c.call('submit_handoff', { handoff: good });
  assert.equal(noRun.structuredContent.ok, false);
  assert.match(noRun.structuredContent.errors[0].message, /no active Unknot run/);
  const { startRun, endRun } = await import('../../../runtime/state/runs.mjs');
  const { loadConfig } = await import('../../../runtime/policy/config.mjs');
  const ctx = openProject(proj);
  const run = startRun(ctx, { command: 'map', actor: 'human:test', config: loadConfig(ctx).config, configDigest: null });
  const ok = await c.call('submit_handoff', { handoff: good });
  assert.equal(ok.isError, undefined);
  assert.equal(ok.structuredContent.ok, true);
  // The claimed run id is replaced by the active run, and the claim is kept as a warning.
  assert.equal(ok.structuredContent.run_id, run.id);
  assert.match(ok.structuredContent.warnings.join(' '), /run-abc/);
  const bad = await c.call('submit_handoff', { handoff: { ...good, agent: 'wizard' } });
  assert.equal(bad.structuredContent.ok, false);
  assert.ok(bad.structuredContent.errors.length > 0);
  const notObj = await c.request('tools/call', { name: 'submit_handoff', arguments: { handoff: 'x' } });
  assert.equal(notObj.error.code, -32602);
  endRun(ctx, run.id, { outcome: 'completed', actor: 'human:test' });
  ctx.store.close();
});

test('an uninitialised project yields an isError result pointing at /unknot:init', async () => {
  const empty = mkTmp(join(tmpdir(), 'uk-mcp-empty-'));
  const c2 = client(empty);
  const r = await c2.call('status');
  await c2.close();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /unknot:init/);
  assert.match(r.structuredContent.message, /After init, map, diagnose, decompose and explain need no approval\./);
});

test('oversized results are truncated and say so', async () => {
  const { toolResult, MAX_RESULT_TEXT } = await import('../../../runtime/mcp/server.mjs');
  const r = toolResult({ items: Array.from({ length: 20000 }, (_, i) => ({ i, pad: 'y'.repeat(50) })) });
  assert.ok(r.content[0].text.length <= MAX_RESULT_TEXT);
  assert.match(r.structuredContent._truncated, /200 KB/);
  assert.ok(r.structuredContent.items.length < 20000);
});

const BULK = (i) => `file:bulk/${'d'.repeat(180)}/f${i}.cs`;

test('graph_query: edges without an id, direction with an id, compact by default, full on request', async () => {
  const edges = await c.call('graph_query', { edge_type: 'TESTS' });
  assert.equal(edges.structuredContent.total, 1);
  assert.deepEqual(edges.structuredContent.edges[0], { id: edges.structuredContent.edges[0].id, type: 'TESTS', from: BULK(0), to: BULK(1), via: 'name', confidence: 'medium', count: 1 });
  const fullEdges = await c.call('graph_query', { edge_type: 'TESTS', full: true });
  assert.equal(fullEdges.structuredContent.edges[0].attrs.blob.length, 50);
  const inOnly = await c.call('graph_query', { id: 'module:src/b.ts', direction: 'in' });
  assert.deepEqual(inOnly.structuredContent.edges.map((e) => e.from), ['module:src/a.ts']);
  const byPath = await c.call('graph_query', { id: 'src/b.ts', direction: 'out' });
  assert.equal(byPath.structuredContent.node.id, 'module:src/b.ts');
  const both = await c.call('graph_query', { type: 'module', edge_type: 'IMPORTS' });
  assert.equal(both.isError, true);

  const compact = await c.call('graph_query', { type: 'file', limit: 1 });
  assert.deepEqual(Object.keys(compact.structuredContent.nodes[0]).sort(), ['attrs', 'id', 'name', 'path', 'type']);
  assert.deepEqual(compact.structuredContent.nodes[0].attrs, { language: 'csharp', loc: 0 });
  const full = await c.call('graph_query', { type: 'file', limit: 1, full: true });
  assert.ok(full.structuredContent.nodes[0].fact_ids);
  assert.equal(full.structuredContent.nodes[0].attrs.blob.length, 200);

  // Listings read the store (#481): the same answers as the loaded graph gives.
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const ro = openProject(proj, { readOnly: true });
  const g = Graph.fromStore(ro.store);
  ro.store.close();
  const types = {};
  for (const n of g.nodes()) types[n.type] = (types[n.type] ?? 0) + 1;
  const counts = (await c.call('graph_query', {})).structuredContent;
  assert.deepEqual(counts, { ...g.size, types, hint: 'pass type, edge_type or id for detail' });
  assert.deepEqual(Object.keys(counts.types), Object.keys(types), 'types in the order of their first node');
  for (const type of ['module', 'file', 'nothing']) {
    const r = (await c.call('graph_query', { type, limit: 3, full: true })).structuredContent;
    assert.deepEqual({ nodes: r.nodes, total: r.total }, { nodes: g.nodes(type).slice(0, 3), total: g.nodes(type).length }, type);
  }
  for (const edgeType of ['IMPORTS', 'TESTS', 'NOPE']) {
    const r = (await c.call('graph_query', { edge_type: edgeType, limit: 3, full: true })).structuredContent;
    assert.deepEqual({ edges: r.edges, total: r.total }, { edges: g.edges(edgeType).slice(0, 3), total: g.edges(edgeType).length }, edgeType);
  }
});

test('graph_query: default limit 50, byte cap marks truncation and says how to narrow', async () => {
  const dflt = await c.call('graph_query', { type: 'file' });
  assert.equal(dflt.structuredContent.total, 250);
  assert.ok(dflt.structuredContent.nodes.length <= 50);
  const broad = await c.call('graph_query', { type: 'file', limit: 200, full: true });
  const s = broad.structuredContent;
  assert.equal(s.truncated, true);
  assert.equal(s.total, 250);
  assert.equal(s.total_before_cut.nodes, 200);
  assert.ok(s.returned.nodes < 200);
  assert.match(s.hint, /limit/);
  assert.ok(Buffer.byteLength(JSON.stringify(s)) <= 42_000);
  const small = await c.call('graph_query', { type: 'module' });
  assert.equal(small.structuredContent.truncated, undefined);
});

test('graph_query derived: a component over the byte cap is shortened, not dropped, and says what was cut (#261)', async () => {
  const { TOOLS } = await import('../../../runtime/mcp/tools.mjs');
  const { readDerived } = await import('../../../runtime/graph/derived.mjs');
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const dir = mkTmp(join(tmpdir(), 'uk-mcp-scc-'));
  const ctx = openProject(dir, { create: true });
  const mod = (n) => nodeFact('module', `src/${n}.ts`, { name: n, path: `src/${n}.ts` }, p);
  const imp = (a, b) => edgeFact('IMPORTS', `module:src/${a}.ts`, `module:src/${b}.ts`, {}, p);
  project(ctx, [...'abcde'].map(mod).concat([imp('a', 'b'), imp('b', 'a'), imp('c', 'd'), imp('d', 'e'), imp('e', 'c')]), { commit: 'abc123', observedAt: '2026-01-01T00:00:00Z' });
  const g = (a) => TOOLS.graph_query.run(ctx, { derived: 'scc', ...a });
  const fit = g({});
  assert.equal(fit.facts.length, 2);
  assert.equal(fit.truncated, undefined);
  assert.deepEqual(fit.facts, readDerived(ctx, 'scc', { graph: Graph.fromStore(ctx.store) }).map((r) => ({ key: r.key, ...r.body })));

  const big = fit.facts[0].key;
  const cycle = { nodes: ['x'], edges: [{ from: `module:${'p'.repeat(300)}`, to: `module:${'q'.repeat(300)}` }] };
  ctx.store.run("UPDATE derived SET body = json_set(body, '$.cycles', json(?)) WHERE kind = 'scc' AND key = ?", JSON.stringify(Array(200).fill(cycle)), big);
  for (const limit of [1, 50]) {
    const r = g({ limit });
    assert.equal(r.facts.length, limit === 1 ? 1 : 2);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 40_000);
    const row = r.facts.find((f) => f.key === big);
    assert.deepEqual(row.members, fit.facts[0].members);
    assert.equal(row.size, fit.facts[0].size);
    assert.equal(row.fields_cut.cycles, 200);
    assert.ok(row.cycles.length > 0 && row.cycles.length < 200);
    assert.equal(r.truncated, true);
    assert.match(r.hint, /fields_cut/);
    if (limit === 50) assert.deepEqual(r.facts[1], fit.facts[1], 'a row that fits is unchanged');
  }
  ctx.store.close();
});

test('graph_hubs: edge_types union, scope, within and a consistent limit; graph_neighbourhood compact nodes', async () => {
  const one = await c.call('graph_hubs', { edge_type: 'IMPORTS' });
  assert.equal(one.structuredContent.edge_type, 'IMPORTS');
  const union = await c.call('graph_hubs', { edge_types: ['IMPORTS', 'TESTS'], scope: ['bulk'] });
  assert.deepEqual(union.structuredContent.edge_types, ['IMPORTS', 'TESTS']);
  const files = await c.call('graph_hubs', { edge_types: ['IMPORTS'], scope: ['src/b.ts', 'src/c.ts'] });
  assert.deepEqual(files.structuredContent.fan_in.map((x) => x.id).sort(), ['module:src/b.ts', 'module:src/c.ts']);
  const within = await c.call('graph_hubs', { scope: ['src/b.ts', 'src/c.ts'], within: true });
  assert.deepEqual(within.structuredContent.fan_in, [{ id: 'module:src/c.ts', n: 1 }]);
  const none = await c.call('graph_hubs', { scope: ['src/nothing'] });
  assert.match(none.structuredContent.warning, /matched 0/);
  const bad = await c.call('graph_hubs', { edge_type: 'NOPE' });
  assert.equal(bad.isError, true);
  assert.equal((await c.call('graph_hubs', { limit: 200 })).isError, undefined);
  assert.equal((await c.request('tools/call', { name: 'graph_hubs', arguments: { limit: 201 } })).error?.code, -32602);
  assert.equal((await c.request('tools/call', { name: 'graph_hubs', arguments: { scope: 'src' } })).error?.code, -32602);
  assert.equal((await c.request('tools/call', { name: 'graph_hubs', arguments: { bogus: 1 } })).error?.code, -32602);
  // Ranked from the store (#472): the same as ranking the whole graph in memory.
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const { rankHubs } = await import('../../../runtime/graph/algorithms.mjs');
  const { scopePredicate } = await import('../../../runtime/core/scope.mjs');
  const ro = openProject(proj, { readOnly: true });
  const g = Graph.fromStore(ro.store);
  for (const args of [{}, { edge_types: ['IMPORTS', 'TESTS'] }, { scope: ['src/b.ts', 'src/c.ts'] }, { scope: ['src/b.ts', 'src/c.ts'], within: true }]) {
    const edgeTypes = args.edge_types ?? ['IMPORTS'];
    const pred = scopePredicate(g, args.scope ?? [], { edgeTypes });
    const memory = rankHubs(g, { edgeTypes, limit: 15, nodeFilter: pred.scope.all ? undefined : pred, within: args.within === true, excluded: new Set() });
    const { fan_in, fan_out } = (await c.call('graph_hubs', args)).structuredContent;
    assert.deepEqual({ fan_in, fan_out }, { fan_in: memory.fan_in, fan_out: memory.fan_out }, JSON.stringify(args));
  }
  ro.store.close();

  const hood = await c.call('graph_neighbourhood', { id: 'src/a.ts' });
  assert.deepEqual(Object.keys(hood.structuredContent.nodes[0]).sort(), ['id', 'name', 'path', 'type']);
  const hoodFull = await c.call('graph_neighbourhood', { id: 'module:src/a.ts', full: true });
  assert.ok(hoodFull.structuredContent.nodes[0].fact_ids);
  assert.equal((await c.request('tools/call', { name: 'graph_neighbourhood', arguments: { id: 'x', full: 'yes' } })).error?.code, -32602);
});

// A project below the session root (#90): `project` names it, and nothing outside the root opens.
test('a tool call names an initialised project below the session root', async () => {
  const session = mkTmp(join(tmpdir(), 'uk-mcp-session-'));
  const outside = mkTmp(join(tmpdir(), 'uk-mcp-outside-'));
  for (const dir of [join(session, 'repo'), join(outside, 'elsewhere')]) {
    mkdirSync(dir, { recursive: true });
    openProject(dir, { create: true }).store.close();
  }
  symlinkSync(join(outside, 'elsewhere'), join(session, 'link'));
  const c2 = client(session);

  const named = await c2.call('status', { project: 'repo' });
  assert.equal(named.isError, undefined);
  assert.equal(named.structuredContent.mode, 'plan');
  const absolute = await c2.call('status', { project: join(session, 'repo') });
  assert.equal(absolute.isError, undefined);

  const bare = await c2.call('status');
  assert.equal(bare.isError, true);
  assert.equal(bare.structuredContent.code, 'UK_NOT_INITIALIZED');
  assert.deepEqual(bare.structuredContent.projects, ['repo']);
  assert.match(bare.structuredContent.message, /project: "repo"/);

  for (const project of ['../uk-elsewhere', join(outside, 'elsewhere'), 'link']) {
    const refused = await c2.call('status', { project });
    assert.equal(refused.isError, true, project);
    assert.equal(refused.structuredContent.code, 'UK_SCOPE_VIOLATION', project);
  }

  const handoff = await c2.call('submit_handoff', { project: 'repo', handoff: { schema_version: '1.0', run_id: null, slice_id: null, agent: 'cartographer', status: 'complete', facts: [], proposals: [], uncertainties: [], conflicts: [], artifacts: [], recommended_next_state: 'MAPPED' } });
  assert.match(handoff.structuredContent.errors[0].message, /no active Unknot run/);
  const outsideHandoff = await c2.call('submit_handoff', { project: 'link', handoff: {} });
  assert.equal(outsideHandoff.structuredContent.code, 'UK_SCOPE_VIOLATION');
  await c2.close();
});

test('an initialised session root behaves as before when no project is named', async () => {
  assert.equal((await c.call('status')).structuredContent.mode, 'plan');
});

test('every bundled agent that uses Unknot tools is told to pass project for a nested project', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  const agents = readdirSync(dir).filter((f) => f.endsWith('.md'));
  const using = agents.filter((f) => readFileSync(join(dir, f), 'utf8').includes('mcp__plugin_unknot_unknot__'));
  assert.ok(using.length > 0);
  for (const f of using) assert.match(readFileSync(join(dir, f), 'utf8'), /`project`/, f);
});

test('graph calls on one map load the graph once; a re-map is seen; a bad pattern is an argument error (#458)', async (t) => {
  const { TOOLS } = await import('../../../runtime/mcp/tools.mjs');
  const { Graph } = await import('../../../runtime/graph/graph.mjs');
  const ctx = openProject(mkTmp(join(tmpdir(), 'uk-mcp-held-')), { create: true });
  const mod = (n) => nodeFact('module', `src/${n}.ts`, { name: n, path: `src/${n}.ts` }, p);
  project(ctx, [mod('a')], { commit: 'a', observedAt: '2026-01-01T00:00:00Z' });
  const load = t.mock.method(Graph, 'fromStore');
  // Listings and hubs read the store and load no graph (#472, #481); search_text holds one per map.
  for (let i = 0; i < 3; i++) assert.equal(TOOLS.graph_query.run(ctx, { type: 'module' }).total, 1);
  TOOLS.graph_hubs.run(ctx, {});
  assert.equal(load.mock.callCount(), 0);
  for (let i = 0; i < 3; i++) await TOOLS.search_text.run(ctx, { text: 'src' });
  assert.equal(load.mock.callCount(), 1);
  project(ctx, [mod('a'), mod('b')], { commit: 'b', observedAt: '2026-01-01T00:00:01Z' });
  assert.equal(TOOLS.graph_query.run(ctx, { type: 'module' }).total, 2);
  await TOOLS.search_text.run(ctx, { text: 'src' });
  assert.equal(load.mock.callCount(), 2);
  await assert.rejects(TOOLS.search_text.run(ctx, { text: '((', regex: true }), { code: 'UK_SCHEMA_INVALID' });
  ctx.store.close();
});
