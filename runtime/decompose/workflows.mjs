import { textBind } from '../state/dictionary-keys.mjs';
import { canonicalJSON } from '../core/canonical.mjs';
import { fields, label, list, requireField } from '../core/observation-format.mjs';
import { currentGeneration, loadRecords, supersededBy } from './records.mjs';

function timestamp(value) {
  requireField(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value), 'expected a UTC timestamp');
  const time = Date.parse(value);
  const normalized = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
  requireField(Number.isFinite(time) && new Date(time).toISOString() === normalized, 'invalid timestamp');
  return time;
}

function memberships(ctx, groups, generation) {
  const all = loadRecords(ctx);
  const members = new Map();
  requireField(groups.length && new Set(groups).size === groups.length, 'select distinct saved groups');
  for (const id of groups) {
    const rec = all.find((r) => r.id === id);
    requireField(rec && rec.graph_generation === generation && !supersededBy(rec, all, generation), 'select current groups from decompose list');
    for (const module of rec.candidate.modules) {
      requireField(!members.has(module), 'selected groups have overlapping membership');
      members.set(module, id);
    }
  }
  return members;
}

function samplePath(sample, groupFor, generation, start, end) {
  fields(sample, ['id', 'graph_generation', 'observed_at', 'steps'], 'workflow sample');
  requireField(label(sample.id) && Number.isSafeInteger(sample.graph_generation) && sample.graph_generation > 0, 'each sample needs an id and positive graph generation');
  const time = timestamp(sample.observed_at);
  const steps = list(sample.steps, 'steps');
  requireField(steps.length, 'each sample needs at least one observed step');
  const stale = sample.graph_generation !== generation || time < start || time >= end;
  let previous = null;
  const crossings = [];
  const gaps = [];
  for (const [index, step] of steps.entries()) {
    fields(step, ['node', 'handoff'], 'workflow step');
    requireField(typeof step.node === 'string' && step.node.length > 0 && step.node.length <= 2048 && (step.handoff === undefined || step.handoff === 'unknown'), 'each step needs a node id and an optional unknown handoff');
    if (stale) continue;
    const group = groupFor(step.node);
    if (step.handoff === 'unknown') {
      gaps.push({ index, reason: 'unknown_handoff' });
      previous = null;
    }
    if (!group) gaps.push({ index, reason: 'unmatched_step' });
    if (previous && group && previous !== group) crossings.push({ index, from: previous, to: group });
    previous = group;
  }
  return { id: sample.id, graph_generation: sample.graph_generation, observed_at: sample.observed_at, status: stale ? 'stale' : gaps.length ? 'partial' : 'observed', crossings: stale ? null : crossings, gaps };
}

export function workflowReport(ctx, manifest) {
  fields(manifest, ['version', 'source', 'window', 'groups', 'workflows'], 'workflow manifest');
  requireField(manifest.version === 1 && label(manifest.source), 'expected workflow version 1 and a source label');
  fields(manifest.window, ['start', 'end'], 'source window');
  const start = timestamp(manifest.window.start);
  const end = timestamp(manifest.window.end);
  requireField(start < end, 'source window must start before it ends');
  const generation = currentGeneration(ctx);
  requireField(generation > 0, 'run unknot map and decompose first');
  const groups = list(manifest.groups, 'groups');
  const members = memberships(ctx, groups, generation);
  const lookup = ctx.store.db.prepare(`SELECT path FROM nodes WHERE ${textBind('id')}`);
  const cache = new Map();
  function groupFor(node) {
    if (!cache.has(node)) {
      const path = lookup.get(node)?.path;
      cache.set(node, path ? members.get('module:' + path) ?? null : null);
    }
    return cache.get(node);
  }

  const workflows = [];
  const ids = new Set();
  for (const flow of list(manifest.workflows, 'workflows')) {
    fields(flow, ['id', 'samples'], 'workflow');
    requireField(label(flow.id) && !ids.has(flow.id), 'workflow ids must be valid and unique');
    ids.add(flow.id);
    const seen = new Map();
    const samples = [];
    for (const sample of list(flow.samples, 'samples')) {
      const result = samplePath(sample, groupFor, generation, start, end);
      const signature = canonicalJSON(sample);
      if (seen.has(sample.id)) {
        requireField(seen.get(sample.id) === signature, 'conflicting observations for one sample id');
        continue;
      }
      seen.set(sample.id, signature);
      samples.push(result);
    }
    samples.sort((a, b) => a.id.localeCompare(b.id, 'en'));
    workflows.push({ id: flow.id, sample_count: samples.length, status: samples.length ? 'sampled' : 'unobserved', samples });
  }
  requireField(currentGeneration(ctx) === generation, 'graph changed during comparison, run again');
  return { source: manifest.source, window: { start: manifest.window.start, end: manifest.window.end }, graph_generation: generation, groups: [...groups].sort(), workflows: workflows.sort((a, b) => a.id.localeCompare(b.id, 'en')) };
}

export function workflowText(report) {
  const lines = [report.source + '  ' + report.window.start + ' to ' + report.window.end + '  graph ' + report.graph_generation];
  for (const flow of report.workflows) {
    lines.push(flow.id + '  ' + flow.sample_count + ' samples  ' + flow.status);
    for (const s of flow.samples) {
      lines.push('  ' + s.id + '  ' + s.status + (s.crossings ? '  ' + s.crossings.length + ' observed crossings' : ''));
      for (const cross of s.crossings ?? []) lines.push('    step ' + cross.index + '  ' + cross.from + ' -> ' + cross.to);
      for (const gap of s.gaps) lines.push('    step ' + gap.index + '  ' + gap.reason);
    }
  }
  return lines.join('\n');
}
