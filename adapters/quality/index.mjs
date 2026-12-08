// Clone-detection adapter (spec §11). Language-agnostic: each file is reduced to a token
// stream with comments and strings removed, identifiers collapsed to `I` and literals to
// `L` (so renamed copies still match), then k-gram hashes are thinned by winnowing so a
// shared region of any reasonable length yields at least one shared fingerprint. `link`
// compares fingerprints across files and reports clone ranges. It never reads files or
// runs anything; output is deterministic.

import { readEntry } from '../../runtime/graph/census.mjs';
import { nodeFact, prov } from '../../runtime/graph/facts.mjs';
import { QUALITY_FAMILIES, languageForPath, qualityGlobs } from '../../runtime/graph/languages.mjs';

export const EXTRACTOR = 'quality@0.1.0';
const K = 25; // k-gram length in tokens
const WINDOW = 4; // winnowing window (guarantee: any shared run of K+WINDOW-1 tokens is detected)
const MAX_FINGERPRINTS = 2000;
const MAX_CLONES = 50;
const MAX_POSTINGS = 20; // a hash seen in more files than this is boilerplate, not a clone signal
const POSTING_BATCH_FILES = 128;
const MIN_SHARED = 8;
const MIN_SHARED_RATIO = 0.3;
const MIN_RANGE_LINES = 6;
const MERGE_GAP = 1;

const KEYWORDS = new Set((
  'if else elif for foreach while do switch case default break continue return function def class interface struct enum trait impl '
  + 'import from export const let var val public private protected static final abstract async await try catch finally throw throws '
  + 'new this self super null nil None true false True False undefined in of is not and or yield lambda with as pass raise except '
  + 'fn func mod use pub match loop mut package namespace using extends implements override virtual readonly typeof instanceof '
  + 'delete void goto defer go select chan range fun object when unless until begin end rescue ensure module require elsif then'
).split(' '));

/** Which comment/string syntax family a file belongs to. */
const familyOf = (path) => languageForPath(path)?.qualityFamily ?? null;

const isIdStart = (ch) => /[A-Za-z_$\u0080-￿]/.test(ch);
const isIdPart = (ch) => /[A-Za-z0-9_$\u0080-￿]/.test(ch);

/**
 * Tokenise to [{ t, line }]. `t` is `I`, `L`, a keyword or a single punctuation character;
 * with `raw`, each token also carries its source text as `v`.
 * Deliberately forgiving: an unterminated string or comment just runs to end of input.
 */
export function tokenize(text, family, raw = false) {
  const toks = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  const slashSlash = family !== QUALITY_FAMILIES.PYTHON && family !== QUALITY_FAMILIES.RUBY;
  const hashComment = family === QUALITY_FAMILIES.PYTHON || family === QUALITY_FAMILIES.RUBY || family === QUALITY_FAMILIES.PHP;
  let start = 0;
  const push = (t, ln) => toks.push(raw ? { t, line: ln, v: text.slice(start, i) } : { t, line: ln });
  const skipTo = (end) => {
    // Consume up to and including `end`, counting newlines; end of input if not found.
    const at = text.indexOf(end, i);
    const stop = at === -1 ? n : at + end.length;
    for (let j = i; j < stop; j++) if (text.charCodeAt(j) === 10) line++;
    i = stop;
  };
  while (i < n) {
    start = i;
    const ch = text[i];
    if (ch === '\n') { line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\uFEFF') { i++; continue; }
    if (slashSlash && ch === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
    if (slashSlash && ch === '/' && text[i + 1] === '*') { i += 2; skipTo('*/'); continue; }
    if (hashComment && ch === '#' && !(family === QUALITY_FAMILIES.PHP && text[i + 1] === '[')) { while (i < n && text[i] !== '\n') i++; continue; }
    if (family === QUALITY_FAMILIES.RUBY && ch === '=' && text.startsWith('=begin', i) && (i === 0 || text[i - 1] === '\n')) { skipTo('\n=end'); continue; }
    if (family === QUALITY_FAMILIES.PYTHON && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const q = text.slice(i, i + 3);
      const startLine = line;
      i += 3;
      skipTo(q);
      push('L', startLine);
      continue;
    }
    if (ch === '"' || ch === '`' || (ch === "'" && family !== QUALITY_FAMILIES.RUST)) {
      const startLine = line;
      const multi = ch === '`';
      i++;
      while (i < n && text[i] !== ch) {
        if (text[i] === '\\') i++;
        else if (text[i] === '\n') { if (!multi) break; line++; }
        i++;
      }
      i++;
      push('L', startLine);
      continue;
    }
    if (ch === "'") {
      // Rust: a char literal is 'x' or '\x..'; anything else is a lifetime and just punctuation.
      const m = /^'(\\.[^']*|[^\\'])'/.exec(text.slice(i, i + 12));
      i += m ? m[0].length : 1;
      push(m ? 'L' : "'", line);
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      while (i < n && /[0-9A-Za-z_.]/.test(text[i])) i++;
      push('L', line);
      continue;
    }
    if (isIdStart(ch)) {
      const s = i;
      while (i < n && isIdPart(text[i])) i++;
      const word = text.slice(s, i);
      push(KEYWORDS.has(word) ? word : 'I', line);
      continue;
    }
    i++;
    push(ch, line);
  }
  return toks;
}

/**
 * Drop module plumbing before fingerprinting: import and re-export statements and
 * decorators (`@Component({...})`, `@app.get(...)`). With identifiers normalised to `I`,
 * every file's import block is the same token stream, so clones were "found" between
 * files that shared only their imports and decorator boilerplate (four repositories).
 */
export function dropBoilerplate(toks, family) {
  const out = [];
  let i = 0;
  const skipGroup = (k, open = '(', close = ')') => {
    let depth = 0;
    for (; k < toks.length; k++) {
      if (toks[k].t === open) depth++;
      else if (toks[k].t === close && --depth === 0) return k + 1;
    }
    return k;
  };
  while (i < toks.length) {
    const t = toks[i];
    if (family === QUALITY_FAMILIES.PYTHON && (t.t === 'import' || (t.t === 'from' && (i === 0 || toks[i - 1].line < t.line)))) {
      const line = t.line;
      let paren = 0;
      while (i < toks.length && (toks[i].line === line || paren > 0)) {
        if (toks[i].t === '(') paren++;
        else if (toks[i].t === ')') paren--;
        i++;
      }
      continue;
    }
    if (family !== QUALITY_FAMILIES.PYTHON && (t.t === 'import' || (t.t === 'export' && (toks[i + 1]?.t === '{' || toks[i + 1]?.t === '*')))) {
      // ... to the module specifier (`from 'x'`, or `import 'x'`), and its `;`.
      let k = i + 1;
      while (k < toks.length && toks[k].t !== ';' && !(toks[k].t === 'L' && (toks[k - 1].t === 'from' || toks[k - 1].t === 'import'))) k++;
      if (k < toks.length && toks[k].t === 'L') k++;
      if (k < toks.length && toks[k].t === ';') k++;
      // Java/Kotlin/Go imports end at the line or `;`; never swallow more than a few lines.
      if (toks[k - 1] && toks[k - 1].line - t.line <= 40) { i = k; continue; }
    }
    // A package or namespace header and a `using` directive (`using A.B;`, `using C = A.B;`) say
    // where the file lives, like an import; `using (...)` and `using var` are statements.
    if (t.t === 'package' || t.t === 'namespace' || (t.t === 'using' && family !== QUALITY_FAMILIES.PYTHON)) {
      let k = i + 1;
      while (toks[k]?.line === t.line && (toks[k].t === 'I' || toks[k].t === '.' || (t.t === 'using' && (toks[k].t === '=' || toks[k].t === 'static')))) k++;
      if (k > i + 1 && (k === toks.length || toks[k].t === ';' || toks[k].t === '{' || toks[k].line > t.line)) {
        i = toks[k]?.t === ';' ? k + 1 : k;
        continue;
      }
    }
    // Declaration-only bodies say what a type offers, not how: two unrelated interfaces matched
    // on their `Task I(I I);` member shape (#524). An interface body and an abstract signature go.
    if (t.t === 'interface' && family !== QUALITY_FAMILIES.PYTHON && family !== QUALITY_FAMILIES.RUBY) {
      // `{`, `}` or `=` inside a generic (`<T extends {a: 1}>`, `<T = {}>`) is not the body; `=>` is no close.
      let k = i + 1;
      for (let angle = 0; k < toks.length && (angle > 0 || !'{;=}'.includes(toks[k].t)); k++) {
        if (toks[k].t === '<') angle++;
        else if (toks[k].t === '>' && toks[k - 1].t !== '=') angle--;
      }
      if (toks[k]?.t === '{') { i = skipGroup(k, '{', '}'); continue; }
    }
    if (t.t === 'abstract') {
      let k = i + 1;
      while (k < toks.length && !'{;}'.includes(toks[k].t)) k++;
      if (toks[k]?.t === ';') { i = k + 1; continue; }
    }
    if (t.t === '@' && toks[i + 1]?.t === 'I') {
      let k = i + 2;
      while (toks[k]?.t === '.' && toks[k + 1]?.t === 'I') k += 2;
      if (toks[k]?.t === '(') k = skipGroup(k);
      i = k;
      continue;
    }
    out.push(t);
    i++;
  }
  return out;
}

function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const BASE = 1000003;

const DATA_TOKENS = new Set(['I', 'L', ':', ',', '{', '}', '[', ']', '.', ';', '=', 'private', 'public', 'protected', 'readonly', 'const', 'let', 'var', 'val']);

/** Lines without a token (blank, comment-only, dropped plumbing) up to the last token, as [start, end, ...] runs. */
function gapRuns(tokens) {
  const runs = [];
  let next = 1;
  for (const { line } of tokens) {
    if (line > next) runs.push(next, line - 1);
    next = Math.max(next, line + 1);
  }
  return runs;
}

/** Winnowed k-gram fingerprints: [[hash, startLine, endLine], ...] in position order, and the token-less `gaps`. */
export function fingerprint(tokens, k = K, window = WINDOW) {
  if (tokens.length < k) return { fingerprints: [], lines: tokens.length ? tokens[tokens.length - 1].line : 0, gaps: [] };
  const ids = tokens.map((x) => hashString(x.t));
  let pow = 1;
  for (let i = 0; i < k - 1; i++) pow = Math.imul(pow, BASE);
  const hashes = [];
  let h = 0;
  for (let i = 0; i < k; i++) h = (Math.imul(h, BASE) + ids[i]) | 0;
  hashes.push(h >>> 0);
  for (let i = k; i < ids.length; i++) {
    h = (Math.imul((h - Math.imul(ids[i - k], pow)) | 0, BASE) + ids[i]) | 0;
    hashes.push(h >>> 0);
  }
  const picked = [];
  let last = -1;
  const w = Math.min(window, hashes.length);
  for (let s = 0; s + w <= hashes.length; s++) {
    let min = s;
    for (let j = s + 1; j < s + w; j++) if (hashes[j] <= hashes[min]) min = j; // rightmost minimum
    if (min !== last) { picked.push(min); last = min; }
  }
  // A window made only of names, literals and object punctuation is data (style sheets,
  // option objects, injected-parameter lists), not logic: matching those produced clone
  // findings between screens that shared only their StyleSheet layout.
  const dataPrefix = new Int32Array(tokens.length + 1);
  for (let i = 0; i < tokens.length; i++) dataPrefix[i + 1] = dataPrefix[i] + (DATA_TOKENS.has(tokens[i].t) ? 1 : 0);
  const isData = (p) => dataPrefix[p + k] - dataPrefix[p] === k;
  return {
    fingerprints: picked.filter((p) => !isData(p)).map((p) => [hashes[p], tokens[p].line, tokens[p + k - 1].line]),
    lines: tokens[tokens.length - 1].line,
    gaps: gapRuns(tokens),
  };
}

const isTestPath = (p) => /(^|\/)(tests?|__tests__|spec|specs)\/|(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]*$/.test(p);

/** Lines the ranges cover, less the module's token-less lines: comments and blank lines are not clone length (#524). */
function covered(ranges, gaps) {
  const set = new Set();
  for (const [s, e] of ranges) for (let l = s; l <= e; l++) set.add(l);
  for (let g = 0; g < gaps.length; g += 2) for (let l = gaps[g]; l <= gaps[g + 1]; l++) set.delete(l);
  return set.size;
}

const gapLines = (gaps) => {
  let n = 0;
  for (let g = 0; g < gaps.length; g += 2) n += gaps[g + 1] - gaps[g] + 1;
  return n;
};

/** Merge k-gram matches [sa, ea, sb, eb] into maximal clone ranges. */
function mergeMatches(matches) {
  const sorted = [...matches].sort((x, y) => x[0] - y[0] || x[2] - y[2] || x[1] - y[1] || x[3] - y[3]);
  const merged = [];
  for (const m of sorted) {
    let target = null;
    for (const r of merged) {
      if (m[0] <= r[1] + MERGE_GAP && m[2] <= r[3] + MERGE_GAP && m[2] >= r[2] - MERGE_GAP) { target = r; break; }
    }
    if (target) {
      target[1] = Math.max(target[1], m[1]);
      target[3] = Math.max(target[3], m[3]);
      target[2] = Math.min(target[2], m[2]);
    } else merged.push([...m]);
  }
  return merged.filter((r) => r[1] - r[0] + 1 >= MIN_RANGE_LINES && r[3] - r[2] + 1 >= MIN_RANGE_LINES);
}

function dropFingerprints(path, facts) {
  for (const x of facts) {
    if (x.kind === 'node' && x.provenance?.extractor === EXTRACTOR && x.attrs?.fingerprints) {
      delete x.attrs.fingerprints;
      delete x.attrs.fp_gaps;
    }
  }
}

// What a re-map reads instead of every file's fingerprints (#145): one row per file holding its
// hashes, and for each hash seen at most MAX_POSTINGS times its count and files, in POSTING_BUCKETS
// rows by hash. A boilerplate hash keeps only its count, in the state; one that stops being
// boilerplate links every file again. Bump STATE_V when any of these change.
const STATE_V = 2;
const STAGED_STATE_V = 3;
const POSTING_BUCKETS = 1024;
const POSTINGS = '//postings'; // a repository path never starts with `/`
const bucketOf = (hash) => `${POSTINGS}/${hash % POSTING_BUCKETS}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The clone-search view of a file's facts, or null when it has no fingerprints or is not the project's code. */
function moduleOf(ctx, path, facts) {
  const f = facts?.find((x) => x.kind === 'node' && x.type === 'module' && x.provenance?.extractor === EXTRACTOR && Array.isArray(x.attrs?.fingerprints));
  if (!f || !f.attrs.fingerprints.length) return null;
  const kind = ctx.files?.get?.(path)?.kind;
  if (kind === 'generated' || kind === 'vendored') return null;
  const gaps = f.attrs.fp_gaps ?? [];
  return { path, fps: f.attrs.fingerprints, count: f.attrs.fingerprints.length, lines: (f.attrs.fp_lines ?? 0) - gapLines(gaps), gaps, test: kind === 'test' || (kind == null && isTestPath(path)) };
}

/** The clone entries of modules `a` and `b` (a's path first) from their matching fingerprints [sa, ea, sb, eb], or null. */
function clonePair(a, b, matches) {
  const smaller = Math.min(a.count, b.count);
  if (matches.length < MIN_SHARED && !(matches.length >= 3 && matches.length >= MIN_SHARED_RATIO * smaller)) return null;
  const ranges = mergeMatches(matches);
  if (!ranges.length) return null;
  const covA = covered(ranges.map((r) => [r[0], r[1]]), a.gaps);
  const covB = covered(ranges.map((r) => [r[2], r[3]]), b.gaps);
  const denom = Math.max(1, Math.min(a.lines, b.lines));
  const similarity = Math.min(1, +(Math.min(covA, covB) / denom).toFixed(3));
  return [{ other: b.path, similarity, lines: covA, ranges }, { other: a.path, similarity, lines: covB, ranges: ranges.map((r) => [r[2], r[3], r[0], r[1]]) }];
}

// Where two cloned ranges differ (#524): single names or literals in the same place are what one
// shared function would take as parameters (Tsantalis et al., "Assessing the Refactorability of
// Software Clones", TSE 2015); a span where the code itself differs is not.
const MAX_DIFFS = 12;
const SYNC = 4; // tokens that must agree again after a differing span
const MAX_SKIP = 40;
const TOKEN_CACHE = 256;
// shortcut: differences are listed only for clones at the duplicated-code detector's default
// thresholds (each reads both files; doing it for every clone added ~15 s of link on a 4k-file repository); lower them and the
// extra findings say to diff by hand. Upgrade if teams lower the thresholds routinely.
const DIFF_MIN_LINES = 20;
const DIFF_MIN_SIMILARITY = 0.5;
const tokenCaches = new WeakMap(); // link ctx -> path -> raw tokens

function rawTokens(ctx, path) {
  let cache = tokenCaches.get(ctx);
  if (!cache) tokenCaches.set(ctx, (cache = new Map()));
  if (cache.has(path)) return cache.get(path);
  let toks = null;
  try {
    const entry = ctx.files?.get?.(path);
    const text = ctx.root && entry ? readEntry(ctx.root, entry) : null;
    if (text != null) toks = dropBoilerplate(tokenize(text, familyOf(path), true), familyOf(path));
  } catch { /* unreadable now: the clone lists no differences */ }
  if (cache.size >= TOKEN_CACHE) cache.delete(cache.keys().next().value);
  cache.set(path, toks);
  return toks;
}

const spanText = (toks) => { const s = toks.map((x) => x.v).join(' '); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };

/** The differences between this module's and `other`'s cloned ranges, or undefined when either file cannot be read. */
function cloneDiffs(ctx, path, entry) {
  const mine = rawTokens(ctx, path);
  const theirs = mine && rawTokens(ctx, entry.other);
  if (!theirs) return undefined;
  const out = [];
  const seen = new Set();
  const add = (a, b, line, otherLine, param) => {
    const key = `${a}\0${b}`;
    if (out.length < MAX_DIFFS && !seen.has(key)) out.push({ a, b, line, other_line: otherLine, param }), seen.add(key);
  };
  for (const [sa, ea, sb, eb] of entry.ranges) {
    const ta = mine.filter((x) => x.line >= sa && x.line <= ea);
    const tb = theirs.filter((x) => x.line >= sb && x.line <= eb);
    const agree = (x, y) => { for (let d = 0; d < SYNC; d++) if (ta[x + d]?.t !== tb[y + d]?.t) return false; return true; };
    let i = 0;
    let j = 0;
    while (i < ta.length && j < tb.length) {
      if (ta[i].t === tb[j].t) {
        if (ta[i].v !== tb[j].v) add(ta[i].v, tb[j].v, ta[i].line, tb[j].line, true);
        i++;
        j++;
        continue;
      }
      let skip = null;
      for (let d = 1; d <= MAX_SKIP && !skip; d++) for (let x = 0; x <= d && !skip; x++) if (agree(i + x, j + d - x)) skip = [x, d - x];
      const [x, y] = skip ?? [ta.length - i, tb.length - j];
      add(spanText(ta.slice(i, i + x)), spanText(tb.slice(j, j + y)), (ta[i] ?? tb[j]).line, (tb[j] ?? ta[i]).line, false);
      i += x;
      j += y;
    }
  }
  return out;
}

const compareClones = (x, y) => y.lines - x.lines || cmp(x.other, y.other);
function cloneFact(path, entries, ctx) {
  const list = entries.sort(compareClones).slice(0, MAX_CLONES);
  for (const entry of list) {
    const diffs = ctx && entry.lines >= DIFF_MIN_LINES && entry.similarity >= DIFF_MIN_SIMILARITY && cloneDiffs(ctx, path, entry);
    if (diffs) entry.diffs = diffs;
  }
  return nodeFact('module', path, { name: path, path, attrs: { clones: list } }, prov({
    source_type: 'inference', source_ref: `${path}:${list[0].ranges[0][0]}`, extractor: EXTRACTOR, confidence: 'medium',
  }));
}

// Keep at most MAX_POSTINGS per hash and visit one module's matching peers at a
// time. Common hashes never enter the join. The warm linker reads the same
// per-file hashes, posting buckets and cutoff counts as an ordinary cold link.
function linkStaged(ctx) {
  const { db, store } = ctx.staging;
  const rows = ctx.staging.records('quality:rows');
  // Every fingerprint is appended in file order, then counted and sorted once (#627). Counting each one as it came,
  // in a bounded cache of the table, cost a random read and write per fingerprint: 44 s of a 31k-file repository's map.
  db.exec(`CREATE TEMP TABLE map_quality_fingerprints(hash INTEGER, mi INTEGER, fi INTEGER, start INTEGER, end INTEGER);
    CREATE TEMP TABLE map_quality_counts(hash INTEGER PRIMARY KEY, n INTEGER NOT NULL);
    CREATE TEMP TABLE map_quality_postings(hash INTEGER, mi INTEGER, fi INTEGER, start INTEGER, end INTEGER,
      PRIMARY KEY(hash,mi,fi)) WITHOUT ROWID`);
  try {
    const put = db.prepare('INSERT INTO temp.map_quality_fingerprints VALUES(?,?,?,?,?)');
    const mods = [];
    const processFile = (path, facts) => {
      const m = moduleOf(ctx, path, facts);
      if (!m) return;
      const { fps, ...meta } = m;
      const mi = mods.push(meta) - 1;
      const hashes = [];
      for (const [fi, [hash, start, end]] of fps.entries()) {
        hashes.push(hash);
        put.run(hash, mi, fi, start, end);
      }
      rows.set(path, hashes);
    };
    const files = ctx.factsByFile[Symbol.iterator]();
    try {
      let next = files.next();
      while (!next.done) store.tx(() => {
        for (let i = 0; i < POSTING_BATCH_FILES && !next.done; i++, next = files.next()) processFile(...next.value);
      });
    } finally { files.return?.(); }
    // A hash in more than MAX_POSTINGS places is boilerplate: it keeps a count and no postings.
    store.tx(() => {
      store.run(`INSERT INTO temp.map_quality_counts SELECT hash,count(*) FROM temp.map_quality_fingerprints
        GROUP BY hash HAVING count(*)>?`, MAX_POSTINGS);
      store.run(`INSERT INTO temp.map_quality_postings SELECT hash,mi,fi,start,end FROM temp.map_quality_fingerprints f
        WHERE NOT EXISTS (SELECT 1 FROM temp.map_quality_counts c WHERE c.hash=f.hash) ORDER BY hash,mi,fi`);
    });
    db.exec('DROP TABLE temp.map_quality_fingerprints');
    const common = new Map();
    for (const { hash, n } of store.iterate('SELECT hash,n FROM temp.map_quality_counts')) common.set(hash, n);
    db.exec('CREATE INDEX temp.map_quality_module ON map_quality_postings(mi,hash)');
    const kept = ctx.staging.records('quality:clones');
    const peers = db.prepare(`SELECT b.mi AS peer,a.start AS sa,a.end AS ea,b.start AS sb,b.end AS eb
      FROM temp.map_quality_postings a JOIN temp.map_quality_postings b ON b.hash=a.hash AND b.mi<>a.mi
      WHERE a.mi=? ORDER BY b.mi`);
    for (const [mi, a] of mods.entries()) {
      let peer = -1;
      let matches = [];
      const clones = [];
      const finish = () => {
        if (!matches.length) return;
        const b = mods[peer];
        const found = mi < peer ? clonePair(a, b, matches) : clonePair(b, a, matches);
        if (found) {
          clones.push(found[mi < peer ? 0 : 1]);
          if (clones.length > MAX_CLONES) {
            clones.sort(compareClones);
            clones.pop();
          }
        }
        matches = [];
      };
      for (const r of peers.iterate(mi)) {
        if (a.test && mods[r.peer].test) continue;
        if (r.peer !== peer) {
          finish();
          peer = r.peer;
        }
        matches.push(mi < peer ? [r.sa, r.ea, r.sb, r.eb] : [r.sb, r.eb, r.sa, r.ea]);
      }
      finish();
      if (clones.length) kept.set(a.path, cloneFact(a.path, clones, ctx));
    }

    // Write one bucket at a time even when every hash is rare.
    const buckets = `SELECT hash,mi,count(*) AS n FROM temp.map_quality_postings
      GROUP BY hash,mi ORDER BY hash % ${POSTING_BUCKETS},hash,mi`;
    const postings = store.iterate(buckets);
    try {
      let next = postings.next();
      for (let bucket = 0; bucket < POSTING_BUCKETS; bucket++) {
        const value = {};
        while (!next.done && next.value.hash % POSTING_BUCKETS === bucket) {
          const { hash, mi, n } = next.value;
          const row = value[hash] ??= [0, []];
          row[0] += n;
          row[1].push(mods[mi].path);
          next = postings.next();
        }
        rows.set(`${POSTINGS}/${bucket}`, value);
      }
    } finally { postings.return(); }
    rows.set(POSTINGS, 1);
    return { out: { [Symbol.iterator]: () => kept.values() }, kept, common, rows, relinked: mods.length, modules: mods.length };
  } finally {
    db.exec('DROP TABLE IF EXISTS temp.map_quality_fingerprints; DROP TABLE temp.map_quality_postings; DROP TABLE temp.map_quality_counts');
  }
}

/** Every file's fingerprints read: the clone search over all modules, re-pairing only what a change reaches when `inc` has a usable previous result. */
function linkAll(ctx, inc, prior) {
  const mods = [];
  for (const [path, facts] of [...(ctx.factsByFile ?? new Map())].sort((a, b) => cmp(a[0], b[0]))) {
    const m = moduleOf(ctx, path, facts);
    if (m) mods.push(m);
  }

  // Once a fingerprint is boilerplate its occurrences cannot form pairs. Retain
  // just the hash and its count, however many times it occurs in this repository.
  const postings = new Map();
  const common = new Map(); // boilerplate hash -> occurrences
  mods.forEach((m, mi) => m.fps.forEach(([hash], fi) => {
    if (common.has(hash)) return common.set(hash, common.get(hash) + 1);
    const list = postings.get(hash);
    if (!list) postings.set(hash, [[mi, fi]]);
    else if (list.length < MAX_POSTINGS) list.push([mi, fi]);
    else {
      postings.delete(hash);
      common.set(hash, MAX_POSTINGS + 1);
    }
  }));

  // A retry can see newer extraction bytes than the last successful link.
  // Take the old cutoff and old clone partners from that same publication.
  const before = prior?.clones;
  let affected = null;
  if (before) {
    affected = new Set();
    const oldBoilerplate = new Set(prior.boilerplate);
    const newlyCommon = new Set([...common.keys()].filter((hash) => !oldBoilerplate.has(hash)));
    const addPeers = (hash) => {
      for (const [mi] of postings.get(hash) ?? []) affected.add(mi);
    };
    for (const hash of oldBoilerplate) addPeers(hash); // newly eligible pairs among unchanged files
    mods.forEach((m, mi) => {
      if (inc.changed.has(m.path)) {
        affected.add(mi);
        for (const [hash] of m.fps) addPeers(hash);
      } else if ((newlyCommon.size && m.fps.some(([hash]) => newlyCommon.has(hash)))
        || (Object.hasOwn(before, m.path) && before[m.path].attrs.clones.some((c) => inc.changed.has(c.other)))) {
        affected.add(mi);
      }
    });
  }

  const pairs = new Map(); // "i,j" -> Map of "fi,fj" -> [sa,ea,sb,eb]
  for (const list of postings.values()) {
    if (list.length < 2) continue;
    if (affected && !list.some(([mi]) => affected.has(mi))) continue;
    for (let x = 0; x < list.length; x++) {
      for (let y = x + 1; y < list.length; y++) {
        const [mi, fi] = list[x];
        const [mj, fj] = list[y];
        if (mi === mj) continue;
        if (affected && !affected.has(mi) && !affected.has(mj)) continue;
        const [a, fa, b, fb] = mi < mj ? [mi, fi, mj, fj] : [mj, fj, mi, fi];
        if (mods[a].test && mods[b].test) continue; // test-to-test repetition is idiomatic
        const key = `${a},${b}`;
        if (!pairs.has(key)) pairs.set(key, new Map());
        const fpA = mods[a].fps[fa];
        const fpB = mods[b].fps[fb];
        pairs.get(key).set(`${fa},${fb}`, [fpA[1], fpA[2], fpB[1], fpB[2]]);
      }
    }
  }

  const clones = new Map(); // module index -> clone entries
  const add = (idx, entry) => {
    if (affected && !affected.has(idx)) return;
    if (!clones.has(idx)) clones.set(idx, []);
    clones.get(idx).push(entry);
  };
  for (const [key, matches] of pairs) {
    const [a, b] = key.split(',').map(Number);
    const found = clonePair(mods[a], mods[b], [...matches.values()]);
    if (found) {
      add(a, found[0]);
      add(b, found[1]);
    }
  }

  const out = [];
  const kept = Object.create(null);
  for (let idx = 0; idx < mods.length; idx++) {
    const m = mods[idx];
    if (affected && !affected.has(idx)) {
      if (Object.hasOwn(before, m.path)) out.push((kept[m.path] = before[m.path]));
      continue;
    }
    if (clones.has(idx)) out.push((kept[m.path] = cloneFact(m.path, clones.get(idx), ctx)));
  }
  // What the next map reads instead of these files' fingerprints.
  const rows = new Map(mods.map((m) => [m.path, m.fps.map(([hash]) => hash)]));
  const buckets = Array.from({ length: POSTING_BUCKETS }, () => ({}));
  for (const [hash, list] of postings) buckets[hash % POSTING_BUCKETS][hash] = [list.length, [...new Set(list.map(([mi]) => mods[mi].path))]];
  buckets.forEach((b, i) => rows.set(`${POSTINGS}/${i}`, b));
  rows.set(POSTINGS, 1);
  return { out, kept, common, rows, relinked: affected ? affected.size : mods.length, modules: mods.length };
}

/**
 * The clone search after a change, reading only the changed files, the files sharing a hash with
 * them (by the posting rows), and those that were their clones: what `linkAll` with a previous
 * result gives, or null (or a thrown Stale) when the kept rows cannot tell: another map published
 * meanwhile, or a boilerplate hash became rare.
 */
function linkChanged(ctx, inc, prior, kept, stagedClones) {
  const mods = new Map();
  const mod = (path) => {
    if (!mods.has(path)) mods.set(path, moduleOf(ctx, path, ctx.factsByFile?.get(path)));
    return mods.get(path);
  };
  // A changed file with the fingerprints and census entry it had (a comment edit) changes no pair: no posting row
  // of its hashes is read (#569), and its row is written again. Its pairs are listed again, with the differences
  // read from the text (#524).
  const same = (path) => {
    if (!inc.sameEntry?.(path) || !inc.previousFacts) return false;
    const was = moduleOf(ctx, path, inc.previousFacts(path));
    const now = mod(path);
    return Boolean(was && now) && was.lines === now.lines && was.count === now.count && JSON.stringify(was.fps) === JSON.stringify(now.fps);
  };
  const changed = new Set([...inc.changed].filter((path) => !same(path)));
  const buckets = new Map();
  const bucket = (hash) => {
    const k = bucketOf(hash);
    if (!buckets.has(k)) buckets.set(k, kept.get(k));
    if (!buckets.get(k)) throw new Stale(); // every bucket is kept: another map published meanwhile
    return buckets.get(k);
  };
  const common = new Map(prior.boilerplate.map((hash, i) => [hash, prior.counts[i]]));
  // Occurrences each hash gains or loses, and the changed files holding it now.
  const delta = new Map();
  const holders = new Map();
  for (const path of changed) {
    for (const hash of kept.get(path) ?? []) delta.set(hash, (delta.get(hash) ?? 0) - 1);
    for (const [hash] of mod(path)?.fps ?? []) {
      delta.set(hash, (delta.get(hash) ?? 0) + 1);
      (holders.get(hash) ?? holders.set(hash, new Set()).get(hash)).add(path);
    }
  }
  const affected = new Set([...changed].filter(mod));
  // Files whose every pair is worked out again: the changed files and the holders of a hash that became boilerplate.
  const drivers = new Set(affected);
  const dirty = new Set();
  for (const [hash, d] of delta) {
    if (common.has(hash)) {
      const count = common.get(hash) + d;
      if (count <= MAX_POSTINGS) return null; // its files were never kept
      common.set(hash, count);
      continue;
    }
    const b = bucket(hash);
    const [old, paths] = b[hash] ?? [0, []];
    const count = old + d;
    const unchanged = paths.filter((p) => !changed.has(p));
    if (count > MAX_POSTINGS) {
      // Newly boilerplate: the pairs it made are gone.
      for (const p of unchanged) affected.add(p), drivers.add(p);
      common.set(hash, count);
      delete b[hash];
      dirty.add(bucketOf(hash));
      continue;
    }
    const now = [...unchanged, ...(holders.get(hash) ?? [])].sort(cmp);
    // A changed file that holds the hash as before leaves its bucket as it was: it is not written again (#567).
    if (count === old && now.length === paths.length && now.every((p, i) => p === paths[i])) continue;
    dirty.add(bucketOf(hash));
    if (count) b[hash] = [count, now];
    else delete b[hash];
  }
  const peers = (hash) => (common.has(hash) ? [] : bucket(hash)[hash]?.[1] ?? []);
  for (const path of changed) for (const [hash] of mod(path)?.fps ?? []) for (const p of peers(hash)) affected.add(p);
  const before = stagedClones ?? Object.entries(prior.clones);
  const keptOf = stagedClones ? (path) => stagedClones.get(path) : (path) => prior.clones[path];
  for (const [path, fact] of before) if (!changed.has(path) && fact.attrs.clones.some((c) => changed.has(c.other))) affected.add(path);
  const sameFps = new Set([...inc.changed].filter((path) => !changed.has(path)));
  for (const [path, fact] of before) if (sameFps.has(path) || fact.attrs.clones.some((c) => sameFps.has(c.other))) affected.add(path);
  // Any other affected file keeps its pairs with unchanged files (#569): its list changes only by its pairs with the
  // changed files, so only the changed files' peers are read. Not when its kept list was cut at MAX_CLONES and held a
  // changed file: a pair below the cut can rise.
  for (const path of affected) {
    const was = keptOf(path)?.attrs.clones;
    if (was?.length >= MAX_CLONES && was.some((c) => changed.has(c.other))) drivers.add(path);
  }

  // Every pair with a driver, from the posting rows of its hashes.
  const clones = new Map();
  const seen = new Set();
  for (const a of [...drivers].sort(cmp)) {
    for (const [hash] of mod(a).fps) {
      for (const b of peers(hash)) {
        if (b === a) continue;
        const [x, y] = a < b ? [mod(a), mod(b)] : [mod(b), mod(a)];
        const key = `${x.path}\0${y.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (x.test && y.test) continue; // test-to-test repetition is idiomatic
        const at = new Map();
        y.fps.forEach(([h], fi) => { if (!common.has(h)) (at.get(h) ?? at.set(h, []).get(h)).push(fi); });
        const matches = [];
        for (const fpA of x.fps) for (const fj of at.get(fpA[0]) ?? []) matches.push([fpA[1], fpA[2], y.fps[fj][1], y.fps[fj][2]]);
        const found = clonePair(x, y, matches);
        if (!found) continue;
        const withChanged = changed.has(x.path) || changed.has(y.path);
        for (const [m, entry] of [[x, found[0]], [y, found[1]]]) {
          if (drivers.has(m.path) || (withChanged && affected.has(m.path))) (clones.get(m.path) ?? clones.set(m.path, []).get(m.path)).push(entry);
        }
      }
    }
  }
  for (const path of affected) {
    if (drivers.has(path)) continue;
    const keep = (keptOf(path)?.attrs.clones ?? []).filter((c) => !changed.has(c.other)).map(({ diffs, ...c }) => structuredClone(c));
    if (keep.length) clones.set(path, [...keep, ...(clones.get(path) ?? [])]);
  }
  // Rows read after another map published are not this publication's: link everything.
  if (kept.get(POSTINGS) === undefined) return null;

  const rows = new Map([...dirty].map((k) => [k, buckets.get(k)]));
  for (const path of inc.changed) if (mod(path)) rows.set(path, mod(path).fps.map(([hash]) => hash));
  if (stagedClones) {
    const updates = new Map();
    const order = [];
    for (const path of stagedClones.keys()) {
      if (affected.has(path) || changed.has(path)) updates.set(path, null);
      else order.push(path);
    }
    for (const [path, entries] of clones) {
      updates.set(path, cloneFact(path, entries, ctx));
      order.push(path);
    }
    order.sort(cmp);
    const out = {
      *[Symbol.iterator]() {
        for (const path of order) yield updates.get(path) ?? stagedClones.get(path);
      },
    };
    return { out, updates, summaryCount: order.length, common, rows, relinked: affected.size, modules: null };
  }
  const result = new Map();
  for (const [path, fact] of before) if (!affected.has(path) && !changed.has(path)) result.set(path, fact);
  for (const [path, entries] of clones) result.set(path, cloneFact(path, entries, ctx));
  const order = [...result.keys()].sort(cmp);
  return { out: order.map((p) => result.get(p)), kept: Object.fromEntries(order.map((p) => [p, result.get(p)])), common, rows, relinked: affected.size, modules: null };
}

class Stale extends Error {}

export default {
  id: 'quality',
  version: '0.1.4',
  kind: 'language',
  capabilities: {
    get files() { return qualityGlobs(); },
    executes: [],
    network: false,
  },

  extract(file, text) {
    if (file.kind === 'generated' || file.kind === 'vendored' || file.kind === 'binary') return [];
    const family = familyOf(file.path);
    if (!family) return [];
    const { fingerprints, lines, gaps } = fingerprint(dropBoilerplate(tokenize(text, family), family));
    const truncated = fingerprints.length > MAX_FINGERPRINTS;
    const attrs = { fingerprints: fingerprints.slice(0, MAX_FINGERPRINTS), fp_lines: lines };
    if (gaps.length) attrs.fp_gaps = gaps;
    if (truncated) attrs.fp_truncated = { dropped: fingerprints.length - MAX_FINGERPRINTS, cap: MAX_FINGERPRINTS };
    return [nodeFact('module', file.path, { name: file.path, path: file.path, attrs }, prov({
      source_type: 'ast', source_ref: `${file.path}:1`, extractor: EXTRACTOR, confidence: 'medium',
    }))];
  },

  // Link reads only its own facts of files with fingerprints; it drops every file's (`dropFingerprints`) (#145 M4).
  // `single`: its kept rows (each file's hashes, the posting buckets) are read by key (#145).
  linkInput: { part: true, single: true, reads: (f) => f.kind === 'node' && f.type === 'module' && f.provenance?.extractor === EXTRACTOR && f.attrs?.fingerprints?.length > 0 },

  link(ctx) {
    const inc = ctx.incremental;
    let prior = inc?.changed ? inc.previous : null;
    const hadStagedSummaries = prior?.v === STAGED_STATE_V;
    let stagedClones;
    if (hadStagedSummaries) {
      const clones = inc.summaries(ctx.staging?.records('quality:kept-clones'));
      if (clones.size !== prior.summaryCount) prior = null;
      else if (ctx.staging) stagedClones = clones;
      else prior = { ...prior, v: STATE_V, clones: Object.fromEntries(clones) };
    }
    const kept = (stagedClones || prior?.v === STATE_V) ? inc.kept?.() : null;
    let r = null;
    try {
      r = kept && linkChanged(ctx, inc, prior, kept, stagedClones);
    } catch (err) {
      if (!(err instanceof Stale)) throw err;
    }
    const staged = !r && ctx.staging;
    r ??= staged ? linkStaged(ctx) : linkAll(ctx, inc, prior);
    // Only this link reads fingerprints: the graph keeps the clones they found, not the hashes (#88).
    if (ctx.factsByFile?.finish) ctx.factsByFile.finish(dropFingerprints);
    else for (const [path, facts] of ctx.factsByFile ?? []) dropFingerprints(path, facts);
    const state = staged || r.updates
      ? { v: STAGED_STATE_V, summaryCount: r.summaryCount ?? r.kept.size }
      : { v: STATE_V, clones: r.kept };
    if (r.updates) inc.saveSummaries(r.updates, false);
    else if (staged || hadStagedSummaries) inc?.saveSummaries(staged ? r.kept : new Map(), true);
    inc?.save({ ...state, boilerplate: [...r.common.keys()], counts: [...r.common.values()] });
    inc?.saveFiles?.(r.rows);
    if (inc) {
      const modules = r.modules ?? [...(ctx.factsByFile?.keys() ?? [])].filter((p) => !['generated', 'vendored'].includes(ctx.files?.get?.(p)?.kind)).length;
      ctx.stats && ((ctx.stats.link ??= {}).quality = { relinked: r.relinked, modules });
    }
    return r.out;
  },
};
