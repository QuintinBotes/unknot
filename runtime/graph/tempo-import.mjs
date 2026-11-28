import { parseTraces } from '../../adapters/runtime/traces.mjs';
import { deriveTraceFacts } from '../../adapters/runtime/derive.mjs';
import { capFacts, expiry, runtimeLimits, ttlOf } from '../../adapters/runtime/util.mjs';
import { digest } from '../core/canonical.mjs';
import { UnknotError } from '../core/errors.mjs';
import { redactDeep } from '../core/redact.mjs';

export const TEMPO_KEY = 'tempo_collection';

export function tempoEvidence({ resourceSpans, ...report }, options = {}) {
  const { maxSpans, maxFacts } = runtimeLimits(options);
  const { spans, meta } = parseTraces({ resourceSpans }, { maxSpans });
  const ttlDays = ttlOf(options);
  // Trace-by-ID can also return spans outside the search window. Count starts in the queried interval.
  const start = Date.parse(report.window.start) * 1e6;
  const end = Date.parse(report.window.end) * 1e6;
  function* inWindow() {
    for (const span of spans) if (span.start_ns >= start && span.start_ns < end) yield span;
  }
  let facts;
  try {
    facts = deriveTraceFacts(inWindow(), meta, { file: report.source, options, now: report.collected_at, ttlDays, observedWindow: report.window });
  } catch { throw new UnknotError('UK_TOOL_FAILED', 'Invalid OTLP spans in Tempo response'); }
  const partial = report.partial || meta.truncated || facts.length > maxFacts;
  facts = capFacts(facts, maxFacts).map((f) => {
    if (partial) f.attrs.truncated = true;
    return redactDeep(f);
  });
  const summary = { ...report, partial, expires_at: expiry(report.window.end, ttlDays), fact_count: facts.length };
  return { summary, facts, digest: digest({ summary, facts }) };
}

// Publish the collection and projected graph in the same transaction. A stale mapper must retry.
export function tempoSnapshot(store, replacement) {
  const raw = store.meta(TEMPO_KEY);
  const previous = raw ? JSON.parse(raw) : null;
  if (replacement && (previous?.digest ?? null) !== replacement.previous) throw new UnknotError('UK_STATE_CONFLICT', 'Tempo evidence changed during collection, retry');
  return {
    entry: replacement?.entry ?? previous,
    commit() {
      if (store.meta(TEMPO_KEY) !== raw) throw new UnknotError('UK_STATE_CONFLICT', 'Tempo evidence changed during the map, retry');
      if (replacement) store.meta(TEMPO_KEY, JSON.stringify(replacement.entry));
    },
  };
}
