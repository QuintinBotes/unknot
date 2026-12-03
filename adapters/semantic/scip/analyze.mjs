// What a SCIP index says about a repository, computed in two streaming passes so that only
// one document is in memory at a time (plus a table of the symbols the repository defines):
//   pass 1  which file defines each symbol; types and their kinds; implementation relationships
//   pass 2  every non-definition occurrence of a defined symbol: references (module to module),
//           calls (the symbol is a method) and, per member symbol, how often it is referenced
//           outside its own definition, and how often that is a read; and, per file, which of its
//           member symbols hold a type defined elsewhere (see unused dependencies below).
// A symbol the index does not define in a mapped file (a library, a generated file) is ignored.
//
// Unused dependency members, for every indexed language. A member symbol (a field, property or
// attribute stored on the instance, including a constructor parameter kept as a property) defined in
// file F whose declared type is defined in another module M, and that has no read outside its own
// definition, is an unused dependency member. Write occurrences (SymbolRole WriteAccess without
// ReadAccess) are not reads; an occurrence with no role is a read. The member's declared type is,
// in order: the symbol's `is_type_definition` relationship; a type defined elsewhere that occurs
// inside the member's definition range (its enclosing range, else its line); the declared type of
// a parameter stored into the member (a parameter read on the line of a write to the member).
// F then holds M only through unused members when every other occurrence in F of a symbol
// defined in M is one of: an import (role Import, or a type occurrence outside every type
// definition range); a type occurrence inside the definition range of an unused member; or a type
// occurrence in the declaration of a parameter that is only stored into unused members or never
// read. Any member reached, method called or type used elsewhere is a real use and F is left alone.
// The edge F -> M is then declared-only (`unused_evidence: 'semantic'`), naming the members.
//
// Kept between maps (#145). A working-tree edit sets one file aside (#355) while the index stays
// the same, so a re-map works out again only the documents that change could reach:
// - `fullAnalysis` reads every document, as above. It also returns the index's own tables (`identity`),
//   which do not depend on which files are mapped: where each document is in the file, and for each
//   document the others whose pass 1 its result reads (`need`: the definers and relationship listers of
//   every symbol it names, of its types' bases and of the members it may be read through), the members
//   whose read count a document's result reads through a base (`via`), and the documents that define a
//   member another one also defines (`shared`). And, per document, the counts of its members' references,
//   reads and reads outside the definition (its `counts`), summed over the mapped documents, so a re-map adds and
//   subtracts only what a changed document contributes; and which of its occurrences a lone `=` makes
//   writes (`w`), so its old contribution can be taken back after its text changed.
// - `incrementalAnalysis` takes the documents that came, went or changed, adds or subtracts their
//   contributions, and works out again those documents, those whose `need` holds one of them, those
//   whose members' counts became zero or not, and those reading such a member through a base.

import { closeSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLE, rangeOf, readDocumentAt, scipRecords } from './reader.mjs';
import { classify, descriptors } from './symbols.mjs';
import { annotationRulesFor, documentLanguage } from './indexers.mjs';
import { lex } from '../../language/generic/lexer.mjs';

// SymbolInformation.Kind values: Interface 21, Protocol 42, Trait 53.
const INTERFACE_KINDS = new Set([21, 42, 53]);

const isLocal = (s) => s.startsWith('local ');
const IMPORT_LINE = /^\s*(?:(?:global\s+)?using\s+(?:static\s+)?[\w.]+(?:\s*=\s*[\w.<>, ]+)?\s*;|(?:import|from|package|namespace)\b)/;
// SymbolInformation.Kind Parameter.
const PARAMETER = 37;
const KIND = { type: 1, method: 2, member: 3 };

const contains = (box, line, col) => (line > box[0] || (line === box[0] && col >= box[1])) && (line < box[2] || (line === box[2] && col <= box[3]));
const area = (box) => (box[2] - box[0]) * 1e6 + (box[3] - box[1]);
/** The smallest of `items` (each with a `box`) containing the position, or null. */
function innermost(items, line, col) {
  let best = null;
  for (const it of items) if (contains(it.box, line, col) && (!best || area(it.box) < area(best.box))) best = it;
  return best;
}
/** A private name by convention: the leading underscore or hash, or an unexported Go name. */
const privateName = (name, path) => /^[_#]/.test(name) || (/\.go$/.test(path) && /^[a-z]/.test(name));
const isIface = (t) => INTERFACE_KINDS.has(t.kind) || (!t.kind && /^I[A-Z]/.test(t.name));
const ZERO = Object.freeze([0, 0, 0]);
const byNum = (a, b) => a - b;

/** The repository-relative directory the index's paths are relative to ('' when unknown). */
export function projectPrefix(root, projectRoot) {
  if (!projectRoot) return '';
  let abs = projectRoot;
  try {
    if (abs.startsWith('file:')) abs = fileURLToPath(abs);
    else if (!abs.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(abs)) return '';
    const rel = relative(realpathSync(resolve(root)), realpathSync(abs)).split('\\').join('/');
    return rel.startsWith('..') ? '' : rel;
  } catch {
    return '';
  }
}

const inside = (outer, o) => {
  const [sl, sc] = rangeOf(o);
  const [a, b, c, d] = rangeOf(outer);
  return (sl > a || (sl === a && sc >= b)) && (sl < c || (sl === c && sc <= d));
};

/** What pass 1 reads of one document, whichever other documents are mapped. */
function staticOf(d) {
  const kinds = new Map();
  const rels = [];
  const typeRel = [];
  const listed = new Set();
  for (const s of d.symbols) {
    kinds.set(s.symbol, s.kind);
    if (!s.relationships.length || isLocal(s.symbol)) continue;
    for (const r of s.relationships) {
      if (r.is_implementation && r.symbol && !isLocal(r.symbol)) {
        rels.push([s.symbol, r.symbol]);
        listed.add(s.symbol);
      }
      if (r.is_type_definition && r.symbol && !isLocal(r.symbol)) {
        typeRel.push([s.symbol, r.symbol]);
        listed.add(s.symbol);
      }
    }
  }
  const defs = [];
  const seen = new Set();
  for (const o of d.occurrences) {
    if (!(o.roles & ROLE.Definition) || !o.symbol || isLocal(o.symbol) || seen.has(o.symbol)) continue;
    const c = classify(o.symbol);
    if (!c) continue;
    seen.add(o.symbol);
    defs.push({ s: o.symbol, k: KIND[c.kind], name: c.name, line: (o.range[0] ?? 0) + 1, kind: kinds.get(o.symbol) ?? 0 });
  }
  return { language: documentLanguage(d), defs, rels, typeRel, listed, own: defs.filter((x) => x.k !== KIND.type).map((x) => x.s), symbols: d.symbols.length, occurrences: d.occurrences.length };
}

/** Pass 1 over the mapped documents `order` (ascending): first definer of each symbol, relationships in document order. */
function passOne(order, statics) {
  const def = new Map();
  const rels = [];
  const typeRel = new Map();
  const supers = new Map();
  const mine = new Map();
  const named = new Map();
  for (const i of order) {
    const st = statics(i);
    for (const [from, to] of st.rels) rels.push([from, to]);
    for (const [s, t] of st.typeRel) typeRel.set(s, t);
    const m = { definitions: 0, types: 0, members: [], typeDefs: [] };
    for (const x of st.defs) {
      if (def.has(x.s)) continue;
      const t = { f: i, k: x.k, name: x.name, line: x.line, kind: x.kind, s: x.s };
      def.set(x.s, t);
      m.definitions++;
      if (x.k === KIND.type) {
        m.types++;
        m.typeDefs.push(t);
        // A type node is named by its file and name: the first such type (by line) says class or interface.
        const key = `${i}\0${x.name}`;
        if (!named.has(key) || t.line < named.get(key).line) named.set(key, t);
      } else m.members.push(x.s);
    }
    mine.set(i, m);
  }
  const relsOf = new Map(); // from → [[to, place in rels]]
  rels.forEach(([from, to], n) => {
    (supers.get(from) ?? supers.set(from, []).get(from)).push(to);
    (relsOf.get(from) ?? relsOf.set(from, []).get(from)).push([to, n]);
  });
  return { def, rels, relsOf, typeRel, supers, mine, named };
}

// Stale documents can supply link targets confirmed in current source. They contribute no
// occurrences, relationships, or semantic coverage. A fresh definition always wins.
function staleDefinitions(order, statics, pathOf, matches) {
  const defs = new Map();
  for (const i of order) {
    const match = matches(pathOf(i));
    for (const x of statics(i).defs) if (!defs.has(x.s) && match(x.s)) defs.set(x.s, { ...x, f: i });
  }
  return defs;
}

/**
 * Pass 2 of document `d` (index `i`). `def(symbol)` is pass 1's first definer; `hold(symbol)`, when
 * given, the kind of a symbol some document of the index defines (its counts are kept): then `cnt`
 * holds this document's contribution to those counts. `w` (its writes by a lone `=`) is read from the
 * text when not given; `local` false skips what only this document's own result reads.
 */
function passTwo(d, i, { root, path, language, def, staleDefs, hold = null, w = null, sites = null, methods = null, local = true }) {
  const occ = d.occurrences;
  // A method calling itself is not a use of it from outside: its own enclosing range is skipped.
  const own = new Map();
  for (const o of occ) if (o.enclosing && (o.roles & ROLE.Definition) && def(o.symbol)?.k === KIND.method) own.set(o.symbol, o.enclosing);
  // A write is an occurrence with WriteAccess and no ReadAccess. An indexer that records no access
  // roles at all (scip-dotnet) leaves only the source: there a write is followed by a lone `=`.
  const noRoles = !occ.some((o) => o.roles & (ROLE.ReadAccess | ROLE.WriteAccess));
  let text = null; // the source, read once when the writes or the unbound check need it
  const source = () => {
    if (text === null) {
      try { text = readFileSync(resolve(root, path), 'utf8'); } catch { text = ''; }
    }
    return text;
  };
  if (noRoles && !w) {
    if (!hold) throw new Error('scip: the writes of a document without access roles are not kept');
    let lines = null;
    w = new Set();
    for (let n = 0; n < occ.length; n++) {
      const o = occ[n];
      if (!o.symbol || (o.roles & ROLE.Definition) || isLocal(o.symbol) || !hold(o.symbol)) continue;
      if (lines === null) lines = source().split('\n');
      const r = rangeOf(o.range);
      if (/^\s*=(?![=>])/.test((lines[r[2]] ?? '').slice(r[3]))) w.add(n);
    }
  }
  const isWrite = (o, n) => ((o.roles & ROLE.WriteAccess) ? !(o.roles & ROLE.ReadAccess) : noRoles && w.has(n));
  // This file's definitions the unused-dependency decision needs: members, parameters, type bodies, and the writes to members.
  const kindOf = new Map(d.symbols.map((x) => [x.symbol, x.kind]));
  const boxOf = (o) => (o.enclosing?.length ? rangeOf(o.enclosing) : [o.range[0] ?? 0, 0, o.range[0] ?? 0, Infinity]);
  const mdefs = [];
  const pdefs = new Map();
  const bodies = [];
  const writes = [];
  const memberLine = new Map();
  for (let n = 0; n < occ.length; n++) {
    const o = occ[n];
    if (!o.symbol) continue;
    const x = def(o.symbol);
    if ((o.roles & ROLE.Definition) && x === undefined && (kindOf.get(o.symbol) === PARAMETER || (!isLocal(o.symbol) && descriptors(o.symbol)?.at(-1)?.suffix === 'param'))) {
      pdefs.set(o.symbol, { key: o.symbol, box: boxOf(o), at: [o.range[0] ?? 0, o.range[1] ?? 0], types: new Set(), other: 0, stores: new Set() });
    }
    if (x === undefined) continue;
    if (x.k === KIND.type && (o.roles & ROLE.Definition) && o.enclosing?.length) bodies.push({ box: rangeOf(o.enclosing) });
    if (x.k !== KIND.member || x.f !== i) continue;
    if (o.roles & ROLE.Definition) {
      mdefs.push({ s: o.symbol, box: boxOf(o), types: new Set() });
      memberLine.set(o.symbol, (o.range[0] ?? 0) + 1);
    }
    if ((o.roles & ROLE.Definition) || isWrite(o, n)) writes.push({ s: o.symbol, line: o.range[0] ?? 0, col: o.range[1] ?? 0 });
  }
  const mdefOf = new Map(mdefs.map((m) => [m.s, m]));
  const annotated = new Set();
  const ann = annotationRulesFor(language);
  if (local && ann && mdefs.length) {
    const lines = new Set();
    for (const o of occ) if (o.symbol && !(o.roles & ROLE.Definition) && ann.annotation.test(o.symbol) && !ann.injection?.test(o.symbol)) lines.add((o.range[0] ?? 0) + 1);
    for (const m of mdefs) if (lines.has(memberLine.get(m.s)) || lines.has(memberLine.get(m.s) - 1)) annotated.add(m.s);
  }
  // An indexer leaves code it could not bind without occurrences (scip-dotnet, #514): a member whose
  // name the source shows on a line where the index has no symbol of that name may be used there,
  // so the index cannot call it unused. (By line: test indexes and some indexers give no exact columns.)
  const unbound = new Set();
  if (local && mdefs.length) {
    const names = new Map();
    for (const m of mdefs) {
      const name = classify(m.s)?.name;
      if (name) (names.get(name) ?? names.set(name, []).get(name)).push(m.s);
    }
    const onLine = new Map();
    for (const o of occ) if (o.symbol && !isLocal(o.symbol)) (onLine.get(o.range[0] ?? 0) ?? onLine.set(o.range[0] ?? 0, []).get(o.range[0] ?? 0)).push(o.symbol);
    // Each mention of a member name on a line where the index has no symbol of that name; only a file
    // with one is lexed, so that strings, comments and import paths (no use of a member) can be left out.
    const named = (l, t) => (onLine.get(l) ?? []).some((sym) => classify(sym)?.name === t);
    const hits = [];
    let line = 0;
    let from = 0;
    const pattern = [...names.keys()].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const src = source(); // empty when unreadable: then the index is trusted
    for (const m of src.matchAll(new RegExp(`(?<![\\w$])(?:${pattern})(?![\\w$])`, 'g'))) {
      for (let k = src.indexOf('\n', from); k !== -1 && k < m.index; k = src.indexOf('\n', from)) {
        line++;
        from = k + 1;
      }
      if (!named(line, m[0])) hits.push([m.index, line, m[0]]);
    }
    if (hits.length) {
      const code = lex(src, language).code;
      const lines = code.split('\n');
      for (const [at, l, t] of hits) if (code.startsWith(t, at) && !IMPORT_LINE.test(lines[l])) for (const sym of names.get(t)) unbound.add(sym);
    }
  }
  const cnt = hold ? new Map() : null;
  const pairs = new Map(); // target document → { refs, calls, line, callLine, importLike, inMember, inParam }
  let retained = 0;
  const atSites = new Map(); // line → [{ f, name }]: the types named on lines a caller asked about (DI registrations)
  // Member access (#562): each use of a repository member or method, [line, col, symbol, write, kind], and where
  // a method's own parameter ends (`line:col` → parameter), so `order.Total` can be told from `_order.Total`.
  const uses = local && methods?.length ? [] : null;
  const paramEnd = new Map();
  for (let n = 0; n < occ.length; n++) {
    const o = occ[n];
    if (!o.symbol || (o.roles & (ROLE.Definition | ROLE.ForwardDefinition))) continue;
    const pd = pdefs.get(o.symbol);
    if (pd) {
      if (uses && !isLocal(o.symbol)) {
        const r = rangeOf(o.range);
        paramEnd.set(`${r[2]}:${r[3]}`, o.symbol);
      }
      // A parameter read on the line of a write to a member is stored there, not used.
      const line = o.range[0] ?? 0;
      const col = o.range[1] ?? 0;
      let at = null;
      for (const wr of writes) if (wr.line === line && wr.col < col && (!at || wr.col > at.col)) at = wr;
      if (at) pd.stores.add(at.s);
      else pd.other++;
      continue;
    }
    if (isLocal(o.symbol)) continue;
    const x = def(o.symbol);
    if (uses && x && x.k !== KIND.type) uses.push([o.range[0] ?? 0, o.range[1] ?? 0, o.symbol, isWrite(o, n), x.k]);
    const target = x ?? staleDefs?.get(o.symbol);
    const k = hold ? hold(o.symbol) : 0;
    if (!target && !k) continue;
    const line0 = o.range[0] ?? 0;
    if (local && x?.k === KIND.type && sites?.has(line0 + 1)) (atSites.get(line0 + 1) ?? atSites.set(line0 + 1, []).get(line0 + 1)).push({ f: x.f, name: x.name });
    const enclosing = own.get(o.symbol);
    if (enclosing && inside(enclosing, o.range)) continue;
    const writeOnly = isWrite(o, n);
    if (k) {
      const c = cnt.get(o.symbol) ?? [0, 0, 0];
      c[0]++;
      if (!writeOnly) c[1]++;
      if (k === KIND.member && !writeOnly) {
        const m = mdefOf.get(o.symbol);
        if (!m || !contains(m.box, line0, o.range[1] ?? 0)) c[2]++;
      }
      cnt.set(o.symbol, c);
    }
    if (!target || !local) continue;
    const tf = target.f;
    if (tf === i) continue;
    if (!x) retained++;
    let p = pairs.get(tf);
    if (!p) pairs.set(tf, (p = { tgt: tf, refs: 0, calls: 0, line: 0, callLine: 0, importLike: 0, inMember: new Map(), inParam: new Map() }));
    {
      const pl = line0;
      const pc = o.range[1] ?? 0;
      if (o.roles & ROLE.Import) p.importLike++;
      else if (x?.k === KIND.type) {
        const m = innermost(mdefs, pl, pc);
        const q = m ? null : innermost(pdefs.values(), pl, pc);
        if (m) {
          m.types.add(o.symbol);
          p.inMember.set(m.s, (p.inMember.get(m.s) ?? 0) + 1);
        } else if (q) {
          q.types.add(o.symbol);
          p.inParam.set(q.key, (p.inParam.get(q.key) ?? 0) + 1);
        } else if (bodies.length && !bodies.some((b) => contains(b.box, pl, pc))) p.importLike++;
      }
    }
    const line = line0 + 1;
    if (target.k === KIND.method) {
      p.calls++;
      if (!p.callLine || line < p.callLine) p.callLine = line;
    } else {
      p.refs++;
      if (!p.line || line < p.line) p.line = line;
    }
  }
  const out = { cnt, w: noRoles ? [...w].sort(byNum) : null };
  if (!local) return out;
  const memberTypes = new Map();
  for (const m of mdefs) if (m.types.size) memberTypes.set(m.s, m.types);
  const storedTypes = new Map();
  const paramState = new Map();
  for (const pd of pdefs.values()) {
    paramState.set(pd.key, { other: pd.other, stores: [...pd.stores] });
    for (const s of pd.stores) {
      if (!pd.types.size) continue;
      const set = storedTypes.get(s) ?? new Set();
      for (const t of pd.types) set.add(t);
      storedTypes.set(s, set);
    }
  }
  out.local = { pairs, retained, memberTypes, storedTypes, paramState, annotated, unbound, memberLine, atSites, ...(uses && { access: methodUses(methods, uses, paramEnd, pdefs.values(), () => source().split('\n')) }) };
  return out;
}

/**
 * Where the expression a member at (line, col) is accessed on ends (`line:col`), from the source lines:
 * `p.X`, `p?.X` and a chained `p\n    .X`; null when no `.` or `?.` comes before the member.
 */
function receiverEnd(lines, line, col) {
  let dot = false;
  for (let l = line, c = col; l >= 0 && l < lines.length; c = lines[--l]?.length) {
    const before = lines[l].slice(0, c).trimEnd();
    const m = !dot && /\??\.$/.exec(before);
    if (m) {
      dot = true;
      const rest = before.slice(0, -m[0].length).trimEnd();
      if (rest) return `${l}:${rest.length}`;
    } else if (before) return dot ? `${l}:${before.length}` : null;
  }
  return null;
}

/** The method a parameter symbol belongs to (`T#M().(p)` → `T#M().`), and the parameter's name. */
function paramOf(s) {
  const k = s.lastIndexOf('(');
  const name = descriptors(s)?.at(-1);
  return k > 0 && name?.suffix === 'param' ? { method: classify(s.slice(0, k))?.name, name: name.name } : null;
}

/**
 * Per method of `methods` (the language adapter's, 1-based lines), the uses inside it as
 * [symbol, write, kind, through one of its own parameters], and its own parameters' names in order.
 * A use belongs to the innermost method around its line; a parameter to the method its symbol names.
 */
function methodUses(methods, uses, paramEnd, params, sourceLines) {
  let lines = null;
  const at = (line) => {
    let best = null;
    for (const m of methods) if (m.start <= line && line <= m.end && (!best || m.end - m.start < best.end - best.start)) best = m;
    return best;
  };
  const out = new Map(methods.map((m) => [m, { uses: [], params: [] }]));
  for (const [line, col, s, write, k] of uses) {
    const m = at(line + 1);
    if (!m) continue;
    const p = paramEnd.size ? paramEnd.get(receiverEnd((lines ??= sourceLines()), line, col)) : null;
    out.get(m).uses.push([s, write, k, Boolean(p && paramOf(p)?.method === m.name)]);
  }
  for (const pd of params) {
    const p = !isLocal(pd.key) && paramOf(pd.key);
    const m = p && at(pd.at[0] + 1);
    if (m?.name === p.method) out.get(m).params.push([pd.at[0], pd.at[1], p.name]);
  }
  return out;
}

// scip-dotnet files members it could not place in their type (seen with primary constructors) under
// `<invalid-global-code>` and records none of their uses (#485): the index cannot say they are unused.
const unresolvedOwner = (sym) => sym.includes('`<invalid-global-code>`#');

/**
 * Document `i`'s result from its pass 2 (`local`) and pass 1 (`one`). `counts(symbol)` is
 * [references, reads, reads outside the definition] over every mapped document.
 */
function finishOne(i, local, { one, counts, pathOf, language, templateNames }) {
  const { def, supers, typeRel } = one;
  const path = pathOf(i);
  // A member is read through an interface or base type of its own that the repository defines
  // and that declares a member of the same name (`INameCompatibility.TableNames` reaches every
  // implementation's TableNames); an annotated member is reached by the framework that reads it.
  const readThroughSuper = (sym) => {
    const owner = sym.slice(0, sym.lastIndexOf('#') + 1);
    if (!owner) return false;
    const tail = sym.slice(owner.length);
    const seen = new Set([owner]);
    const stack = [...(supers.get(owner) ?? [])];
    while (stack.length) {
      const u = stack.pop();
      if (seen.has(u)) continue;
      seen.add(u);
      if (def.has(u + tail) && counts(u + tail)[1]) return true;
      stack.push(...(supers.get(u) ?? []));
    }
    return false;
  };
  const names = templateNames.get(language);
  const isRead = (sym) => Boolean(unresolvedOwner(sym) || counts(sym)[2] || local.annotated.has(sym) || local.unbound?.has(sym) || readThroughSuper(sym) || names?.has(classify(sym)?.name));
  const typeOf = (t) => (def.get(t)?.k === KIND.type ? def.get(t) : undefined);
  const typeSymbolsOf = (sym) => {
    const rel = typeRel.get(sym);
    if (rel && typeOf(rel)) return [rel];
    return [...(local.memberTypes.get(sym) ?? local.storedTypes.get(sym) ?? [])];
  };
  const members = one.mine.get(i).members;
  const deps = [];
  for (const p of local.pairs.values()) {
    const unused = members.filter((s) => def.get(s).k === KIND.member && !isRead(s) && typeSymbolsOf(s).some((t) => typeOf(t)?.f === p.tgt));
    if (!unused.length) continue;
    let excused = p.importLike;
    for (const [s, n] of p.inMember) if (!isRead(s)) excused += n;
    for (const [key, n] of p.inParam) {
      const st = local.paramState.get(key);
      if (st && !st.other && st.stores.every((s) => !isRead(s))) excused += n;
    }
    if (p.refs + p.calls - excused > 0) continue;
    const memberNames = [...new Set(unused.map((s) => classify(s).name))].sort();
    deps.push({
      to: pathOf(p.tgt),
      members: memberNames,
      visibility: memberNames.every((n) => privateName(n, path)) ? 'private' : 'public',
      line: Math.min(...unused.map((s) => local.memberLine.get(s) || 1)),
      type: typeOf(typeSymbolsOf(unused[0]).find((t) => typeOf(t)?.f === p.tgt)).name,
    });
  }
  deps.sort((a, b) => (a.to < b.to ? -1 : 1));
  const links = [...local.pairs.values()]
    .map((p) => ({ from: path, to: pathOf(p.tgt), refs: p.refs, calls: p.calls, line: p.line, callLine: p.callLine }))
    .sort((x, y) => (x.to < y.to ? -1 : x.to > y.to ? 1 : 0));
  const inherits = [];
  // The relationships of this document's types, in the order pass 1 met them.
  const own = one.mine.get(i).typeDefs.flatMap((t) => (one.relsOf.get(t.s) ?? []).map(([to, n]) => [t.s, to, n])).sort((x, y) => x[2] - y[2]);
  for (const [from, to] of own) {
    const a = typeOf(from);
    const b = typeOf(to);
    if (!a || !b || a.f !== i) continue;
    inherits.push({ from: { path, name: a.name, line: a.line }, to: { path: pathOf(b.f), name: b.name, line: b.line, interface: isIface(one.named.get(`${b.f}\0${b.name}`)) }, edge: isIface(b) && !isIface(a) ? 'IMPLEMENTS' : 'EXTENDS' });
  }
  inherits.sort((x, y) => (`${x.from.path}#${x.from.name}>${x.to.path}#${x.to.name}` < `${y.from.path}#${y.from.name}>${y.to.path}#${y.to.name}` ? -1 : 1));
  const types = [];
  for (const t of one.mine.get(i).typeDefs) types.push({ path, name: t.name, line: t.line, interface: isIface(t) });
  types.sort((a, b) => a.line - b.line);
  const sites = new Map([...local.atSites].map(([line, ts]) => [line, ts.map((t) => ({ path: pathOf(t.f), name: t.name }))]));
  const m = one.mine.get(i);
  const access = [];
  for (const [method, a] of local.access ?? []) {
    const fact = memberAccess(method, a, m.typeDefs.find((t) => t.name === method.owner), supers);
    if (fact) access.push(fact);
  }
  return {
    path,
    language,
    definitions: m.definitions,
    types: m.types,
    members: members.map((s) => ({ ...classify(s), kind: def.get(s).k === KIND.method ? 'method' : 'member', refs: counts(s)[0], reads: counts(s)[1], ...(unresolvedOwner(s) && { unresolved: true }) })),
    deps,
    links,
    retained: local.retained,
    inherits,
    typeList: types,
    sites,
    access,
  };
}

const MAX_ACCESS = 60;
const sortedList = (set) => [...set].sort().slice(0, MAX_ACCESS);

/**
 * A method's `member_access` and `param_names` in the shape the JS/TS and Python adapters give them:
 * the own members it reads or writes (its type's or an inherited one's; a called own method counts as
 * read), and per other type the fields it reads or writes through one of its parameters.
 */
function memberAccess(method, { uses, params }, type, supers) {
  const mine = new Set();
  for (const stack = type ? [type.s] : []; stack.length;) {
    const u = stack.pop();
    if (mine.has(u)) continue;
    mine.add(u);
    stack.push(...(supers.get(u) ?? []));
  }
  const reads = new Set();
  const writes = new Set();
  const foreign = new Map();
  for (const [s, write, k, viaParam] of uses) {
    const c = classify(s);
    if (!c) continue;
    if (type ? mine.has(s.slice(0, s.lastIndexOf('#') + 1)) : c.owner === method.owner) (write && k === KIND.member ? writes : reads).add(c.name);
    else if (viaParam && k === KIND.member && c.owner) (foreign.get(c.owner) ?? foreign.set(c.owner, new Set()).get(c.owner)).add(c.name);
  }
  const names = params.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((p) => p[2]);
  if (!reads.size && !writes.size && !foreign.size && !names.length) return null;
  return {
    key: method.key,
    name: method.name,
    line: method.start,
    ...((reads.size || writes.size || foreign.size) && { member_access: {
      ...(reads.size && { reads: sortedList(reads) }),
      ...(writes.size && { writes: sortedList(writes) }),
      ...(foreign.size && { foreign: Object.fromEntries([...foreign].sort(([a], [b]) => (a < b ? -1 : 1)).map(([t, v]) => [t, sortedList(v)])) }),
    } }),
    ...(names.length && { param_names: names }),
  };
}

/** Each counted member's [refs, reads, reads outside], flattened in the order its document defines it. */
const packCounts = (own, counts) => {
  const out = [];
  for (const s of own) out.push(...counts(s));
  return out.every((n) => n === 0) ? null : out;
};

/**
 * Every document of `indexPaths`. `place(prefix, rel)` is the mapped file a document resolves to now, or
 * null; a document's path (`docs[i][3]`) is the index's prefix joined to its relative path.
 * `sites(path)` the lines a caller asks about; `methods(path)` the file's methods, whose member access
 * is worked out (`[{ key, owner, name, start, end }]`, the language adapter's lines); `templateNames` language → names templates mention.
 * Returns the identity tables, the mapped documents' results, the stats and, per document path, its counts and writes.
 */
export function fullAnalysis(indexPaths, { root, place, stale, matches, sites = () => null, methods = () => null, templateNames = new Map(), templateLanguages = new Set() }) {
  const t0 = Date.now();
  const docs = [];
  const tools = new Set();
  const stats = { indexes: indexPaths.length, documents: 0, matched: 0, unmatched: 0, occurrences: 0, symbols: 0 };
  const statics = [];
  const definers = new Map(); // symbol → document, or documents in order
  const listers = new Map(); // symbol → documents listing a relationship of it
  const relsAll = new Map(); // symbol → bases, every document
  const typeRelAll = new Map(); // symbol → type symbols, every document
  const included = [];
  const staleTargets = new Set();
  const languages = indexPaths.map(() => new Set());
  const taken = new Map(); // canonical path → first document
  const repeated = new Set();
  let always = null; // a reason every map reads the whole index
  const addTo = (m, k, i) => {
    const v = m.get(k);
    if (v === undefined) m.set(k, i);
    else if (typeof v === 'number') { if (v !== i) m.set(k, [v, i]); }
    else if (v.at(-1) !== i) v.push(i);
  };
  const each = (m, k, fn) => {
    const v = m.get(k);
    if (v === undefined) return;
    if (typeof v === 'number') fn(v);
    else for (const x of v) fn(x);
  };

  const eachDocument = (fn) => {
    let n = 0;
    for (let f = 0; f < indexPaths.length; f++) {
      let prefix = '';
      for (const rec of scipRecords(indexPaths[f])) {
        if (rec.type === 'metadata') {
          prefix = projectPrefix(root, rec.value.project_root);
          if (rec.value.tool.name) tools.add(`${rec.value.tool.name}${rec.value.tool.version ? `@${rec.value.tool.version}` : ''}`);
        } else if (rec.type === 'document') fn(rec, n++, f, prefix);
      }
    }
  };

  eachDocument((rec, i, f, prefix) => {
    const d = rec.value;
    const rel = d.relative_path;
    const canonical = rel ? (prefix ? `${prefix}/${rel}` : rel) : '';
    const at = rel ? place(prefix, rel) : null;
    stats.documents++;
    if (at && at !== canonical) always ??= `${canonical} resolves to ${at}`;
    const st = staticOf(d);
    if (st.language) languages[f].add(st.language);
    const first = canonical ? taken.get(canonical) : undefined;
    docs.push([f, rec.at, rec.len, canonical, rel && prefix ? prefix.length : 0, first !== undefined]);
    if (!at) stats.unmatched++;
    else if (!taken.has(at)) {
      stats.matched++;
      stats.symbols += st.symbols;
      included.push(i);
    }
    if (!at && canonical && first === undefined && stale(canonical)) staleTargets.add(i);
    if (canonical && first === undefined) taken.set(canonical, i);
    if (first !== undefined && (!at || at === canonical)) {
      // Only the first copy can be mapped to this path. An inactive copy with the same
      // definitions and relationships adds nothing to the dependency lookup.
      const signature = (s) => JSON.stringify([s.defs, s.rels, s.typeRel]);
      if (signature(st) === signature(statics[first])) {
        statics.push(null);
        stats.occurrences += st.occurrences;
        return;
      }
      repeated.add(first);
      repeated.add(i);
    }
    statics.push(st);
    for (const x of st.defs) addTo(definers, x.s, i);
    for (const s of st.listed) addTo(listers, s, i);
    for (const [from, to] of st.rels) (relsAll.get(from) ?? relsAll.set(from, new Set()).get(from)).add(to);
    for (const [s, t] of st.typeRel) (typeRelAll.get(s) ?? typeRelAll.set(s, new Set()).get(s)).add(t);
    stats.occurrences += st.occurrences;
  });

  const isIn = new Set(included);
  const one = passOne(included, (i) => statics[i]);
  const pathOf = (i) => docs[i][3];
  const staleDefs = staleDefinitions(staleTargets, (i) => statics[i], pathOf, matches);
  const holder = (s) => {
    const v = definers.get(s);
    return v === undefined ? undefined : typeof v === 'number' ? v : v[0];
  };
  // Only members' and methods' counts are read: a type's are not kept.
  const kindHeld = (s) => {
    const h = holder(s);
    const k = h === undefined ? 0 : statics[h].defs.find((x) => x.s === s).k;
    return k === KIND.type ? 0 : k;
  };
  // Every definer has its own kind of the symbol (classify of the same string): the first document's will do.
  const heldKind = new Map();
  const hold = (s) => {
    let k = heldKind.get(s);
    if (k === undefined) heldKind.set(s, (k = kindHeld(s)));
    return k;
  };
  const need = new Array(docs.length);
  const via = new Map(); // member symbol → documents that read its count through a base
  const shared = [];
  const sum = new Map();
  const locals = new Map();
  const writes = new Map();
  eachDocument((rec, i) => {
    const d = rec.value;
    const st = statics[i];
    if (!st) return;
    // What this document's result can read of pass 1: see the top of this file.
    const out = new Set();
    const seen = new Set();
    const add = (s) => {
      if (seen.has(s)) return;
      seen.add(s);
      each(definers, s, (j) => out.add(j));
      each(listers, s, (j) => out.add(j));
    };
    for (const o of d.occurrences) if (o.symbol && !isLocal(o.symbol)) add(o.symbol);
    for (const s of d.symbols) {
      if (!isLocal(s.symbol)) add(s.symbol);
      for (const r of s.relationships) if (r.symbol && !isLocal(r.symbol)) add(r.symbol);
    }
    const tails = new Map();
    for (const s of st.own) {
      const owner = s.slice(0, s.lastIndexOf('#') + 1);
      for (const t of typeRelAll.get(s) ?? []) add(t);
      if (!owner) continue;
      (tails.get(owner) ?? tails.set(owner, []).get(owner)).push(s.slice(owner.length));
    }
    for (const x of st.defs) if (x.k === KIND.type && !tails.has(x.s)) tails.set(x.s, []);
    for (const [owner, ts] of tails) {
      add(owner);
      const visited = new Set([owner]);
      const stack = [...(relsAll.get(owner) ?? [])];
      while (stack.length) {
        const u = stack.pop();
        if (visited.has(u)) continue;
        visited.add(u);
        add(u);
        for (const t of ts) {
          if (!definers.has(u + t)) continue;
          add(u + t);
          const list = via.get(u + t) ?? via.set(u + t, []).get(u + t);
          if (list.at(-1) !== i) list.push(i);
        }
        stack.push(...(relsAll.get(u) ?? []));
      }
    }
    out.delete(i);
    need[i] = [...out].sort(byNum);
    if (st.own.some((s) => typeof definers.get(s) !== 'number')) shared.push(i);
    if (!isIn.has(i)) return;
    const path = docs[i][3];
    const r = passTwo(d, i, { root, path, language: st.language, def: (s) => one.def.get(s), staleDefs, hold, sites: sites(path), methods: methods(path) });
    for (const [s, c] of r.cnt) {
      const t = sum.get(s);
      if (t) for (let k = 0; k < 3; k++) t[k] += c[k];
      else sum.set(s, c);
    }
    locals.set(i, r.local);
    if (r.w) writes.set(i, r.w);
  });

  const counts = (s) => sum.get(s) ?? ZERO;
  const results = new Map();
  for (const i of included) results.set(i, finishOne(i, locals.get(i), { one, counts, pathOf, language: statics[i].language, templateNames }));
  const rows = new Map();
  for (let i = 0; i < docs.length; i++) {
    const path = docs[i][3];
    if (!path || rows.has(path)) continue;
    const c = packCounts(statics[i].own, (s) => (holder(s) === i ? counts(s) : ZERO));
    rows.set(path, { ...(c && { c }), ...(writes.has(i) && { w: writes.get(i) }) });
  }
  // Store index-only lookups by document ordinal. A warm link opens just the blocks
  // containing documents whose counts or relationships it needs.
  const dependencies = docs.map(() => ({}));
  const templateDocuments = new Map();
  for (const [i, st] of statics.entries()) {
    if (!templateLanguages.has(st?.language)) continue;
    for (const name of new Set(st.defs.filter((x) => x.k !== KIND.type).map((x) => x.name))) {
      const key = JSON.stringify([st.language, name]);
      (templateDocuments.get(key) ?? templateDocuments.set(key, []).get(key)).push(i);
    }
  }
  need.forEach((list, i) => {
    if (list.length) dependencies[i].need = list;
    for (const j of list) (dependencies[j].reverse ??= []).push(i);
  });
  for (const i of shared) dependencies[i].shared = true;
  for (const i of repeated) dependencies[i].repeated = true;
  for (const [symbol, readers] of via) (dependencies[holder(symbol)].via ??= Object.create(null))[symbol] = readers;
  const identity = { docs, tools: [...tools].sort(), ...(always && { always }) };
  return { identity, dependencies, templateDocuments, included, staleTargets, results, rows, languages: languages.map((l) => [...l].sort()), stats: { ...stats, symbols_defined: [...one.mine.values()].reduce((n, m) => n + m.definitions, 0), ms: Date.now() - t0 } };
}

/**
 * A re-map of an unchanged index. `identity` is fullAnalysis's; `included` the documents mapped now and
 * `was` those mapped by the map that kept `row(path)`; `changed` the documents whose file changed since.
 * Returns the results of the documents worked out again and the rows to write, or `{ full: reason }`
 * when only fullAnalysis gives the answer.
 */
export function incrementalAnalysis(indexPaths, { root, docs, dependencies, included, was, staleTargets, wereStale, matches, changed, templateChanged, row, sites = () => null, methods = () => null, templateNames = new Map() }) {
  const t0 = Date.now();
  const pathOf = (i) => docs[i][3];
  const flipped = new Set();
  for (const i of new Set([...included, ...was, ...changed])) if (included.has(i) !== was.has(i) || (changed.has(i) && (included.has(i) || was.has(i)))) flipped.add(i);
  const again = new Set(templateChanged);
  // A second edit to a stale document can change which indexed definitions still exist.
  for (const x of new Set([...staleTargets, ...wereStale])) {
    if (!changed.has(x) && staleTargets.has(x) === wereStale.has(x)) continue;
    for (const e of dependencies(x).reverse ?? []) if (included.has(e)) again.add(e);
  }
  const rows = new Map(); // path → row to write
  const kept = new Map();
  const rowOf = (i) => {
    const p = pathOf(i);
    if (!kept.has(p)) kept.set(p, row(p) ?? null);
    return kept.get(p);
  };
  // A document whose file changed loses its row unless written again.
  for (const i of changed) if (!flipped.has(i) && pathOf(i)) rows.set(pathOf(i), rowOf(i) ?? {});
  if (!flipped.size && !again.size) return { results: new Map(), rows, flipped, again, dn: new Map(), stats: { parsed: 0, ms: Date.now() - t0 } };
  for (const i of flipped) if (dependencies(i).shared) return { full: `${pathOf(i)} defines a member another document defines too` };

  const fds = new Map();
  try {
    const parsed = new Map();
    const docOf = (i) => {
      let p = parsed.get(i);
      if (!p) {
        if (dependencies(i).repeated) throw new Error(`${pathOf(i)} has different documents in the index`);
        const [file, offset, length] = docs[i];
        if (!fds.has(file)) fds.set(file, openSync(indexPaths[file], 'r'));
        const d = readDocumentAt(fds.get(file), offset, length);
        parsed.set(i, (p = { d, st: staticOf(d) }));
        for (const x of p.st.defs) {
          const list = definers.get(x.s);
          if (!list) definers.set(x.s, [i]);
          else if (!list.includes(i)) {
            list.push(i);
            list.sort(byNum);
          }
          if (!kindOf.has(x.s)) kindOf.set(x.s, x.k);
        }
      }
      return p;
    };
    // Definers of every symbol a parsed document names: `need` holds them all, so these are parsed first.
    const definers = new Map();
    const kindOf = new Map();
    const known = (i) => {
      for (const j of dependencies(i).need ?? []) docOf(j);
      return docOf(i);
    };
    const holder = (s) => definers.get(s)?.[0];
    const ordinal = new Map(); // document → member → its place in its row's counts
    const countsAt = (h) => {
      if (!rows.has(pathOf(h))) {
        const r = rowOf(h);
        if (!r && included.has(h)) throw new Error(`no kept SCIP result for ${pathOf(h)}`);
        rows.set(pathOf(h), { ...(r ?? {}) });
      }
      const r = rows.get(pathOf(h));
      if (!r.c) r.c = new Array(docOf(h).st.own.length * 3).fill(0);
      return r.c;
    };
    const place = (h, s) => {
      let m = ordinal.get(h);
      if (!m) ordinal.set(h, (m = new Map(docOf(h).st.own.map((x, n) => [x, n]))));
      return m.get(s);
    };
    const counts = (s) => {
      const h = holder(s);
      if (h === undefined) return ZERO;
      const c = countsAt(h);
      const n = place(h, s);
      return [c[3 * n], c[3 * n + 1], c[3 * n + 2]];
    };

    // Take back what a document that went or changed contributed, and add what one that came or changed does.
    const status = new Map(); // symbol → zero/non-zero of its counts before
    const newWrites = new Map();
    const signs = (c) => `${c[0] ? 1 : 0}${c[1] ? 1 : 0}${c[2] ? 1 : 0}`;
    for (const x of [...flipped].sort(byNum)) {
      const { d, st } = known(x);
      const own = new Map(st.defs.map((y) => [y.s, { f: x, k: y.k, name: y.name, line: y.line, kind: y.kind }]));
      const base = { root, path: pathOf(x), language: st.language, def: (s) => own.get(s), hold: (s) => (kindOf.get(s) === KIND.type ? 0 : kindOf.get(s) ?? 0), local: false };
      const apply = (cnt, sign) => {
        for (const [s, c] of cnt) {
          const h = holder(s);
          if (h === undefined || !pathOf(h)) continue;
          if (!status.has(s)) status.set(s, signs(counts(s)));
          const at = countsAt(h);
          const n = place(h, s);
          for (let k = 0; k < 3; k++) at[3 * n + k] += sign * c[k];
        }
      };
      if (was.has(x)) {
        const r = rowOf(x);
        const noRoles = !d.occurrences.some((o) => o.roles & (ROLE.ReadAccess | ROLE.WriteAccess));
        if (!r || (noRoles && !r.w)) return { full: `no kept SCIP result for ${pathOf(x)}` };
        apply(passTwo(d, x, { ...base, w: r.w && new Set(r.w) }).cnt, -1);
      }
      if (included.has(x)) {
        const r = passTwo(d, x, { ...base, sites: null });
        apply(r.cnt, 1);
        if (r.w) newWrites.set(x, r.w);
      }
    }

    // What to work out again: see the top of this file.
    for (const x of flipped) {
      if (included.has(x)) again.add(x);
      for (const e of dependencies(x).reverse ?? []) if (included.has(e)) again.add(e);
    }
    for (const [s, before] of status) {
      const now = signs(counts(s));
      if (now === before) continue;
      for (const j of definers.get(s)) if (included.has(j)) again.add(j);
      if (now[1] !== before[1]) for (const e of dependencies(holder(s)).via?.[s] ?? []) if (included.has(e)) again.add(e);
    }
    // Most of the index reached: reading it in order is cheaper than document by document.
    if (again.size > Math.max(1000, docs.length / 3)) return { full: `${again.size} of ${docs.length} documents reached` };
    const order = [...again].sort(byNum);
    const support = new Set(order);
    const staleSupport = new Set();
    for (const e of order) for (const j of dependencies(e).need ?? []) {
      if (included.has(j)) support.add(j);
      if (staleTargets.has(j)) staleSupport.add(j);
    }
    for (const e of order) known(e);
    const one = passOne([...support].sort(byNum), (i) => docOf(i).st);
    const staleDefs = staleDefinitions([...staleSupport].sort(byNum), (i) => docOf(i).st, pathOf, matches);
    const results = new Map();
    for (const e of order) {
      const { d, st } = docOf(e);
      const noRoles = !d.occurrences.some((o) => o.roles & (ROLE.ReadAccess | ROLE.WriteAccess));
      const w = newWrites.get(e) ?? rowOf(e)?.w;
      if (noRoles && !w) return { full: `no kept SCIP writes for ${pathOf(e)}` };
      const r = passTwo(d, e, { root, path: pathOf(e), language: st.language, def: (s) => one.def.get(s), staleDefs, w: w && new Set(w), sites: sites(pathOf(e)), methods: methods(pathOf(e)) });
      results.set(e, finishOne(e, r.local, { one, counts, pathOf, language: st.language, templateNames }));
      if (!rows.has(pathOf(e))) rows.set(pathOf(e), { ...(rowOf(e) ?? {}) });
    }
    for (const x of flipped) {
      const p = pathOf(x);
      if (!rows.has(p)) rows.set(p, { ...(rowOf(x) ?? {}) });
      const r = rows.get(p);
      if (newWrites.has(x)) r.w = newWrites.get(x);
      else delete r.w;
    }
    for (const r of rows.values()) if (r.c?.every((n) => n === 0)) delete r.c;
    const dn = new Map(order.map((e) => [e, one.mine.get(e).definitions]));
    return { results, rows, flipped, again, dn, stats: { parsed: parsed.size, ms: Date.now() - t0 } };
  } finally {
    for (const fd of fds.values()) closeSync(fd);
  }
}
