// Imported runtime tables (`unknot import runtime`) live in the store's meta table, one
// entry per source label, and are turned into graph facts on every map so a re-map keeps
// them. An import replaces the earlier one with the same source.

import { TEMPO_KEY } from './tempo-import.mjs';
import { DEPENDENCY_KEY } from './dependency-imports.mjs';
import { UnknotError } from '../core/errors.mjs';

const KEY = 'runtime_imports';

/** @returns {{source: string, file: string, digest: string, imported_at: string, rows: object[]}[]} */
export function loadImports(store) {
  return decodeImports(store.meta(KEY));
}

function decodeImports(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Publish changed runtime imports in the same transaction as their graph facts. */
export function runtimeImportSnapshot(store, replacement) {
  const raw = store.meta(KEY);
  let entries = decodeImports(raw);
  if (replacement) {
    const { entry, previous } = replacement;
    const current = entries.find((e) => e.source === entry.source);
    if ((current?.digest ?? null) !== previous) throw new UnknotError('UK_STATE_CONFLICT', 'Runtime import changed, retry');
    entries = [...entries.filter((e) => e.source !== entry.source), entry].sort((a, b) => a.source < b.source ? -1 : 1);
  }
  return {
    entries,
    commit() {
      if (store.meta(KEY) !== raw) throw new UnknotError('UK_STATE_CONFLICT', 'Runtime imports changed during the map, retry');
      if (replacement) store.meta(KEY, JSON.stringify(entries));
    },
  };
}

// Imported database statistics (`unknot import database-stats`) are kept the same way.
const STATS_KEY = 'database_stats_imports';

/** @returns {{source: string, file: string, digest: string, imported_at: string, format: string, rows: object[], transactions: object[]}[]} */
export function loadStatsImports(store) {
  const raw = store.meta(STATS_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveStatsImport(store, entry) {
  const rest = loadStatsImports(store).filter((e) => e.source !== entry.source);
  store.meta(STATS_KEY, JSON.stringify([...rest, entry].sort((a, b) => (a.source < b.source ? -1 : 1))));
}

// Imported delivery history (`unknot import deliveries`) is kept the same way.
const DELIVERY_KEY = 'delivery_imports';
/** The meta keys every import is kept under, for a store that must see the same evidence (diagnose --baseline). */
export const IMPORT_KEYS = [KEY, STATS_KEY, DELIVERY_KEY, DEPENDENCY_KEY, TEMPO_KEY];

/** @returns {{source: string, file: string, digest: string, imported_at: string, environment: string, rows: object[], window: object}[]} */
export function loadDeliveryImports(store) {
  const raw = store.meta(DELIVERY_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveDeliveryImport(store, entry) {
  const rest = loadDeliveryImports(store).filter((e) => e.source !== entry.source);
  store.meta(DELIVERY_KEY, JSON.stringify([...rest, entry].sort((a, b) => (a.source < b.source ? -1 : 1))));
}
