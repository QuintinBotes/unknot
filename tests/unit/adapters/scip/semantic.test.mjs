// A SCIP index replaces name matching where it covers a file: two types share a member name, the
// member of one is read only through the other, and the index names the unused one; coverage says
// semantic for indexed files and lexical for the rest; doctor reports a missing and a stale index.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../../helpers/kernel.mjs';
import * as S from '../../../helpers/scip.mjs';
import { mapRepository } from '../../../../runtime/graph/builder.mjs';
import { indexedCommit, scipChecks } from '../../../../adapters/semantic/scip/locate.mjs';
import { graphPair } from '../../../../runtime/verify/checks.mjs';
import { diagnose } from '../../../../runtime/diagnose/engine.mjs';

after(() => K.cleanup());

const MAILER = 'namespace Shop\n{\n    public class Mailer\n    {\n        public void Send() { }\n    }\n}\n';
const ORDERS = 'namespace Shop\n{\n    public class OrderService\n    {\n        [Inject] public Mailer Notifier { get; set; }\n        public void Place() { }\n    }\n}\n';
const REPORTS = 'namespace Shop\n{\n    public class ReportService\n    {\n        [Inject] public Mailer Notifier { get; set; }\n        public void Run() { Notifier.Send(); }\n    }\n}\n';
// `s` has no declared type: by name alone, `s.Notifier` could be either type's member.
const CALLER = 'namespace Shop\n{\n    public class Caller\n    {\n        public void Go() { var s = Make(); s.Notifier.Send(); }\n    }\n}\n';
const LEGACY = 'namespace Shop\n{\n    public class Legacy\n    {\n        [Inject] private Mailer _mailer;\n    }\n}\n';

const FILES = {
  'Shop/Mailer.cs': MAILER,
  'Shop/OrderService.cs': ORDERS,
  'Shop/ReportService.cs': REPORTS,
  'Shop/Caller.cs': CALLER,
  'Shop/Legacy.cs': LEGACY,
};

const sy = {
  mailer: S.sym('Shop', 'Mailer'),
  send: S.sym('Shop', 'Mailer', 'Send().'),
  orders: S.sym('Shop', 'OrderService'),
  ordersNotifier: S.sym('Shop', 'OrderService', 'Notifier.'),
  place: S.sym('Shop', 'OrderService', 'Place().'),
  reports: S.sym('Shop', 'ReportService'),
  reportsNotifier: S.sym('Shop', 'ReportService', 'Notifier.'),
  run: S.sym('Shop', 'ReportService', 'Run().'),
  caller: S.sym('Shop', 'Caller'),
  go: S.sym('Shop', 'Caller', 'Go().'),
};

const D = S.ROLE.Definition;
const def = (symbol, line, extra = {}) => ({ range: [line, 8, 20], symbol, roles: D, ...extra });
const ref = (symbol, line, roles = S.ROLE.ReadAccess) => ({ range: [line, 20, 28], symbol, roles });

/** What scip-dotnet would write for FILES (Legacy.cs is deliberately left out of the index). */
function indexBytes(extra = {}) {
  return {
    projectRoot: undefined,
    documents: [
      S.document({ path: 'Shop/Mailer.cs', occurrences: [def(sy.mailer, 2), def(sy.send, 4)] }),
      S.document({
        path: 'Shop/OrderService.cs',
        occurrences: [def(sy.orders, 2), def(sy.ordersNotifier, 4), ref(sy.mailer, 4, 0), def(sy.place, 5), ...(extra.orders ?? [])],
        symbols: [{ symbol: sy.orders, kind: S.KIND.Class, relationships: extra.relationships ?? [] }],
      }),
      S.document({
        path: 'Shop/ReportService.cs',
        occurrences: [def(sy.reports, 2), def(sy.reportsNotifier, 4), ref(sy.mailer, 4, 0), def(sy.run, 5), ref(sy.reportsNotifier, 5), ref(sy.send, 5, 0)],
      }),
      S.document({
        path: 'Shop/Caller.cs',
        occurrences: [def(sy.caller, 2), def(sy.go, 4), ref(sy.reportsNotifier, 4), ref(sy.send, 4, 0)],
      }),
    ],
  };
}

const map = (p) => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
const importEdge = (p, from, to) => {
  const r = p.ctx.store.get("SELECT attrs, label FROM edges WHERE type = 'IMPORTS' AND src = ? AND dst = ?", `module:${from}`, `module:${to}`);
  return r && { ...JSON.parse(r.attrs), label: r.label };
};
const moduleAttrs = (p, path) => JSON.parse(p.ctx.store.get('SELECT attrs FROM nodes WHERE id = ?', `module:${path}`).attrs);

test('lexically, a member name shared by two types leaves the unused one ambiguous; the index decides', async () => {
  const p = K.makeProject({ files: FILES });
  await map(p);
  const lexical = importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs');
  assert.ok(!lexical.declared_only, 'by name, `s.Notifier` might be OrderService.Notifier');
  assert.equal(lexical.use_evidence, 'name-only');
  assert.equal(moduleAttrs(p, 'Shop/OrderService.cs').parse_quality, 'lexical');

  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  const r = await map(p);
  const semantic = importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs');
  assert.equal(semantic.declared_only, true);
  assert.equal(semantic.unused_member, 'Notifier');
  assert.equal(semantic.unused_evidence, 'semantic');
  assert.ok(!semantic.use_evidence, 'the name-only evidence is replaced, not merged');
  assert.equal(semantic.label, 'observed', 'the edge now rests on the compiler-resolved fact (source lsp), not on name matching');
  // The type that really reads its member is not reported.
  const used = importEdge(p, 'Shop/ReportService.cs', 'Shop/Mailer.cs');
  assert.ok(!used.declared_only);
  assert.equal(r.scip.covered, 4);
  assert.equal(r.scip.documents, 4);
});

test('an assignment in the constructor is a write, not a read; a read elsewhere is a use', async () => {
  const p = K.makeProject({ files: FILES });
  const ctorWrite = [{ range: [5, 12, 20], symbol: sy.ordersNotifier, roles: S.ROLE.WriteAccess }];
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes({ orders: ctorWrite }));
  await map(p);
  assert.equal(importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, true, 'write-only keeps it unused');
  const read = [{ range: [5, 12, 20], symbol: sy.ordersNotifier, roles: S.ROLE.ReadAccess }];
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes({ orders: read }));
  await map(p);
  assert.ok(!importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, 'a read is a use');
});

test('lexical stays for files the index does not cover', async () => {
  const p = K.makeProject({ files: FILES });
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  await map(p);
  const legacy = importEdge(p, 'Shop/Legacy.cs', 'Shop/Mailer.cs');
  assert.equal(legacy.declared_only, true, 'name matching still finds the unused private field');
  assert.ok(!legacy.unused_evidence);
});

test('coverage is semantic for indexed files, with counts per quality; the rest keep lexical', async () => {
  const p = K.makeProject({ files: FILES });
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  const r = await map(p);
  const cs = r.coverage.find((c) => c.language === 'csharp');
  assert.equal(cs.files, 5);
  assert.deepEqual(cs.qualities, { lexical: 1, semantic: 4 });
  assert.equal(cs.quality, 'semantic');
  assert.ok(r.notices.some((n) => /csharp 4 of 5 source files are resolved by the SCIP index/.test(n)), JSON.stringify(r.notices));
  assert.ok(!r.unavailable.some((u) => u.adapter === 'language:csharp'), 'the dominant language is no longer lexical only');
  assert.equal(moduleAttrs(p, 'Shop/OrderService.cs').parse_quality, 'semantic');
  assert.equal(moduleAttrs(p, 'Shop/Legacy.cs').parse_quality, 'lexical');
  assert.deepEqual(moduleAttrs(p, 'Shop/OrderService.cs').semantic.unreferenced, ['OrderService.Notifier', 'OrderService.Place']);
});

test('references become REFERENCES, method calls CALLS, relationships EXTENDS and IMPLEMENTS', async () => {
  const p = K.makeProject({ files: { ...FILES, 'Shop/IOrder.cs': 'namespace Shop\n{\n    public interface IOrder { }\n}\n' } });
  const iorder = S.sym('Shop', 'IOrder');
  const bytes = indexBytes({ relationships: [{ symbol: iorder, implementation: true }] });
  bytes.documents.push(S.document({ path: 'Shop/IOrder.cs', occurrences: [def(iorder, 2)], symbols: [{ symbol: iorder, kind: S.KIND.Interface }] }));
  S.writeIndex(join(p.dir, 'index.scip'), bytes);
  await map(p);
  const row = (type, from, to) => p.ctx.store.get('SELECT attrs, label FROM edges WHERE type = ? AND src = ? AND dst = ?', type, from, to);
  const refs = row('REFERENCES', 'module:Shop/Caller.cs', 'module:Shop/ReportService.cs');
  assert.equal(JSON.parse(refs.attrs).via, 'scip');
  assert.equal(refs.label, 'observed');
  const calls = row('CALLS', 'module:Shop/Caller.cs', 'module:Shop/Mailer.cs');
  assert.equal(JSON.parse(calls.attrs).count, 1);
  const impl = p.ctx.store.get("SELECT src, dst FROM edges WHERE type = 'IMPLEMENTS'");
  assert.deepEqual({ ...impl }, { src: 'class:Shop/OrderService.cs#OrderService', dst: 'interface:Shop/IOrder.cs#IOrder' });
  // Unknot reads the index as evidence from a compiler, with spans.
  const f = p.ctx.store.get("SELECT source_type, source_ref, confidence FROM facts WHERE predicate = 'CALLS' AND subject = 'module:Shop/Caller.cs' AND extractor LIKE 'scip@%'");
  assert.deepEqual({ ...f }, { source_type: 'lsp', source_ref: 'Shop/Caller.cs:5', confidence: 'high' });
});

test('an index configured but missing fails the map loudly; none configured and none found is silent', async () => {
  const p = K.makeProject({ files: FILES });
  const r = await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan', adapters: { scip: { index: 'build/missing.scip' } } }), configDigest: 'd', history: false });
  assert.equal(r.status, 'partial');
  assert.ok(r.failures.some((f) => f.adapter === 'scip' && /build\/missing\.scip/.test(f.error)), JSON.stringify(r.failures));
  const q = K.makeProject({ files: FILES });
  const s = await map(q);
  assert.ok(!s.failures.length && !s.scip);
});

test('doctor reports a missing index with how to make one, and a stale one', () => {
  const p = K.makeProject({ files: FILES });
  const [none] = scipChecks(p.dir, {});
  assert.equal(none.level, 'info');
  assert.match(none.detail, /none configured/);
  assert.match(none.detail, /scip-dotnet index/);
  assert.match(none.detail, /scip-typescript index/);
  assert.match(none.detail, /indexers' own commands/);

  const idx = join(p.dir, 'index.scip');
  S.writeIndex(idx, indexBytes());
  const old = new Date(Date.now() - 3 * 86_400_000);
  utimesSync(idx, old, old);
  K.git(p.dir, 'add', '-A');
  K.git(p.dir, 'commit', '-q', '-m', 'index and code');
  const [stale] = scipChecks(p.dir, {});
  assert.equal(stale.level, 'warn');
  assert.match(stale.detail, /covers 4 files/);
  assert.match(stale.detail, /stale/);

  const now = new Date(Date.now() + 60_000);
  utimesSync(idx, now, now);
  const [fresh] = scipChecks(p.dir, {});
  assert.equal(fresh.level, 'ok');
  assert.doesNotMatch(fresh.detail, /stale/);

  const [gone] = scipChecks(p.dir, { index: 'out/none.scip' });
  assert.equal(gone.level, 'warn');
  assert.match(gone.detail, /configured but not found: out\/none\.scip/);
});

test('doctor reports detected tabled languages even without their project marker', () => {
  const p = K.makeProject({ files: { 'src/bare.py': 'answer = 42\n', 'src/Bare.cs': 'class Bare {}\n' } });
  const doctor = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), 'doctor', '--json', '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
  const checks = JSON.parse(doctor.stdout).checks;
  const python = checks.find((check) => check.name === 'scip python');
  const csharp = checks.find((check) => check.name === 'scip csharp');
  assert.ok(python, JSON.stringify(checks));
  assert.ok(csharp, JSON.stringify(checks));
  assert.match(python.detail, /no project marker \(pyproject\.toml or setup\.py or setup\.cfg\)/);
  assert.match(csharp.detail, /no project marker \(\*\.sln or \*\.csproj\)/);
});

test('unknot doctor prints the index check', () => {
  const p = K.makeProject({ files: FILES });
  const r = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), 'doctor', '--json', '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
  const c = JSON.parse(r.stdout).checks.find((x) => x.name === 'scip index');
  assert.ok(c, r.stdout.slice(0, 500));
  assert.equal(c.level, 'info');
});

test('an index committed to the repository, or older than a change to a file it covers, is set aside with a notice', async () => {
  const g = (dir, ...args) => spawnSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });
  const committed = K.makeProject({ files: FILES });
  S.writeIndex(join(committed.dir, 'index.scip'), indexBytes());
  g(committed.dir, 'add', '-f', 'index.scip');
  g(committed.dir, 'commit', '-qm', 'add index');
  const r1 = await map(committed);
  assert.ok((r1.notices ?? []).some((n) => /SCIP index not used: index\.scip is committed to the repository/.test(n)), JSON.stringify(r1.notices));
  assert.equal(importEdge(committed, 'Shop/OrderService.cs', 'Shop/Mailer.cs').use_evidence, 'name-only', 'the lexical result stands');

  const edited = K.makeProject({ files: FILES });
  S.writeIndex(join(edited.dir, 'index.scip'), indexBytes());
  const old = (Date.now() - 3600_000) / 1000;
  utimesSync(join(edited.dir, 'index.scip'), old, old);
  const r2 = await map(edited);
  assert.ok((r2.notices ?? []).some((n) => /SCIP index not used: .*every file index\.scip covers changed since it was written/.test(n)), JSON.stringify(r2.notices));
  assert.ok(!importEdge(edited, 'Shop/OrderService.cs', 'Shop/Mailer.cs').unused_evidence);
});

test('a working-tree edit sets aside only the edited file, and a revert makes it semantic again (#355)', async () => {
  const p = K.makeProject({ files: FILES });
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  writeFileSync(join(p.dir, 'Shop/ReportService.cs'), `${REPORTS}// edited\n`);
  const r1 = await map(p);
  assert.ok((r1.notices ?? []).some((n) => /1 of 4 files changed since the index was written are read lexically; run the indexer again/.test(n)), JSON.stringify(r1.notices));
  assert.ok(!(r1.notices ?? []).some((n) => /SCIP index not used/.test(n)), JSON.stringify(r1.notices));
  assert.equal(moduleAttrs(p, 'Shop/ReportService.cs').parse_quality, 'lexical');
  for (const f of ['Shop/Mailer.cs', 'Shop/OrderService.cs', 'Shop/Caller.cs']) assert.equal(moduleAttrs(p, f).parse_quality, 'semantic', f);

  // A revert changes the mtime but not the content: the file matches the index again.
  K.git(p.dir, 'checkout', '--', 'Shop/ReportService.cs');
  const r2 = await map(p);
  assert.ok(!(r2.notices ?? []).some((n) => /changed since the index was written|SCIP index not used/.test(n)), JSON.stringify(r2.notices));
  for (const f of ['Shop/Mailer.cs', 'Shop/OrderService.cs', 'Shop/ReportService.cs', 'Shop/Caller.cs']) assert.equal(moduleAttrs(p, f).parse_quality, 'semantic', f);
});

test('a commit sets aside only the files it changed, and a revert commit makes them semantic again (#438)', async () => {
  const p = K.makeProject({ files: FILES });
  const at = Number(K.git(p.dir, 'log', '-1', '--format=%ct'));
  const commit = (seconds, ...args) => {
    const r = spawnSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd: p.dir, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${at + seconds} +0000` } });
    assert.equal(r.status, 0, r.stderr);
  };
  const index = () => {
    S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
    utimesSync(join(p.dir, 'index.scip'), at, at);
  };
  const lexical = () => Object.keys(FILES).filter((f) => f.endsWith('.cs') && moduleAttrs(p, f).parse_quality === 'lexical');
  index();
  await map(p);
  const uncovered = lexical();

  writeFileSync(join(p.dir, 'Shop/ReportService.cs'), `${REPORTS}// edited\n`);
  commit(10, 'commit', '-qam', 'edit');
  const r1 = await map(p);
  assert.ok((r1.notices ?? []).some((n) => /1 of 4 files changed since the index was written are read lexically/.test(n)), JSON.stringify(r1.notices));
  assert.deepEqual(lexical(), [...uncovered, 'Shop/ReportService.cs'].sort((a, b) => Object.keys(FILES).indexOf(a) - Object.keys(FILES).indexOf(b)));
  const [doctor] = scipChecks(p.dir, {});
  assert.equal(doctor.level, 'warn');
  assert.match(doctor.detail, /stale: 1 of them changed/);

  commit(20, 'revert', '--no-edit', 'HEAD');
  await map(p);
  assert.deepEqual(lexical(), uncovered);

  // A branch with commits older than the index still changes files when it is merged.
  commit(-10, 'checkout', '-q', '-b', 'side', 'HEAD~2');
  writeFileSync(join(p.dir, 'Shop/Caller.cs'), `${FILES['Shop/Caller.cs']}// side\n`);
  commit(-10, 'commit', '-qam', 'side');
  commit(-10, 'checkout', '-q', '-');
  commit(30, 'merge', '-q', '--no-ff', '--no-edit', 'side');
  await map(p);
  assert.deepEqual(lexical(), [...uncovered, 'Shop/Caller.cs'].sort((a, b) => Object.keys(FILES).indexOf(a) - Object.keys(FILES).indexOf(b)));
});

test('after a checkout or reset to older code, the files that differ from what the index describes are read lexically (#468)', async () => {
  const p = K.makeProject({ files: FILES });
  const at = Number(K.git(p.dir, 'log', '-1', '--format=%ct'));
  const git = (seconds, ...args) => {
    const r = spawnSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd: p.dir, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${at + seconds} +0000` } });
    assert.equal(r.status, 0, r.stderr);
  };
  const lexical = () => Object.keys(FILES).filter((f) => f.endsWith('.cs') && moduleAttrs(p, f).parse_quality === 'lexical');
  const order = (files) => files.sort((a, b) => Object.keys(FILES).indexOf(a) - Object.keys(FILES).indexOf(b));
  // A branch, then main moves on with commits dated before the index, which describes main's tip.
  git(1, 'checkout', '-q', '-b', 'older');
  writeFileSync(join(p.dir, 'Shop/Caller.cs'), `${FILES['Shop/Caller.cs']}// older\n`);
  git(2, 'commit', '-qam', 'older');
  git(3, 'checkout', '-q', '-');
  writeFileSync(join(p.dir, 'Shop/ReportService.cs'), `${REPORTS}// main\n`);
  git(4, 'commit', '-qam', 'main');
  const tip = K.git(p.dir, 'rev-parse', 'HEAD').trim();
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  utimesSync(join(p.dir, 'index.scip'), at + 5, at + 5);
  await map(p);
  const uncovered = lexical();

  git(10, 'checkout', '-q', 'older');
  await map(p);
  assert.deepEqual(lexical(), order([...uncovered, 'Shop/Caller.cs', 'Shop/ReportService.cs']));

  git(20, 'checkout', '-q', '-');
  await map(p);
  assert.deepEqual(lexical(), uncovered);

  git(30, 'reset', '-q', '--hard', 'HEAD~1');
  await map(p);
  assert.deepEqual(lexical(), order([...uncovered, 'Shop/ReportService.cs']));

  // Without a reflog old enough (a fresh clone), the commit is still read from first-parent history.
  const entry = { rel: 'index.scip', mtimeMs: (at + 5) * 1000 };
  assert.equal(indexedCommit(p.dir, entry), tip);
  rmSync(join(p.dir, '.git', 'logs'), { recursive: true, force: true });
  assert.equal(indexedCommit(p.dir, entry), K.git(p.dir, 'rev-parse', 'HEAD').trim());
});

test("a member scip-dotnet files under <invalid-global-code> is not reported unused (#485)", async () => {
  // A primary-constructor class: scip-dotnet defines `_mailer` under a broken owner and records no read of it.
  const WIDGETS = 'namespace Shop\n{\n    public sealed class Widgets(Mailer mailer)\n    {\n        private readonly Mailer _mailer = mailer;\n        public void Go() { _mailer.Send(); }\n    }\n}\n';
  const p = K.makeProject({ files: { ...FILES, 'Shop/Widgets.cs': WIDGETS } });
  const widgets = S.sym('Shop', 'Widgets');
  const broken = S.sym('Shop', '`<invalid-global-code>`', '_mailer.');
  const go = S.sym('Shop', '`<invalid-global-code>`', 'Go().');
  const bytes = indexBytes();
  bytes.documents.push(S.document({ path: 'Shop/Widgets.cs', occurrences: [def(widgets, 2), def(broken, 4), ref(sy.mailer, 4, 0), def(go, 5), ref(sy.send, 5, 0)] }));
  S.writeIndex(join(p.dir, 'index.scip'), bytes);
  await map(p);
  const edge = importEdge(p, 'Shop/Widgets.cs', 'Shop/Mailer.cs');
  assert.ok(edge, 'Widgets imports Mailer');
  assert.ok(!edge.declared_only, JSON.stringify(edge));
  assert.ok(!(moduleAttrs(p, 'Shop/Widgets.cs').semantic?.unreferenced ?? []).some((n) => /_mailer/.test(n)));
  // A member the index resolved and nobody reads is still reported.
  assert.equal(importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, true);
  const config = K.cfg({ mode: 'plan' });
  const { run } = K.startTestRun(p, { command: 'diagnose' });
  await diagnose(p.ctx, { config, run, scope: [] });
  const titles = p.ctx.store.all("SELECT body FROM findings WHERE kind = 'code.unused-injected-member'").map((r) => JSON.parse(r.body).title);
  assert.ok(!titles.some((t) => /Widgets/.test(t)), titles.join('; '));
  assert.ok(titles.some((t) => /OrderService/.test(t)), titles.join('; '));
});

test('a member used in code the indexer did not bind is not reported unused; a use bound elsewhere still is (#514)', async () => {
  // Place() reads Notifier, but the index (like scip-dotnet on code it could not bind) has no occurrence for it there.
  const files = { ...FILES, 'Shop/OrderService.cs': ORDERS.replace('public void Place() { }', 'public void Place() { Notifier.Send(); }') };
  const p = K.makeProject({ files });
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  await map(p);
  assert.ok(!importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, 'the unbound read in Place() keeps Notifier in use');
  // The index bound that token to another type's Notifier: it saw the line, so OrderService.Notifier stays unused.
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes({ orders: [{ range: [5, 30, 38], symbol: sy.reportsNotifier, roles: S.ROLE.ReadAccess }] }));
  await map(p);
  assert.equal(importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, true);
  // Names in comments, strings and namespace paths are not uses.
  const quiet = { ...FILES, 'Shop/OrderService.cs': ORDERS.replace('namespace Shop', 'namespace Shop.Notifier').replace('public void Place() { }', 'public void Place() { Log("Notifier"); } // Notifier') };
  const q = K.makeProject({ files: quiet });
  S.writeIndex(join(q.dir, 'index.scip'), indexBytes());
  await map(q);
  assert.equal(importEdge(q, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, true);
});

// --- any language: the decision comes from the index alone --------------------------------------------------

const TS_MAILER = "export class Mailer {\n  send(): void {}\n}\n";
const TS_ORDERS = "import { Mailer } from './mailer';\n\nexport class OrderService {\n  @Inject() notifier: Mailer;\n  place(): void {}\n}\n";
const TS_REPORTS = "import { Mailer } from './mailer';\n\nexport class ReportService {\n  @Inject() notifier: Mailer;\n  run(): void { this.notifier.send(); }\n}\n";
// `s` has no declared type: by name alone, `s.notifier` could be either class's member.
const TS_CALLER = "export function go(make: () => any) {\n  const s = make();\n  s.notifier.send();\n}\n";
const TS_FILES = { 'src/mailer.ts': TS_MAILER, 'src/orders.ts': TS_ORDERS, 'src/reports.ts': TS_REPORTS, 'src/caller.ts': TS_CALLER };

/** scip-typescript style symbols: `sym('orders.ts', 'OrderService#', 'notifier.')`. */
const tsSym = (file, ...descriptors) => `scip-typescript npm app 1.0.0 src/\`${file}\`/${descriptors.join('')}`;
const ts = {
  mailer: tsSym('mailer.ts', 'Mailer#'),
  send: tsSym('mailer.ts', 'Mailer#', 'send().'),
  orders: tsSym('orders.ts', 'OrderService#'),
  ordersNotifier: tsSym('orders.ts', 'OrderService#', 'notifier.'),
  reports: tsSym('reports.ts', 'ReportService#'),
  reportsNotifier: tsSym('reports.ts', 'ReportService#', 'notifier.'),
};
const IMPORT = S.ROLE.Import;

/** What scip-typescript would write for TS_FILES: definition ranges as enclosing ranges, imports with the Import role. */
function tsIndex({ orders = [], reports = [] } = {}) {
  return {
    documents: [
      S.document({ path: 'src/mailer.ts', language: 'typescript', occurrences: [def(ts.mailer, 0, { enclosing: [0, 0, 2, 1] }), def(ts.send, 1)] }),
      S.document({
        path: 'src/orders.ts',
        language: 'typescript',
        occurrences: [
          { range: [0, 9, 15], symbol: ts.mailer, roles: IMPORT },
          def(ts.orders, 2, { enclosing: [2, 0, 5, 1] }),
          def(ts.ordersNotifier, 3, { enclosing: [3, 2, 3, 30] }),
          ref(ts.mailer, 3, 0),
          ...orders,
        ],
      }),
      S.document({
        path: 'src/reports.ts',
        language: 'typescript',
        occurrences: [
          { range: [0, 9, 15], symbol: ts.mailer, roles: IMPORT },
          def(ts.reports, 2, { enclosing: [2, 0, 5, 1] }),
          def(ts.reportsNotifier, 3, { enclosing: [3, 2, 3, 30] }),
          ref(ts.mailer, 3, 0),
          ref(ts.reportsNotifier, 4),
          ref(ts.send, 4, 0),
          ...reports,
        ],
      }),
      S.document({ path: 'src/caller.ts', language: 'typescript', occurrences: [] }),
    ],
  };
}

test('TypeScript: the index decides the unused member without any C# path, replacing the name-only guess', async () => {
  const p = K.makeProject({ files: TS_FILES });
  await map(p);
  const lexical = importEdge(p, 'src/orders.ts', 'src/mailer.ts');
  assert.ok(!lexical.declared_only, 'by name, `s.notifier` might be OrderService.notifier');
  assert.equal(lexical.use_evidence, 'name-only');

  S.writeIndex(join(p.dir, 'index.scip'), tsIndex());
  const r = await map(p);
  const e = importEdge(p, 'src/orders.ts', 'src/mailer.ts');
  assert.equal(e.declared_only, true);
  assert.equal(e.unused_member, 'notifier');
  assert.equal(e.member_visibility, 'public');
  assert.equal(e.unused_evidence, 'semantic');
  assert.ok(!e.use_evidence, 'the name-only evidence is replaced, not merged');
  assert.deepEqual(e.names, ['Mailer'], 'the import edge keeps its own facts');
  assert.equal(e.label, 'observed');
  assert.ok(!importEdge(p, 'src/reports.ts', 'src/mailer.ts').declared_only, 'the class that reads its member is not reported');
  assert.equal(moduleAttrs(p, 'src/orders.ts').parse_quality, 'semantic');
  assert.equal(r.scip.covered, 4);
  const cov = r.coverage.find((c) => c.language === 'typescript');
  assert.equal(cov?.quality, 'semantic');
});

test('TypeScript: a write is not a read, a read elsewhere is, and the index overrules the lexical verdict both ways', async () => {
  const p = K.makeProject({ files: TS_FILES });
  const write = [{ range: [4, 4, 12], symbol: ts.ordersNotifier, roles: S.ROLE.WriteAccess }];
  S.writeIndex(join(p.dir, 'index.scip'), tsIndex({ orders: write }));
  await map(p);
  assert.equal(importEdge(p, 'src/orders.ts', 'src/mailer.ts').declared_only, true, 'write-only keeps it unused');

  // The source text shows no read of the member (the lexical verdict would be declared-only once `s` is typed away), the index does.
  const quiet = { ...TS_FILES, 'src/caller.ts': 'export const x = 1;\n' };
  const q = K.makeProject({ files: quiet });
  await map(q);
  assert.equal(importEdge(q, 'src/orders.ts', 'src/mailer.ts').declared_only, true, 'lexically unused');
  const read = [{ range: [4, 4, 12], symbol: ts.ordersNotifier, roles: S.ROLE.ReadAccess }];
  S.writeIndex(join(q.dir, 'index.scip'), tsIndex({ orders: read }));
  await map(q);
  const e = importEdge(q, 'src/orders.ts', 'src/mailer.ts');
  assert.ok(!e.declared_only, 'a read the compiler resolved is a use');
  assert.ok(!e.unused_evidence);
});

test('TypeScript: a constructor parameter property is found by its type-definition relationship; a type used elsewhere keeps the module in use', async () => {
  const files = {
    'src/mailer.ts': TS_MAILER,
    'src/orders.ts': "import { Mailer } from './mailer';\n\nexport class OrderService {\n  constructor(private readonly mailer: Mailer) {}\n}\n",
  };
  const m = tsSym('orders.ts', 'OrderService#', 'mailer.');
  const index = (extra = []) => ({
    documents: [
      S.document({ path: 'src/mailer.ts', language: 'typescript', occurrences: [def(ts.mailer, 0)] }),
      S.document({
        path: 'src/orders.ts',
        language: 'typescript',
        occurrences: [{ range: [0, 9, 15], symbol: ts.mailer, roles: IMPORT }, def(ts.orders, 2, { enclosing: [2, 0, 6, 1] }), def(m, 3), ref(ts.mailer, 3, 0), ...extra],
        symbols: [{ symbol: m, kind: S.KIND.Property, relationships: [{ symbol: ts.mailer, typeDefinition: true }] }],
      }),
    ],
  });
  const p = K.makeProject({ files });
  S.writeIndex(join(p.dir, 'index.scip'), index());
  await map(p);
  const e = importEdge(p, 'src/orders.ts', 'src/mailer.ts');
  assert.equal(e.declared_only, true);
  assert.equal(e.unused_member, 'mailer');
  assert.equal(e.member_visibility, 'public', 'the index does not state visibility: unknown is treated as public');

  // The same type mentioned where nothing is stored (a local) is a use of the module.
  S.writeIndex(join(p.dir, 'index.scip'), index([{ range: [5, 4, 10], symbol: ts.mailer, roles: 0 }]));
  await map(p);
  assert.ok(!importEdge(p, 'src/orders.ts', 'src/mailer.ts').declared_only);
});

test('Python: a parameter stored on self is the member\'s type, and a stored-only parameter does not count as a use', async () => {
  const files = {
    'shop/repo.py': 'class OrderRepo:\n    def save(self):\n        pass\n',
    'shop/orders.py': 'from shop.repo import OrderRepo\n\n\nclass OrderService:\n    def __init__(self, repo: OrderRepo):\n        self._repo = repo\n',
  };
  const py = (...d) => `scip-python python app 1.0.0 shop/${d.join('')}`;
  const repo = py('repo/', 'OrderRepo#');
  const orders = py('orders/', 'OrderService#');
  const attr = py('orders/', 'OrderService#', '_repo.');
  const index = (extra = []) => ({
    documents: [
      S.document({ path: 'shop/repo.py', language: 'python', occurrences: [def(repo, 0, { enclosing: [0, 0, 2, 12] })] }),
      S.document({
        path: 'shop/orders.py',
        language: 'python',
        occurrences: [
          { range: [0, 22, 31], symbol: repo, roles: IMPORT },
          def(orders, 3, { enclosing: [3, 0, 5, 24] }),
          def('local 1', 4, { enclosing: [4, 15, 4, 40] }),
          ref(repo, 4, 0),
          { range: [5, 13, 18], symbol: attr, roles: D | S.ROLE.WriteAccess },
          { range: [5, 21, 25], symbol: 'local 1', roles: S.ROLE.ReadAccess },
          ...extra,
        ],
        symbols: [{ symbol: 'local 1', kind: 37 }],
      }),
    ],
  });
  const p = K.makeProject({ files });
  S.writeIndex(join(p.dir, 'index.scip'), index());
  await map(p);
  const e = importEdge(p, 'shop/orders.py', 'shop/repo.py');
  assert.equal(e.declared_only, true);
  assert.equal(e.unused_member, '_repo');
  assert.equal(e.member_visibility, 'private');
  assert.equal(e.unused_evidence, 'semantic');

  // The parameter is also used (not only stored): the dependency is live.
  S.writeIndex(join(p.dir, 'index.scip'), index([{ range: [6, 8, 12], symbol: 'local 1', roles: S.ROLE.ReadAccess }]));
  await map(p);
  assert.ok(!importEdge(p, 'shop/orders.py', 'shop/repo.py').declared_only, 'a read of the parameter on another line is not a store');
});

// scip-dotnet writes no access roles and names its documents "C#"; the rules below must hold then.
const PLACE_WRITES = 'namespace Shop\n{\n    public class OrderService\n    {\n        [Inject] public Mailer Notifier { get; set; }\n        public void Place() { Notifier = null; }\n    }\n}\n';
const PLACE_READS = 'namespace Shop\n{\n    public class OrderService\n    {\n        [Inject] public Mailer Notifier { get; set; }\n        public void Place() { Notifier.Send(); }\n    }\n}\n';
/** The OrderService document as scip-dotnet writes it: no roles but Definition, language "C#". */
const ordersDoc = (occurrences, symbols = []) => S.document({
  path: 'Shop/OrderService.cs', language: 'C#', symbols,
  occurrences: [def(sy.orders, 2), def(sy.ordersNotifier, 4), ref(sy.mailer, 4, 0), def(sy.place, 5), ...occurrences],
});
const withOrders = (doc, more = []) => {
  const base = indexBytes();
  return { ...base, documents: [base.documents[0], doc, ...base.documents.slice(2), ...more] };
};

test('without access roles, a member followed by `=` is written; any other occurrence is a read', async () => {
  const at = { range: [5, 30, 38], symbol: sy.ordersNotifier, roles: 0 };
  const written = K.makeProject({ files: { ...FILES, 'Shop/OrderService.cs': PLACE_WRITES } });
  S.writeIndex(join(written.dir, 'index.scip'), withOrders(ordersDoc([at])));
  await map(written);
  assert.equal(importEdge(written, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, true, '`Notifier = null` is a write');
  const read = K.makeProject({ files: { ...FILES, 'Shop/OrderService.cs': PLACE_READS } });
  S.writeIndex(join(read.dir, 'index.scip'), withOrders(ordersDoc([at])));
  await map(read);
  assert.ok(!importEdge(read, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only, '`Notifier.Send()` is a read');
});

test('a serializer attribute on a member is a read by reflection; an injection attribute is not', async () => {
  const attribute = (name) => ({ range: [4, 9, 15], symbol: `scip-dotnet nuget Lib 1.0.0.0 Lib/${name}Attribute#\`.ctor\`().`, roles: 0 });
  for (const [name, unused] of [['JsonProperty', false], ['Inject', true], ['Dependency', true]]) {
    const p = K.makeProject({ files: FILES });
    S.writeIndex(join(p.dir, 'index.scip'), withOrders(ordersDoc([attribute(name)])));
    await map(p);
    assert.equal(Boolean(importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only), unused, name);
  }
});

test('a member read through an interface it implements is read', async () => {
  const iface = S.sym('Shop', 'IOrders');
  const ifaceNotifier = S.sym('Shop', 'IOrders', 'Notifier.');
  const files = { ...FILES, 'Shop/IOrders.cs': 'namespace Shop\n{\n    public interface IOrders\n    {\n        Mailer Notifier { get; }\n    }\n}\n' };
  const ifaceDoc = (reads) => S.document({ path: 'Shop/IOrders.cs', language: 'C#', occurrences: [def(iface, 2), def(ifaceNotifier, 4), ...reads] });
  const implementing = [{ symbol: sy.orders, kind: S.KIND.Class, relationships: [{ symbol: iface, implementation: true }] }];
  for (const [reads, unused] of [[[], true], [[ref(ifaceNotifier, 5, 0)], false]]) {
    const p = K.makeProject({ files });
    S.writeIndex(join(p.dir, 'index.scip'), withOrders(ordersDoc([], implementing), [ifaceDoc(reads)]));
    await map(p);
    assert.equal(Boolean(importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only), unused, reads.length ? 'read through IOrders' : 'nobody reads IOrders.Notifier');
  }
});

test('a member a template names may be read: the index does not cover Razor views', async () => {
  const p = K.makeProject({ files: { ...FILES, 'Views/Orders/Index.cshtml': '@model Shop.OrderService\n<p>@Model.Notifier</p>\n' } });
  S.writeIndex(join(p.dir, 'index.scip'), withOrders(ordersDoc([])));
  await map(p);
  assert.ok(!importEdge(p, 'Shop/OrderService.cs', 'Shop/Mailer.cs').declared_only);
});

test('verification links with the project root: a supplied index reaches the before/after graphs, with no link failure (#184)', async () => {
  const p = K.makeProject({ files: FILES });
  S.writeIndex(join(p.dir, 'index.scip'), indexBytes());
  await map(p);
  const pair = await graphPair(p.ctx, { config: K.cfg({ mode: 'plan' }), worktree: p.dir, base: K.git(p.dir, 'rev-parse', 'HEAD').trim(), changes: [{ path: 'Shop/Caller.cs', status: 'M' }] });
  assert.deepEqual(pair.notes.filter((n) => /link failed/.test(n)), []);
  for (const g of [pair.before, pair.after]) {
    assert.ok(g.out('module:Shop/Caller.cs', 'REFERENCES').some((e) => e.to === 'module:Shop/ReportService.cs' && e.attrs?.via === 'scip'), 'the SCIP reference is in both graphs');
  }
});

test('verification without an index records no link failure (#184)', async () => {
  const p = K.makeProject({ files: FILES });
  await map(p);
  const pair = await graphPair(p.ctx, { config: K.cfg({ mode: 'plan' }), worktree: p.dir, base: K.git(p.dir, 'rev-parse', 'HEAD').trim(), changes: [{ path: 'Shop/Caller.cs', status: 'M' }] });
  assert.deepEqual(pair.notes.filter((n) => /link failed/.test(n)), []);
});

test('DI: an index resolves a registration to the type it names; without one the ambiguous name stays unresolved', async () => {
  const foo = (ns) => `namespace Ns.${ns}\n{\n    public class Foo { }\n}\n`;
  // `Foo` is imported by another file's `global using`, which the name path does not read (#547).
  const REG = 'public class Startup\n{\n    public void Configure(IServiceCollection services)\n    {\n        services.AddScoped<IFoo, Foo>();\n    }\n}\n';
  const p = K.makeProject({ files: { 'A/Foo.cs': foo('A'), 'B/Foo.cs': foo('B'), 'IFoo.cs': 'public interface IFoo { }\n', 'Startup.cs': REG, 'Globals.cs': 'global using Ns.B;\n' } });
  const resolves = () => p.ctx.store.all("SELECT src, dst FROM edges WHERE type = 'RESOLVES_TO'");
  const r0 = await map(p);
  assert.deepEqual(resolves(), [], 'by name alone, two Foo classes are ambiguous');
  assert.ok(r0.notices.some((n) => /di: 1 of 1 .*0 resolved semantically, 0 by name, 1 unresolved/.test(n)), JSON.stringify(r0.notices));

  const T = (ns) => S.sym(`Ns.${ns}`, 'Foo');
  const iface = S.sym('Ns', 'IFoo');
  S.writeIndex(join(p.dir, 'index.scip'), {
    documents: [
      S.document({ path: 'A/Foo.cs', occurrences: [def(T('A'), 2)] }),
      S.document({ path: 'B/Foo.cs', occurrences: [def(T('B'), 2)] }),
      S.document({ path: 'IFoo.cs', occurrences: [def(iface, 0)] }),
      S.document({ path: 'Startup.cs', occurrences: [ref(iface, 4, 0), ref(T('B'), 4, 0)] }),
    ],
  });
  await map(p);
  assert.deepEqual(resolves().map((e) => e.dst), ['class:B/Foo.cs#Foo']);
});
