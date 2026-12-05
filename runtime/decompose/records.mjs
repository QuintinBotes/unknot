// Saved decomposition records (.unknot/decompositions/DEC-*.json): the stable fingerprint
// that lets a rerun overwrite its own record, and the list/show views over them.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { UnknotError } from '../core/errors.mjs';
import { upgradeDecomposition } from '../state/upgrade.mjs';
import { rankBy } from './readiness.mjs';
import { INVASIVENESS } from './select.mjs';

const ID = /^DEC-\d{4,}$/;
const dirOf = (ctx) => join(ctx.paths.base, 'decompositions');

/** Same target, drivers and candidate members: the same recommendation. */
export function fingerprintOf({ target, drivers, modules }) {
  return createHash('sha256').update(JSON.stringify({ target, drivers: [...drivers].sort(), modules: [...modules].sort() })).digest('hex');
}

/**
 * The earlier record a boundary replaces when its members changed (and so its fingerprint and
 * id): same target, the most members shared, at least half of the larger of the two, and not
 * already the current record of another boundary.
 * @returns {{id: string, overlap: number}|null}
 */
export function predecessorOf(records, { target, modules, self = null }, claimed) {
  const set = new Set(modules);
  const byId = new Map(records.map((r) => [r.id, r]));
  // A record another record already replaced is not the latest of its chain.
  const replaced = new Set(records.map((r) => r.supersedes).filter(Boolean));
  // Linking to a record whose own chain leads back here would make a loop.
  const leadsTo = (id, target) => {
    for (let at = byId.get(id), n = 0; at && n < records.length; at = byId.get(at.supersedes), n++) if (at.id === target) return true;
    return false;
  };
  const num = (id) => Number(id.slice(4));
  let best = null;
  for (const r of records) {
    if (r.target !== target || claimed.has(r.id) || replaced.has(r.id) || (self && leadsTo(r.id, self))) continue;
    const other = r.candidate?.modules ?? [];
    const overlap = +(other.filter((m) => set.has(m)).length / Math.max(set.size, other.length, 1)).toFixed(2);
    if (overlap >= 0.5 && (!best || overlap > best.overlap || (overlap === best.overlap && num(r.id) > num(best.id)))) best = { id: r.id, overlap };
  }
  return best;
}

/**
 * Metrics a record's treatment evaluations name (readiness rows, failed predicates, favouring
 * signals) whose value differs from the one in its boundary summary: a metric name has one
 * value per record, so this is empty for every record the runtime writes.
 * @returns {{metric: string, summary: unknown, evaluation: unknown, where: string}[]}
 */
export function metricMismatches(rec) {
  const m = rec.candidate?.metrics ?? {};
  const out = [];
  const check = (metric, value, where) => {
    if (value === null || value === undefined || !(metric in m)) return;
    if (m[metric] !== value) out.push({ metric, summary: m[metric], evaluation: value, where });
  };
  for (const r of rec.readiness_checks ?? []) check(r.signal, r.value, `readiness ${r.treatment}`);
  for (const t of rec.rejected_treatments ?? []) for (const f of t.failed_predicates ?? []) check(f.signal, f.value, `rejected ${t.treatment}`);
  for (const f of rec.favoring_signals ?? []) check(f.signal, f.value, 'favouring signal');
  return out;
}

/** A quote repeated across drivers is shared context, even in records written before this flag. */
export function flagUnspecificQuotes(provenance) {
  const keyOf = (p) => typeof p.quote === 'string' ? p.quote.trim().replace(/\s+/g, ' ') : '';
  const drivers = new Map();
  for (const p of provenance) {
    const key = keyOf(p);
    if (!key) continue;
    if (!drivers.has(key)) drivers.set(key, new Set());
    drivers.get(key).add(p.driver);
  }
  return provenance.map((p) => {
    if (!p.quote_unspecific && !(drivers.get(keyOf(p))?.size > 1)) return p;
    const { carried_from, ...shared } = p;
    return { ...shared, quote_unspecific: true };
  });
}

/** Every readable record, sorted by id. Unreadable files are skipped. */
export function loadRecords(ctx) {
  const dir = dirOf(ctx);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).filter((n) => /^DEC-\d+\.json$/.test(n)).sort()) {
    try {
      const rec = upgradeDecomposition(JSON.parse(readFileSync(join(dir, f), 'utf8')));
      if (Array.isArray(rec.driver_provenance)) rec.driver_provenance = flagUnspecificQuotes(rec.driver_provenance);
      out.push(rec);
    } catch {
      // a half-written file is not a record
    }
  }
  return out;
}

/** fingerprint -> id of the record already holding it. */
export const fingerprintIndex = (ctx) => new Map(loadRecords(ctx).filter((r) => r.fingerprint).map((r) => [r.fingerprint, r.id]));

export const currentGeneration = (ctx) => Number(ctx.store.meta('generation') ?? 0);

const staleOf = (ctx, r) => (r.graph_generation === undefined ? null : r.graph_generation !== currentGeneration(ctx));

/**
 * Why a record is no longer current, or null. Written before fingerprints existed: no rerun
 * can ever overwrite it. Older graph generation: superseded once a run since the rebuild has
 * produced records again (until then it is only stale: nothing has replaced it).
 */
export function supersededBy(r, all, gen) {
  const by = all.find((o) => o.supersedes === r.id);
  if (by) {
    const same = (key) => JSON.stringify([...(key(r) ?? [])].sort()) === JSON.stringify([...(key(by) ?? [])].sort());
    const changed = [!same((x) => x.candidate?.modules) && 'members', !same((x) => x.driver) && 'drivers'].filter(Boolean).join(' and ');
    return `replaced by ${by.id} (${Math.round((by.supersedes_overlap ?? 0) * 100)}% of members shared; its ${changed || 'members'} changed, so it has a new id)`;
  }
  if (!r.fingerprint) return 'written by an older version (no fingerprint), so no rerun overwrites it';
  // Build units replaced legacy file partitions (#74). Current scoped records and explicit drill-downs are intentional file partitions.
  const legacyFileRecord = !r.drill_down_of && !r.candidate?.units && (r.graph_generation !== gen || !r.scope);
  const byUnit = legacyFileRecord && all.find((o) => o.target === r.target && o.candidate?.units && o.graph_generation === gen);
  if (byUnit) return `written with one module per file; this target is now decomposed by build unit (as in ${byUnit.id})`;
  // Build units are keyed by manifest path since #109: a record of name-keyed units may hold two same-named projects as one.
  const named = (x) => x.candidate?.units?.some((u) => u.kind === 'build_unit' && !u.manifest);
  const byPath = named(r) && all.find((o) => o.target === r.target && o.graph_generation === gen && o.candidate?.units?.some((u) => u.manifest));
  if (byPath) return `written when build units were keyed by name, so two projects of one name were one module; units are now keyed by manifest path (as in ${byPath.id})`;
  if (r.graph_generation !== undefined && r.graph_generation < gen && all.some((o) => o.graph_generation === gen)) {
    return `older graph generation (${r.graph_generation}, now ${gen}) and not produced again since`;
  }
  return null;
}

/** Decomposition ids that a campaign or a slice names (its source, rationale or objective). */
export function referencedIds(ctx) {
  const refs = new Map();
  for (const [table, label] of [['campaigns', 'campaign'], ['slices', 'slice']]) {
    for (const row of ctx.store.all(`SELECT id, body FROM ${table}`)) {
      for (const m of String(row.body).match(/DEC-\d{4,}/g) ?? []) {
        if (!refs.has(m)) refs.set(m, []);
        if (!refs.get(m).includes(`${label} ${row.id}`)) refs.get(m).push(`${label} ${row.id}`);
      }
    }
  }
  return refs;
}

/** One row per saved record; `stale` when the graph was rebuilt since it was written. */
export function listRecords(ctx, { minFiles } = {}) {
  const all = loadRecords(ctx);
  const gen = currentGeneration(ctx);
  return all.sort(rankBy(minFiles)).map((r) => ({
    id: r.id,
    name: r.candidate.name ?? '',
    ...(r.candidate.name_share !== undefined && { name_share: r.candidate.name_share }),
    ...(r.shared_layer_share !== undefined && { drill_down_of: r.drill_down_of, shared_layer_share: r.shared_layer_share }),
    target: r.target,
    treatment: r.treatment,
    readiness: r.readiness,
    confidence: r.confidence,
    size: r.candidate.modules.length,
    graph_generation: r.graph_generation ?? null,
    stale: staleOf(ctx, r),
    superseded: supersededBy(r, all, gen),
    supersedes: r.supersedes ?? null,
  }));
}

/**
 * Remove the superseded records, except any a campaign or slice references. With `dryRun`
 * nothing is deleted. Reports what was (or would be) removed and what was kept, and why.
 */
export function pruneRecords(ctx, { dryRun = false } = {}) {
  const refs = referencedIds(ctx);
  const removed = [];
  const kept = [];
  for (const r of listRecords(ctx)) {
    if (!r.superseded) continue;
    if (refs.has(r.id)) {
      kept.push({ id: r.id, name: r.name, reason: `referenced by ${refs.get(r.id).join(', ')}`, superseded: r.superseded });
      continue;
    }
    if (!dryRun) unlinkSync(join(dirOf(ctx), `${r.id}.json`));
    removed.push({ id: r.id, name: r.name, reason: r.superseded });
  }
  return { dry_run: dryRun, removed, kept };
}

export function showRecord(ctx, id) {
  if (!ID.test(String(id))) throw new UnknotError('UK_SCHEMA_INVALID', 'decomposition id must match ^DEC-\\d{4,}$');
  const rec = loadRecords(ctx).find((r) => r.id === id);
  if (!rec) throw new UnknotError('UK_NOT_FOUND', `no decomposition recommendation ${id}`);
  return { ...rec, stale: staleOf(ctx, rec), superseded: supersededBy(rec, loadRecords(ctx), currentGeneration(ctx)) };
}

/** One line per candidate: the top reason the next more invasive treatment was rejected. */
export function summaryLine(r) {
  const rank = (t) => INVASIVENESS[t] ?? 0;
  const next = (r.rejected_treatments ?? []).filter((x) => rank(x.treatment) > rank(r.treatment)).sort((a, b) => rank(a.treatment) - rank(b.treatment) || a.treatment.localeCompare(b.treatment))[0];
  return {
    id: r.id,
    name: r.candidate.name,
    ...(r.candidate.name_share !== undefined && { name_share: r.candidate.name_share }),
    ...(r.shared_layer_share !== undefined && { drill_down_of: r.drill_down_of, shared_layer_share: r.shared_layer_share }),
    size: r.candidate.modules.length,
    treatment: r.treatment,
    confidence: r.confidence,
    readiness: r.readiness,
    ...(r.wave !== undefined ? { wave: r.wave, sequencing: r.sequencing } : {}),
    ...(r.value_tier ? { value_tier: r.value_tier.tier } : {}),
    next_rejected: next ? `${next.treatment}: ${next.reason}` : '',
  };
}
