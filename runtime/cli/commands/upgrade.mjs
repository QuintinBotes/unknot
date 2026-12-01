import { posix } from 'node:path';
import { UnknotError } from '../../core/errors.mjs';
import { projectDeclarations } from '../../graph/dotnet-declarations.mjs';
import { DOTNET_RULES, RULESET_VERSION } from '../../graph/dotnet-upgrade-rules.mjs';
import { LANGUAGE_IDS } from '../../graph/languages.mjs';
import { packageCompatibility, packageMetadata } from '../../graph/dotnet-package-compatibility.mjs';
import { readManifest } from '../local-evidence.mjs';
import { Graph } from '../../graph/graph.mjs';
import { recordUpgradeAssessment } from '../../plan/upgrade.mjs';
import { output } from '../util.mjs';
import { open } from './_shared.mjs';

export const USAGE = 'usage: unknot upgrade assess --target <tfm> [--package-metadata <file>] [--json] (run unknot map first)';
const rules = new Map(DOTNET_RULES.map((r) => [r.symbol, r]));

function projectReport(graph, project, target, metadata) {
  const manifest = project.path;
  const data = project.attrs.dotnet_project;
  if (!data) throw new UnknotError('UK_EVIDENCE_INCONCLUSIVE', 'Run unknot map to refresh the .NET project facts for ' + manifest);
  const declarations = projectDeclarations(graph, project);
  const groups = new Map(), truncatedFiles = [];
  const add = (symbol, path, line, kind, generated = false) => {
    if (!groups.has(symbol)) groups.set(symbol, []);
    groups.get(symbol).push({ path, line, kind, ...(generated && { generated: true }) });
  };
  for (const assembly of declarations.assemblies) {
    if (rules.has(assembly.name)) add(assembly.name, assembly.path ?? manifest, assembly.line, 'assembly');
  }
  const owned = new Set(graph.children(project.id, 'module'));
  for (const path of project.attrs.compile_includes ?? []) {
    const module = graph.node('module:' + path);
    if (module) owned.add(module);
  }
  for (const rel of data.compile_files ?? []) {
    const file = graph.node('file:' + posix.join(project.attrs.dir, rel));
    if (file?.attrs.generated && file.attrs.dotnet_api_uses) owned.add(file);
  }
  for (const mod of owned) {
    const uses = mod.attrs.dotnet_api_uses;
    if (!uses) continue;
    if (uses.truncated) truncatedFiles.push(mod.path);
    for (const { symbol, line, kind } of uses.locations) add(symbol, mod.path, line, kind, mod.attrs.generated);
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
  const packages = declarations.packages.map((p) => ({ ...p, ...packageCompatibility(p, target, metadata) }));
  for (const pkg of packages) {
    if (pkg.compatibility === 'no-compatible-asset') blockers.push({ kind: 'package', package: pkg.name, version: pkg.version,
      hint: 'Review a package release with a managed asset for ' + target + '.',
      evidence: [{ path: pkg.path ?? manifest, line: pkg.line, kind: 'declaration' }, ...(pkg.version_source ? [{ ...pkg.version_source, kind: 'version' }] : []), { ...pkg.evidence, kind: 'metadata' }] });
  }
  return {
    name: project.name, manifest, style: data.style, style_line: data.style_line,
    frameworks: declarations.frameworks, settings_files: declarations.settings_files, packages,
    blocker_counts: { package: blockers.filter((b) => b.kind === 'package').length, api: blockers.filter((b) => b.kind === 'api').length, 'project-format': Number(data.style === 'legacy') },
    mapped_csharp_files: [...owned].filter((n) => n.attrs.language === LANGUAGE_IDS.CSHARP).length,
    blockers, review, truncated_files: truncatedFiles.sort(), compatibility: 'unknown',
  };
}

function render(report) {
  const lines = ['.NET upgrade assessment for ' + report.target + ' (lexical evidence from the stored map)'];
  if (report.scope && !report.scope.whole) lines.push('Mapped scope: ' + report.scope.scopes.join(', '));
  if (!report.projects.length) lines.push('No C# projects in the map.');
  for (const p of report.projects) {
    lines.push('', p.manifest + ' — ' + p.style + ', ' + ([...new Set(p.frameworks.map((f) => f.value))].join(', ') || 'unknown framework'));
    lines.push('  Mapped C# files: ' + p.mapped_csharp_files);
    lines.push('  Blockers: ' + p.blocker_counts.api + ' API, ' + p.blocker_counts.package + ' package, ' + p.blocker_counts['project-format'] + ' project format');
    for (const dep of p.packages) lines.push('  Package ' + dep.name + (dep.version ? ' ' + dep.version : '') + ' — ' + dep.compatibility + (dep.asset_framework ? ' (' + dep.asset_framework + ')' : '') + ' (' + (dep.path ?? p.manifest) + ':' + dep.line + ')');
    for (const [label, rows] of [['Blocker', p.blockers], ['Review', p.review]]) {
      for (const row of rows) {
        lines.push('  ' + label + ' — ' + (row.symbol ?? row.package ?? row.kind) + '. ' + row.hint);
        for (const e of row.evidence) lines.push('    ' + e.path + (e.pointer ? '#' + e.pointer : ':' + e.line) + ' (' + e.kind + (e.generated ? ', generated' : '') + ')');
      }
    }
    if (p.truncated_files.length) lines.push('  Evidence limit reached in ' + p.truncated_files.join(', '));
  }
  lines.push('Generated evidence covers C# files named by literal Compile items. Overall project compatibility is unknown.');
  return lines.join('\n');
}

export function run({ positional, flags }) {
  if (positional.length !== 1 || positional[0] !== 'assess') throw new UnknotError('UK_SCHEMA_INVALID', USAGE);
  if (typeof flags.target !== 'string' || !/^net(?:[5-9]|[1-9]\d+)\.0(?:-[a-z][a-z0-9.]*)?$/.test(flags.target)) {
    throw new UnknotError('UK_CONFIG_INVALID', 'Provide a modern .NET target framework, for example --target net8.0.');
  }
  const { ctx } = open(flags);
  let metadata, source;
  if (flags.package_metadata !== undefined) {
    const file = readManifest(ctx, flags.package_metadata, { withDigest: true });
    metadata = packageMetadata(file.value, file.rel);
    source = { path: file.rel, sha256: file.digest };
  }
  const report = ctx.store.tx(() => {
    const mappedAt = ctx.store.meta('mapped_at');
    if (!mappedAt) throw new UnknotError('UK_EVIDENCE_INCONCLUSIVE', 'Run unknot map before assessing an upgrade.');
    const graph = Graph.fromStore(ctx.store);
    const projects = graph.nodes('package').filter((p) => p.attrs.ecosystem === 'dotnet')
      .sort((a, b) => a.path.localeCompare(b.path)).map((p) => projectReport(graph, p, flags.target, metadata));
    const result = { schema_version: 1, ruleset_version: RULESET_VERSION, target: flags.target, mapped_at: mappedAt,
      ...(source && { package_metadata: source }), mapped_commit: ctx.store.meta('mapped_commit') || null, scope: JSON.parse(ctx.store.meta('mapped_scopes') || 'null'), projects };
    recordUpgradeAssessment(ctx, graph, result);
    return result;
  });
  return flags.json ? output(report, { json: true }) : output(render(report));
}
