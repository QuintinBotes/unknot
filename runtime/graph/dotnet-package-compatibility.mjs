// Compare a declared package version with a local inventory of its managed asset TFMs.
// A package with no matching managed asset can still restore through NuGet fallback.
// Runtime compatibility requires a build and tests.
import { UnknotError } from '../core/errors.mjs';

const modern = /^net([5-9]|[1-9]\d+)\.0(?:-([a-z]+)(\d+(?:\.\d+){0,3})?)?$/;
function framework(value) {
  const match = modern.exec(value);
  return match && { major: Number(match[1]), platform: match[2], platformVersion: match[3] };
}

function exactVersion(value) {
  if (typeof value !== 'string') return null;
  const bare = /^\[([^,\]]+)\]$/.exec(value)?.[1] ?? value;
  const v = /^(\d+(?:\.\d+){0,3})(-[\w.-]+)?(\+[\w.-]+)?$/.exec(bare);
  if (!v) return null;
  return v[1].split('.').map((n) => n.replace(/^0+(?=\d)/, '')).join('.').replace(/(?:\.0)+$/, '') + (v[2] ?? '').toLowerCase() + (v[3] ?? '');
}

function versionAtLeast(left, right) {
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta > 0;
  }
  return true;
}

function assetMatch(asset, target) {
  if (asset === target) return true;
  const requested = framework(target);
  if (!requested) return null;
  if (/^netstandard(?:1\.[0-6]|2\.[01])$/.test(asset)) return true;
  if (/^netcoreapp(?:1\.[01]|2\.[012]|3\.[01])$/.test(asset)) return true;
  if (/^net(?:[1-4]\d{1,2})(?:-client)?$/.test(asset)) return false;
  const offered = framework(asset);
  if (!offered) return null;
  if (offered.major > requested.major) return false;
  if (!offered.platform) return true;
  if (offered.platform !== requested.platform) return false;
  if (offered.platformVersion && requested.platformVersion) return versionAtLeast(requested.platformVersion, offered.platformVersion);
  // The SDK supplies omitted platform versions. Inferring that default requires the SDK/workload.
  return null;
}

function invalid(reason) {
  throw new UnknotError('UK_SCHEMA_INVALID', 'Invalid package metadata. ' + reason);
}

export function packageMetadata(document, source) {
  if (document?.schema_version !== 1 || !Array.isArray(document.packages)) invalid('Expected schema_version 1 and a packages array.');
  const index = new Map();
  for (const [i, row] of document.packages.entries()) {
    const version = exactVersion(row?.version);
    if (typeof row?.id !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(row.id) || !version || !Array.isArray(row.asset_frameworks) ||
        !row.asset_frameworks.every((v) => typeof v === 'string' && v.trim() && v.length <= 128)) {
      invalid('Entry ' + i + ' needs a package ID, an exact version and an array of asset frameworks.');
    }
    const key = row.id.toLowerCase() + '/' + version;
    if (index.has(key)) invalid('Duplicate package version ' + key + '.');
    index.set(key, { frameworks: [...new Set(row.asset_frameworks.map((v) => v.trim().toLowerCase()))].sort(),
      evidence: { path: source, pointer: '/packages/' + i } });
  }
  return index;
}

export function packageCompatibility(pkg, target, index) {
  if (!index) return { compatibility: 'unknown' };
  const row = index.get(pkg.name.toLowerCase() + '/' + exactVersion(pkg.version));
  if (!row) return { compatibility: 'unknown', reason: 'The export has no entry for this exact package version.' };
  const results = row.frameworks.map((asset) => assetMatch(asset, target));
  const exact = row.frameworks.indexOf(target);
  const matched = exact >= 0 ? exact : results.indexOf(true);
  if (matched >= 0) return { compatibility: 'compatible', asset_framework: row.frameworks[matched], evidence: row.evidence };
  if (results.length && results.every((r) => r === false)) return { compatibility: 'no-compatible-asset', asset_frameworks: row.frameworks, evidence: row.evidence };
  return { compatibility: 'unknown', reason: 'The available asset frameworks do not establish compatibility with this target.', evidence: row.evidence };
}
