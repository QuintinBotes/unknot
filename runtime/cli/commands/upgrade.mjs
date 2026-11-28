import { UnknotError } from '../../core/errors.mjs';
import { DOTNET_RULES, RULESET_VERSION } from '../../graph/dotnet-upgrade-rules.mjs';
import { LANGUAGE_IDS } from '../../graph/languages.mjs';
import { Graph } from '../../graph/graph.mjs';
import { output } from '../util.mjs';
import { open } from './_shared.mjs';

export const USAGE = 'usage: unknot upgrade assess --target <tfm> [--json] (run unknot map first)';
const rules = new Map(DOTNET_RULES.map((r) => [r.symbol, r]));

function projectReport(graph, project) {
  const manifest = project.path;
  const data = project.attrs.dotnet_project;
  if (!data) throw new UnknotError('UK_EVIDENCE_INCONCLUSIVE', 'Run unknot map to refresh the .NET project facts for ' + manifest);
  const groups = new Map(), truncatedFiles = [];
  const add = (symbol, path, line, kind) => {
    if (!groups.has(symbol)) groups.set(symbol, []);
    groups.get(symbol).push({ path, line, kind });
  };
  for (const assembly of data.assemblies) {
    if (rules.has(assembly.name)) add(assembly.name, manifest, assembly.line, 'assembly');
  }
  const owned = new Set(graph.children(project.id, 'module'));
  for (const path of project.attrs.compile_includes ?? []) {
    const module = graph.node('module:' + path);
    if (module) owned.add(module);
  }
  for (const mod of owned) {
    const uses = mod.attrs.dotnet_api_uses;
    if (!uses) continue;
    if (uses.truncated) truncatedFiles.push(mod.path);
    for (const { symbol, line, kind } of uses.locations) add(symbol, mod.path, line, kind);
  }
  const blockers = [], review = [];
  if (data.style === 'legacy') blockers.push({ kind: 'project-format', hint: 'Review conversion to an SDK-style project.',
    evidence: [{ path: manifest, line: data.style_line, kind: 'project' }], tier: 'lexical' });
  for (const [symbol, evidence] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const rule = rules.get(symbol);
    evidence.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.kind.localeCompare(b.kind));
    // Importing a mixed namespace alone does not establish use of an unavailable type.
    const supportingOnly = rule.mixed && evidence.every((e) => e.kind === 'import' || e.kind === 'reference');
    const matches = supportingOnly ? [] : evidence.filter((e) => e.kind !== 'reference');
    const uncertain = supportingOnly ? evidence : evidence.filter((e) => e.kind === 'reference');
    const info = { kind: 'api', symbol, tier: 'lexical', hint: rule.hint };
    if (matches.length) blockers.push({ ...info, evidence: matches });
    if (uncertain.length) review.push({ ...info, evidence: uncertain });
  }
  return {
    name: project.name, manifest, style: data.style, style_line: data.style_line,
    frameworks: data.frameworks, packages: data.packages.map((p) => ({ ...p, compatibility: 'unknown' })),
    blocker_counts: { api: blockers.filter((b) => b.kind === 'api').length, 'project-format': Number(data.style === 'legacy') },
    mapped_csharp_files: [...owned].filter((n) => n.attrs.language === LANGUAGE_IDS.CSHARP).length,
    blockers, review, truncated_files: truncatedFiles.sort(), compatibility: 'unknown',
  };
}

function render(report) {
  const lines = ['.NET upgrade assessment for ' + report.target + ' (lexical evidence from the stored map)'];
  if (report.scope && !report.scope.whole) lines.push('Mapped scope: ' + report.scope.scopes.join(', '));
  if (!report.projects.length) lines.push('No C# projects in the map.');
  for (const p of report.projects) {
    lines.push('', p.manifest + ' — ' + p.style + ', ' + (p.frameworks.map((f) => f.value).join(', ') || 'unknown framework'));
    lines.push('  Mapped C# files: ' + p.mapped_csharp_files);
    lines.push('  Blockers: ' + p.blocker_counts.api + ' API, ' + p.blocker_counts['project-format'] + ' project format');
    for (const dep of p.packages) lines.push('  Package ' + dep.name + (dep.version ? ' ' + dep.version : '') + ' — compatibility unknown (' + p.manifest + ':' + dep.line + ')');
    for (const [label, rows] of [['Blocker', p.blockers], ['Review', p.review]]) {
      for (const row of rows) {
        lines.push('  ' + label + ' — ' + (row.symbol ?? row.kind) + '. ' + row.hint);
        for (const e of row.evidence) lines.push('    ' + e.path + ':' + e.line + ' (' + e.kind + ')');
      }
    }
    if (p.truncated_files.length) lines.push('  Evidence limit reached in ' + p.truncated_files.join(', '));
  }
  lines.push('Generated and vendored sources are outside the stored source map. Package and overall project compatibility are unknown.');
  return lines.join('\n');
}

export function run({ positional, flags }) {
  if (positional.length !== 1 || positional[0] !== 'assess') throw new UnknotError('UK_SCHEMA_INVALID', USAGE);
  if (typeof flags.target !== 'string' || !/^net(?:[5-9]|[1-9]\d+)\.0(?:-[a-z][a-z0-9.]*)?$/.test(flags.target)) {
    throw new UnknotError('UK_CONFIG_INVALID', 'Provide a modern .NET target framework, for example --target net8.0.');
  }
  const { ctx } = open(flags, { readOnly: true });
  const mappedAt = ctx.store.meta('mapped_at');
  if (!mappedAt) throw new UnknotError('UK_EVIDENCE_INCONCLUSIVE', 'Run unknot map before assessing an upgrade.');
  const graph = Graph.fromStore(ctx.store);
  const projects = graph.nodes('package').filter((p) => p.attrs.ecosystem === 'dotnet')
    .sort((a, b) => a.path.localeCompare(b.path)).map((p) => projectReport(graph, p));
  const report = { schema_version: 1, ruleset_version: RULESET_VERSION, target: flags.target, mapped_at: mappedAt,
    mapped_commit: ctx.store.meta('mapped_commit') || null, scope: JSON.parse(ctx.store.meta('mapped_scopes') || 'null'), projects };
  return flags.json ? output(report, { json: true }) : output(render(report));
}
