// SARIF 2.1.0 for code scanning. Only the fields needed for review leave the finding.
import { redact } from '../core/redact.mjs';

const LEVEL = { low: 'note', medium: 'warning', high: 'error' };
export const SARIF_MAX_RESULTS = 5000;

// A scope can name a directory. Resolve it against the mapped files without reading the checkout.
function scopeFiles(paths) {
  const files = new Map();
  for (const path of paths) {
    files.set(path, path);
    let dir = path;
    while (dir.includes('/')) {
      dir = dir.slice(0, dir.lastIndexOf('/'));
      if (files.has(dir)) break;
      files.set(dir, path);
    }
    if (!files.has('.')) files.set('.', path);
  }
  return files;
}

function firstLocation(f, files) {
  for (const e of f.evidence) {
    const match = /^(.+):([1-9]\d*)$/.exec(e.source_ref ?? '');
    if (match && files.get(match[1]) === match[1] && Number.isSafeInteger(Number(match[2]))) {
      return { path: match[1], line: Number(match[2]), scope: false };
    }
  }
  const path = f.scope.map((entry) => files.get(entry.replace(/\/$/, ''))).find(Boolean);
  return path && { path, line: 1, scope: true };
}

export function findingsSarif(findings, { limit = SARIF_MAX_RESULTS, prefix = '', paths, redactPatterns = [] } = {}) {
  const clean = (text) => redact(text, { extraPatterns: redactPatterns }).text;
  const files = scopeFiles(paths);
  const rules = new Map();
  const results = [];
  const maxResults = Math.min(limit, SARIF_MAX_RESULTS);
  let unlocated = 0;
  for (const f of findings) {
    const loc = firstLocation(f, files);
    if (!loc) {
      unlocated++;
      continue;
    }
    if (results.length >= maxResults) continue;
    if (!rules.has(f.kind)) {
      const description = { text: clean(f.why_accidental) };
      rules.set(f.kind, {
        id: f.kind,
        shortDescription: { text: f.kind.split('.').at(-1).replaceAll('-', ' ') },
        fullDescription: description,
        help: description,
      });
    }
    let message = clean(`${f.title}\n${f.smallest_simplification}`);
    if (loc.scope) message += '\nLocation is the first file in the finding’s scope.';
    const locations = [{ physicalLocation: {
      artifactLocation: { uri: clean(prefix + loc.path).split('/').map(encodeURIComponent).join('/') },
      region: { startLine: loc.line },
    } }];
    results.push({
      ruleId: f.kind, level: LEVEL[f.severity], message: { text: message }, locations,
      partialFingerprints: { 'unknotFinding/v1': f.fingerprint },
      properties: { evidenceLabels: [...new Set(f.evidence.map((e) => e.label))].sort() },
    });
  }
  const omitted = findings.length - results.length;
  return {
    $schema: 'https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/schemas/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'Unknot', fullName: 'Unknot architecture diagnostics', rules: [...rules.values()] } },
      results,
      ...(omitted > 0 && { properties: { omittedResults: omitted, ...(unlocated && { unlocatedResults: unlocated }) } }),
    }],
  };
}
