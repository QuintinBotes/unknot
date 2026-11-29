// Fixed Tempo query operations. The runtime adapter receives OTLP data, never the credential.
import https from 'node:https';
import tls from 'node:tls';
import { UnknotError } from '../core/errors.mjs';
import { nowISO } from '../core/clock.mjs';
import { charge, checkWallClock, evidenceByteLimit } from '../policy/budget.mjs';
import { loadConfig } from '../policy/config.mjs';
import { decide } from '../policy/pdp.mjs';
import { parseWindow } from '../../adapters/runtime/imports.mjs';

const deny = (message) => new UnknotError('UK_POLICY_DENIED', message);
const failed = (message) => new UnknotError('UK_TOOL_FAILED', message);
const invalid = (message) => new UnknotError('UK_CONFIG_INVALID', message);

async function getJSON(url, token, remaining, ca) {
  // The origin is fixed by accepted config. This client neither follows redirects nor uses an HTTP proxy.
  const response = await new Promise((resolve, reject) => {
    const req = https.get(url, {
      agent: false, ca, rejectUnauthorized: true, signal: AbortSignal.timeout(30_000),
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
    }, resolve);
    req.on('error', () => reject(failed('Tempo HTTPS request failed for ' + url.host)));
  });
  try {
    if (response.statusCode >= 300 && response.statusCode < 400) {
      let host = url.host;
      try { host = new URL(response.headers.location ?? '', url).host; } catch { /* malformed redirect */ }
      throw deny('Tempo redirect refused from ' + url.host + ' to ' + (host.includes(token) ? '[redacted]' : host));
    }
    if (response.statusCode !== 200) throw failed('Tempo returned HTTP ' + response.statusCode + ' for ' + url.host);
    const chunks = [];
    for await (const chunk of response) {
      remaining.bytes -= chunk.length;
      if (remaining.bytes < 0) throw new UnknotError('UK_BUDGET_EXCEEDED', 'Tempo collection exceeds the evidence byte limit');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (JSON.stringify(data).includes(token)) throw failed('Tempo returned credential material');
    return data;
  } catch (err) {
    if (err instanceof UnknotError) throw err;
    throw failed('Incomplete or invalid Tempo JSON from ' + url.host);
  } finally { response.destroy(); }
}

// Tempo's protobuf JSON may encode IDs as case-sensitive base64. OTLP JSON uses hex.
function otlpId(value, bytes) {
  if (typeof value !== 'string' || value.length !== Math.ceil(bytes / 3) * 4) return value;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === bytes && decoded.toString('base64') === value ? decoded.toString('hex') : value;
}

function decodeResource(resource) {
  for (const group of resource?.scopeSpans ?? resource?.instrumentationLibrarySpans ?? []) {
    for (const span of group.spans ?? []) {
      span.traceId = otlpId(span.traceId, 16);
      span.spanId = otlpId(span.spanId, 8);
      if (span.parentSpanId) span.parentSpanId = otlpId(span.parentSpanId, 8);
    }
  }
  return resource;
}

export async function queryTempo(ctx, run, configDigest) {
  const accepted = () => {
    const cfg = loadConfig(ctx);
    if (cfg.acceptance !== 'accepted' || cfg.digest !== configDigest) throw deny('Tempo requires the current accepted configuration');
    return cfg.config;
  };
  const config = accepted();
  const settings = config.connectors?.tempo;
  if (!settings) throw deny('No Tempo connector in accepted configuration');
  let origin;
  try { origin = new URL(settings.origin); } catch { throw invalid('Invalid Tempo origin'); }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw invalid('Tempo requires an HTTPS origin without credentials, path, query or fragment');
  }
  const now = nowISO();
  let window;
  try { window = parseWindow(settings.window, now); } catch { throw invalid('Tempo requires an ISO interval or duration in connectors.tempo.window'); }
  const start = Math.floor(Date.parse(window.start) / 1000);
  const end = Math.ceil(Date.parse(window.end) / 1000);
  if (start <= 0 || end <= start) throw invalid('Tempo requires a positive Unix time window');
  const max = settings.max_traces ?? 20;
  const bytes = { bytes: evidenceByteLimit(config) };
  // Newer Node releases expose the OS trust store alongside the roots configured for Node.
  const ca = tls.getCACertificates ? [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])] : undefined;
  const get = (path, params) => {
    const effective = accepted();
    if (effective.limits.max_network_requests == null) throw deny('Network requests require an explicit positive Tempo request budget');
    if (!checkWallClock(run).ok) throw new UnknotError('UK_BUDGET_EXCEEDED', 'Tempo collection exhausted the run time budget');
    const verdict = decide({ ctx, config: effective, run, op: { op: 'net', domain: origin.hostname } });
    if (verdict.decision !== 'allow') throw deny(verdict.reasons.join(' '));
    const token = process.env[settings.token_env];
    if (!token || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw deny('Tempo bearer credential missing or invalid');
    const limit = effective.limits.max_network_requests;
    const runLimit = run.budget?.max_network_requests;
    charge(ctx, { ...run, budget: { ...run.budget, max_network_requests: Math.min(limit ?? Infinity, runLimit ?? Infinity) } }, 'network_requests');
    const url = new URL(path, origin);
    url.search = new URLSearchParams(params).toString();
    return getJSON(url, token, bytes, ca);
  };
  const search = await get('/api/search', { q: '{}', start, end, limit: max });
  // Tempo can omit an empty repeated protobuf field.
  const hits = search?.traces ?? (search?.metrics ? [] : null);
  if (!Array.isArray(hits)) throw failed('Tempo returned an invalid trace search');
  const ids = new Set();
  for (const hit of hits.slice(0, max)) {
    if (typeof hit?.traceID !== 'string' || !/^[0-9a-f]{1,32}$/i.test(hit.traceID)) throw failed('Tempo returned an invalid trace ID');
    ids.add(hit.traceID.toLowerCase());
  }
  const partialJobs = search.metrics?.completedJobs != null && Number(search.metrics.totalJobs) > Number(search.metrics.completedJobs);
  let partial = hits.length >= max || partialJobs;
  const resourceSpans = [];
  for (const id of [...ids].sort()) {
    const result = await get('/api/v2/traces/' + id, { start, end, span_pruning: false });
    const resources = result?.trace?.resourceSpans ?? result?.trace?.batches;
    if (!Array.isArray(resources)) throw failed('Tempo returned an invalid OTLP trace');
    if ((result.status != null && ![0, 'COMPLETE'].includes(result.status)) ||
        (result.pruneStatus != null && ![0, 'NOT_PRUNED'].includes(result.pruneStatus))) partial = true;
    try {
      for (const resource of resources) resourceSpans.push(decodeResource(resource));
    } catch { throw failed('Tempo returned an invalid OTLP resource'); }
  }
  return { source: 'tempo:' + origin.host, window, collected_at: nowISO(), partial, traces: ids.size, resourceSpans };
}
