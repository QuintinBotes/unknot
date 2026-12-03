// Whether a "refactor" diff is only a refactoring (#530). A rename, move or extraction keeps every
// literal, operator and control-flow keyword of the JavaScript/TypeScript it touches, and adds or
// removes a call only together with the function it extracts or inlines. Compared across all changed
// JS/TS files at once (so code moved between files cancels out), anything else is a non-refactoring
// edit. It is a heuristic, so it never passes or fails a slice: it adds a human-review obligation.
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

/** Literals, operators and control flow (as counts), calls and declared functions of one file's text. */
function profile(path, text, into) {
  const ts = languageForPath(path)?.id === LANGUAGE_IDS.TYPESCRIPT;
  const { tokens, n } = tokenize(text, { ts });
  const { functions, calls } = analyze(tokens, n, buildMatch(tokens, n).match, { ts });
  const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    // A module specifier changes when code moves; that is the move, not a behaviour change.
    const specifier = t.t === 'str' && prev && ((prev.t === 'id' && (prev.v === 'from' || prev.v === 'import')) ||
      (prev.t === 'p' && prev.v === '(' && tokens[i - 2]?.t === 'id' && ['require', 'import'].includes(tokens[i - 2].v)));
    // In TypeScript these are mostly type syntax (unions, intersections, optional members), not behaviour.
    const typeOnly = ts && t.t === 'p' && (t.v === '|' || t.v === '&' || (t.v === '?' && tokens[i + 1]?.t === 'p' && tokens[i + 1].v === ':'));
    if (typeOnly) continue;
    if ((LITERALS.has(t.t) && !specifier) || (t.t === 'id' && VALUES.has(t.v))) bump(into.literals, JSON.stringify(t.v));
    else if ((t.t === 'id' && FLOW.has(t.v)) || (t.t === 'p' && OPS.has(t.v))) bump(into.flow, t.v);
  }
  into.calls += calls.length + functions.reduce((a, f) => a + f.calls.length, 0);
  into.functions += functions.length;
}

const empty = () => ({ literals: new Map(), flow: new Map(), calls: 0, functions: 0 });

function delta(before, after) {
  const removed = [];
  const added = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const d = (after.get(key) ?? 0) - (before.get(key) ?? 0);
    for (let k = 0; k < Math.abs(d) && k < 3; k++) (d > 0 ? added : removed).push(key);
  }
  return removed.length || added.length ? `${removed.map((v) => '-' + v).concat(added.map((v) => '+' + v)).slice(0, 6).join(' ')}` : null;
}

/** The non-refactoring edits between versions of the same JS/TS files: `[{ path, before, after }]`, '' for an absent side. */
export function nonRefactoringEdits(files) {
  const before = empty();
  const after = empty();
  for (const f of files) {
    profile(f.path, f.before, before);
    profile(f.path, f.after, after);
  }
  const edits = [];
  const literals = delta(before.literals, after.literals);
  if (literals) edits.push(`literals changed (${literals})`);
  const flow = delta(before.flow, after.flow);
  if (flow) edits.push(`operators or control flow changed (${flow})`);
  const calls = after.calls - before.calls;
  const fns = after.functions - before.functions;
  if (calls !== fns) edits.push(`${calls > 0 ? '+' : ''}${calls} call sites with ${fns > 0 ? '+' : ''}${fns} functions`);
  return edits;
}

/**
 * At apply finish: give a claimed refactoring's JS/TS "refactor" diff with non-refactoring edits a human-review obligation
 * naming them, and take that obligation away again when a later patch has none. Returns the edits.
 */
export function settleRefactorReview(ctx, slice, stat) {
  const claimed = Boolean(slice.body.transform) || (slice.body.patterns ?? []).some((p) => REFACTORING_CARDS.includes(p));
  const files = claimed && diffKinds(slice.body, stat).shape.includes('refactor') ? changedPaths(slice.worktree, slice.baseline_commit).filter((c) => isJs(c.path)) : [];
  const edits = files.length ? nonRefactoringEdits(files.map((c) => ({
    path: c.path,
    before: c.status === 'A' ? '' : git(slice.worktree, ['show', `${slice.baseline_commit}:${c.path}`]).stdout,
    after: c.status === 'D' ? '' : git(slice.worktree, ['show', `:${c.path}`]).stdout,
  }))) : [];
  const row = ctx.store.get("SELECT id, body FROM proof_obligations WHERE slice_id = ? AND json_extract(body, '$.builtin') = ?", slice.id, MARK);
  if (!edits.length) {
    if (row) ctx.store.run('DELETE FROM proof_obligations WHERE id = ?', row.id);
    return edits;
  }
  const description = `This refactor diff makes edits a rename, move or extraction would not: ${edits.join('; ')}. A person confirms the behaviour change is intended`;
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
