import { resolveScope } from '../core/scope.mjs';
import { stronglyConnectedIds } from '../graph/algorithms.mjs';
import { moduleOf } from './affinity.mjs';

const tierNotes = {
  core: 'Rethink/redesign the core capability as part of the selected treatment.',
  generic: 'Prefer buy-and-wrap or lift-and-shift when carrying out the selected treatment.',
  supporting: 'Use the selected treatment to support the core capabilities.',
};

export function valueTierMatcher(graph, declarations = []) {
  const areas = declarations.flatMap(({ tier, match, source = null, quote = null }) => {
    const scope = resolveScope(graph, match);
    return scope.all ? [] : [{ tier, match, source, quote, ids: scope.ids }];
  });
  return (modules) => {
    const matches = new Map();
    for (const { ids, ...area } of areas) {
      const covered = modules.filter((m) => ids.has(m));
      if (!covered.length) continue;
      if (!matches.has(area.tier)) matches.set(area.tier, { modules: new Set(), provenance: [] });
      const entry = matches.get(area.tier);
      for (const m of covered) entry.modules.add(m);
      entry.provenance.push({ match: area.match, source: area.source, quote: area.quote });
    }
    const majority = [...matches].filter(([, entry]) => entry.modules.size > modules.length / 2);
    if (majority.length !== 1) return null;
    const [[tier, { modules: covered, provenance }]] = majority;
    return { tier, matched: covered.size, provenance, treatment_note: tierNotes[tier] };
  };
}

const priority = (a, b) => Number(a.record.value_tier?.tier === 'generic') - Number(b.record.value_tier?.tier === 'generic')
  || Number(a.shared) - Number(b.shared) || b.pain - a.pain || a.ref.localeCompare(b.ref);

/** Apply dependency waves to top-level records and return the ordered plan. */
export function sequenceCandidates(graph, records) {
  let preview = 0;
  const entries = records.filter((r) => !r.drill_down_of).map((record) => ({
    record, ref: record.id === 'new' ? `new-${++preview}` : record.id, dependencies: new Set(), consumers: new Set(), calls: false,
  }));
  if (!entries.length) return [];
  const byRef = new Map(entries.map((e) => [e.ref, e]));
  const owners = new Map();
  for (const entry of entries) {
    entry.members = new Set(entry.record.candidate.modules);
    for (const m of entry.members) {
      if (!owners.has(m)) owners.set(m, []);
      owners.get(m).push(entry);
    }
  }
  const link = (from, to, call) => {
    for (const src of owners.get(from) ?? []) {
      if (src.members.has(to)) continue;
      if (call) src.calls = true;
      for (const dst of owners.get(to) ?? []) {
        if (dst === src || dst.members.has(from)) continue;
        src.dependencies.add(dst.ref);
        dst.consumers.add(src.ref);
      }
    }
    if (call) for (const dst of owners.get(to) ?? []) {
      if (!dst.members.has(from)) dst.calls = true;
    }
  };
  for (const from of owners.keys()) {
    for (const e of graph.out(from, 'IMPORTS')) {
      if (e.attrs?.via === 'namespace' || e.attrs?.confidence === 'low' || e.attrs?.low) continue;
      link(from, e.to, false);
    }
  }
  const cache = new Map();
  for (const e of graph.edges('CALLS')) {
    const from = moduleOf(graph, e.from, cache);
    const to = moduleOf(graph, e.to, cache);
    if (from && to) link(from, to, true);
  }
  for (const entry of entries) {
    const m = entry.record.candidate.metrics;
    entry.shared = entry.consumers.size > 1;
    entry.pain = +((m['boundary.coupling'] ?? 0) * (m['module.co_change_leak'] ?? 0)).toFixed(6);
    entry.enable = [
      ...(m['boundary.shared_table_writers'] > 0 ? ['data'] : []),
      ...(entry.calls || m['runtime.cross_boundary_calls'] > 0 ? ['contracts'] : []),
    ];
  }
  const view = { out: (ref) => [...byRef.get(ref).dependencies].map((to) => ({ to })) };
  const cycles = stronglyConnectedIds(view, [...byRef.keys()].sort());
  const components = new Map(entries.map(({ ref }) => [ref, [ref]]));
  for (const cycle of cycles) for (const ref of cycle) components.set(ref, cycle);
  const groups = [...new Set(components.values())].map((refs) => {
    const members = refs.map((ref) => byRef.get(ref)).sort(priority);
    const dependencies = new Set(members.flatMap((e) => [...e.dependencies]).filter((ref) => !refs.includes(ref)).map((ref) => components.get(ref)));
    return { refs, members, dependencies };
  });
  const sequence = [];
  const completed = new Set();
  let order = 0;
  for (let wave = 1; completed.size < groups.length; wave++) {
    const ready = groups.filter((g) => !completed.has(g.refs) && [...g.dependencies].every((d) => completed.has(d)));
    ready.sort((a, b) => priority(a.members[0], b.members[0]));
    // Schedule ordinary candidates first when deferral does not violate a dependency.
    const first = ready[0].members[0];
    const batch = ready.filter(({ members: [e] }) => (e.record.value_tier?.tier === 'generic') === (first.record.value_tier?.tier === 'generic') && e.shared === first.shared);
    for (const { refs, members } of batch) {
      for (const { record, ref, pain, dependencies, enable } of members) {
        const sequencing = { ref, order: ++order, pain, depends_on: [...dependencies].sort(), enable, ...(refs.length > 1 ? { cycle: refs } : {}) };
        record.wave = wave;
        record.sequencing = sequencing;
        sequence.push({ id: ref, name: record.candidate.name, wave, treatment: record.treatment, ...sequencing });
      }
      completed.add(refs);
    }
  }
  return [
    ...sequence.filter((step) => step.enable.length).map((step) => ({ ...step, wave: 0, step: 'enable' })),
    ...sequence.map((step) => ({ ...step, step: 'treatment' })),
  ];
}
