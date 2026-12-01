import { UnknotError } from '../core/errors.mjs';
import { topoOrder } from '../graph/algorithms.mjs';

const selection = 'upgrade:last-target';
const headerKey = (target) => 'upgrade:assessment:' + target;
const prefix = (target) => 'upgrade:project:' + target + '/';
const read = (ctx, key) => JSON.parse(ctx.store.meta(key) ?? 'null');
const inconclusive = (message) => new UnknotError('UK_EVIDENCE_INCONCLUSIVE', message);

// Save the assessment used by plan and next. Each project is independently readable so
// checking holds across a campaign does not deserialize every other project's evidence.
export function recordUpgradeAssessment(ctx, graph, report) {
  const projects = report.projects.map((p) => {
    const id = 'package:' + p.manifest;
    const node = graph.node(id);
    const references = graph.out(id, 'DEPENDS_ON').map((e) => graph.node(e.to))
      .filter((n) => n?.type === 'package' && n.attrs.ecosystem === 'dotnet').map((n) => n.path).sort();
    const resolved = new Set(references.map((path) => path.toLowerCase()));
    const unresolved = (node.attrs.local_deps ?? []).filter((path) => !resolved.has(path.toLowerCase()));
    if (!Array.isArray(node.attrs.dotnet_project?.project_references)) unresolved.push('the map predates upgrade planning; run map again');
    if (node.attrs.references_unresolved) unresolved.push('an unevaluated ProjectReference');
    // `$(TargetFrameworks)` extends the list the same project declares.
    const declared = p.frameworks.map((f) => f.value).filter((f) => f !== '$(TargetFrameworks)');
    const onTarget = declared.length > 0 && declared.every((f) => f === report.target || f.startsWith(report.target + '-'));
    return { manifest: p.manifest, references, unresolved, truncated: p.truncated_files, on_target: onTarget,
      api: p.blockers.filter((b) => b.kind === 'api').map((b) => b.symbol) };
  });
  const store = ctx.store;
  const checkout = read(ctx, 'mapped_checkout');
  const mapped = store.get("SELECT json_extract(payload, '$.failure_count') AS failures, json_extract(payload, '$.adapters.generic.files') AS files FROM events WHERE type='map.generation' ORDER BY seq DESC LIMIT 1");
  const header = { target: report.target, generation: store.meta('generation'), mapped_at: report.mapped_at, commit: report.mapped_commit,
    whole: report.scope?.whole === true, clean: checkout?.dirty_files === 0, failures: mapped?.files != null ? mapped.failures : null };
  store.tx(() => {
    store.run('DELETE FROM meta WHERE key GLOB ?', prefix(report.target) + '*');
    for (const project of projects) store.meta(prefix(report.target) + project.manifest, JSON.stringify(project));
    store.meta(headerKey(report.target), JSON.stringify(header));
    store.meta(selection, report.target);
  });
}

function assessmentGap(ctx, header) {
  if (!header || !header.whole || header.failures !== 0) return 'Run a whole-repository map with the generic adapter and refresh the upgrade assessment.';
  if (header.generation !== ctx.store.meta('generation') || header.mapped_at !== ctx.store.meta('mapped_at') || header.commit !== ctx.store.meta('mapped_commit')) {
    return 'The map changed. Run upgrade assess again for ' + header.target + '.';
  }
  return '';
}

export function upgradeDrafts(ctx, target = ctx.store.meta(selection)) {
  if (!target) throw inconclusive('Run upgrade assess --target <tfm> before planning an upgrade.');
  const gap = assessmentGap(ctx, read(ctx, headerKey(target)));
  if (gap) throw inconclusive(gap);
  const assessed = ctx.store.all('SELECT value FROM meta WHERE key GLOB ?', prefix(target) + '*').map((r) => JSON.parse(r.value));
  if (!assessed.length) throw inconclusive('The assessment contains no projects to upgrade.');
  const projects = assessed.filter((p) => !p.on_target);
  if (!projects.length) throw inconclusive('Every assessed project already targets ' + target + '.');
  const deps = new Map(projects.map((p) => [p.manifest, p.references]));
  const edges = [];
  for (const p of projects) {
    if (p.unresolved.length) throw inconclusive(p.manifest + ' has unresolved project references: ' + p.unresolved.join(', '));
    for (const ref of p.references) if (deps.has(ref)) edges.push([ref, p.manifest]);
  }
  let order;
  try { order = topoOrder([...deps.keys()], edges); }
  catch (err) { throw inconclusive('No dependency-first upgrade order exists. ' + err.message); }
  return { target, drafts: order.map((manifest) => ({
    objective: 'Retarget ' + manifest + ' to ' + target,
    kind: 'code', scope: { include: [manifest], exclude: [] }, changes: [{ path: manifest, operation: 'modify', description: 'Retarget this project to ' + target }],
    invariants: ['Consumers retain their public API and observable behavior.', 'The project builds and its tests pass on ' + target + '.'],
    upgrade: { target, manifest, references: deps.get(manifest) },
  })) };
}

/** A retarget slice is released only by a fresh assessment of the same project and target. */
export function upgradeHold(ctx, upgrade, head) {
  if (!upgrade) return '';
  const header = read(ctx, headerKey(upgrade.target));
  const gap = assessmentGap(ctx, header);
  if (gap) return gap;
  const current = read(ctx, prefix(upgrade.target) + upgrade.manifest);
  if (!current) return 'The assessed project is missing. Replan ' + upgrade.manifest + '.';
  if (current.unresolved.length || JSON.stringify(current.references) !== JSON.stringify(upgrade.references)) return 'Project references changed. Replan ' + upgrade.manifest + '.';
  if (current.api.length) return 'Resolve the API blockers in ' + upgrade.manifest + ' and remap: ' + current.api.join(', ');
  if (current.truncated.length) return 'Incomplete API evidence in ' + current.truncated.join(', ');
  if (!header.clean || (head !== undefined && (!head || head !== header.commit))) return 'Map and assess the committed checkout before retargeting ' + upgrade.manifest + '.';
  return '';
}
