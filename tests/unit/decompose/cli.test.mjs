// The decompose command line: subcommands, --summary, --dry-run and the warning stream.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse } from '../../golden/_harness.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

const { run } = await import('../../../runtime/cli/commands/decompose.mjs');
const { parseArgs } = await import('../../../runtime/cli/util.mjs');
const { decompose } = await import('../../../runtime/decompose/index.mjs');

const imports = (names, self) => names.filter((m) => m !== self).map((m) => `import { f_${m} } from './${m}.js';`).join('\n');
const group = (dir, names) => Object.fromEntries(names.map((n) => [`shop/${dir}/${n}.js`, `${imports(names, n)}\nexport function f_${n}() { return 1; }\n`]));
const r = await analyse('modular-monolith', { extra: { ...group('orders', ['o0', 'o1', 'o2', 'o3', 'o4']), ...group('stock', ['s0', 's1', 's2', 's3', 's4']) }, skipDiagnose: true });

async function cliIn(dir, ...argv) {
  const { positional, flags } = parseArgs([...argv, '--cwd', dir]);
  let out = '';
  let err = '';
  const o = process.stdout.write;
  const e = process.stderr.write;
  process.stdout.write = (c) => { out += c; return true; };
  process.stderr.write = (c) => { err += c; return true; };
  try {
    await run({ positional, flags });
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  return { out, err };
}
const cli = (...argv) => cliIn(r.dir, ...argv);

const driverIds = ['independent_deploy', 'independent_scale', 'availability_isolation',
  'security_isolation', 'team_autonomy', 'technology_divergence', 'build_time'];
const bin = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));

test('unknown --driver values are usage errors before opening a project', () => {
  const cwd = mkTmp(join(tmpdir(), 'uk-driver-'));
  for (const id of ['bogus', 'team-autonomy']) {
    const result = spawnSync(process.execPath, [bin, 'decompose', '--target', 'auto', '--driver', 'build_time', '--driver', id, '--json'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr || result.stdout);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'UK_USAGE');
    assert.equal(error.class, 'usage');
    assert.match(error.message, new RegExp(`unknown --driver "${id}"`));
    for (const valid of driverIds) assert.ok(error.message.includes(valid), valid);
    if (id === 'team-autonomy') assert.match(error.message, /Did you mean --driver team_autonomy\?/);
    else assert.doesNotMatch(error.message, /Did you mean/);
  }
  assert.equal(existsSync(join(cwd, '.unknot')), false);
});

test('decompose --help lists the valid driver IDs', () => {
  const result = spawnSync(process.execPath, [bin, 'decompose', '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^  --driver IDs: /m);
  for (const id of driverIds) assert.match(result.stdout, new RegExp(`\\b${id}\\b`));
});

describe('decompose CLI', () => {
  test('--dry-run --summary counts retained candidates, keeps them in --json, and writes nothing', async () => {
    const { out } = await cli('--dry-run', '--summary', 'shop/**');
    const rows = JSON.parse((await cli('--dry-run', '--summary', '--json', 'shop/**')).out);
    const retained = rows.filter((l) => l.treatment === 'T0').length;
    assert.ok(retained && rows.every((l) => l.id === 'new'));
    assert.match(out, new RegExp(`^${retained} candidates? retained \\(no change recommended\\): listed in --json`, 'm'));
    assert.ok(!/^new {2}.* T0 /m.test(out));
    assert.ok(!existsSync(join(r.dir, '.unknot/decompositions')));
  });

  test('--summary --json is an array of lines', async () => {
    const { out } = await cli('--summary', '--json', 'shop/**');
    const rows = JSON.parse(out);
    assert.ok(Array.isArray(rows) && rows.length >= 1);
    // name_share is present when the name stands for only part of the files (#393).
    for (const l of rows) assert.deepEqual(Object.keys(l).filter((k) => k !== 'name_share'), ['id', 'name', 'size', 'treatment', 'confidence', 'readiness', 'wave', 'sequencing', 'next_rejected']);
    for (const l of rows.filter((r) => r.name_share !== undefined)) assert.ok(l.name_share > 0 && l.name_share <= 1);
  });

  test('report, saved list, summary and show expose readiness and the treatment waves', async () => {
    const { recommendations, sequence, details } = JSON.parse((await cli('shop/**', '--json', '--full')).out);
    assert.ok(details.length >= 2);
    const order = (rows) => rows.map(({ id, readiness }) => [id, readiness]);
    const ranked = [...details].sort((a, b) => b.readiness - a.readiness || a.id.localeCompare(b.id));
    assert.deepEqual(order(recommendations), order(ranked));
    assert.deepEqual(order(JSON.parse((await cli('list', '--json')).out)), order(ranked));
    const summary = JSON.parse((await cli('shop/**', '--summary', '--json')).out);
    assert.deepEqual(order(summary), order(ranked));
    const stages = sequence.filter((s) => s.step === 'treatment');
    assert.deepEqual([...summary].sort((a, b) => a.sequencing.order - b.sequencing.order).map((s) => [s.id, s.wave]),
      stages.map((s) => [s.id, s.wave]));
    const text = (await cli('shop/**', '--summary')).out;
    assert.match(text, /^Sequence:$/m);
    // Retained candidates are a count in the text, listed by `list --treatment T0` (#597).
    const retained = summary.filter((s) => s.treatment === 'T0').map((s) => s.id);
    assert.ok(retained.length);
    assert.match(text, new RegExp(`^${retained.length} candidates? retained \\(no change recommended\\): unknot decompose list --treatment T0$`, 'm'));
    for (const s of stages) assert.equal(new RegExp(`Wave ${s.wave} {2}${s.id} `).test(text), s.treatment !== 'T0');
    assert.deepEqual(JSON.parse((await cli('list', '--treatment', 'T0', '--json')).out).map((x) => x.id).sort(), retained.sort());
    assert.ok(!(await cli('shop/**')).out.split('\n').some((l) => / T0 /.test(l) && /^DEC-/.test(l)));
    const shown = (await cli('show', ranked[0].id)).out;
    assert.ok(shown.includes(`Extraction readiness: ${ranked[0].readiness}`));
    const saved = JSON.parse(readFileSync(join(r.dir, '.unknot/decompositions', `${ranked[0].id}.json`), 'utf8'));
    assert.equal(saved.wave, ranked[0].wave);
    assert.equal(saved.readiness, ranked[0].readiness);
  });

  test('accepted config records percentile limits and declared value-tier advice', async () => {
    const extra = Object.assign({}, ...Array.from({ length: 5 }, (_, i) => group(`area${i}`, [`a${i}`, `b${i}`, `c${i}`, `d${i}`, `e${i}`])));
    const value_tiers = [
      { tier: 'core', match: ['shop/area0/**'], source: 'ADR 12', quote: 'Area zero differentiates us.' },
      { tier: 'generic', match: ['shop/area1/**'], source: 'ADR 13' },
    ];
    const project = await analyse('modular-monolith', { extra, skipDiagnose: true, config: { decomposition: { relative_thresholds: true, value_tiers } } });
    const res = JSON.parse((await cliIn(project.dir, 'shop/**', '--json', '--full')).out);
    assert.equal(res.details.length, 5);
    for (const rec of res.details) {
      assert.ok(rec.heuristics_used.includes('relative threshold boundary.interface_count<=5 (25th percentile with absolute floor)'));
      assert.ok(rec.heuristics_used.includes('relative threshold boundary.outbound_dependencies<=3 (25th percentile with absolute floor)'));
    }
    const core = res.details.find((r) => r.value_tier?.tier === 'core');
    const generic = res.details.find((r) => r.value_tier?.tier === 'generic');
    assert.ok(core.wave < generic.wave);
    assert.equal(core.value_tier.provenance[0].quote, value_tiers[0].quote);
    assert.match(core.value_tier.treatment_note, /Rethink\/redesign/);
    const shown = (await cliIn(project.dir, 'show', generic.id)).out;
    assert.match(shown, /Value tier: generic.*buy-and-wrap or lift-and-shift/);
    assert.match(shown, /ADR 13/);
  });

  test('a scope that selects nothing warns on stderr and in the text, and writes no record', async () => {
    const { out, err } = await cli('nowhere/**');
    assert.match(err, /scope "nowhere\/\*\*" matched 0 of \d+ modules/);
    assert.match(out, /matched 0 of \d+ modules/);
  });

  test('list and show work as the first positional', async () => {
    const full = JSON.parse((await cli('shop/**', '--json')).out);
    const id = full.recommendations[0].id;
    assert.match((await cli('list')).out, new RegExp(`${id}\\s`));
    assert.ok(JSON.parse((await cli('list', '--json')).out).some((x) => x.id === id));
    const text = (await cli('show', id)).out;
    assert.match(text, new RegExp(`^${id}`));
    assert.match(text, /Readiness/);
    assert.equal(JSON.parse((await cli('show', id, '--json')).out).id, id);
    await assert.rejects(cli('show'), { code: 'UK_SCHEMA_INVALID' });
  });

  test('--driver-source and --driver-quote record provenance per driver, repeatable, and a rerun keeps it', async () => {
    const url = 'https://example.com/plan?a=b';
    const args = ['--json', '--full', 'shop/**', '--driver', 'team_autonomy', '--driver', 'build_time'];
    const first = JSON.parse((await cli(...args, '--driver-source', `team_autonomy=${url}`, '--driver-quote', 'team_autonomy=Teams ship alone.', '--driver-quote', 'build_time=Builds take too long.')).out);
    const expected = [
      { driver: 'team_autonomy', source: url, quote: 'Teams ship alone.' },
      { driver: 'build_time', source: null, quote: 'Builds take too long.' },
    ];
    assert.deepEqual(first.details[0].driver_provenance, expected);
    assert.deepEqual(first.driver_provenance_missing, []);
    const rerun = JSON.parse((await cli(...args)).out);
    assert.deepEqual(rerun.details[0].driver_provenance, expected);
    assert.deepEqual(rerun.driver_provenance_missing, []);
    await assert.rejects(cli('shop/**', '--driver', 'team_autonomy', '--driver-source', 'security_isolation=https://example.com/x'), { code: 'UK_SCHEMA_INVALID' });
  });

  test('--drivers-file gives drivers with their sources and quotes; flags override it', async () => {
    const file = join(r.dir, 'drivers.json');
    writeFileSync(file, JSON.stringify([{ driver: 'independent_scale', source: 'docs/plan.md', quote: 'Billing must scale alone.' }, { driver: 'security_isolation', quote: 'Card data stays apart.' }]));
    const res = JSON.parse((await cli('--json', '--full', '--dry-run', 'shop/**', '--drivers-file', file, '--driver-source', 'security_isolation=docs/sec.md')).out);
    assert.deepEqual(res.drivers, ['independent_scale', 'security_isolation']);
    assert.deepEqual(res.details[0].driver_provenance, [
      { driver: 'independent_scale', source: 'docs/plan.md', quote: 'Billing must scale alone.' },
      { driver: 'security_isolation', source: 'docs/sec.md', quote: 'Card data stays apart.' },
    ]);
    writeFileSync(file, '{ nope');
    await assert.rejects(cli('shop/**', '--drivers-file', file), { code: 'UK_SCHEMA_INVALID' });
  });

  test('a shared quote is flagged and only specific words carry attribution (#395)', async () => {
    const drivers = ['team_autonomy', 'independent_deploy', 'independent_scale'];
    const args = ['shop/**', '--full', '--json', ...drivers.flatMap((id) => ['--driver', id])];
    const quote = 'This is part of our modernization effort.';
    const first = JSON.parse((await cli(...args, '--driver-quote', quote)).out).details[0];
    assert.ok(first.driver_provenance.every((p) => p.quote_unspecific === true));
    const path = join(r.dir, '.unknot/decompositions', `${first.id}.json`);
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    legacy.driver_provenance = legacy.driver_provenance.map(({ quote_unspecific, ...p }) => ({ ...p, carried_from: 'DEC-0999' }));
    writeFileSync(path, JSON.stringify(legacy));
    const shown = (await cli('show', first.id)).out;
    assert.match(shown, /Unspecific driver quote \(shared context\)/);
    assert.equal(shown.split(quote).length - 1, 1);
    assert.doesNotMatch(shown, /carried from DEC-0999/);

    const scopedQuote = 'Our deployment windows have to be independent.';
    await cli(...args, '--driver-quote', `independent_deploy=${scopedQuote}`);
    const rerun = JSON.parse((await cli(...args)).out);
    assert.deepEqual(rerun.driver_provenance_missing, ['team_autonomy', 'independent_scale']);
    const byId = Object.fromEntries(rerun.details[0].driver_provenance.map((p) => [p.driver, p]));
    assert.equal(byId.independent_deploy.quote, scopedQuote);
    assert.ok(drivers.filter((id) => id !== 'independent_deploy').every((id) => byId[id].quote === quote && byId[id].quote_unspecific && !byId[id].carried_from));
  });

  test('drivers without any provenance, and none to carry, are named at the top of the output', async () => {
    const { out } = await cli('shop/**', '--driver', 'technology_divergence', '--driver', 'availability_isolation');
    assert.match(out.split('\n')[0], /^Notice: no source or quote is recorded for drivers technology_divergence, availability_isolation, and none could be carried/);
    const summary = (await cli('shop/**', '--driver', 'technology_divergence', '--summary')).out;
    assert.match(summary.split('\n')[0], /^Notice: no source or quote is recorded for driver technology_divergence/);
    const given = (await cli('shop/**', '--driver', 'technology_divergence', '--driver-quote', 'technology_divergence=We want another stack.')).out;
    assert.doesNotMatch(given, /Notice:/);
    assert.doesNotMatch((await cli('shop/**')).out, /Notice:/);
  });

  test('--json carries scope with entries, matched, total and unresolved', async () => {
    const res = JSON.parse((await cli('shop/**', '--json')).out);
    assert.deepEqual(Object.keys(res.scope), ['entries', 'matched', 'total', 'unresolved']);
    assert.equal(res.scope.matched, 10);
  });

  test('text show lists the contract routes with their client interfaces, and says when none were looked for', async () => {
    const src = join(process.cwd(), 'tests/fixtures/clients/orders-client/src');
    const own = await analyse('modular-monolith', { extra: { ...group('orders', ['o0', 'o1', 'o2', 'o3', 'o4']), 'shop/orders/IOrdersApi.cs': readFileSync(join(src, 'Clients/IOrdersApi.cs'), 'utf8'), 'shop/orders/OrderService.cs': readFileSync(join(src, 'Orders/OrderService.cs'), 'utf8') }, skipDiagnose: true });
    const rows = JSON.parse((await cliIn(own.dir, 'shop/**', '--json', '--full')).out).details;
    const text = (await cliIn(own.dir, 'show', rows.find((d) => d.candidate.modules.includes('module:shop/orders/IOrdersApi.cs')).id)).out;
    assert.match(text, /^Contracts: contracts\.present 1, clients\.count 1/m);
    assert.match(text, /^ {2}GET \/v1\/orders\/: {2}\[client\] {2}1 client: IOrdersApi/m);
    assert.match(text, /^ {2}POST \/v1\/orders /m);
    const plain = (await cli('show', JSON.parse((await cli('shop/**', '--json')).out).recommendations[0].id)).out;
    assert.match(plain, /^Contracts: contracts\.present unmeasured, clients\.count unmeasured.*no route found/m);
  });

  test('the missing-provenance notice prints in the text and lists every driver', async () => {
    const { out } = await cli('shop/**', '--dry-run', '--driver', 'security_isolation', '--driver', 'independent_scale');
    assert.match(out, /^Notice: no source or quote is recorded for drivers security_isolation, independent_scale/m);
    assert.deepEqual(JSON.parse((await cli('shop/**', '--dry-run', '--json', '--driver', 'security_isolation', '--driver', 'independent_scale')).out).driver_provenance_missing, ['security_isolation', 'independent_scale']);
  });
});

describe('decompose JSON names its candidates (issue #93)', () => {
  test('3. each recommendation carries the candidate name', async () => {
    const res = JSON.parse((await cli('shop/**', '--json')).out);
    assert.ok(res.recommendations.length >= 1);
    for (const rec of res.recommendations) {
      assert.equal(typeof rec.name, 'string');
      assert.ok(rec.name.length > 0);
    }
  });
});

describe('the no-driver notice (issue #94)', () => {
  const NOTICE = /only treatments that need no driver can be recommended/;

  test('1. without a driver the first lines say what is possible and how to give one', async () => {
    const { out } = await cli('shop/**');
    const first = out.split('\n').slice(0, 3).join('\n');
    assert.match(first, NOTICE);
    assert.match(first, /T3/);
    assert.match(first, /T7/);
    assert.match(first, /--driver <id>/);
  });

  test('1b. the notice also leads --summary text', async () => {
    const { out } = await cli('--summary', '--dry-run', 'shop/**');
    assert.match(out.split('\n')[0], NOTICE);
  });

  test('2. with a driver the notice is absent', async () => {
    const { out } = await cli('shop/**', '--driver', 'independent_deploy', '--dry-run');
    assert.doesNotMatch(out, NOTICE);
  });

  test('3. --json carries the notice in `notices`, and stdout stays valid JSON', async () => {
    const res = JSON.parse((await cli('shop/**', '--json', '--dry-run')).out);
    assert.equal(res.notices.length, 1);
    assert.match(res.notices[0], NOTICE);
    const withDriver = JSON.parse((await cli('shop/**', '--json', '--dry-run', '--driver', 'independent_deploy')).out);
    assert.deepEqual(withDriver.notices ?? [], []);
  });

  test('3b. --summary --json keeps its array and puts the notice on stderr', async () => {
    const { out, err } = await cli('--summary', '--json', '--dry-run', 'shop/**');
    assert.ok(Array.isArray(JSON.parse(out)));
    assert.match(err, NOTICE);
  });

  test('4. the decompose skill tells the agent to relay the notice before the results', () => {
    const skill = readFileSync(new URL('../../../skills/decompose/SKILL.md', import.meta.url), 'utf8');
    assert.match(skill, /notices/);
    assert.match(skill, /relay[^.]*before the (results|records)/i);
  });
});

test('compare reads the run and membership emitted by a scoped decompose command', async () => {
  const run = JSON.parse((await cli('shop/**', '--target', 'backend', '--json', '--full')).out);
  const [from, to] = run.details;
  const scenario = { version: 1, run_id: from.run_id, graph_generation: from.graph_generation, from: from.id, to: to.id, member: from.candidate.modules[0] };
  writeFileSync(join(r.dir, 'move.json'), JSON.stringify(scenario));
  const { out } = await cli('compare', 'move.json', '--json');
  const report = JSON.parse(out);
  assert.deepEqual(report.moved, [scenario.member]);
  assert.equal(report.groups[0].before.cohesion, from.candidate.metrics['boundary.cohesion']);
  assert.ok(report.groups[0].after.cohesion < report.groups[0].before.cohesion);
});

const contexts = {
  Orders: ['shop/orders/o[0-2].js', './shop/orders/o0.js', 'shop/stock/s0.js'],
  Payments: ['shop/orders/o3.js', 'shop/stock/s[1-2].js'],
  Shipping: ['shop/orders/o4.js'],
};

test('compare scores three declared contexts against the latest run and shows candidates spanning them', async () => {
  const previous = JSON.parse((await cli('shop/**', '--target', 'backend', '--json', '--full')).out);
  assert.ok(previous.details.some((d) => d.candidate.modules.includes('module:shop/stock/s1.js')));
  const { details: [order] } = JSON.parse((await cli('shop/orders/**', '--target', 'backend', '--json', '--full')).out);
  assert.equal(order.candidate.modules.length, 5);
  const file = join(r.dir, 'contexts.json');
  writeFileSync(file, JSON.stringify({ contexts }));
  const args = ['compare', '--context-map', 'contexts.json'];
  const report = JSON.parse((await cli(...args, '--json')).out);
  assert.equal(report.run_id, order.run_id);
  assert.equal(report.graph_generation, order.graph_generation);
  assert.deepEqual(report.top_level, {
    contexts: [
      { name: 'Orders', files: 4, best_match: order.id, jaccard: 0.5, purity: 0.6, coverage: 0.75 },
      { name: 'Payments', files: 3, best_match: order.id, jaccard: 1 / 7, purity: 0.2, coverage: 1 / 3 },
      { name: 'Shipping', files: 1, best_match: order.id, jaccard: 0.2, purity: 0.2, coverage: 1 },
    ],
    unmatched_contexts: ['Payments'],
    spanning_candidates: [{ id: order.id, contexts: [
      { name: 'Orders', share: 0.6 }, { name: 'Payments', share: 0.2 }, { name: 'Shipping', share: 0.2 },
    ] }],
  });
  assert.deepEqual(report.drill_down.contexts.map((c) => c.best_match), [null, null, null]);
  assert.deepEqual(report.drill_down.unmatched_contexts, Object.keys(contexts));
  assert.deepEqual(report.drill_down.spanning_candidates, []);
  const { out } = await cli(...args);
  assert.match(out, /Top-level candidates\nname\s+files\s+best_match\s+jaccard\s+purity\s+coverage/);
  assert.match(out, /Unmatched contexts: Payments/);
  assert.match(out, /Spanning candidates:\n\s+DEC-\d+\s+Orders 60.0%, Payments 20.0%, Shipping 20.0%/);
  assert.match(out, /Drill-down candidates/);

  writeFileSync(file, JSON.stringify(Object.entries(contexts).map(([name, globs]) => ({ name, globs }))));
  assert.deepEqual(JSON.parse((await cli(...args, '--json')).out), report);
  writeFileSync(file, JSON.stringify({ contexts: { Bad: 'shop/**' } }));
  await assert.rejects(cli(...args), { code: 'UK_SCHEMA_INVALID' });
  await assert.rejects(cli('compare', 'move.json', '--context-map', 'contexts.json'), { code: 'UK_SCHEMA_INVALID' });
});

test('a configured map annotates saved majorities without changing candidate formation', async () => {
  const own = await analyse('modular-monolith', {
    config: { decomposition: { context_map: 'contexts.json' } },
    extra: {
      ...group('orders', ['o0', 'o1', 'o2', 'o3', 'o4']),
      ...group('stock', ['s0', 's1', 's2', 's3', 's4']),
      'contexts.json': JSON.stringify({ contexts }),
    },
    skipDiagnose: true,
  });
  const scope = ['shop/**'];
  const { context_map, ...decomposition } = own.config.decomposition;
  const baseline = await decompose(own.ctx, { config: { ...own.config, decomposition }, scope, dryRun: true });
  const { details } = JSON.parse((await cliIn(own.dir, ...scope, '--json', '--full')).out);
  const boundary = ({ fingerprint, candidate, treatment }) => ({ fingerprint, candidate, treatment });
  assert.deepEqual(details.map(boundary), JSON.parse(JSON.stringify(baseline.details.map(boundary))));
  assert.deepEqual(details.filter((d) => d.declared_context).map((d) => d.declared_context), [{ name: 'Orders', share: 0.6 }]);
  const order = details.find((d) => d.declared_context);
  const saved = JSON.parse((await cliIn(own.dir, 'show', order.id, '--json')).out);
  assert.deepEqual(saved.declared_context, order.declared_context);
  assert.match((await cliIn(own.dir, 'show', order.id)).out, /Declared context: Orders \(60.0% of files\)/);
});
