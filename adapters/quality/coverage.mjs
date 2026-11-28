// Pure readers for line coverage. A line seen in multiple classes or test records is covered if any hit it.
import { posix } from 'node:path';

function xmlText(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (_, entity) => {
    if (entity[0] === '#') return String.fromCodePoint(entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
    return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }[entity];
  });
}

const attributes = (token) => Object.fromEntries([...token.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1], xmlText(a[2] ?? a[3])]));

function xmlCoverage(text, addFile, addLine) {
  const stack = [];
  const sources = [];
  let filename, pkg, format;
  let end = 0;
  function close(name) {
    if (name === (format === 'jacoco' ? 'sourcefile' : 'class')) filename = undefined;
    if (name === 'package') pkg = undefined;
  }
  // External DTD identifiers are common in both formats. No external entity is resolved.
  for (const m of text.matchAll(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\s+(?:coverage|report)\s+[^<>\[\]]*>|<\/?[\w:.-]+(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g)) {
    const gap = text.slice(end, m.index);
    if (gap.includes('<') || (!stack.length && gap.trim())) throw new Error('invalid coverage XML');
    const parent = stack.at(-1);
    if (format === 'cobertura' && parent === 'source' && gap.trim()) sources.push(xmlText(gap.trim()));
    end = m.index + m[0].length;
    const token = m[0];
    if (/^<[?!]/.test(token)) continue;
    const name = /^<\/?([\w:.-]+)/.exec(token)[1];
    if (token.startsWith('</')) {
      if (stack.pop() !== name) throw new Error('mismatched coverage XML elements');
      close(name);
      continue;
    }
    if (!stack.length) {
      if (format || !['coverage', 'report'].includes(name)) throw new Error('expected Cobertura coverage or JaCoCo report');
      format = name === 'coverage' ? 'cobertura' : 'jacoco';
    }
    if (format === 'jacoco') {
      if (name === 'package') {
        pkg = attributes(token).name;
        if (pkg === undefined || (pkg && pkg.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\')))) throw new Error('invalid JaCoCo package name');
      } else if (name === 'sourcefile') {
        const file = attributes(token).name;
        if (parent !== 'package' || pkg === undefined || !file || /[\/\\]/.test(file) || file === '.' || file === '..') throw new Error('invalid JaCoCo sourcefile');
        filename = pkg ? pkg + '/' + file : file;
        addFile(filename);
      } else if (name === 'line' && parent === 'sourcefile') {
        const { nr, ci = '0' } = attributes(token);
        addLine(filename, nr, ci);
      }
    } else if (name === 'class') {
      filename = attributes(token).filename;
      if (!filename) throw new Error('Cobertura class needs a filename');
      addFile(filename);
    } else if (name === 'line' && filename && parent === 'lines') {
      const { number, hits } = attributes(token);
      addLine(filename, number, hits);
    }
    if (!token.endsWith('/>')) stack.push(name);
    else close(name);
  }
  if (!format || stack.length || text.slice(end).trim()) throw new Error('incomplete coverage XML');
  return { sources, format };
}

/** JaCoCo paths start at the package. Index only requested suffixes, refusing ambiguous module roots. */
function jacocoPaths(paths, raw) {
  const matched = new Map();
  for (const path of paths) {
    for (let start = 0; start < path.length;) {
      const suffix = path.slice(start);
      if (raw.has(suffix)) matched.set(suffix, matched.has(suffix) ? null : path);
      const slash = path.indexOf('/', start);
      if (slash < 0) break;
      start = slash + 1;
    }
  }
  return matched;
}

export function readCoverage(text, { paths, root }) {
  const raw = new Map();
  const addFile = (path) => { if (!raw.has(path)) raw.set(path, new Map()); };
  const addLine = (path, line, hits) => {
    if (!/^\d+$/.test(line) || !Number.isSafeInteger(+line) || +line < 1 || !/^\d+$/.test(hits) || !Number.isSafeInteger(+hits)) throw new Error('invalid coverage line or hit count');
    raw.get(path).set(+line, raw.get(path).get(+line) || +hits > 0);
  };
  let format = 'lcov', sources = [];
  if (text.trimStart().startsWith('<')) ({ format, sources } = xmlCoverage(text, addFile, addLine));
  else {
    let path;
    for (const row of text.split(/\r?\n/)) {
      if (row.startsWith('SF:')) {
        if (path || !row.slice(3)) throw new Error('invalid LCOV source record');
        path = row.slice(3);
        addFile(path);
      } else if (row.startsWith('DA:')) {
        if (!path) throw new Error('LCOV DA needs an SF record');
        const [line, hits] = row.slice(3).split(',');
        addLine(path, line, hits);
      } else if (row === 'end_of_record') path = null;
    }
    if (path) throw new Error('incomplete LCOV record');
  }
  if (!raw.size) throw new Error('report has no source files');
  const normalize = (p) => posix.normalize(p.replaceAll('\\', '/'));
  const base = normalize(root) + '/';
  const relative = (p) => p.startsWith(base) ? p.slice(base.length) : p;
  // A merged Cobertura report can repeat the same source root thousands of times.
  sources = [...new Set(sources.map(normalize))];
  const byPackage = format === 'jacoco' ? jacocoPaths(paths, raw) : null;
  const mapped = new Map();
  let unmatched = 0;
  for (const [name, lines] of raw) {
    const path = relative(normalize(name));
    const options = byPackage ? [byPackage.get(name)].filter(Boolean) : paths.has(path) ? [path] : [...new Set(sources.map((s) => relative(normalize(posix.join(s, name)))).filter((p) => paths.has(p)))];
    if (options.length !== 1) { unmatched++; continue; }
    const key = options[0];
    if (!mapped.has(key)) mapped.set(key, new Map());
    const merged = mapped.get(key);
    for (const [n, covered] of lines) merged.set(n, merged.get(n) || covered);
  }
  const files = [...mapped].sort(([a], [b]) => a < b ? -1 : 1).map(([path, lines]) => {
    const executable = [...lines.keys()].sort((a, b) => a - b);
    return { path, executable, covered: executable.filter((n) => lines.get(n)) };
  });
  return { format, files, unmatched };
}

export function scopeCoverage(report, scope, head, now) {
  if (!report) return null;
  const paths = new Set(scope.map((p) => p.replace(/\/$/, '')));
  let covered = 0;
  let executable = 0;
  let measured_files = 0;
  for (const file of report.files) {
    let path = file.path;
    while (!paths.has(path) && path.lastIndexOf('/') > 0) path = posix.dirname(path);
    if (!paths.has(path) && !paths.has('.')) continue;
    measured_files++;
    covered += file.covered.length;
    executable += file.executable.length;
  }
  const { source, commit, imported_at, expires_at, digest } = report;
  return { covered, executable, measured_files, share: executable ? covered / executable : null,
    source, commit, imported_at, expires_at, digest, age_days: Math.max(0, (Date.parse(now) - Date.parse(imported_at)) / 86400000),
    stale: !commit || commit !== head || expires_at <= now };
}
