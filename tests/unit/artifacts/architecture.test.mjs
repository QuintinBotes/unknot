import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../../../runtime/graph/graph.mjs';
import { architectureViews, proposeRules, renderDsmPage, renderStylesPage, renderViewPage } from '../../../runtime/artifacts/architecture.mjs';
import { architectureViolations, selected } from '../../../runtime/graph/architecture-rules.mjs';
import { plain } from '../../../runtime/artifacts/mermaid.mjs';
import { distributedMonolith, edge, eventDriven, imp, layeredMonolith, microservices, mod, node } from '../../fixtures/artifacts/systems.mjs';

const VIEWS = ['landscape', 'context', 'containers', 'components', 'deployment', 'sequences', 'data_ownership', 'trust_boundaries', 'cycles', 'build_deploy_coupling', 'team_ownership'];
const styleOf = (r, name) => r.styles.find((s) => s.style === name);

test('every view has mermaid, notes and the five evidence labels', () => {
  const r = architectureViews(Graph.fromFacts(layeredMonolith()));
  assert.deepEqual(Object.keys(r.views), VIEWS);
  for (const v of Object.values(r.views)) {
    assert.equal(typeof v.mermaid, 'string');
    assert.ok(Array.isArray(v.notes));
    assert.deepEqual(Object.keys(v.evidence), ['observed', 'corroborated', 'inferred', 'unknown', 'contradicted']);
  }
  assert.match(r.views.context.mermaid, /^C4Context/);
  assert.match(r.views.containers.mermaid, /^C4Container/);
  assert.match(r.views.components.mermaid, /^C4Component/);
  assert.match(r.views.deployment.mermaid, /^C4Deployment/);
  assert.match(r.views.landscape.mermaid, /^flowchart LR/);
  assert.match(r.views.sequences.mermaid, /^sequenceDiagram/);
  assert.equal(r.labels.observed, 13);
});

test('layered monolith: layered is corroborated, microservices is not claimed', () => {
  const r = architectureViews(Graph.fromFacts(layeredMonolith()));
  const layered = styleOf(r, 'layered');
  assert.equal(layered.label, 'corroborated');
  assert.ok(layered.evidence.length >= 2);
  assert.ok(layered.evidence[0].refs.length > 0);
  assert.equal(styleOf(r, 'microservices'), undefined);
  assert.equal(styleOf(r, 'event-driven'), undefined);
  assert.equal(styleOf(r, 'unknown'), undefined);
});

test('layered with upward imports is contradicted, not claimed', () => {
  const facts = [...layeredMonolith(), imp('src/repositories/orders.ts', 'src/controllers/orders.ts'), imp('src/repositories/users.ts', 'src/controllers/users.ts')];
  const r = architectureViews(Graph.fromFacts(facts));
  assert.equal(styleOf(r, 'layered').label, 'contradicted');
});

test('layer directories without imports are only inferred', () => {
  const facts = layeredMonolith().filter((f) => f.kind !== 'edge' || f.type !== 'IMPORTS');
  assert.equal(styleOf(architectureViews(Graph.fromFacts(facts)), 'layered').label, 'inferred');
});

test('microservices with runtime calls: corroborated by calls and manifests, with sequences and a Structurizr workspace', () => {
  const r = architectureViews(Graph.fromFacts(microservices()));
  const ms = styleOf(r, 'microservices');
  assert.equal(ms.label, 'corroborated');
  assert.ok(ms.evidence.some((e) => /RUNTIME_CALLS/.test(e.summary)));
  assert.equal(styleOf(r, 'distributed monolith'), undefined);
  assert.equal(styleOf(r, 'layered'), undefined);

  const seq = r.views.sequences.mermaid;
  assert.match(seq, /participant p\d+ as "web"/);
  assert.match(seq, /->>/);
  assert.equal((seq.match(/Sequence \d/g) ?? []).length, 3);
  assert.match(seq, /900 calls/);

  const dsl = r.views.containers.structurizr;
  assert.match(dsl, /^workspace /);
  assert.match(dsl, /softwareSystem/);
  assert.equal((dsl.match(/= container /g) ?? []).length, 4 + 1); // 4 services + the shared database store
  assert.match(r.views.containers.mermaid, /Rel\(c\d+, c\d+, "900 calls"\)/);
  assert.match(r.views.deployment.mermaid, /Deployment_Node\(c\d+, "prod", "Kubernetes namespace"\)/);
  assert.match(r.views.trust_boundaries.mermaid, /ingress: edge/);
});

test('distributed monolith signals contradict microservices', () => {
  const r = architectureViews(Graph.fromFacts(distributedMonolith()));
  assert.equal(styleOf(r, 'distributed monolith').label, 'corroborated');
  assert.equal(styleOf(r, 'microservices').label, 'contradicted');
  const dm = styleOf(r, 'distributed monolith');
  assert.ok(dm.evidence.some((e) => /release/.test(e.summary)));
  assert.ok(dm.evidence.some((e) => /written by more than one unit/.test(e.summary)));
  // The shared table is highlighted in the data ownership view.
  assert.match(r.views.data_ownership.mermaid, /class n\d+ shared/);
  assert.ok(r.views.data_ownership.notes.some((n) => /Shared writers: shared.accounts/.test(n)));
  assert.ok(r.views.build_deploy_coupling.notes.some((n) => /lockstep/.test(n)));
});

test('data ownership: a test module that writes a table is neither writer nor reader (#517)', () => {
  const facts = [
    mod('app/orders.py'), mod('app/tests/test_orders.py', { is_test: true }), mod('app/tests/conftest.py', { is_test: true }),
    node('table', 'public.orders', { name: 'public.orders' }),
    edge('MUTATES', 'module:app/orders.py', 'table:public.orders'),
    edge('MUTATES', 'module:app/tests/test_orders.py', 'table:public.orders'),
    edge('QUERIES', 'module:app/tests/conftest.py', 'table:public.orders'),
  ];
  const v = architectureViews(Graph.fromFacts(facts)).views.data_ownership;
  assert.doesNotMatch(v.mermaid, /tests\//);
  assert.doesNotMatch(v.mermaid, /class n\d+ shared/);
  assert.match(v.mermaid, /writes/);
  assert.doesNotMatch(v.mermaid, /reads/);
  assert.match(v.notes[0], /^1 table; 0 with more than one writer/);
});

test('event-driven: topics with publishers and subscribers', () => {
  const r = architectureViews(Graph.fromFacts(eventDriven()));
  const ed = styleOf(r, 'event-driven');
  assert.equal(ed.label, 'observed');
  assert.match(ed.evidence[0].summary, /2 of 2 topics/);
  assert.match(r.views.landscape.mermaid, /order\.placed/);
  assert.match(r.views.containers.mermaid, /ContainerQueue/);
  assert.equal(styleOf(r, 'web-queue-worker'), undefined);
});

test('landscape: one counted writes edge per (deployable, database), not one per table (#516)', () => {
  const facts = [node('service', 'a', { name: 'a' }), node('service', 'b', { name: 'b' }), node('database', 'main', { name: 'main' })];
  for (let i = 0; i < 10; i++) {
    facts.push(node('table', `t${i}`, { name: `t${i}` }), edge('CONTAINS', 'database:main', `table:t${i}`));
    for (const s of ['a', 'b']) facts.push(edge('MUTATES', `service:${s}`, `table:t${i}`));
  }
  const lines = architectureViews(Graph.fromFacts(facts)).views.landscape.mermaid.split('\n');
  const writes = lines.filter((l) => /writes/.test(l));
  assert.equal(writes.length, 2);
  for (const l of writes) assert.match(l, /-->\|"10 writes"\|/);
  const edges = lines.filter((l) => l.includes('-->'));
  assert.equal(new Set(edges).size, edges.length);
});

test('topics without a complete pair are only inferred', () => {
  const facts = [node('service', 'a', { name: 'a' }), node('topic', 't', { name: 't' }), edge('PUBLISHES', 'service:a', 'topic:t')];
  assert.equal(styleOf(architectureViews(Graph.fromFacts(facts)), 'event-driven').label, 'inferred');
});

test('other styles need their evidence: web-queue-worker, serverless, hexagonal, plugin, MVC, pipeline', () => {
  const facts = [
    node('endpoint', 'POST /orders', { name: 'POST /orders' }), node('queue', 'jobs', { name: 'jobs' }), node('job', 'mailer', { name: 'mailer' }),
    node('service', 'api', { name: 'api' }), node('service', 'worker', { name: 'worker' }),
    edge('PUBLISHES', 'service:api', 'queue:jobs'), edge('CONSUMES', 'service:worker', 'queue:jobs'),
    node('cloud_function', 'thumb', { name: 'thumb' }),
    ...['domain/order', 'application/place', 'ports/repo', 'adapters/pg'].map((p) => mod(`src/${p}.ts`)),
    imp('src/adapters/pg.ts', 'src/ports/repo.ts'), imp('src/application/place.ts', 'src/domain/order.ts'),
    ...['plugins/a', 'plugins/b', 'core/registry'].map((p) => mod(`src/${p}.ts`)), imp('src/plugins/a.ts', 'src/core/registry.ts'),
    ...['controllers/x', 'views/x', 'models/x'].map((p) => mod(`app/${p}.ts`)), imp('app/controllers/x.ts', 'app/models/x.ts'),
    node('job', 'extract', { name: 'extract' }), node('job', 'transform', { name: 'transform' }), node('job', 'load', { name: 'load' }),
    edge('DEPENDS_ON', 'job:transform', 'job:extract'), edge('DEPENDS_ON', 'job:load', 'job:transform'),
  ];
  const r = architectureViews(Graph.fromFacts(facts));
  assert.equal(styleOf(r, 'web-queue-worker').label, 'observed');
  assert.equal(styleOf(r, 'serverless').label, 'observed');
  assert.equal(styleOf(r, 'hexagonal/clean').label, 'corroborated');
  assert.equal(styleOf(r, 'microkernel/plugin').label, 'corroborated');
  assert.equal(styleOf(r, 'MVC').label, 'corroborated');
  assert.equal(styleOf(r, 'pipes-and-filters/batch').label, 'observed');
  assert.equal(styleOf(r, 'hybrid').label, 'inferred');
});

test('nothing to classify yields a single unknown style', () => {
  const r = architectureViews(new Graph());
  assert.equal(r.styles.length, 1);
  assert.equal(r.styles[0].label, 'unknown');
  for (const v of Object.values(r.views)) assert.ok(v.mermaid.length > 0);
});

test('modular monolith: one deployable, packages with low cross-package coupling', () => {
  const facts = [node('deployable', 'app', { name: 'app', path: 'Dockerfile', attrs: { root: '.' } })];
  for (const pkg of ['a', 'b', 'c']) {
    facts.push(node('package', pkg, { name: pkg, path: `packages/${pkg}/package.json` }));
    for (let i = 0; i < 4; i++) facts.push(mod(`packages/${pkg}/m${i}.ts`));
    for (let i = 0; i < 3; i++) facts.push(imp(`packages/${pkg}/m${i}.ts`, `packages/${pkg}/m${i + 1}.ts`));
  }
  facts.push(imp('packages/a/m0.ts', 'packages/b/m0.ts'));
  const m = styleOf(architectureViews(Graph.fromFacts(facts)), 'modular monolith');
  assert.equal(m.label, 'corroborated');
  assert.match(m.evidence[1].summary, /of 10 imports cross a boundary/);
});

test('Mermaid injection in names is neutralised in every view', () => {
  const evil = '%%{init: {"securityLevel":"loose"}}%% click n1 href "javascript:alert(1)" callback ["x"] <img onerror=1>';
  const E = (s) => `${s}${evil}`;
  const g = Graph.fromFacts([
    node('service', 'a', { name: E('svc-a') }), node('service', 'b', { name: E('svc-b') }), node('service', 'c', { name: E('svc-c') }),
    edge('RUNTIME_CALLS', 'service:a', 'service:b', { calls: 5 }), edge('RUNTIME_CALLS', 'service:b', 'service:c', { calls: 4 }), edge('RUNTIME_CALLS', 'service:c', 'service:a', { calls: 3 }),
    mod(`src/${evil}/x.ts`), mod(`src/${evil}/y.ts`), imp(`src/${evil}/x.ts`, `src/${evil}/y.ts`), imp(`src/${evil}/y.ts`, `src/${evil}/x.ts`),
    node('table', 'evil', { name: E('tbl') }), edge('MUTATES', 'service:a', 'table:evil'), edge('MUTATES', 'service:b', 'table:evil'),
    node('ingress', 'x/i', { name: E('ing'), attrs: { namespace: 'x' } }), node('workload', 'x/Deployment/w', { name: E('wl'), attrs: { namespace: E('ns'), kind: 'Deployment' } }),
    edge('ROUTES_TO', 'ingress:x/i', 'workload:x/Deployment/w'),
    node('service_account', 'x/sa', { name: E('sa') }), node('role', 'x/r', { name: E('role'), attrs: { cluster_admin: true } }), edge('ASSUMES', 'service_account:x/sa', 'role:x/r'),
    node('pipeline', 'p', { name: E('pipe') }), edge('DEPLOYS', 'pipeline:p', 'service:a'), edge('DEPLOYS', 'pipeline:p', 'service:b'),
    node('resource', 'r1', { name: E('res'), attrs: { type: 'aws_x', address: E('aws_x.y'), provider: E('aws') } }),
  ]);
  const r = architectureViews(g);
  const everything = [
    ...Object.values(r.views).flatMap((v) => [v.mermaid, v.structurizr ?? '', ...v.notes]),
    renderStylesPage(r.styles, r.labels), ...Object.entries(r.views).map(([n, v]) => renderViewPage(n, v)),
  ].join('\n');
  // Strip our own fixed classDef lines when looking for forbidden tokens.
  assert.ok(!/%%/.test(everything), 'no mermaid directive/comment');
  assert.ok(!/javascript:/i.test(everything));
  assert.ok(!/\bclick\b/i.test(everything));
  assert.ok(!/\bhref\b/i.test(everything));
  assert.ok(!/<img/i.test(everything));
  // Every double-quoted run in diagrams is balanced: no label can end a string early.
  for (const v of Object.values(r.views)) {
    for (const line of v.mermaid.split('\n')) assert.equal((line.match(/"/g) ?? []).length % 2, 0, `unbalanced quotes: ${line}`);
  }
  for (const line of r.views.containers.structurizr.split('\n')) assert.equal((line.match(/"/g) ?? []).length % 2, 0, line);
});

test('plain() strips directives and structural characters', () => {
  for (const bad of ['%%{init}', 'a"b', "a'b", 'a[b]', 'a{b}', 'a(b)', 'a|b', 'a;b', 'a#b', 'javascript:alert(1)', 'CLICK x', 'Href', 'a\nb', 'a`b']) {
    const p = plain(bad);
    assert.ok(!/["'[\]{}()|;#`\n]|%%|javascript:|click|href/i.test(p), `${bad} -> ${p}`);
  }
  assert.equal(plain(''), '-');
  assert.ok(plain('x'.repeat(500), 40).length <= 40);
  // Removing characters must not splice a forbidden token back together.
  assert.ok(!/%%/.test(plain('%"%')));
});

test('components: aggregates beyond maxNodes as "+N more"', () => {
  const facts = [node('deployable', 'app', { name: 'app', path: 'svc/app/Dockerfile', attrs: { root: 'svc/app' } })];
  for (let d = 0; d < 30; d++) for (let i = 0; i < 2; i++) facts.push(mod(`svc/app/pkg${d}/f${i}.ts`));
  for (let d = 1; d < 30; d++) facts.push(imp(`svc/app/pkg${d}/f0.ts`, `svc/app/pkg${d - 1}/f0.ts`));
  const r = architectureViews(Graph.fromFacts(facts), { maxNodes: 8 });
  const comp = r.views.components.mermaid;
  assert.match(comp, /"\+23 more"/);
  assert.equal((comp.match(/Component\(/g) ?? []).length, 8);
  assert.ok(r.views.components.notes.some((n) => /23 smaller directories/.test(n)));
  // And the containers view caps too.
  const many = [];
  for (let i = 0; i < 20; i++) many.push(node('service', `s${i}`, { name: `s${i}` }));
  const c = architectureViews(Graph.fromFacts(many), { maxNodes: 5 }).views.containers.mermaid;
  assert.match(c, /"\+16 more"/);
});

test('components: three import clusters in one directory become three components and a levelized DSM (#519)', () => {
  const facts = [];
  for (const k of ['a', 'b', 'c']) {
    for (let i = 1; i <= 3; i++) facts.push(mod(`app/${k}${i}.ts`));
    facts.push(imp(`app/${k}1.ts`, `app/${k}2.ts`), imp(`app/${k}2.ts`, `app/${k}3.ts`), imp(`app/${k}3.ts`, `app/${k}1.ts`), imp(`app/${k}1.ts`, `app/${k}3.ts`));
  }
  // a -> b -> c, two imports each; one back edge c -> a.
  facts.push(imp('app/a1.ts', 'app/b1.ts'), imp('app/a2.ts', 'app/b2.ts'), imp('app/b1.ts', 'app/c1.ts'), imp('app/b2.ts', 'app/c2.ts'), imp('app/c3.ts', 'app/a3.ts'));
  const r = architectureViews(Graph.fromFacts(facts));
  const comp = r.views.components;
  assert.equal((comp.mermaid.match(/Component\(/g) ?? []).length, 3);
  assert.deepEqual((comp.mermaid.match(/"\d+ imports?"/g) ?? []).sort(), ['"1 import"', '"2 imports"', '"2 imports"']);
  assert.ok(comp.notes.some((n) => /Leiden/.test(n)));
  assert.ok(!('dsm' in comp));

  const { dsm } = r;
  assert.equal(dsm.basis, 'partition');
  const cluster = (c) => c.members.map((p) => p[4]).join('');
  assert.deepEqual(dsm.components.map(cluster), ['ccc', 'bbb', 'aaa']);
  assert.deepEqual(dsm.matrix, [[0, 0, 1], [2, 0, 0], [0, 2, 0]]);
  assert.equal(dsm.total, 5);
  assert.deepEqual(dsm.back_edges.map((e) => [e.from, e.to, e.count]), [[dsm.components[0].name, dsm.components[2].name, 1]]);
  assert.deepEqual(dsm.cyclic_blocks, [dsm.components.map((c) => c.name)]);
  assert.ok(dsm.components.every((c) => c.cyclic));

  const page = renderDsmPage(dsm);
  assert.match(page, /^# Dependency structure matrix/);
  assert.match(page, /\| 1 \| .+ \(cycle\) \| 0 \| 3 \| - \|  \| \*\*1\*\* \|/);
  assert.match(page, /read from a Leiden partition of the import graph/);
  assert.match(page, /5 imports cross components; 1 of them sits above the diagonal/);
});

test('components: a layered DSM has every count below the diagonal and no cyclic block (#519)', () => {
  const facts = [];
  for (const k of ['a', 'b', 'c']) for (let i = 1; i <= 3; i++) facts.push(mod(`app/${k}${i}.ts`), imp(`app/${k}${i}.ts`, `app/${k}${i % 3 + 1}.ts`));
  facts.push(imp('app/a1.ts', 'app/b1.ts'), imp('app/b1.ts', 'app/c1.ts'));
  const { dsm } = architectureViews(Graph.fromFacts(facts));
  assert.deepEqual(dsm.components.map((c) => [c.members[0][4], c.level]), [['c', 0], ['b', 1], ['a', 2]]);
  assert.deepEqual(dsm.matrix, [[0, 0, 0], [1, 0, 0], [0, 1, 0]]);
  assert.deepEqual(dsm.back_edges, []);
  assert.deepEqual(dsm.cyclic_blocks, []);
  assert.match(renderDsmPage(dsm), /None: the components form a layered order/);
});

test('components: a small container keeps its directories when one holds most of the modules (#519)', () => {
  // 8 of the 12 modules of svc in src/, every module importing every other: the old half-size rule sent this to Leiden, which found one community.
  const paths = [...Array.from({ length: 8 }, (_, i) => `svc/src/s${i}.ts`), ...Array.from({ length: 4 }, (_, i) => `svc/lib/l${i}.ts`)];
  const facts = paths.map((p) => mod(p));
  for (const a of paths) for (const b of paths) if (a !== b) facts.push(imp(a, b));
  const r = architectureViews(Graph.fromFacts(facts));
  assert.equal(r.dsm.basis, 'directories');
  assert.deepEqual(r.dsm.components.map((c) => [c.name, c.modules]).sort(), [['lib', 4], ['src', 8]]);
  assert.ok(!r.views.components.notes.some((n) => /Leiden/.test(n)));
});

test('components: a partition outside 10-40 components falls back to directories and says so (#519)', () => {
  // 500 modules in five directories, as 50 disconnected rings of 10: Leiden finds 50 communities, over the 40 a reading may give.
  const facts = [];
  for (let k = 0; k < 50; k++) {
    const ring = Array.from({ length: 10 }, (_, i) => `svc/d${k % 5}/r${k}m${i}.ts`);
    ring.forEach((p, i) => facts.push(mod(p), imp(p, ring[(i + 1) % 10])));
  }
  const r = architectureViews(Graph.fromFacts(facts));
  assert.equal(r.dsm.basis, 'directories');
  assert.equal(r.dsm.components.length, 5);
  assert.ok(r.views.components.notes.some((n) => /do not give 10-40 components with none holding half the modules: .*Leiden .*\(50 communities\)/.test(n)));
  assert.ok(!r.views.components.notes.some((n) => /^Components are communities/.test(n)));
});

test('cycles view draws the shortest loop with thick arrows', () => {
  const g = Graph.fromFacts([mod('a.ts'), mod('b.ts'), mod('c.ts'), imp('a.ts', 'b.ts'), imp('b.ts', 'a.ts'), imp('b.ts', 'c.ts'), imp('c.ts', 'b.ts')]);
  const v = architectureViews(g).views.cycles;
  assert.match(v.mermaid, /==>/);
  assert.ok(v.notes.some((n) => /1 module cycle/.test(n)));
  assert.ok(v.notes.some((n) => /shortest loop/.test(n)));
});

test('trust boundaries flag privileged roles and unprotected workloads', () => {
  const g = Graph.fromFacts([
    node('ingress', 'p/i', { name: 'public-ingress', attrs: { namespace: 'p' } }),
    node('workload', 'p/Deployment/api', { name: 'api', attrs: { namespace: 'p', service_account: 'api-sa' } }),
    node('workload', 'p/Deployment/job', { name: 'job', attrs: { namespace: 'p' } }),
    node('service_account', 'p/api-sa', { name: 'api-sa', attrs: { namespace: 'p' } }),
    node('role', 'p/admin', { name: 'admin', attrs: { cluster_admin: true } }),
    node('firewall_rule', 'p/deny', { name: 'default-deny' }),
    edge('ROUTES_TO', 'ingress:p/i', 'workload:p/Deployment/api'),
    edge('ASSUMES', 'service_account:p/api-sa', 'role:p/admin'),
    edge('PROTECTED_BY', 'workload:p/Deployment/api', 'firewall_rule:p/deny'),
  ]);
  const v = architectureViews(g).views.trust_boundaries;
  assert.match(v.mermaid, /class n\d+ risky/);
  assert.match(v.mermaid, /class n\d+ public/);
  assert.ok(v.notes.some((n) => /Privileged role admin: cluster-admin/.test(n)));
  assert.ok(v.notes.some((n) => /1 workload has no network policy attached: job/.test(n)));
});

test('scope limits the views to paths under it', () => {
  const r = architectureViews(Graph.fromFacts(layeredMonolith()), { scope: ['src/controllers'] });
  assert.doesNotMatch(r.views.landscape.mermaid, /repositories/);
  assert.match(r.views.landscape.mermaid, /controllers/);
});

test('views do not rescan a hub node\'s in-edges per edge (#157)', () => {
  // Every module imports one dependency and calls one method, as test projects do with NUnit
  // on a 30k-file repository: finding a node's parent must not scan the hub's in-edges each time.
  const facts = [node('dependency', 'NUnit', { name: 'NUnit' }), mod('src/core/lib.ts'), node('method', 'lib.run', { name: 'run' })];
  facts.push(edge('CONTAINS', 'module:src/core/lib.ts', 'method:lib.run'));
  const n = 3000;
  for (let i = 0; i < n; i++) {
    const path = `src/p${i % 30}/m${i}.ts`;
    facts.push(mod(path), edge('IMPORTS', `module:${path}`, 'dependency:NUnit'), edge('CALLS', `module:${path}`, 'method:lib.run'));
  }
  const g = Graph.fromFacts(facts);
  let scanned = 0;
  g.in = (id, type) => { scanned += g.inIdx.get(id)?.length ?? 0; return Graph.prototype.in.call(g, id, type); };
  const r = architectureViews(g);
  assert.equal(Object.keys(r.timings).length, VIEWS.length + 1);
  // Linear work is a few passes over the edges; the old per-edge scan of the hub was n * n per view.
  assert.ok(scanned < 10 * g.size.edges, `scanned ${scanned} in-edges for ${g.size.edges} edges`);
});

test('rules propose: a directory with glob syntax or a scope prefix in its name gets a selector that selects exactly it (#521)', () => {
  const file = { 'app/[id]': 'page', 'app/i': 'x', 'app/d': 'y', 'app/ns:legacy': 'z', 'app/{a,b}': 'w', 'app/a': 'v' };
  const facts = Object.entries(file).map(([dir, name]) => mod(`${dir}/${name}.ts`));
  facts.push(imp('app/[id]/page.ts', 'app/i/x.ts'), imp('app/ns:legacy/z.ts', 'app/d/y.ts'), imp('app/{a,b}/w.ts', 'app/a/v.ts'));
  const graph = Graph.fromFacts(facts);
  const { components, skipped, rules } = proposeRules(graph);
  assert.deepEqual(skipped, []);
  assert.deepEqual(Object.fromEntries(components.map((c) => [c.name, c.selector])),
    { 'app/[id]': 'app/[[]id[]]/**', 'app/i': 'app/i', 'app/d': 'app/d', 'app/ns:legacy': 'app/ns:legacy', 'app/{a,b}': 'app/[{]a,b[}]/**', 'app/a': 'app/a' });
  for (const c of components) assert.deepEqual([...selected(graph, c.selector)], [`module:${c.name}/${file[c.name]}.ts`], c.selector);
  assert.deepEqual(architectureViolations(graph, rules), []);
  // A top-level directory named like a scope prefix is not read as one.
  const top = Graph.fromFacts([mod('ns:x/a.ts'), mod('seed:y/b.ts'), imp('ns:x/a.ts', 'seed:y/b.ts')]);
  const sels = proposeRules(top).components.map((c) => c.selector).sort();
  assert.deepEqual(sels, ['[n]s:x/**', '[s]eed:y/**']);
  assert.deepEqual(sels.map((s) => [...selected(top, s)]), [['module:ns:x/a.ts'], ['module:seed:y/b.ts']]);
});

test('rules propose: levels come from every dependency the rules check, so the code as it is breaks none (#521)', () => {
  // b imports a and a calls b: from imports alone a sits below b, and the call breaks both rules.
  const facts = [mod('a/x.ts'), mod('b/y.ts'), mod('c/z.ts'), imp('b/y.ts', 'a/x.ts'), edge('CALLS', 'module:a/x.ts', 'module:b/y.ts'), imp('c/z.ts', 'b/y.ts')];
  // A test beside the code is selected with its directory, so its imports count for that component.
  facts.push(mod('d/w.ts'), mod('d/w.test.ts'), imp('d/w.test.ts', 'c/z.ts'));
  const graph = Graph.fromFacts(facts);
  const { rules } = proposeRules(graph);
  assert.deepEqual(rules['component-levels'].layers, ['d', 'c', ['a', 'b']]);
  assert.deepEqual(rules['component-cycles']['cycles-free'].map((s) => [s].flat().sort()), [['a', 'b'], ['c'], ['d']]);
  assert.deepEqual(architectureViolations(graph, rules), []);
});
