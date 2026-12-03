// Whether a "refactor" diff is only a refactoring (#530). A rename, move or extraction keeps every
// literal, operator and control-flow keyword of the JavaScript/TypeScript it touches, and adds or
// removes a call only together with the function it extracts or inlines. Compared across all changed
// JS/TS files at once (so code moved between files cancels out), anything else is a non-refactoring
// edit. A function present on both sides with the same token count must also keep its tokens in order,
// up to consistent renames of its identifiers; a member name may change only when the changed files
// declare the old name before and the new one after. A deletion-only patch is judged only on the
// functions that survive it.
// It is advisory: a heuristic that never passes or fails a slice. It adds a human-review obligation
// when it sees an edit, and finding none is no evidence that behaviour is preserved.
// It judges slices that claim a mechanical refactoring: a pinned transform, or a plan naming one of
// the cards below. Any other change is reviewed as the change it is.

import { tokenize } from '../../adapters/language/javascript/tokenizer.mjs';
import { buildMatch } from '../../adapters/language/javascript/tokutil.mjs';
import { analyze } from '../../adapters/language/javascript/structure.mjs';
import { git } from '../apply/git.mjs';
import { LANGUAGE_IDS, languageForPath } from '../graph/languages.mjs';
import { diffKinds } from '../policy/kinds.mjs';
import { changedPaths } from './checks.mjs';

const LITERALS = new Set(['num', 'str', 're', 'tpl', 'tplh', 'tplm', 'tplt']);
const VALUES = new Set(['true', 'false', 'null', 'undefined']);
const FLOW = new Set(['if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
  'await', 'yield', 'new', 'delete', 'typeof', 'instanceof', 'in', 'void']);
const OPS = new Set(['+', '-', '*', '/', '%', '**', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '&&', '||', '??', '!', '~', '&', '|', '^',
  '<<', '>>', '>>>', '?', '++', '--', '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']);
const MARK = 'non-refactoring-edit';
const REFACTORING_CARDS = ['code.extract-function', 'code.inline-function', 'code.inline-wrapper'];
const isJs = (p) => [LANGUAGE_IDS.JAVASCRIPT, LANGUAGE_IDS.TYPESCRIPT].includes(languageForPath(p)?.id);

const KEYWORDS = new Set([...FLOW, ...VALUES, 'return', 'const', 'let', 'var', 'function', 'class', 'this', 'super', 'extends',
  'import', 'export', 'default', 'of', 'async', 'static', 'get', 'set', 'as', 'satisfies', 'keyof', 'readonly']);
const isP = (t, ...vs) => t?.t === 'p' && vs.includes(t.v);
const isMember = (tokens, i) => isP(tokens[i - 1], '.', '?.');
// A module specifier changes when code moves; that is the move, not a behaviour change.
const isSpecifier = (tokens, i) => tokens[i].t === 'str' && i > 0 && ((tokens[i - 1].t === 'id' && ['from', 'import'].includes(tokens[i - 1].v)) ||
  (isP(tokens[i - 1], '(') && tokens[i - 2]?.t === 'id' && ['require', 'import'].includes(tokens[i - 2].v)));

/** Literals, operators and control flow (as counts), calls, declared functions with their tokens, and declared member names of one file's text. */
function profile(path, text, into) {
  const ts = languageForPath(path)?.id === LANGUAGE_IDS.TYPESCRIPT;
  const { tokens, n } = tokenize(text, { ts });
  const { functions, calls } = analyze(tokens, n, buildMatch(tokens, n).match, { ts });
  const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    // A key, a type member or an assigned property declares the name (`price:`, `this.price =`).
    if (t.t === 'id' && (isP(tokens[i + 1], ':') || (isMember(tokens, i) && isP(tokens[i + 1], '=')))) into.declared.add(t.v);
    // In TypeScript these are mostly type syntax (unions, intersections, optional members), not behaviour.
    const typeOnly = ts && t.t === 'p' && (t.v === '|' || t.v === '&' || (t.v === '?' && isP(tokens[i + 1], ':')));
    if (typeOnly) continue;
    if ((LITERALS.has(t.t) && !isSpecifier(tokens, i)) || (t.t === 'id' && VALUES.has(t.v))) bump(into.literals, JSON.stringify(t.v));
    else if ((t.t === 'id' && FLOW.has(t.v)) || (t.t === 'p' && OPS.has(t.v))) bump(into.flow, t.v);
  }
  into.calls += calls.length + functions.reduce((a, f) => a + f.calls.length, 0);
  into.functions += functions.length;
  for (const f of functions) if (f.cls) into.declared.add(f.name);
  // Top-level functions do not overlap, so one forward walk collects every body's tokens.
  let i = 0;
  for (const f of functions.filter((g) => !g.parent).sort((g, h) => g.start_line - h.start_line)) {
    while (i < n && tokens[i].l < f.start_line) i++;
    const own = [];
    for (let j = i; j < n && tokens[j].l <= f.end_line; j++) own.push({ ...tokens[j], member: isMember(tokens, j), specifier: isSpecifier(tokens, j) });
    // A name declared in two files cannot be paired; null drops it.
    into.bodies.set(f.qname, into.bodies.has(f.qname) ? null : own);
  }
}

const empty = () => ({ literals: new Map(), flow: new Map(), calls: 0, functions: 0, bodies: new Map(), declared: new Set() });

/** Where a function's tokens differ beyond consistent renames of its identifiers; member name changes go to `members`. */
function reordered(name, a, b, members) {
  const fwd = new Map();
  const back = new Map();
  for (let k = 0; k < a.length; k++) {
    const [x, y] = [a[k], b[k]];
    if (x.t !== y.t || x.member !== y.member) return `${name}: ${x.v} became ${y.v}`;
    if (x.t === 'id' && !x.member && !KEYWORDS.has(x.v) && !KEYWORDS.has(y.v)) {
      if ((fwd.get(x.v) ?? y.v) !== y.v || (back.get(y.v) ?? x.v) !== x.v) return `${name}: ${x.v} became ${y.v}, not a consistent rename`;
      fwd.set(x.v, y.v);
      back.set(y.v, x.v);
    } else if (x.v !== y.v && !x.specifier) {
      if (!x.member) return `${name}: ${x.v} became ${y.v}`;
      members.push([x.v, y.v, name]);
    }
  }
  // A new name the function already used is a swap or a redirect, not a rename.
  const used = new Set(a.filter((t) => t.t === 'id' && !t.member).map((t) => t.v));
  for (const [x, y] of fwd) if (x !== y && used.has(y)) return `${name}: ${x} became ${y}, a name it already used`;
  return null;
}

/** Functions on both sides whose tokens changed in place, and member names changed without a declared rename. */
function inPlace(before, after, deletionOnly) {
  const edits = [];
  const members = [];
  for (const [name, a] of before.bodies) {
    const b = after.bodies.get(name);
    if (!a || !b) continue;
    // shortcut: bodies of different length (an extraction or inlining) are left to the counts; align them with a diff if that misses edits.
    if (a.length !== b.length) {
      if (deletionOnly) edits.push(`${name}: body changed`);
      continue;
    }
    const why = reordered(name, a, b, members);
    if (why) edits.push(why);
  }
  for (const [x, y, name] of members) {
    if (!(before.declared.has(x) && after.declared.has(y) && !after.declared.has(x))) edits.push(`${name}: .${x} became .${y}, not a declared rename`);
  }
  return edits;
}

function delta(before, after) {
  const removed = [];
  const added = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const d = (after.get(key) ?? 0) - (before.get(key) ?? 0);
    for (let k = 0; k < Math.abs(d) && k < 3; k++) (d > 0 ? added : removed).push(key);
  }
  return removed.length || added.length ? `${removed.map((v) => '-' + v).concat(added.map((v) => '+' + v)).slice(0, 6).join(' ')}` : null;
}

/**
 * The non-refactoring edits between versions of the same JS/TS files: `[{ path, before, after }]`, '' for an absent side.
 * For a deletion-only patch only the functions it keeps are compared: dropping code is what it is for.
 */
export function nonRefactoringEdits(files, { deletionOnly = false } = {}) {
  const before = empty();
  const after = empty();
  for (const f of files) {
    profile(f.path, f.before, before);
    profile(f.path, f.after, after);
  }
  const edits = [];
  if (!deletionOnly) {
    const literals = delta(before.literals, after.literals);
    if (literals) edits.push(`literals changed (${literals})`);
    const flow = delta(before.flow, after.flow);
    if (flow) edits.push(`operators or control flow changed (${flow})`);
    const calls = after.calls - before.calls;
    const fns = after.functions - before.functions;
    if (calls !== fns) edits.push(`${calls > 0 ? '+' : ''}${calls} call sites with ${fns > 0 ? '+' : ''}${fns} functions`);
  }
  // In-place edits matter when the counts balance (a swap, a reorder, a redirected member).
  if (!edits.length) edits.push(...inPlace(before, after, deletionOnly).slice(0, 5));
  return edits;
}

/**
 * At apply finish: give a claimed refactoring's JS/TS "refactor" diff with non-refactoring edits a human-review obligation
 * naming them, and take that obligation away again when a later patch has none. Returns the edits.
 */
export function settleRefactorReview(ctx, slice, stat) {
  const claimed = Boolean(slice.body.transform) || (slice.body.patterns ?? []).some((p) => REFACTORING_CARDS.includes(p));
  const { shape } = diffKinds(slice.body, stat);
  const files = claimed && (shape.includes('refactor') || shape.includes('deletion')) ? changedPaths(slice.worktree, slice.baseline_commit).filter((c) => isJs(c.path)) : [];
  const edits = files.length ? nonRefactoringEdits(files.map((c) => ({
    path: c.path,
    before: c.status === 'A' ? '' : git(slice.worktree, ['show', `${slice.baseline_commit}:${c.path}`]).stdout,
    after: c.status === 'D' ? '' : git(slice.worktree, ['show', `:${c.path}`]).stdout,
  })), { deletionOnly: !shape.includes('refactor') }) : [];
  const row = ctx.store.get("SELECT id, body FROM proof_obligations WHERE slice_id = ? AND json_extract(body, '$.builtin') = ?", slice.id, MARK);
  if (!edits.length) {
    if (row) ctx.store.run('DELETE FROM proof_obligations WHERE id = ?', row.id);
    return edits;
  }
  const description = `This diff claims a refactoring but makes edits a rename, move or extraction would not: ${edits.join('; ')}. A person confirms the behaviour change is intended. The check is advisory: it never passes or fails the slice, and finding nothing is no proof that behaviour is preserved`;
  if (row) {
    ctx.store.run("UPDATE proof_obligations SET status = 'open', evidence_id = NULL, body = ?, version = version + 1 WHERE id = ?",
      JSON.stringify({ ...JSON.parse(row.body), description, status: 'open', evidence_id: null }), row.id);
  } else {
    const id = ctx.store.nextId('PO', 1);
    ctx.store.insert('proof_obligations', { id, slice_id: slice.id, kind: 'human-review', requires_human: 1, status: 'open',
      body: { kind: 'human-review', description, command: null, builtin: MARK, requires_human: true, id, slice_id: slice.id, status: 'open', evidence_id: null } });
  }
  return edits;
}
