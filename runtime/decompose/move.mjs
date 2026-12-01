import { fields, requireField } from '../core/observation-format.mjs';
import { scopePredicate } from '../core/scope.mjs';
import { collapseBarrels } from '../graph/barrels.mjs';
import { testSet } from '../graph/derived.mjs';
import { Graph } from '../graph/graph.mjs';
import { sharedKernelModules } from '../graph/shared-kernel.mjs';
import { buildAffinity } from './affinity.mjs';
import { ownersOfTables } from './candidates.mjs';
import { isFrontendModule } from './frontend.mjs';
import { currentGeneration, loadRecords } from './records.mjs';
import { toolingPackages } from './tooling.mjs';

const round = (n) => +n.toFixed(6);

function selectGroups(records, scenario, generation) {
  const { from, to, run_id } = scenario;
  requireField(from !== to, 'select two different saved groups');
  const pair = [from, to].map((id) => records.find((r) => r.id === id));
  for (const rec of pair) {
    requireField(rec && rec.run_id === run_id && rec.graph_generation === generation,
      'select saved groups from the same decompose run and current graph generation');
  }
  requireField(pair[0].target === pair[1].target, 'select groups with the same decomposition target');
  const owner = new Map();
  for (const rec of records.filter((r) => r.run_id === run_id && r.target === pair[0].target)) {
    for (const id of rec.candidate.modules) {
      requireField(!owner.has(id), 'ambiguous module membership in saved groups: ' + id);
      owner.set(id, rec.id);
    }
  }
  return pair;
}

function movingFiles(source, member) {
  const { units, modules } = source.candidate;
  if (units) {
    const unit = units.find((u) => u.id === member);
    requireField(unit, 'select a whole build unit or file unit by its saved id in the source group');
    const members = new Set(modules);
    requireField(unit.files.length && unit.files.every((file) => members.has(file)), 'build unit membership is inconsistent, rerun decompose');
    return [...unit.files].sort();
  }
  requireField(modules.includes(member), 'module is absent from the source group, check decompose show');
  return [member];
}

function measures(members, imports, writers, affinity) {
  const inbound = [];
  const outbound = [];
  for (const edge of imports) {
    const from = members.has(edge.from);
    const to = members.has(edge.to);
    if (from !== to) (from ? outbound : inbound).push(edge);
  }
  const tables = writers.filter((t) => t.modules.some((m) => members.has(m)) && t.modules.some((m) => !members.has(m)));
  let internal = 0;
  let external = 0;
  const links = [];
  for (const { a, b, w } of affinity.edges) {
    const from = members.has(a);
    const to = members.has(b);
    if (!from && !to) continue;
    if (from && to) internal += w;
    else external += w;
    links.push({ a, b, weight: w, internal: from && to });
  }
  return {
    inbound: inbound.length, outbound: outbound.length, shared_writers: writers.length ? tables.length : null,
    cohesion: internal + external ? round(internal / (internal + external)) : null,
    evidence: { inbound, outbound, shared_tables: tables, affinity: links },
  };
}

export function compareMove(ctx, scenario, weights, sharedKernel) {
  fields(scenario, ['version', 'graph_generation', 'run_id', 'from', 'to', 'member'], 'move scenario');
  const gen = currentGeneration(ctx);
  requireField(scenario.version === 1 && gen > 0 && scenario.graph_generation === gen, 'use scenario version 1 and the current graph generation');
  requireField(typeof scenario.run_id === 'string' && scenario.run_id.length, 'set run_id from the saved decomposition record');
  const pair = selectGroups(loadRecords(ctx), scenario, gen);
  const moved = movingFiles(pair[0], scenario.member);
  const raw = Graph.fromStore(ctx.store);
  const tests = testSet(raw);
  const tooling = toolingPackages(raw, tests);
  const { ids: excluded } = sharedKernelModules(raw, sharedKernel);
  const inScope = scopePredicate(raw, pair[0].scope?.entries ?? []);
  const graph = collapseBarrels(raw);
  const front = pair[0].target === 'frontend';
  const modules = graph.nodes('module').filter((n) => !tests.has(n.id) && !n.attrs.placeholder
    && !tooling.modules.has(n.id) && inScope(n) && isFrontendModule(graph, n) === front).map((n) => n.id);
  const eligible = new Set(modules);
  for (const rec of pair) requireField(rec.candidate.modules.every((id) => eligible.has(id)), 'saved member missing from target graph, rerun map and decompose');
  const affinity = buildAffinity(graph, { modules: modules.filter((id) => !excluded.has(id)), weights, importGraph: raw });
  const imports = graph.edges('IMPORTS').filter((e) => graph.node(e.from)?.type === 'module' && graph.node(e.to)?.type === 'module' &&
    !tests.has(e.from) && !tests.has(e.to) && e.attrs.via !== 'namespace' && e.attrs.confidence !== 'low' && !e.attrs.low)
    .map(({ from, to }) => ({ from, to }));
  const writers = [];
  for (const [table, users] of ownersOfTables(graph, new Map())) {
    const writing = [...users].filter(([, mode]) => mode === 'w').map(([id]) => id).sort();
    if (writing.length) writers.push({ table, modules: writing });
  }
  const groups = pair.map((rec) => {
    const members = new Set(rec.candidate.modules);
    const before = measures(members, imports, writers, affinity);
    for (const m of moved) {
      if (rec.id === scenario.from) members.delete(m);
      else members.add(m);
    }
    const after = measures(members, imports, writers, affinity);
    const delta = {};
    for (const key of ['inbound', 'outbound', 'shared_writers', 'cohesion']) {
      delta[key] = before[key] === null || after[key] === null ? null : round(after[key] - before[key]);
    }
    return { id: rec.id, before, after, delta };
  });
  requireField(currentGeneration(ctx) === gen, 'graph changed during comparison, rerun the report');
  return { graph_generation: gen, run_id: scenario.run_id, from: scenario.from, to: scenario.to, member: scenario.member, moved, weights, groups };
}

export function moveText(r) {
  const lines = [`Move ${r.member} from ${r.from} to ${r.to} (graph ${r.graph_generation}, run ${r.run_id})`];
  for (const group of r.groups) {
    lines.push(group.id + '   before → after (delta)');
    for (const [metric, delta] of Object.entries(group.delta)) {
      lines.push(`  ${metric}  ${group.before[metric] ?? 'unmeasured'} → ${group.after[metric] ?? 'unmeasured'} (${delta ?? 'unmeasured'})`);
    }
    for (const side of ['before', 'after']) {
      const ev = group[side].evidence;
      for (const dir of ['inbound', 'outbound']) for (const edge of ev[dir]) lines.push(`  ${side} ${dir}  ${edge.from} → ${edge.to}`);
      for (const t of ev.shared_tables) lines.push(`  ${side} shared  ${t.table}  ${t.modules.join(', ')}`);
      for (const link of ev.affinity) lines.push(`  ${side} ${link.internal ? 'internal' : 'external'} affinity  ${link.a} ↔ ${link.b}  ${link.weight}`);
    }
  }
  return lines.join('\n');
}
