// /unknot:decompose [scope] [--target backend|frontend|auto] [--driver id]... (spec §15A.11)
//   decompose list [--treatment T] saved records: stale when the graph was rebuilt since, superseded when replaced
//   decompose show <DEC-id>        one record, with its readiness table
//   decompose prune [--dry-run]    remove superseded records (never one a campaign or slice references)
//   --summary                      one line per candidate
//   --dry-run                      compute and print; write nothing, allocate no ids
//   --driver-source <id>=<url> / --driver-quote <id>=<text>   where, and in whose words, a driver was stated (repeatable)
//   --drivers-file <json>          drivers with their source and quote

import { existsSync, readFileSync } from 'node:fs';
import recommendationSchema from '../../../schemas/decomposition-recommendation.schema.json' with { type: 'json' };
import { UnknotError } from '../../core/errors.mjs';
import { findProjectRoot, projectPaths } from '../../core/project.mjs';
import { readManifest } from '../local-evidence.mjs';
import { compareContextMap, readContextMap } from '../../decompose/context-map.mjs';
import { compareMove, moveText } from '../../decompose/move.mjs';
import { workflowReport, workflowText } from '../../decompose/workflows.mjs';
import { decompose } from '../../decompose/index.mjs';
import { listRecords, pruneRecords, showRecord, summaryLine } from '../../decompose/records.mjs';
import { output, table, withRun } from '../util.mjs';
import { progressFor } from '../progress.mjs';
import { open } from './_shared.mjs';

const DRIVER_IDS = recommendationSchema.$defs.driver.enum;
const DRIVER_LIST = DRIVER_IDS.join(', ');
export const USAGE = `usage: unknot decompose [scope] [--target backend|frontend|auto] [--driver id]... [--driver-source id=url]... [--driver-quote id=text]... [--drivers-file json] [--summary] | compare <scenario.json> | compare --context-map <file> [--json] | workflows <manifest.json> | list [--treatment T0..T9] | show <DEC-id> [--json] | prune [--dry-run]\n  --driver IDs: ${DRIVER_LIST}`;

// The share of a candidate's files its name stands for (#393), so a name never overstates its content.
const shareOf = (r) => (r.name_share !== undefined && r.name_share < 1 ? ` (name covers ${Math.round(r.name_share * 100)}% of files)` : '');
const layerShare = (r) => r.shared_layer_share === undefined ? '' : ` (${+(r.shared_layer_share * 100).toPrecision(3)}% of ${r.drill_down_of})`;

const BOOLEAN_FLAGS = ['json', 'full', 'summary', 'dry_run'];

const cell = (v) => (v === null || v === undefined ? 'unmeasured' : String(v));
const counted = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Text output lists actionable records; retained ones are a count with the command that lists them (#597). */
const retainedLine = (n, dryRun) => `${counted(n, 'candidate')} retained (no change recommended): ${dryRun ? 'listed in --json (a dry run saves no records)' : 'unknot decompose list --treatment T0'}`;

function unitCounts(units) {
  const files = units.filter((id) => id.startsWith('module:')).length;
  return `${counted(units.length - files, 'build unit')}${files ? ` + ${counted(files, 'standalone file')}` : ''}`;
}

/** The routes the candidate calls or serves, with the client interfaces per route and, from a workspace map, who serves it. */
function contractsText(c, m) {
  const head = `Contracts: contracts.present ${cell(m['contracts.present'])}, clients.count ${cell(m['clients.count'])} (distinct client interfaces)`;
  const routes = c.contracts ?? [];
  if (!routes.length) return `${head}; no route found`;
  const rows = routes.map((r) => `  ${r.route}  [${r.source}]  ${r.clients} client${r.clients === 1 ? '' : 's'}: ${r.interfaces.join(', ') || '-'}${r.served_by?.length ? `  served by ${r.served_by.join(', ')}` : ''}${r.client_repositories?.length ? `  called from ${r.client_repositories.join(', ')}` : ''}${r.workspace_mapped_at ? `  (workspace map ${r.workspace_mapped_at})` : ''}`);
  return [head, ...rows].join('\n');
}

function showText(rec) {
  const c = rec.candidate;
  const m = c.metrics ?? {};
  const size = [counted(c.modules.length, 'file'), c.units && unitCounts(c.units.map((u) => u.id))].filter(Boolean).join(' across ');
  const lines = [
    `${rec.id}  ${c.name}  (${rec.target}, ${size}, naming basis: ${c.name_basis ?? 'path'})${rec.stale ? '  STALE: the graph was rebuilt since this was written' : ''}${rec.superseded ? `  SUPERSEDED: ${rec.superseded}` : ''}${rec.supersedes ? `  (replaces ${rec.supersedes}, ${Math.round((rec.supersedes_overlap ?? 0) * 100)}% of members shared)` : ''}`,
    `Treatment ${rec.treatment}, confidence ${rec.confidence}. ${rec.selection_reason ?? rec.retain_reason ?? ''}`,
    `Extraction readiness: ${rec.readiness}`,
    `Drivers: ${rec.driver.join(', ') || 'none recorded'}`,
  ];
  if (rec.value_tier) {
    const { tier, matched, treatment_note, provenance } = rec.value_tier;
    lines.push(`Value tier: ${tier} (${matched} of ${c.modules.length} files). ${treatment_note}`);
    for (const { match, source, quote } of provenance) lines.push(`  ${match.join(', ')}${source ? `  [${source}]` : ''}${quote ? `  "${quote}"` : ''}`);
  }
  if (rec.sequencing) {
    const { pain, depends_on, enable } = rec.sequencing;
    lines.push(`Sequence: wave ${rec.wave}, pain ${pain}${depends_on.length ? `, depends on ${depends_on.join(', ')}` : ''}${enable.length ? `, enable ${enable.join(' and ')} first` : ''}`);
  }
  if (rec.first_slice?.sequence?.includes('expose-events')) {
    lines.push(`Treatment steps: ${rec.first_slice.sequence.join(' → ')}`, rec.first_slice.objective);
  }
  const sharedQuotes = new Set();
  for (const p of rec.driver_provenance ?? []) {
    if (p.quote_unspecific && p.quote) sharedQuotes.add(p.quote.trim().replace(/\s+/g, ' '));
    lines.push(`  ${p.driver}: ${p.source ?? 'no source'}${p.quote_unspecific ? ' (shared quote is unspecific)' : p.quote ? ` - "${p.quote}"` : ' (no quote: the person\'s words are not recorded)'}${p.carried_from ? ` (carried from ${p.carried_from})` : ''}`);
  }
  for (const quote of sharedQuotes) lines.push(`  Unspecific driver quote (shared context): "${quote}"`);
  if (rec.declared_context) lines.push(`Declared context: ${rec.declared_context.name} (${(rec.declared_context.share * 100).toFixed(1)}% of files)`);
  if (rec.scope) lines.push(`Scope: ${rec.scope.entries.length ? rec.scope.entries.join(' ') : 'everything'} (${rec.scope.matched} of ${counted(rec.scope.total, 'file')})`);
  if (c.name_share !== undefined) lines.push(`Candidate name represents ${Math.round(c.name_share * 100)}% of its files.`);
  if (rec.shared_layer_share !== undefined) lines.push(`Shared layer${layerShare(rec)}.`);
  lines.push('', `Top files: ${(c.top_files ?? []).join(', ') || '-'}`);
  if (c.folded_siblings?.length) lines.push(`Folded siblings: ${c.folded_siblings.map((f) => `${f.module.replace(/^module:/, '')} (${f.reason})`).join('; ')}`);
  if (c.owners?.length) lines.push(`Owners (${c.owners.length}${m['owners.count'] > c.owners.length ? ` of ${m['owners.count']}` : ''}): ${c.owners.map((o) => `${o.owner} ${counted(o.modules, 'file')}, ${Math.round(o.share * 100)}%`).join(', ')}${c.unowned_modules ? `; ${c.unowned_modules} unowned` : ''}`);
  if (c.robustness_detail) lines.push(`Not robust (stability ${c.robustness_detail.stability}, need ${c.robustness_detail.threshold}): ${c.robustness_detail.broken_by.map((b) => `${b.run} (seed ${b.seed}) moved ${b.moved_total}: ${b.moved.slice(0, 3).map((x) => x.replace(/^module:/, '')).join(', ')}${b.moved_total > 3 ? ', ...' : ''}`).join('; ') || 'no single run isolates it'}`);
  lines.push(`Boundary: cohesion ${cell(m['boundary.cohesion'])}, coupling ${cell(m['boundary.coupling'])}, stability ${cell(m['boundary.stability'])}, outbound dependencies ${cell(m['boundary.outbound_dependencies'] ?? m['boundary.reverse_deps'])} (import edges from the candidate into the rest, the number treatment selection uses; into tests: ${cell(m['boundary.outbound_dependencies_test'] ?? m['boundary.reverse_deps_test'])}), reaching ${cell(m['boundary.outbound_dependency_modules'])} distinct modules (boundary.outbound_dependency_modules)`);
  const outbound = c.outbound_dependency_targets ?? c.reverse_dependency_targets;
  if (outbound?.length) lines.push(`The candidate depends on (outbound): ${outbound.map((t) => `${t.module.replace(/^module:/, '')} x${t.edges}`).join(', ')}`);
  lines.push('', contractsText(c, m));
  if (rec.table_access_evidence) {
    const access = rec.table_access_evidence;
    lines.push('', `Table usage (observed, ${access.window.start} to ${access.window.end}): ${access.accesses} endpoint-attributed hits from ${access.sources.join(', ')}.`);
    for (const { table, hits } of access.tables) lines.push(`  ${table}: ${hits} total hits`);
    for (const edge of access.edges) lines.push(`  ${edge}`);
  }
  if (rec.delivery_evidence) {
    const d = rec.delivery_evidence;
    lines.push('', `Delivery (observed, ${d.window.start} to ${d.window.end}; sources: ${d.sources.join(', ') || '-'}):`);
    for (const u of d.units) lines.push(`  ${u.unit}: ${u.deployments} deployments, ${u.deploys_per_week}/week, change failure rate ${u.change_failure_rate}, median lead time ${u.lead_time_median_hours === null ? 'unknown' : `${u.lead_time_median_hours}h`}, ${u.members_under} member module(s) under its code root${u.released_with?.length ? `; released with ${u.released_with.map((r) => `${r.unit} (${r.share})`).join(', ')}` : ''}`);
    if (m['service.deploy_coupling'] !== undefined) lines.push(`  service.deploy_coupling ${m['service.deploy_coupling']} (largest share of releases shared with a unit outside this candidate)`);
  }
  if (rec.drivers_not_served?.length) {
    lines.push('', 'Drivers not served:');
    for (const d of rec.drivers_not_served) lines.push(`  ${d.driver}: ${d.reason}`);
  }
  if (rec.favoring_signals.length) {
    lines.push('', 'Favouring signals:');
    for (const f of rec.favoring_signals) lines.push(`  ${f.signal}=${f.value}  [${f.source}]  evidence: ${(f.evidence ?? []).slice(0, 5).map((e) => e.replace(/^module:/, '')).join(', ') || '-'}${(f.evidence ?? []).length > 5 ? ` (+${f.evidence.length - 5})` : ''}`);
  }
  if (rec.rejected_treatments.length) {
    lines.push('', 'Rejected:');
    for (const r of rec.rejected_treatments) lines.push(`  ${r.treatment}: ${r.reason}`);
  }
  // The full table is in the record (--json); the text view shows the two extraction steps.
  const rows = (rec.readiness_checks ?? []).filter((r) => r.treatment === 'T3' || r.treatment === 'T2')
    .map((r) => ({ treatment: r.treatment, kind: r.kind, signal: r.signal, value: cell(r.value), need: `${r.op} ${r.threshold}`, met: r.met === null ? '?' : r.met ? 'yes' : 'no', age: r.age_days === undefined ? '' : `${r.age_days ?? 'unknown'}${r.age_days === null ? '' : 'd'}${r.stale ? ' (expired)' : ''}`, missing_evidence: r.missing_evidence ?? '' }));
  if (rows.length) lines.push('', 'Readiness (contraindications are met when the predicate holds; age is of the imported evidence):', table(rows, ['treatment', 'kind', 'signal', 'value', 'need', 'met', 'age', 'missing_evidence']));
  const aged = Object.entries(rec.evidence_age ?? {});
  if (aged.length) lines.push('', 'Evidence age:', ...aged.map(([k, f]) => `  ${k}: ${f.age_days === null ? 'age unknown' : `${f.age_days} day(s) old`}${f.expires_at ? `, ${f.stale ? 'expired' : 'expires'} ${f.expires_at}` : ''}${f.stale ? ' (stale)' : ''}`));  if (rec.evidence_gaps.length) lines.push('', 'Evidence gaps:', ...rec.evidence_gaps.map((g) => `  ${g}`));
  return lines.join('\n');
}

const ENTRY = /^([A-Za-z][A-Za-z0-9_]*)=([\s\S]*)$/;

/** A repeatable `--driver-source` / `--driver-quote` value: `<id>=<text>`, or bare text for every --driver without an entry. */
function splitEntries(values, flag) {
  const byDriver = {};
  let bare;
  for (const v of values ?? []) {
    if (typeof v !== 'string' || v === 'true') throw new UnknotError('UK_SCHEMA_INVALID', `--${flag} needs a value: <id>=<text>`);
    const m = ENTRY.exec(v);
    if (m) byDriver[m[1]] = m[2];
    else bare = v;
  }
  return { byDriver, bare };
}

/** A `--drivers-file`: `[{driver, source?, quote?}]` or `{<id>: {source?, quote?}}`. */
function readDriversFile(path) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new UnknotError('UK_SCHEMA_INVALID', `--drivers-file ${path}: ${e.code === 'ENOENT' ? 'no such file' : `not valid JSON (${e.message})`}`);
  }
  const rows = Array.isArray(data) ? data.map((d) => [d?.driver ?? d?.id, d]) : data && typeof data === 'object' ? Object.entries(data) : [];
  const out = {};
  for (const [id, d] of rows) {
    if (typeof id !== 'string' || !id || !d || typeof d !== 'object') throw new UnknotError('UK_SCHEMA_INVALID', `--drivers-file ${path}: expected [{"driver": "<id>", "source": "...", "quote": "..."}] or {"<id>": {"source": "...", "quote": "..."}}`);
    for (const k of ['source', 'quote']) if (d[k] !== undefined && d[k] !== null && typeof d[k] !== 'string') throw new UnknotError('UK_SCHEMA_INVALID', `--drivers-file ${path}: ${id}.${k} must be a string`);
    out[id] = { source: d.source ?? undefined, quote: d.quote ?? undefined };
  }
  return out;
}

/**
 * The drivers of this run and where each came from: `--driver` (repeatable), the drivers of a
 * `--drivers-file`, and `--driver-source` / `--driver-quote` as `<id>=<text>` (a bare value
 * applies to every --driver that has no entry). Flags override the file.
 */
function driversFrom(flags, config) {
  const file = flags.drivers_file === undefined ? {} : readDriversFile(typeof flags.drivers_file === 'string' ? flags.drivers_file : '');
  const drivers = [...new Set([...(flags['driver[]'] ?? []), ...Object.keys(file)])];
  const known = new Set([...drivers, ...(config.decomposition?.drivers ?? []).map((d) => d.id)]);
  const sources = splitEntries(flags['driver_source[]'], 'driver-source');
  const quotes = splitEntries(flags['driver_quote[]'], 'driver-quote');
  const byDriver = { ...file };
  for (const [kind, parts] of [['source', sources], ['quote', quotes]]) {
    for (const [id, text] of Object.entries(parts.byDriver)) {
      if (!known.has(id)) throw new UnknotError('UK_SCHEMA_INVALID', `--driver-${kind} names ${id}, which is not a driver of this run; pass --driver ${id}`);
      byDriver[id] = { ...byDriver[id], [kind]: text };
    }
  }
  return { drivers, driverProvenance: { source: sources.bare, quote: quotes.bare, byDriver } };
}

/** The line printed first when a driver's words are recorded nowhere, or null. */
const provenanceNotice = (res) => (res.driver_provenance_missing?.length
  ? `Notice: no source or quote is recorded for driver${res.driver_provenance_missing.length > 1 ? 's' : ''} ${res.driver_provenance_missing.join(', ')}, and none could be carried from an earlier record. Evidence that a driver came from the person is the safeguard behind treatment selection: pass --driver-source <id>=<url> and --driver-quote <id>=<their words> (repeatable), or --drivers-file <json>.`
  : null);

/** Driver provenance and build-unit drill-down notices. */
const driverNotices = (res) => [...(res.drivers?.length ? [] : [
  'No driver was given, so only treatments that need no driver can be recommended (retain T0, modularize in place T1, the frontend modular monolith). Service extraction (T3) and micro-frontends (T7) need one: add --driver <id> (independent_deploy, independent_scale, availability_isolation, security_isolation, team_autonomy, technology_divergence or build_time), in the user\'s own words.',
]), ...(res.details.some((r) => r.driver_provenance?.some((p) => p.quote_unspecific))
  ? ['Notice: a quote shared across drivers is unspecific. Use --driver-quote <id>=<their words> to record evidence for each driver.'] : []),
...(res.shared_kernel?.count ? [`Shared kernel (${counted(res.shared_kernel.count, 'module')} excluded)`] : []),
...(res.shared_kernel_notices ?? []),
...(res.drill_down ?? []).map((x) => x.level === 'type'
  ? `Notice: type-level drill-down of ${x.unit} (${counted(x.files, 'file')}) yielded ${counted(x.candidates, 'inner candidate')}. ${counted(x.unassigned_files, 'file')} without a clustering type left in the unit remainder.`
  : `Notice: build unit ${x.unit} holds ${x.files} files (over decomposition.drill_down_files), so its files were partitioned too: ${x.candidates} inner candidate${x.candidates === 1 ? '' : 's'} with drill_down_of. To analyse it alone: ${x.command}`)];

function contextMapText(report) {
  const lines = [`Declared context comparison (graph ${report.graph_generation}${report.run_id ? `, run ${report.run_id}` : ''})`];
  for (const [title, level] of [['Top-level candidates', report.top_level], ['Drill-down candidates', report.drill_down]]) {
    const rows = level.contexts.map((row) => ({
      ...row, best_match: row.best_match ?? '-', jaccard: row.jaccard.toFixed(3),
      purity: row.purity.toFixed(3), coverage: row.coverage.toFixed(3),
    }));
    lines.push('', title, table(rows, ['name', 'files', 'best_match', 'jaccard', 'purity', 'coverage']),
      `Unmatched contexts: ${level.unmatched_contexts.join(', ') || '(none)'}`,
      'Spanning candidates:',
      ...level.spanning_candidates.map(({ id, contexts }) => `  ${id}  ${contexts.map(({ name, share }) => `${name} ${(share * 100).toFixed(1)}%`).join(', ')}`));
    if (!level.spanning_candidates.length) lines.push('  (none)');
  }
  return lines.join('\n');
}

export async function run({ positional, flags }) {
  for (const id of flags['driver[]'] ?? []) {
    if (DRIVER_IDS.includes(id)) continue;
    const underscored = String(id).replaceAll('-', '_');
    const hint = DRIVER_IDS.includes(underscored) ? ` Did you mean --driver ${underscored}?` : '';
    const message = id === true ? '--driver needs an id' : `unknown --driver ${JSON.stringify(id)}`;
    throw new UnknotError('UK_USAGE', `${message}. Valid IDs: ${DRIVER_LIST}.${hint}`);
  }
  const byContext = flags.context_map !== undefined;
  if (byContext && (positional[0] !== 'compare' || typeof flags.context_map !== 'string' || !flags.context_map)) {
    throw new UnknotError('UK_SCHEMA_INVALID', USAGE);
  }
  if (['workflows', 'compare'].includes(positional[0])) {
    if (positional.length !== (byContext ? 1 : 2)) throw new UnknotError('UK_SCHEMA_INVALID', USAGE);
    const paths = projectPaths(findProjectRoot(flags.cwd));
    if (!existsSync(paths.db)) throw new UnknotError('UK_NOT_INITIALIZED', 'run unknot map and decompose first');
    const { ctx, config } = open(flags, { readOnly: true });
    if (byContext) {
      const report = compareContextMap(ctx, readContextMap(ctx, flags.context_map));
      return flags.json ? output(report, { json: true }) : output(contextMapText(report));
    }
    const manifest = readManifest(ctx, positional[1]);
    if (positional[0] === 'compare') {
      const report = compareMove(ctx, manifest, config.decomposition.weights, config.decomposition.shared_kernel);
      return flags.json ? output(report, { json: true }) : output(moveText(report));
    }
    const report = workflowReport(ctx, manifest);
    return flags.json ? output(report, { json: true }) : output(workflowText(report));
  }
  const { ctx, cfg, config, actor } = open(flags);
  const rest = [...positional];
  // A flag with no value takes the next word: `--summary src/x` must keep `src/x` as scope.
  for (const k of BOOLEAN_FLAGS) {
    if (typeof flags[k] === 'string' && flags[k] !== 'true' && flags[k] !== 'false') {
      rest.push(flags[k]);
      flags[k] = true;
    }
  }
  const sub = ['list', 'show', 'prune'].includes(rest[0]) ? rest.shift() : null;
  if (sub === 'list') {
    const rows = listRecords(ctx, { minFiles: config.decomposition.min_candidate_files })
      .filter((r) => typeof flags.treatment !== 'string' || r.treatment === flags.treatment);
    if (flags.json) return output(rows, { json: true });
    return output(table(rows.map((r) => ({ ...r, name: `${r.name}${shareOf(r)}${layerShare(r)}`, files: r.size, stale: r.stale === null ? '?' : r.stale ? 'stale' : '', superseded: r.superseded ? 'superseded' : '', replaces: r.supersedes ?? '', why: r.superseded ?? '' })), ['id', 'name', 'target', 'treatment', 'confidence', 'readiness', 'files', 'stale', 'superseded', 'replaces', 'why']));
  }
  if (sub === 'prune') {
    const res = pruneRecords(ctx, { dryRun: Boolean(flags.dry_run) });
    if (flags.json) return output(res, { json: true });
    const lines = [...res.removed.map((r) => `${res.dry_run ? 'would remove' : 'removed'} ${r.id}  ${r.name}: ${r.reason}`), ...res.kept.map((r) => `kept ${r.id}  ${r.name}: ${r.reason} (superseded: ${r.superseded})`)];
    return output(lines.length ? lines.join('\n') : 'nothing superseded');
  }
  if (sub === 'show') {
    if (!rest[0]) throw new UnknotError('UK_SCHEMA_INVALID', 'usage: unknot decompose show <DEC-id> [--json]');
    const rec = showRecord(ctx, rest[0]);
    return flags.json ? output(rec, { json: true }) : output(showText(rec));
  }
  const { drivers, driverProvenance } = driversFrom(flags, config);
  const opts = { config, scope: rest, target: flags.target ?? 'auto', drivers, driverProvenance, dryRun: Boolean(flags.dry_run), onProgress: progressFor(flags) };
  const res = opts.dryRun ? await decompose(ctx, opts) : await withRun(ctx, cfg, 'decompose', { actor, scope: rest }, (r) => decompose(ctx, { ...opts, run: r }));
  if (res.warning) process.stderr.write(`unknot: ${res.warning}\n`);
  const notices = driverNotices(res);
  if (res.excluded_tooling?.length) notices.push(`Excluded tooling packages: ${res.excluded_tooling.join(', ')}`);
  if (flags.summary) {
    const lines = res.details.map(summaryLine);
    notices.push(...(res.candidate_shared_kernel ?? []).map((id) => `Candidate shared kernel: ${id}`));
    if (flags.json) {
      for (const n of notices) process.stderr.write(`unknot: ${n}\n`);
      return output(lines, { json: true });
    }
    const retained = lines.filter((l) => l.treatment === 'T0').length;
    const out = lines.filter((l) => l.treatment !== 'T0').map((l) => `${l.id}  ${l.name}${shareOf(l)}${layerShare(l)}  ${counted(l.size, 'file')}  ${l.treatment}  ${l.confidence}  readiness ${l.readiness}${l.next_rejected ? `  | ${l.next_rejected}` : ''}`);
    const sequence = res.sequence.filter((s) => s.step === 'enable' || s.treatment !== 'T0').map((s) => s.step === 'enable'
      ? `  Wave 0  ${s.id}  ${s.name}  enable ${s.enable.join(' and ')}`
      : `  Wave ${s.wave}  ${s.id}  ${s.name}  ${s.treatment}  pain ${s.pain}${s.depends_on.length ? `  depends on ${s.depends_on.join(', ')}` : ''}${s.cycle ? '  coordinate cycle members' : ''}`);
    return output([...notices, ...(provenanceNotice(res) ? [provenanceNotice(res)] : []), ...(res.warning ? [res.warning] : []), ...(out.length ? out : [lines.length ? '(no actionable candidates)' : '(no candidates)']), ...(retained ? [retainedLine(retained, res.dry_run)] : []), '', 'Sequence:', ...(sequence.length ? sequence : ['  (no candidates)'])].join('\n'));
  }
  if (flags.json) return output({ ...(flags.full ? res : { ...res, details: undefined }), notices }, { json: true });
  const lines = [...notices, ...(notices.length ? [''] : [])];
  if (provenanceNotice(res)) lines.push(provenanceNotice(res), '');
  if (res.warning) lines.push(`Warning: ${res.warning}`, '');
  lines.push(`Targets: ${res.targets.join(', ') || 'none'} · drivers: ${res.drivers.join(', ') || 'none recorded (service extraction and micro-frontends will not be offered)'}${res.dry_run ? ' · dry run: nothing written' : ''}`);
  for (const [t, a] of Object.entries(res.analyses)) {
    const size = a.units ? `${unitCounts(a.units)} (${counted(a.files, 'file')} total)` : counted(a.modules, 'file');
    lines.push(`${t}: ${size}, modularity Q=${a.modularity}, ${a.robust_candidates}/${a.candidates} top-level candidates robust (weights are heuristics)`);
    const names = new Map(res.details.filter((r) => r.target === t && !r.drill_down_of).map((r) => [`candidate:${r.candidate.id}`, r.candidate.name]));
    for (const [level, pairs] of Object.entries(a.co_change ?? {})) {
      if (!pairs.length) continue;
      lines.push(`  Co-change pairs for ${level} (showing ${Math.min(pairs.length, 10)} of ${pairs.length})`);
      for (const { a, b, shared, degree } of pairs.slice(0, 10)) lines.push(`    ${names.get(a) ?? a} ↔ ${names.get(b) ?? b}  ${shared} shared commits, degree ${degree.toFixed(3)}`);
    }
  }
  const retained = res.recommendations.filter((r) => r.treatment === 'T0').length;
  lines.push('', table(res.recommendations.filter((r) => r.treatment !== 'T0').map((r) => ({ ...r, candidate: r.candidate + layerShare(r), files: r.size, sequence: r.sequence.join('→') })), ['id', 'target', 'candidate', 'files', 'treatment', 'readiness', 'sequence', 'confidence']));
  if (retained) lines.push(retainedLine(retained, res.dry_run));
  lines.push('', res.dry_run ? 'Dry run: ids shown are the records a real run would overwrite; "new" gets an id when written.' : 'Details: unknot decompose show <DEC-id> · .unknot/decompositions/<DEC-id>.json · Next: /unknot:plan "<objective>" to turn a recommendation into a campaign.');
  output(lines.join('\n'));
}
