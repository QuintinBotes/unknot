// Git history mining: parse `git log --numstat` output into commits, then derive change
// coupling (CodeScene-style degree of coupling), churn and ownership shares from them
// (spec §15A.3, research §2.2.2). Pure functions over text and commit objects: running git
// is the caller's job.
//
// Privacy (spec §21.3): author identity is reduced to a sha256 of the lowercased email at
// parse time. The email itself is never stored or returned, and nothing here ranks people;
// ownership shares exist only so a caller can map hashes to teams. The one identity that
// reaches a graph fact is a path's top window author, as `email:<16-hex sha256 prefix>`, the
// pseudonym the ownership adapter gives e-mail owners: the team view's fallback owner (#533).

import { createHash } from 'node:crypto';

const RS = '\x1e';
const US = '\x1f';

/**
 * Arguments for `git` (without the leading "git"). `core.quotepath=false` keeps non-ASCII
 * paths unquoted; `-M` makes renames show as `a => b`; the record/unit separators cannot
 * appear in a hash, timestamp or email, so parsing is unambiguous.
 */
export const GIT_LOG_ARGS = Object.freeze([
  '-c', 'core.quotepath=false',
  'log', '--no-merges', '--numstat', '-M',
  `--format=%x1e%H%x1f%ct%x1f%ae`,
]);

/** The commits `git ${GIT_LOG_ARGS}` would print, one sha per line, without reading their changes. */
export const GIT_LIST_ARGS = Object.freeze(['log', '--no-merges', '--format=%H']);

/** The only form in which an author identity leaves this module. */
export function hashAuthor(email) {
  return createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
}

/**
 * Resolve numstat rename notation to the new path (or with `before`, the old one): `a => b`,
 * `dir/{a => b}/c`, `{ => b}/c` and `{a => }/c` (an empty side collapses its slash).
 */
export function resolveRename(raw, before = false) {
  const brace = raw.match(/^(.*)\{(.*?) => (.*?)\}(.*)$/);
  if (brace) return `${brace[1]}${brace[before ? 2 : 3]}${brace[4]}`.replace(/\/{2,}/g, '/').replace(/^\//, '');
  const plain = raw.indexOf(' => ');
  return plain === -1 ? raw : before ? raw.slice(0, plain) : raw.slice(plain + 4);
}

/**
 * Parse the output of `git ${GIT_LOG_ARGS}`. Binary files report `-` counts and are kept
 * with 0/0 lines (they still count as a touched file). Malformed lines are skipped.
 * A renamed file also names its old path (`from`).
 * @returns {{ sha:string, time:number, author?:string, files:{path:string, added:number, deleted:number, from?:string}[] }[]}
 */
export function parseGitLog(text) {
  const commits = [];
  for (const chunk of String(text).split(RS)) {
    if (!chunk.trim()) continue;
    const lines = chunk.split('\n');
    const [sha, ct, email = ''] = lines[0].split(US);
    if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha.trim())) continue;
    const files = [];
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].startsWith('diff --git ')) break; // a patch follows the numstat: its lines are content
      const m = lines[i].match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!m) continue;
      const path = resolveRename(m[3]);
      const from = resolveRename(m[3], true);
      files.push({ path, added: m[1] === '-' ? 0 : Number(m[1]), deleted: m[2] === '-' ? 0 : Number(m[2]), ...(from !== path && { from }) });
    }
    commits.push({ sha: sha.trim(), time: Number(ct), ...(email && { author: hashAuthor(email) }), files });
  }
  return commits;
}

const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

/** Unique paths of a commit that pass the filter, in sorted order. */
function touched(commit, pathFilter) {
  const set = new Set();
  for (const f of commit.files) if (!pathFilter || pathFilter(f.path)) set.add(f.path);
  return [...set].sort();
}

/** Whether a commit crosses the changeset limit, stopping as soon as it does. */
export function largeChangeset(files, limit) {
  if (files.length <= limit) return false;
  const paths = new Set();
  for (const { path } of files) {
    paths.add(path);
    if (paths.size > limit) return true;
  }
  return paths.size > limit;
}

/**
 * Change coupling. Commits touching more than `maxChangeset` files (before path filtering:
 * a mass reformat is a mass reformat whatever you look at) are ignored and counted. For a
 * pair, degree = shared / ((rev_a + rev_b) / 2); pairs below `minSharedCommits` or
 * `minDegree` are dropped. Pairs sort by degree, shared, then path, so output is stable.
 * Cost is O(sum of k^2) over commits with k <= maxChangeset files.
 */
export function coChange(commits, { maxChangeset = 50, minSharedCommits = 10, minDegree = 0, pathFilter, keepChanges = false, previous, save } = {}) {
  const revisions = new Map(previous?.revisions);
  const shared = new Map(previous?.shared);
  const addedChanges = [];
  let ignoredCommits = previous?.ignoredCommits ?? 0;
  let consideredCommits = previous?.consideredCommits ?? 0;
  for (const c of commits) {
    if (largeChangeset(c.files, maxChangeset)) { ignoredCommits++; continue; }
    const paths = touched(c, pathFilter);
    if (!paths.length) continue;
    if (keepChanges) addedChanges.push(paths);
    consideredCommits++;
    for (const p of paths) revisions.set(p, (revisions.get(p) ?? 0) + 1);
    for (let i = 0; i < paths.length; i++) {
      for (let j = i + 1; j < paths.length; j++) {
        const key = `${paths[i]}\0${paths[j]}`;
        shared.set(key, (shared.get(key) ?? 0) + 1);
      }
    }
  }
  const changes = previous ? [...addedChanges, ...previous.changes] : addedChanges;
  if (save) save({ revisions: [...revisions], shared: [...shared], changes, ignoredCommits, consideredCommits });
  return { revisions, pairs: changePairs(shared, revisions, minSharedCommits, minDegree), ignoredCommits, consideredCommits, options: { maxChangeset, minSharedCommits, minDegree }, ...(keepChanges && { changes }) };
}

function changePairs(shared, revisions, minSharedCommits, minDegree) {
  const pairs = [];
  for (const [key, n] of shared) {
    if (n < minSharedCommits) continue;
    const [a, b] = key.split('\0');
    const degree = n / ((revisions.get(a) + revisions.get(b)) / 2);
    if (degree >= minDegree) pairs.push({ a, b, shared: n, degree });
  }
  pairs.sort((x, y) => y.degree - x.degree || y.shared - x.shared || cmp(x.a, y.a) || cmp(x.b, y.b));
  return pairs;
}

/** Count each pair once per eligible commit, including groups with overlapping membership. */
export function groupedCoChange(changes, groupsOf, minSharedCommits) {
  const revisions = new Map();
  const shared = new Map();
  const internal = new Map();
  for (const paths of changes) {
    const touchedGroups = new Map();
    for (const path of paths) {
      for (const group of groupsOf(path)) {
        // Null means the commit touched multiple distinct files in this group.
        touchedGroups.set(group, touchedGroups.has(group) ? null : path);
      }
    }
    const groups = [...touchedGroups.keys()].sort();
    for (let i = 0; i < groups.length; i++) {
      const a = groups[i];
      const first = touchedGroups.get(a);
      revisions.set(a, (revisions.get(a) ?? 0) + 1);
      if (first === null) internal.set(a, (internal.get(a) ?? 0) + 1);
      for (let j = i + 1; j < groups.length; j++) {
        const b = groups[j];
        if (first !== null && first === touchedGroups.get(b)) continue;
        const key = `${a}\0${b}`;
        shared.set(key, (shared.get(key) ?? 0) + 1);
      }
    }
  }
  for (const [group, count] of internal) if (count < minSharedCommits) internal.delete(group);
  return { pairs: changePairs(shared, revisions, minSharedCommits, 0), internal, revisions };
}

/** Retained internal and crossing commit-pair weights per group. */
export function coChangeBoundaries({ pairs, internal }) {
  const groups = new Map();
  const statsOf = (id) => {
    if (!groups.has(id)) groups.set(id, { inside: internal.get(id) ?? 0, crossing: 0, partners: new Map() });
    return groups.get(id);
  };
  for (const id of internal.keys()) statsOf(id);
  for (const { a, b, shared } of pairs) {
    for (const [id, other] of [[a, b], [b, a]]) {
      const stats = statsOf(id);
      stats.crossing += shared;
      stats.partners.set(other, shared);
    }
  }
  return groups;
}

/** Per-path commit count, lines added/deleted and the latest commit time. */
export function churn(commits, previous, paths) {
  const out = new Map();
  for (const c of commits) {
    const seen = new Set();
    for (const f of c.files) {
      if (paths && !paths.has(f.path)) continue;
      let e = out.get(f.path);
      if (!e) out.set(f.path, (e = { commits: 0, added: 0, deleted: 0, last_time: 0 }));
      if (!seen.has(f.path)) { e.commits++; seen.add(f.path); }
      e.added += f.added;
      e.deleted += f.deleted;
      if (c.time > e.last_time) e.last_time = c.time;
    }
  }
  for (const [path, prior] of previous ?? []) {
    const current = out.get(path);
    if (!current) out.set(path, prior);
    else {
      current.commits += prior.commits;
      current.added += prior.added;
      current.deleted += prior.deleted;
      current.last_time = Math.max(current.last_time, prior.last_time);
    }
  }
  return out;
}

/**
 * Share of each path's commits per author hash (shares sum to 1). For mapping hashes onto
 * teams to compute ownership alignment; never to rank individuals.
 */
export function ownershipShares(commits) {
  const counts = new Map();
  for (const c of commits) {
    for (const p of new Set(c.files.map((f) => f.path))) {
      if (!counts.has(p)) counts.set(p, new Map());
      const m = counts.get(p);
      m.set(c.author, (m.get(c.author) ?? 0) + 1);
    }
  }
  const out = new Map();
  for (const [p, m] of counts) {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    out.set(p, new Map([...m].sort((x, y) => cmp(x[0], y[0])).map(([h, n]) => [h, n / total])));
  }
  return out;
}

/** Summarize author shares while identities are in memory: counts, plus the top author's pseudonym and share. */
export function contributorCounts(commits) {
  const result = new Map();
  for (const [path, shares] of ownershipShares(commits)) {
    const squares = [...shares.values()].reduce((sum, share) => sum + share * share, 0);
    // Shares are sorted by hash, so a tie goes to the smaller hash.
    const [top, share] = [...shares].reduce((best, s) => (s[1] > best[1] ? s : best));
    result.set(path, { contributors: shares.size, effective_contributors: 1 / squares,
      ...(top && { top_author: `email:${top.slice(0, 16)}`, top_author_share: +share.toFixed(3) }) });
  }
  return result;
}

export const concentrationDefaults = Object.freeze({ min_commits: 10, max_effective: 1.25 });

export function contributorAnalysisEnabled(config) {
  return config?.detectors?.module?.enabled !== false && config?.detectors?.['module.knowledge-concentration']?.enabled !== false;
}

export function hasKnowledgeRisk(attrs, options = {}) {
  const min = Number.isFinite(options.min_commits) ? options.min_commits : concentrationDefaults.min_commits;
  const max = Number.isFinite(options.max_effective) ? options.max_effective : concentrationDefaults.max_effective;
  return attrs.inactive_contributors > 0 || (attrs.window_commits >= min
    && Number.isFinite(attrs.effective_contributors) && attrs.effective_contributors <= max);
}

/** Compare historical path authors with recent authors anywhere in HEAD's ancestry.
 * Git prefixes each author header with NUL and its first path with one formatting newline.
 * Paths themselves are NUL-terminated, including ones that contain newlines.
 */
export function inactiveContributorCounts(recentEmails, pathLog, quietPaths) {
  const active = new Set(recentEmails.split('\n').filter(Boolean).map(hashAuthor));
  const covered = new Set();
  const historical = new Map();
  let author, header = false, firstPath = false;
  for (let offset = 0, end; (end = pathLog.indexOf('\0', offset)) !== -1; offset = end + 1) {
    const field = pathLog.slice(offset, end);
    if (!field) { header = true; continue; }
    if (header) {
      const email = field.slice('author:'.length);
      author = email ? hashAuthor(email) : null;
      header = false;
      firstPath = true;
      continue;
    }
    const path = firstPath ? field.replace(/^\n/, '') : field;
    firstPath = false;
    if (!quietPaths.has(path) || covered.has(path)) continue;
    if (!author || active.has(author)) {
      covered.add(path);
      historical.delete(path);
    } else {
      if (!historical.has(path)) historical.set(path, new Set());
      historical.get(path).add(author);
    }
  }
  return new Map([...historical].map(([path, authors]) => [path, authors.size]));
}

/** Parse the lightweight commit/author listing for cached diffs without storing an identity. */
export function commitAuthors(listing) {
  return new Map(listing.trimEnd().split('\n').filter(Boolean).map((line) => {
    const [sha, email] = line.split(US);
    return [sha, hashAuthor(email)];
  }));
}

/**
 * Co-change between groups (modules, packages, candidates). Without `commits` the result
 * is file-pair level: `weight` sums the shared counts of cross-group file pairs and
 * `maxDegree` is the strongest file pair. With the original `commits` it is commit level
 * and exact: `shared` is commits touching both groups (same changeset filter as the input
 * result), `degree` = shared / ((rev_a + rev_b) / 2). Group-internal co-change is tallied
 * in `internal`; groups mapping to null are dropped.
 */
export function aggregate(coChangeResult, groupFn, { commits } = {}) {
  const pairs = new Map();
  const internal = new Map();
  const groupRevisions = new Map();
  const bump = (map, key, by, init) => { const e = map.get(key) ?? init(); by(e); map.set(key, e); };
  const finish = () => [...pairs.values()].sort((x, y) => (y.degree ?? y.weight) - (x.degree ?? x.weight) || cmp(x.a, y.a) || cmp(x.b, y.b));

  if (commits) {
    const { maxChangeset } = coChangeResult.options;
    for (const c of commits) {
      if (largeChangeset(c.files, maxChangeset)) continue;
      const groups = [...new Set(c.files.map((f) => groupFn(f.path)).filter((g) => g != null))].sort();
      for (const g of groups) groupRevisions.set(g, (groupRevisions.get(g) ?? 0) + 1);
      for (let i = 0; i < groups.length; i++) {
        for (let j = i + 1; j < groups.length; j++) {
          bump(pairs, `${groups[i]}\0${groups[j]}`, (e) => { e.shared++; }, () => ({ a: groups[i], b: groups[j], shared: 0 }));
        }
      }
    }
    for (const p of pairs.values()) p.degree = p.shared / ((groupRevisions.get(p.a) + groupRevisions.get(p.b)) / 2);
  }

  for (const { a, b, shared, degree } of coChangeResult.pairs) {
    const ga = groupFn(a);
    const gb = groupFn(b);
    if (ga == null || gb == null) continue;
    if (ga === gb) { internal.set(ga, (internal.get(ga) ?? 0) + shared); continue; }
    if (commits) continue;
    const [x, y] = ga < gb ? [ga, gb] : [gb, ga];
    bump(pairs, `${x}\0${y}`, (e) => { e.weight += shared; e.filePairs++; e.maxDegree = Math.max(e.maxDegree, degree); }, () => ({ a: x, b: y, weight: 0, filePairs: 0, maxDegree: 0 }));
  }
  return { pairs: finish(), internal, groupRevisions: commits ? groupRevisions : null };
}

/**
 * Arguments that print each commit's changes as zero-context hunks (#527), for `--no-walk --stdin`.
 * Explicit options override user diff configuration that would change the text parsePatches reads.
 */
export const GIT_PATCH_ARGS = Object.freeze([
  '-c', 'core.quotepath=false', 'log', '-p', '-U0', '--inter-hunk-context=0', '-M', '--no-prefix',
  '--no-color', '--no-ext-diff', '--no-textconv', '--format=%x1e%H',
]);

/** Leading whitespace of a diff content line, in spaces (a tab is four); blank lines count zero. */
function indentOf(line) {
  let n = 0;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === ' ') n++;
    else if (line[i] === '\t') n += 4;
    else return n;
  }
  return 0;
}

/** Indentation complexity of a whole text (Tornhill's whitespace complexity), in spaces. */
export const indentComplexity = (text) => String(text).split('\n').reduce((n, line) => n + indentOf(` ${line}`), 0);

/**
 * Parse `git ${GIT_PATCH_ARGS}` (or a log that adds the same patch options to numstat) into
 * sha → [[path, indentDelta, os, oc, ns, nc, ...]]: per changed file the net change of its
 * indentation complexity, in spaces, and its hunks. A hunk's start is normalised to the first
 * line of its region, so an insertion or deletion point is the line after the gap. Each hunk's
 * content lines are consumed by count, so no content line is mistaken for a header. Deleted
 * files and C-quoted paths are skipped.
 */
export function parsePatches(text) {
  const out = new Map();
  for (const chunk of String(text).split(RS)) {
    if (!chunk.trim()) continue;
    const lines = chunk.split('\n');
    const sha = lines[0].split(US)[0].trim();
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) continue;
    const files = [];
    let cur = null;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('diff --git ')) cur = null;
      else if (line.startsWith('+++ ')) {
        const path = line.slice(4).replace(/\t$/, ''); // git ends a name holding a space with a tab
        cur = path === '/dev/null' || path.startsWith('"') ? null : [path, 0];
        if (cur) files.push(cur);
      } else if (line.startsWith('@@ ')) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!m) continue;
        const oc = m[2] === undefined ? 1 : +m[2];
        const nc = m[4] === undefined ? 1 : +m[4];
        let delta = 0;
        for (let k = oc + nc; k > 0 && i + 1 < lines.length;) {
          const content = lines[++i];
          if (content[0] === '\\') continue; // "\ No newline at end of file"
          delta += content[0] === '+' ? indentOf(content) : -indentOf(content);
          k--;
        }
        if (cur) {
          cur[1] += delta;
          cur.push(+m[1] + (oc ? 0 : 1), oc, +m[3] + (nc ? 0 : 1), nc);
        }
      }
    }
    out.set(sha, files);
  }
  return out;
}

/** Where a line before a commit is after it: [first, last]; a replaced line covers what replaced it. */
function shiftLine(x, hunks) {
  let d = 0;
  for (let i = 0; i < hunks.length; i += 4) {
    const os = hunks[i], oc = hunks[i + 1], ns = hunks[i + 2], nc = hunks[i + 3];
    if (x < os) break;
    if (x < os + oc) return [ns, ns + Math.max(nc, 1) - 1];
    d = ns + nc - os - oc;
  }
  return [x + d, x + d];
}

/**
 * Per path, the line ranges each counted commit changed, carried forward to the newest
 * commit's line numbers, and the net indentation change of those commits (#527). `commits`
 * run oldest first and carry `patch` (parsePatches); every commit moves the earlier ranges,
 * only the `counted` ones add theirs. `previous` (the same shape, up to an earlier newest
 * commit) makes this incremental: a later commit moves only the ranges of the files it touches.
 * A file a commit changed (by its numstat `files`) without hunks to move its ranges by (a patch
 * not read, a deletion), or renamed away, is unmeasured from then on: {indent: null, commits: null}.
 * shortcut: ranges do not follow renames, and a merged branch is replayed in log order rather
 * than on its own parent; replay each branch on its parent if function churn drifts.
 * @returns {Map<string, {indent:number|null, commits:number[][]|null}>} commits: flat [start, end, ...] per commit, oldest first
 */
export function lineTouches(commits, counted, previous, paths) {
  const out = new Map(previous);
  for (const c of commits) {
    const read = new Set((c.patch ?? []).map(([path]) => path));
    for (const f of c.files ?? []) {
      for (const path of [f.from, f.added + f.deleted > 0 && !read.has(f.path) && f.path]) {
        if (path && (!paths || paths.has(path)) && (out.has(path) || counted.has(c.sha))) out.set(path, UNMEASURED);
      }
    }
    for (const [path, indent, ...hunks] of c.patch ?? []) {
      if (paths && !paths.has(path)) continue;
      const prior = out.get(path);
      if ((!prior && !counted.has(c.sha)) || prior?.commits === null) continue;
      const t = { indent: prior?.indent ?? 0, commits: (prior?.commits ?? []).map((ranges) => {
        const moved = [];
        for (let i = 0; i < ranges.length; i += 2) {
          const start = shiftLine(ranges[i], hunks)[0];
          moved.push(start, Math.max(start, shiftLine(ranges[i + 1], hunks)[1]));
        }
        return moved;
      }) };
      if (counted.has(c.sha)) {
        t.indent += indent;
        const own = [];
        for (let i = 0; i < hunks.length; i += 4) {
          const ns = hunks[i + 2], nc = hunks[i + 3];
          own.push(nc ? ns : Math.max(1, ns - 1), nc ? ns + nc - 1 : ns);
        }
        t.commits.push(own);
      }
      out.set(path, t);
    }
  }
  return out;
}

const UNMEASURED = Object.freeze({ indent: null, commits: null });

/** How many of a file's touching commits changed a line in [start, end]. */
export function commitsTouching(touches, start, end) {
  let n = 0;
  for (const ranges of touches ?? []) {
    for (let i = 0; i < ranges.length; i += 2) {
      if (ranges[i] <= end && ranges[i + 1] >= start) { n++; break; }
    }
  }
  return n;
}
