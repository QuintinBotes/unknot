// unknot import runtime <file> [--source <label>]
// unknot import database-stats <file> [--format pg|sqlserver|mysql|normalised] [--source <label>] [--window <w>]
// unknot import deliveries <file> [--source <label>] [--environment <name>]
// Reads call volumes or table usage (docs/runtime-evidence.md), matches rows to graph
// nodes, and re-projects the graph with their window, source and import time.
// Reading a named file is not a human-only act; the file must lie inside the repository,
// outside `.unknot/`, and not be a credential path.

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { queryTempo } from '../../broker/tempo.mjs';
import { tempoEvidence, tempoSnapshot } from '../../graph/tempo-import.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { nowISO } from '../../core/clock.mjs';
import { inputPath, readManifest } from '../local-evidence.mjs';
import { head } from '../../apply/git.mjs';
import { readCoverage } from '../../../adapters/quality/coverage.mjs';
import { mapRepository } from '../../graph/builder.mjs';
import { dependencyManifest } from '../../graph/dependency-imports.mjs';
import { Graph } from '../../graph/graph.mjs';
import { loadDeliveryImports, loadImports, loadStatsImports, saveDeliveryImport, saveStatsImport } from '../../graph/runtime-imports.mjs';
import { STATS_COLUMNS, STATS_FORMATS, readStats } from '../../../adapters/database/stats/format.mjs';
import { matchReport } from '../../../adapters/database/stats/imports.mjs';
import { DELIVERY_COLUMNS, readDeliveries } from '../../../adapters/delivery/history/format.mjs';
import { matchReport as deliveryMatchReport } from '../../../adapters/delivery/history/imports.mjs';
import { IMPORT_COLUMNS, TABLE_USAGE_COLUMNS, SOURCE_LABEL, matchRows, matchTableRows, parseImport } from '../../../adapters/runtime/imports.mjs';
import { historyNotice, output, table, withRun } from '../util.mjs';
import { open } from './_shared.mjs';

export const USAGE = `usage: unknot import runtime <file> [--source <label>] [--json]
       unknot import database-stats <file> [--format ${STATS_FORMATS.join('|')}] [--source <label>] [--window <w>] [--json]
       unknot import deliveries <file> [--source <label>] [--environment <name>] [--json]
       unknot import tempo [--json]
       unknot import dependencies <manifest.json> [--json]
       unknot import coverage <file> [--commit <full SHA>] [--source <label>] [--json]
  file    CSV or JSON call rows with the columns ${IMPORT_COLUMNS.join(', ')}
          or table usage rows with the columns ${TABLE_USAGE_COLUMNS.join(', ')} (see docs/runtime-evidence.md)
  --source  names the data's origin; importing again with the same source replaces the earlier import (default: the file name)
  database-stats reads query statistics exported from a database (columns ${STATS_COLUMNS.join(', ')}; see docs/runtime-evidence.md)
  --format  which reader to use (default: detected from the columns)
  --window  the window of rows that carry none: an ISO interval a/b or a duration such as P7D
  deliveries reads deployment rows per deployable unit (columns ${DELIVERY_COLUMNS.join(', ')}; see docs/runtime-evidence.md)
  --environment  only rows of this environment count (default: production)`;

const remap = (ctx, cfg, config, actor, runtimeImport = null) => withRun(ctx, cfg, 'map', { actor, scope: [] }, (r) => mapRepository(ctx, { config, configDigest: cfg.digest, run: r, scope: [], history: true, runtimeImport }));

const MAX_BYTES = 64 * 1024 * 1024;
const LISTED = 20;

export async function run({ positional, flags }) {
  const [what, file, ...extra] = positional;
  if (what === 'tempo' && !file && !extra.length) {
    const { ctx, cfg, config, actor } = open(flags);
    const report = await withRun(ctx, cfg, 'map', { actor }, async (run) => {
      const previous = tempoSnapshot(ctx.store).entry?.digest ?? null;
      const collection = await queryTempo(ctx, run, cfg.digest);
      const entry = tempoEvidence(collection, config.adapters?.runtime);
      const mapped = await mapRepository(ctx, { config, configDigest: cfg.digest, run, tempoImport: { previous, entry } });
      return { ...entry.summary, generation: mapped.generation };
    });
    return flags.json ? output(report, { json: true })
      : output(report.source + ' collected ' + report.traces + ' traces and ' + report.fact_count + ' facts' + (report.partial ? ' (partial coverage)' : '') + '. Evidence expires ' + report.expires_at + '.');
  }
  if (what === 'dependencies' && file && !extra.length) {
    const { ctx, cfg, config, actor } = open(flags);
    const { value, rel, digest } = readManifest(ctx, file, { withDigest: true });
    const entry = dependencyManifest(value, rel, digest);
    const mapped = await withRun(ctx, cfg, 'map', { actor }, (run) => mapRepository(ctx, { config, configDigest: cfg.digest, run, dependencyImport: entry }));
    const report = mapped.dependencies.find((r) => r.producer === entry.producer);
    return flags.json ? output({ ...report, generation: mapped.generation }, { json: true })
      : output(`${report.producer}: ${report.status}, ${report.mapped_modules} modules and ${report.observations} dependency observations in generation ${mapped.generation}.`);
  }
  if (what === 'coverage' && file && !extra.length) return runCoverage(file, flags);
  if (what === 'database-stats' && file && !extra.length) return runStats({ file, flags });
  if (what === 'deliveries' && file && !extra.length) return runDeliveries({ file, flags });
  if (what !== 'runtime' || !file || extra.length) throw new UnknotError('UK_CONFIG_INVALID', USAGE);
  const source = flags.source === undefined || flags.source === true ? null : String(flags.source);
  if (source !== null && !SOURCE_LABEL.test(source)) throw new UnknotError('UK_CONFIG_INVALID', '--source must be 1-64 characters from A-Z a-z 0-9 . _ @ -');
  const { ctx, cfg, config, actor } = open(flags);
  const { abs, rel } = inputPath(ctx, file);
  const size = statSync(abs).size;
  if (size > MAX_BYTES) throw new UnknotError('UK_BUDGET_EXCEEDED', `${rel} is ${size} bytes, over ${MAX_BYTES}`);
  const text = readFileSync(abs, 'utf8');
  const label = source ?? basename(rel).replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 64);
  const now = nowISO();
  let parsed;
  try {
    parsed = parseImport(text, { now });
  } catch (err) {
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${err.message}`);
  }
  if (parsed.invalid.length) {
    const shown = parsed.invalid.slice(0, LISTED).map((r) => `row ${r.row}: ${r.error}`).join('\n  ');
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${parsed.invalid.length} of ${parsed.total} rows are invalid; nothing was imported.\n  ${shown}${parsed.invalid.length > LISTED ? `\n  (+${parsed.invalid.length - LISTED} more)` : ''}`, { details: { invalid: parsed.invalid.slice(0, LISTED), invalid_count: parsed.invalid.length } });
  }
  if (!parsed.rows.length) throw new UnknotError('UK_SCHEMA_INVALID', `${rel} has no rows`);
  if (!ctx.store.meta('generation')) throw new UnknotError('UK_NOT_INITIALIZED', 'there is no graph to match against; run unknot map first');

  const digest = createHash('sha256').update(text).digest('hex');
  const earlier = loadImports(ctx.store).find((e) => e.source === label);
  const unchanged = earlier?.digest === digest;
  const entry = unchanged ? earlier : { source: label, file: rel, digest, imported_at: now, rows: parsed.rows, ...(parsed.format && { format: parsed.format }) };

  // Re-project so the graph holds the rows, unless the same file was already imported.
  if (!unchanged) {
    historyNotice((await remap(ctx, cfg, config, actor, { entry, previous: earlier?.digest ?? null })).history);
  }
  const options = config.adapters?.runtime ?? {};
  const tableUsage = entry.format === 'table-usage';
  const graph = Graph.fromStore(ctx.store, { edgeTypes: tableUsage ? [] : null });
  const { matched, unmatched } = tableUsage ? matchTableRows(graph, entry.rows) : matchRows(graph, entry.rows, { serviceMap: options.service_map });
  const edges = new Set(matched.filter((m) => m.from).map((m) => `${m.from}\0${m.to}`));
  const refs = tableUsage ? ['endpoint', 'table'] : ['caller', 'callee'];
  const count = matched.reduce((n, m) => n + m.count, 0);
  const summary = {
    source: label,
    file: rel,
    status: unchanged ? 'unchanged' : earlier ? 'replaced' : 'imported',
    imported_at: entry.imported_at,
    rows: entry.rows.length,
    matched: matched.length,
    unmatched: unmatched.length,
    edges: edges.size,
    ...(tableUsage ? { tables: new Set(matched.map((m) => m.to)).size, hits_matched: count } : { calls_matched: count }),
    unmatched_rows: unmatched.slice(0, LISTED).map(({ row, why }) => ({ row: row.line, [refs[0]]: row[refs[0]], [refs[1]]: row[refs[1]], why })),
  };
  if (flags.json) return output(summary, { json: true });
  const lines = [
    `${unchanged ? 'Already imported (unchanged)' : earlier ? 'Replaced the earlier import of' : 'Imported'} ${rel} as source "${label}": ${summary.rows} rows, ${summary.matched} matched onto ${tableUsage ? `${summary.tables} table(s) and ` : ''}${summary.edges} graph edge(s) (${count} ${tableUsage ? 'table hits' : 'calls'}), ${summary.unmatched} unmatched.`,
  ];
  if (unmatched.length) {
    lines.push('', `Unmatched rows${unmatched.length > LISTED ? ` (first ${LISTED} of ${unmatched.length})` : ''}:`, table(summary.unmatched_rows, ['row', ...refs, 'why']));
  }
  output(lines.join('\n'));
}

/** unknot import database-stats: validate, store, re-project, and report what matched. */
async function runStats({ file, flags }) {
  const source = flags.source === undefined || flags.source === true ? null : String(flags.source);
  if (source !== null && !SOURCE_LABEL.test(source)) throw new UnknotError('UK_CONFIG_INVALID', '--source must be 1-64 characters from A-Z a-z 0-9 . _ @ -');
  const format = flags.format === undefined || flags.format === true ? 'auto' : String(flags.format);
  if (format !== 'auto' && !STATS_FORMATS.includes(format)) throw new UnknotError('UK_CONFIG_INVALID', `--format must be one of ${STATS_FORMATS.join(', ')}`);
  const window = flags.window === undefined || flags.window === true ? null : String(flags.window);
  const { ctx, cfg, config, actor } = open(flags);
  const { abs, rel } = inputPath(ctx, file);
  const size = statSync(abs).size;
  if (size > MAX_BYTES) throw new UnknotError('UK_BUDGET_EXCEEDED', `${rel} is ${size} bytes, over ${MAX_BYTES}`);
  const text = readFileSync(abs, 'utf8');
  const label = source ?? basename(rel).replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 64);
  const now = nowISO();
  let parsed;
  try {
    parsed = readStats(text, { format, now, window });
  } catch (err) {
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${err.message}`);
  }
  const noWindow = parsed.rows.filter((r) => !r.window);
  for (const r of noWindow) parsed.invalid.push({ row: r.line, error: 'window is missing (give the column or --window)' });
  if (parsed.invalid.length) {
    const bad = parsed.invalid.sort((a, b) => a.row - b.row);
    const shown = bad.slice(0, LISTED).map((r) => `row ${r.row}: ${r.error}`).join('\n  ');
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${bad.length} of ${parsed.total} rows are invalid; nothing was imported.\n  ${shown}${bad.length > LISTED ? `\n  (+${bad.length - LISTED} more)` : ''}`, { details: { invalid: bad.slice(0, LISTED), invalid_count: bad.length } });
  }
  if (!parsed.rows.length) throw new UnknotError('UK_SCHEMA_INVALID', `${rel} has no rows`);
  if (!ctx.store.meta('generation')) throw new UnknotError('UK_NOT_INITIALIZED', 'there is no graph to match against; run unknot map first');

  const digest = createHash('sha256').update(text).update(`\0${format}\0${window ?? ''}`).digest('hex');
  const earlier = loadStatsImports(ctx.store).find((e) => e.source === label);
  const unchanged = earlier?.digest === digest;
  const entry = unchanged ? earlier : { source: label, file: rel, digest, imported_at: now, format: parsed.format, rows: parsed.rows, transactions: parsed.transactions };
  if (!unchanged) {
    saveStatsImport(ctx.store, entry);
    historyNotice((await remap(ctx, cfg, config, actor)).history);
  }
  const report = matchReport(entry, Graph.fromStore(ctx.store));
  const unparsed = entry.rows.filter((r) => !r.parsed).length;
  const summary = {
    source: label,
    file: rel,
    format: entry.format,
    status: unchanged ? 'unchanged' : earlier ? 'replaced' : 'imported',
    imported_at: entry.imported_at,
    statements: entry.rows.length,
    statements_matched: report.statements,
    tables_matched: report.tables_matched,
    tables_unmatched: report.tables_unmatched.slice(0, LISTED),
    tables_unmatched_count: report.tables_unmatched.length,
    statements_unparsed: unparsed,
    transaction_table_pairs: report.transaction_pairs,
  };
  if (flags.json) return output(summary, { json: true });
  const lines = [
    `${unchanged ? 'Already imported (unchanged)' : earlier ? 'Replaced the earlier import of' : 'Imported'} ${rel} as source "${label}" (${summary.format}): ${summary.statements} statements, ${summary.statements_matched} touch a table in the graph (${summary.tables_matched.length} table(s)), ${summary.tables_unmatched_count} table name(s) unmatched, ${unparsed} statement(s) the extractor could not read, ${summary.transaction_table_pairs} table pair(s) written in one transaction.`,
  ];
  if (report.tables_unmatched.length) {
    lines.push('', `Unmatched tables${report.tables_unmatched.length > LISTED ? ` (first ${LISTED} of ${report.tables_unmatched.length})` : ''}:`, table(summary.tables_unmatched, ['table', 'statements']));
  }
  output(lines.join('\n'));
}

/** unknot import deliveries: validate, store, re-project, and report what matched. */
async function runDeliveries({ file, flags }) {
  const source = flags.source === undefined || flags.source === true ? null : String(flags.source);
  if (source !== null && !SOURCE_LABEL.test(source)) throw new UnknotError('UK_CONFIG_INVALID', '--source must be 1-64 characters from A-Z a-z 0-9 . _ @ -');
  if (flags.environment === true) throw new UnknotError('UK_CONFIG_INVALID', '--environment needs a name');
  const environment = flags.environment === undefined ? 'production' : String(flags.environment).trim();
  if (!environment) throw new UnknotError('UK_CONFIG_INVALID', '--environment needs a name');
  const { ctx, cfg, config, actor } = open(flags);
  const { abs, rel } = inputPath(ctx, file);
  const size = statSync(abs).size;
  if (size > MAX_BYTES) throw new UnknotError('UK_BUDGET_EXCEEDED', `${rel} is ${size} bytes, over ${MAX_BYTES}`);
  const text = readFileSync(abs, 'utf8');
  const label = source ?? basename(rel).replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 64);
  const now = nowISO();
  let parsed;
  try {
    parsed = readDeliveries(text, { environment });
  } catch (err) {
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${err.message}`);
  }
  if (parsed.invalid.length) {
    const shown = parsed.invalid.slice(0, LISTED).map((r) => `row ${r.row}: ${r.error}`).join('\n  ');
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${parsed.invalid.length} of ${parsed.total} rows are invalid; nothing was imported.\n  ${shown}${parsed.invalid.length > LISTED ? `\n  (+${parsed.invalid.length - LISTED} more)` : ''}`, { details: { invalid: parsed.invalid.slice(0, LISTED), invalid_count: parsed.invalid.length } });
  }
  if (!parsed.rows.length) throw new UnknotError('UK_SCHEMA_INVALID', `${rel} has no counted deployments for environment "${environment}" (${parsed.skipped_status} row(s) are not deployments, ${parsed.skipped_environment} are other environments)`);
  if (!ctx.store.meta('generation')) throw new UnknotError('UK_NOT_INITIALIZED', 'there is no graph to match against; run unknot map first');

  const digest = createHash('sha256').update(text).update(`\0${environment}`).digest('hex');
  const earlier = loadDeliveryImports(ctx.store).find((e) => e.source === label);
  const unchanged = earlier?.digest === digest;
  const entry = unchanged ? earlier : {
    source: label, file: rel, digest, imported_at: now, environment,
    rows: parsed.rows, window: parsed.window,
    skipped_status: parsed.skipped_status, skipped_environment: parsed.skipped_environment,
  };
  if (!unchanged) {
    saveDeliveryImport(ctx.store, entry);
    historyNotice((await remap(ctx, cfg, config, actor)).history);
  }
  const report = deliveryMatchReport(entry, Graph.fromStore(ctx.store));
  const summary = {
    source: label,
    file: rel,
    environment: entry.environment,
    status: unchanged ? 'unchanged' : earlier ? 'replaced' : 'imported',
    imported_at: entry.imported_at,
    window: entry.window,
    deployments: entry.rows.length,
    units: report.units.length,
    units_matched: report.units_matched,
    units_unmatched: report.units_unmatched.slice(0, LISTED),
    units_unmatched_count: report.units_unmatched.length,
    skipped_status: entry.skipped_status ?? 0,
    skipped_environment: entry.skipped_environment ?? 0,
  };
  if (flags.json) return output(summary, { json: true });
  const lines = [
    `${unchanged ? 'Already imported (unchanged)' : earlier ? 'Replaced the earlier import of' : 'Imported'} ${rel} as source "${label}" (${summary.environment}, ${entry.window.start} to ${entry.window.end}): ${summary.deployments} deployments of ${summary.units} unit(s), ${summary.units_matched.length} placed under code, ${summary.units_unmatched_count} not placed, ${summary.skipped_status} row(s) not deployments, ${summary.skipped_environment} row(s) of other environments.`,
  ];
  if (report.units_unmatched.length) {
    lines.push('', `Units not placed under code${report.units_unmatched.length > LISTED ? ` (first ${LISTED} of ${report.units_unmatched.length})` : ''} (a code_root column places them):`, table(summary.units_unmatched.map((unit) => ({ unit })), ['unit']));
  }
  output(lines.join('\n'));
}

function runCoverage(file, flags) {
  const { ctx } = open(flags);
  const { abs, rel } = inputPath(ctx, file);
  if (!ctx.store.meta('generation')) throw new UnknotError('UK_NOT_INITIALIZED', 'run unknot map before importing coverage');
  if (statSync(abs).size > MAX_BYTES) throw new UnknotError('UK_BUDGET_EXCEEDED', 'coverage report exceeds the import size limit');
  const text = readFileSync(abs, 'utf8');
  const paths = new Set(ctx.store.all("SELECT DISTINCT path FROM nodes WHERE type = 'module' AND path IS NOT NULL").map((r) => r.path));
  let parsed;
  try {
    parsed = readCoverage(text, { paths, root: ctx.root });
  } catch (err) {
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel}: ${err.message}`);
  }
  const source = flags.source ?? rel;
  if (flags.source !== undefined && (typeof source !== 'string' || !SOURCE_LABEL.test(source))) throw new UnknotError('UK_CONFIG_INVALID', 'invalid coverage --source label');
  const commit = flags.commit ?? head(ctx.root);
  if (flags.commit !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new UnknotError('UK_CONFIG_INVALID', '--commit needs the full source revision');
  const digest = createHash('sha256').update(text).digest('hex');
  const previous = JSON.parse(ctx.store.meta('coverage_report') ?? 'null');
  const same = previous?.digest === digest && previous.commit === commit && previous.source === source;
  const imported_at = same ? previous.imported_at : nowISO();
  const expires_at = new Date(Date.parse(imported_at) + 30 * 86400000).toISOString();
  const info = { format: parsed.format, source, commit, digest, imported_at, expires_at };
  ctx.store.meta('coverage_report', JSON.stringify({ ...info, files: parsed.files }));
  output(flags.json ? { ...info, mapped: parsed.files.length, unmatched: parsed.unmatched } :
    `Coverage (${parsed.format}): ${parsed.files.length} mapped files, ${parsed.unmatched} unmatched. Expires ${expires_at}.`, { json: Boolean(flags.json) });
}
