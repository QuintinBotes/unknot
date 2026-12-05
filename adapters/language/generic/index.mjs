// Generic multi-language discovery adapter: honest, lexical structure for Go, Java,
// Kotlin, C#, Rust, Ruby, PHP, Scala, Swift, C and C++ without real parsers. It strips
// comments and strings, matches braces (or def/end for Ruby), and recovers packages,
// imports, types, functions with size/complexity metrics, a few framework conventions
// (HTTP routes, ORM tables, raw SQL, risky calls) and build manifests. Declarations and
// imports are medium confidence, per-function metrics and ORM guesses are low, and every
// module says `parse_quality: 'lexical'`. Nothing here opens files or runs code.

import { ORM_KEYS } from '../framework-link.mjs';
import { edgeFact, nodeFact, prov } from '../../../runtime/graph/facts.mjs';
import { linkedPages, packFact, unpackFact } from '../../../runtime/graph/link-state.mjs';
import { canonicalJSON, digest } from '../../../runtime/core/canonical.mjs';
import { BoundedMap } from '../../../runtime/core/bounded-map.mjs';
import { LANGUAGE_IDS, analysesFor, genericGlobs, language, languageForPath } from '../../../runtime/graph/languages.mjs';
import { lex } from './lexer.mjs';
import { DIRECTORY_FILES } from '../../../runtime/graph/dotnet-declarations.mjs';
import { dotnetProject } from './dotnet-project.mjs';
import { teamFacts } from './dotnet-ownership.mjs';
import { dotnetApiUses } from '../../../runtime/graph/dotnet-upgrade-rules.mjs';
import { analyze } from './structure.mjs';
import { frameworkInfo } from './frameworks.mjs';
import { httpKeys, httpLinker, httpSummary, rewriteHttp } from './http-link.mjs';
import { baseNames, inheritedFacts, ormIndex, resolveAccess, tableFacts } from '../orm-maps.mjs';
import { clientFacts, routeGroupAttrs } from '../http-ops.mjs';
import { csharpEventFacts } from '../messaging-ops.mjs';
import { linkEfRelationships } from './ef-relationships.mjs';
import { attributeNames, csharpLinker, csharpRefs, friendAssemblies } from './csharp.mjs';
import { buildGraph } from './build-graph.mjs';
import { MEMBER_SYNTAX, FAMILY } from './member-syntax.mjs';
import { declaredEdge, dropMemberAttrs, memberAttrs, memberReach, memberRefs, memberTypes, notedReach, withSemantic } from './members.mjs';
import { basename, dirname, directoryProperties, dotnetReferences, manifestFacts, manifestKind, resolvePath } from './manifests.mjs';
import { resolveFlatSiblingImport } from './imports.mjs';
import { switchSites } from '../switches.mjs';

const VERSION = '0.1.35';
const EXTRACTOR = `generic@${VERSION}`;
const MAX_FACTS = 5000;
const genericSyntax = (lang) => language(lang)?.genericSyntax ?? {};
const prov_ = (path, line, confidence = 'medium', source_type = 'ast') =>
  prov({ source_type, source_ref: `${path}:${line}`, extractor: EXTRACTOR, confidence });
/** An edge found by matching names is inferred, unless the index links the two files (#77). */
const byName = (sem, e, path, confidence = 'medium') => (e.semantic || sem?.linked?.has(e.to) ? prov_(path, e.line, 'high', 'lsp') : prov_(path, e.line, confidence, 'inference'));

/** Language from the registry; a header is C++ when it plainly uses C++ constructs. */
export function languageOf(path, text = '') {
  const row = languageForPath(path);
  if (!row?.generic) return null;
  const header = row.header;
  if (header?.extensions.some((ext) => path.toLowerCase().endsWith(ext)) && /\b(?:class|namespace|template\s*<|public:|private:)|::/.test(text.slice(0, 20000))) return header.language;
  return row.id;
}

/** Language test conventions (spec: `_test.go`, `*Test.java`, `*Tests.cs`, Rust `tests/`, `_spec.rb`, `*Test.php`...). */
export function isTestPath(path, lang) {
  return language(lang)?.testPathPatterns?.some((pattern) => pattern.test(path)) ?? false;
}

/** Inheritance edge type from how the base was declared and what it turned out to be. */
function inheritEdge(srcKind, listKind, tgtKind) {
  if (listKind === 'extends') return 'EXTENDS';
  if (listKind === 'implements') return 'IMPLEMENTS';
  return tgtKind === 'interface' && srcKind === 'class' ? 'IMPLEMENTS' : 'EXTENDS';
}

const CALL_SKIP = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'return', 'sizeof', 'typeof', 'new', 'using', 'lock',
  'when', 'match', 'fn', 'func', 'function', 'def', 'fun', 'super', 'this', 'throw', 'await', 'defer', 'select', 'unless', 'until', 'elsif']);

/** Same-file call targets by simple name; ambiguity (several same-named functions) means no edge. */
function callTargets(f, byName, callSkip) {
  const out = new Set();
  const body = f.body;
  for (const m of body.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = m[1];
    if (callSkip.has(name) || !byName.has(name)) continue;
    const before = body.slice(Math.max(0, m.index - 7), m.index);
    const prev = body[m.index - 1];
    if (prev === '.' && !/(?:this|self)\.$/.test(before)) continue;
    if (prev === '>' && !/\$this->$/.test(before)) continue;
    if (prev === ':' && !/(?:self|Self|static)::$/.test(before)) continue;
    const cands = byName.get(name);
    const same = cands.filter((c) => c.owner === f.owner);
    const pick = same.length === 1 ? same[0] : cands.length === 1 ? cands[0] : null;
    if (pick && pick !== f) out.add(pick);
  }
  return out;
}

/**
 * 0-based line indexes inside `#[cfg(test)] mod name { ... }` blocks (comments
 * and string contents are already blanked by the lexer, so braces can be counted plainly).
 */
function cfgTestLines(code) {
  const lines = new Set();
  const re = /#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g;
  let m;
  while ((m = re.exec(code))) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] === '{') depth++;
      else if (code[i] === '}') depth--;
    }
    const first = code.slice(0, m.index).split('\n').length - 1;
    const last = code.slice(0, i).split('\n').length - 1;
    for (let l = first; l <= last; l++) lines.add(l);
    re.lastIndex = i;
  }
  return lines;
}

function extract(file, text, ctx) {
  const path = file.path;
  if (file.kind === 'generated') {
    if (languageForPath(path)?.id !== LANGUAGE_IDS.CSHARP) return [];
    const uses = dotnetApiUses(lex(text, LANGUAGE_IDS.CSHARP));
    return uses ? [nodeFact('file', path, { path, attrs: { generated: true, dotnet_api_uses: uses } }, prov_(path, 1, 'medium', 'inference'))] : [];
  }
  if (DIRECTORY_FILES.includes(basename(path))) {
    // `$(RepoRoot)`-style properties a project's ProjectReferences may use (dotnetReferences).
    const props = basename(path) === 'Directory.Packages.props' ? null : directoryProperties(text);
    return [nodeFact('file', path, { name: basename(path), path, attrs: { dotnet_settings: dotnetProject(text), ...(props && { msbuild_properties: props }) } }, prov_(path, 1))];
  }
  if (manifestKind(path)) return manifestFacts(path, text, (line) => prov_(path, line));
  const lang = languageOf(path, text);
  if (!lang) return [];
  const lx = lex(text, lang);
  const an = analyze(lx, lang);
  const ownershipRules = ctx?.options?.ownership_attributes;
  const fw = frameworkInfo(lx, an, lang, path, ownershipRules);
  const syntax = genericSyntax(lang);

  const modId = `module:${path}`;
  const facts = [];
  const ids = new Map();
  const taken = new Set();
  const key = (type, base, line) => {
    let k = base;
    if (taken.has(`${type}:${k}`)) k = `${base}~${line}`;
    taken.add(`${type}:${k}`);
    return k;
  };
  const lines = lx.lineStarts.length - (text.endsWith('\n') ? 1 : 0);
  const codeLines = lx.code.split('\n');
  const testRange = syntax.testBlocks ? cfgTestLines(lx.code) : new Set();
  const sloc = codeLines.filter((l, i) => /\S/.test(l) && !testRange.has(i)).length;
  const testSloc = codeLines.filter((l, i) => /\S/.test(l) && testRange.has(i)).length;
  const typeNames = [...new Set(an.types.map((t) => t.name))].sort();
  const methodCounts = new Map();
  for (const f of an.funcs) if (f.owner) methodCounts.set(f.owner, (methodCounts.get(f.owner) ?? 0) + 1);

  const attrs = {
    language: lang,
    loc: lines,
    sloc,
    ...(syntax.testBlocks && { test_sloc: testSloc }),
    is_test: isTestPath(path, lang) || file.kind === 'test',
    imports: an.imports,
    package: an.pkg,
    namespace: an.namespaces[0] ?? null,
    namespaces: [...new Set(an.namespaces)],
    types: typeNames,
    parse_quality: 'lexical',
    analyses: [...analysesFor(lang)],
  };
  if (lang === LANGUAGE_IDS.CSHARP) {
    const uses = dotnetApiUses(lx);
    if (uses) attrs.dotnet_api_uses = uses;
  }
  if (an.impls.length) attrs.impls = an.impls;
  const switches = switchSites(lx);
  if (switches.length) attrs.switches = switches;
  // Link-only inputs for type resolution and unused members; link() removes them so they are never persisted.
  if (MEMBER_SYNTAX[lang]) {
    const refs = syntax.memberLinker === 'namespace' ? csharpRefs(lx, an) : memberRefs(lx, memberTypes(an.types), MEMBER_SYNTAX[lang]);
    Object.assign(attrs, memberAttrs(refs));
  }
  if (syntax.memberLinker === 'namespace') {
    const named = attributeNames(lx, an.pm);
    if (named.length) attrs.attr_refs = named;
    const friends = friendAssemblies(lx);
    if (friends.length) attrs.internals_visible_to = friends;
  }
  Object.assign(attrs, fw.routeLinks, fw.ormLinks);
  if (fw.sql.length) attrs.sql = fw.sql;
  if (fw.signals.length) attrs.security_signals = fw.signals;
  const mod = nodeFact('module', path, { name: path, path, attrs }, prov_(path, 1));

  const body = [];
  const moduleTeams = new Map();
  const ownershipSource = (line) => prov_(path, line);
  const typeNodes = [];
  for (const t of an.types) {
    const k = key(t.kind, `${path}#${t.name}`, t.startLine);
    const id = `${t.kind}:${k}`;
    ids.set(t, id);
    typeNodes.push({ t, id });
    if (lang === LANGUAGE_IDS.CSHARP) {
      const prefix = fw.controllerPrefixes.get(t);
      (attrs.controller_routes ??= []).push({
        id, name: t.name, ns: t.csNamespace, arity: t.csArity, isClass: t.typeKind === 'class',
        ...(t.csBase && { base: t.csBase }), ...(prefix !== undefined && { prefix }),
      });
    }
    body.push(nodeFact(t.kind, k, {
      name: t.name,
      path,
      attrs: {
        language: lang, type_kind: t.typeKind, start_line: t.startLine, end_line: t.endLine, lines: t.endLine - t.startLine + 1,
        exported: t.exported, extends: t.extends, implements: t.implements, bases: t.bases, methods: methodCounts.get(t.name) ?? 0,
        ...(t.methodSet && { method_set: t.methodSet }),
        ...(t.partial && { partial: true }),
        ...(t.csNamespace !== undefined && { cs_namespace: t.csNamespace }),
        ...(t.embeds?.length && { embeds: t.embeds }),
      },
    }, prov_(path, t.startLine)));
    body.push(edgeFact('CONTAINS', modId, id, {}, prov_(path, t.startLine)));
    const teams = fw.controllerTeams.get(t);
    if (teams) {
      body.push(...teamFacts(id, teams, ownershipSource));
      for (const [team, marker] of teams) moduleTeams.set(team, marker);
    }
  }
  const funcNodes = [];
  for (const f of an.funcs) {
    const type = f.owner ? 'method' : 'function';
    const k = key(type, `${path}#${f.owner ? `${f.owner}.` : ''}${f.name}`, f.startLine);
    const id = `${type}:${k}`;
    ids.set(f, id);
    funcNodes.push({ f, id });
    const lineCount = f.endLine - f.startLine + 1;
    // Metrics are lexical approximations, so the whole node carries low confidence.
    body.push(nodeFact(type, k, {
      name: f.name,
      path,
      attrs: {
        language: lang, start_line: f.startLine, end_line: f.endLine, lines: lineCount, params: f.params,
        cyclomatic: f.cyclomatic, max_nesting: f.maxNesting, exported: f.exported, owner: f.owner ?? null,
        ...(f.valueParams && f.owner && f.name === f.owner && { params_value: f.valueParams }),
        ...(f.static && { static: true }),
      },
    }, prov_(path, f.startLine, 'low')));
    const container = f.owner ? typeNodes.find((x) => x.t.name === f.owner) : null;
    body.push(edgeFact('CONTAINS', container ? container.id : modId, id, {}, prov_(path, f.startLine)));
  }

  const byName = new Map();
  for (const f of an.funcs) {
    if (!byName.has(f.name)) byName.set(f.name, []);
    byName.get(f.name).push(f);
  }
  const callSeen = new Set();
  const callSkip = new Set([...CALL_SKIP, ...(syntax.callKeywords ?? [])]);
  for (const { f, id } of funcNodes) {
    for (const target of callTargets(f, byName, callSkip)) {
      const k = `${id}|${ids.get(target)}`;
      if (callSeen.has(k)) continue;
      callSeen.add(k);
      body.push(edgeFact('CALLS', id, ids.get(target), { by: 'name' }, prov_(path, f.startLine, 'low')));
    }
  }

  for (const { t, id } of typeNodes) {
    for (const [list, kind] of [[t.extends, 'extends'], [t.implements, 'implements'], [t.bases, 'bases']]) {
      for (const name of list) {
        const target = typeNodes.find((x) => x.t.name === name && x.t !== t);
        if (target) body.push(edgeFact(inheritEdge(t.kind, kind, target.t.kind), id, target.id, { by: 'name' }, prov_(path, t.startLine, 'low')));
      }
    }
  }

  const seenEndpoint = new Set();
  for (const e of fw.endpoints) {
    const name = `${e.method} ${e.path}`;
    const controller = e.controller && ids.get(e.controller);
    // Keep ownership tied to its declaration until the final route prefix is linked.
    const group = routeGroupAttrs(e.group);
    let eid = name;
    if (controller) eid = `${controller}:${e.line}:${name}`;
    else if (group.route_group && ownershipRules?.length && e.offset !== undefined) eid = `${path}:${e.offset}:${name}`;
    if (!seenEndpoint.has(eid)) {
      seenEndpoint.add(eid);
      const route = controller ? { route_controller: { id: controller, action: e.action } } : group;
      body.push(nodeFact('endpoint', eid, { name, attrs: { method: e.method, path: e.path, framework: e.framework, ...route } }, prov_(path, e.line, 'medium', 'inference')));
    }
    body.push(edgeFact('EXPOSES', (e.handler && ids.get(e.handler)) || modId, `endpoint:${eid}`, { framework: e.framework }, prov_(path, e.line, 'medium', 'inference')));
    if (e.teams?.size) {
      body.push(...teamFacts(`endpoint:${eid}`, e.teams, ownershipSource));
      for (const [team, marker] of e.teams) moduleTeams.set(team, marker);
    }
    if (e.handler && e.actionTeams?.size) body.push(...teamFacts(ids.get(e.handler), e.actionTeams, ownershipSource));
  }
  if (moduleTeams.size === 1) body.push(...teamFacts(modId, moduleTeams, ownershipSource));
  // A client interface is a contract the module declares: one `contract` per interface holding
  // its operations, one per distinct route, and the module consumes each route.
  for (const c of fw.clients) {
    const cid = key('contract', `${path}#${c.type.name}`, c.type.startLine);
    body.push(...clientFacts({
      modId, cid, name: c.type.name, path, line: c.type.startLine, interfaceId: ids.get(c.type), lang, framework: c.framework, ops: c.ops,
      pv: (line) => prov_(path, line, 'medium', 'inference'),
    }));
  }
  for (const t of fw.tables) {
    const pv = prov_(path, t.line, t.confidence, 'inference');
    // EF ownership is linked across files so explicit mappings can override a DbSet convention.
    body.push(...tableFacts(t, { key: t.name, spec: { name: t.name, attrs: { orm: t.orm, ...(t.model && { model: t.model }) } }, from: t.orm === 'efcore' ? null : modId, edgeAttrs: { orm: t.orm }, pv }));
  }
  if (lang === LANGUAGE_IDS.CSHARP) {
    body.push(...csharpEventFacts(path, lx, an.types, ctx?.options?.events, (line) => prov_(path, line, 'medium', 'inference')));
  }

  if (body.length + 1 > MAX_FACTS) {
    mod.attrs.truncated = { facts: body.length + 1, kept: MAX_FACTS };
    return [mod, ...body.slice(0, MAX_FACTS - 1)];
  }
  facts.push(mod, ...body);
  return facts;
}

// ---------------------------------------------------------------------------------------
// link

const JVM_SKIP = /^(?:java|javax|jdk|sun|kotlin|scala)\./;

function rustModuleDir(path) {
  const b = basename(path);
  return b === 'mod.rs' || b === 'lib.rs' || b === 'main.rs' ? dirname(path) : `${dirname(path)}/${b.replace(/\.rs$/, '')}`.replace(/^\//, '');
}

// shortcut: an interface more types satisfy (`Close()`, `String()`) gets edges from this many, in id order, each with the full count; raise it if a consumer needs them all.
const MAX_STRUCTURAL = 25;

/**
 * A type implements an interface by having its methods, in languages that say so
 * (`structuralInterfaces`): same names and parameter counts, an unexported name only from the
 * interface's own directory. Embedded interfaces add their methods; one that does not resolve to
 * exactly one interface leaves the method set unknown, and an unknown set implies nothing. A
 * type's methods include those of the repository's types it embeds, which the language promotes;
 * an embedded type from elsewhere adds none, since its methods are not visible here.
 * `qualified(path)` maps each qualifier of a file to the files of the package it names there.
 */
function structuralImplements(types, receivers, qualified) {
  const all = [...types.values()].flat().filter((t) => genericSyntax(t.attrs.language).structuralInterfaces).sort((a, b) => (a.id < b.id ? -1 : 1));
  // The one type of `type` an embedded name means: in the embedder's directory or a package it
  // dot-imports, or, qualified, in the package that qualifier names in the embedder's file.
  const embedded = (from, e, type) => {
    const i = e.lastIndexOf('.');
    const [q, n] = i < 0 ? [null, e] : [e.slice(0, i), e.slice(i + 1)];
    const under = (k, x) => qualified(from.path)?.get(k)?.has(x.path);
    const c = (types.get(n) ?? []).filter((x) => x.type === type && (q ? under(q, x) : dirname(x.path) === dirname(from.path) || under('', x)));
    return c.length === 1 ? c[0] : null;
  };
  const methodSet = (iface, seen = new Set()) => {
    if (!iface.attrs.method_set || seen.has(iface.id)) return null;
    seen.add(iface.id);
    const set = iface.attrs.method_set.map((m) => ({ ...m, dir: dirname(iface.path) }));
    for (const e of iface.attrs.embeds ?? []) {
      const c = embedded(iface, e, 'interface');
      const sub = c ? methodSet(c, seen) : null;
      if (!sub) return null;
      set.push(...sub);
    }
    seen.delete(iface.id); // `seen` is the embedding path: two embeds sharing an interface is no cycle
    return set;
  };
  const methodsOf = (t, seen = new Set()) => {
    const ms = new Map(receivers.get(`${dirname(t.path)}|${t.name}`) ?? []);
    seen.add(t.id);
    for (const e of t.attrs.embeds ?? []) {
      const s = embedded(t, e, 'class');
      const i = s ? null : embedded(t, e, 'interface');
      const promoted = s ? (seen.has(s.id) ? new Map() : methodsOf(s, seen)) : new Map(((i && methodSet(i)) ?? []).map((m) => [m.name, m]));
      for (const [k, v] of promoted) if (!ms.has(k)) ms.set(k, v);
    }
    return ms;
  };
  const byMethod = new Map();
  for (const t of all) {
    if (t.type !== 'class') continue;
    const ms = methodsOf(t);
    for (const name of ms.keys()) {
      if (!byMethod.has(name)) byMethod.set(name, []);
      byMethod.get(name).push({ t, ms });
    }
  }
  const out = [];
  for (const iface of all) {
    if (iface.type !== 'interface') continue;
    const set = methodSet(iface);
    if (!set?.length) continue;
    const rarest = set.map((m) => byMethod.get(m.name) ?? []).sort((a, b) => a.length - b.length)[0];
    // An unexported method is the declaring package's own: it matches only one declared there.
    const hits = rarest.filter(({ ms }) => set.every((m) => ms.get(m.name)?.params === m.params && (/^[A-Z]/.test(m.name) || ms.get(m.name).dir === m.dir)));
    const attrs = { by: 'structural', ...(hits.length > MAX_STRUCTURAL && { satisfied_by: hits.length }) };
    for (const { t } of hits.slice(0, MAX_STRUCTURAL)) out.push(edgeFact('IMPLEMENTS', t.id, iface.id, attrs, prov_(t.path, t.attrs.start_line ?? 1, 'low', 'inference')));
  }
  return out;
}


// Bump when what `summarize` keeps changes: a kept state of another version links every file again.
const STATE = 9;
const NO_ITEMS = Object.freeze([]);
const NO_ATTRS = Object.freeze({});
const prefixes = (ns) => ns.split('.').map((_, k, parts) => parts.slice(0, k + 1).join('.'));
// The namespaces C# files declare, with their prefixes: a `using` of one links nothing outside the repository (csharp.mjs).
function namespacesOf(sums) {
  const found = new Set();
  for (const s of sums.values()) {
    if (s.m && genericSyntax(s.m.l).memberLinker === 'namespace') {
      for (const ns of s.m.n ?? []) for (const prefix of prefixes(ns)) found.add(prefix);
    }
  }
  return found;
}
const mirror = (p) => dirname(p).replace(/(^|\/)src\/test(\/|$)/, '$1src/main$2');
const stemOf = (p) => basename(p).replace(/\.[^.]+$/, '');

/**
 * What the link reads of a file besides linking that file itself (#145 M4), kept between maps so a
 * re-map reads only the files it links again. `m` the module: language, test flag, package,
 * namespaces, types, global usings, friend assemblies, and the member facts of other files that
 * member reach reads (`acc` and `w` narrowed by `filterSum`); `t` its types; `me` the methods
 * structural interfaces and partial types read; `x` manifest facts, whole; `di` property
 * injections; `o` ORM records (entities, mapped members, classes), which any file's ORM access may read;
 * `http` the inputs to route groups, controller routes and HTTP clients; `mp` the `$(RepoRoot)`-style properties a
 * Directory.Build file sets, which every .NET project below it may read. Null when the link reads nothing of it.
 */
function summarize(path, facts) {
  let s = null;
  const me = [];
  for (const f of facts) {
    if (f.kind !== 'node') continue;
    const a = f.attrs ?? {};
    // A registration that injects a class's properties (the di adapter's facts): read by the C# member link.
    if (f.type === 'module') for (const c of a.di_candidates ?? []) if (c.properties) ((s ??= {}).di ??= []).push([c.implementation, c.properties, c.line]);
    if (!String(f.provenance?.extractor ?? '').startsWith('generic@')) continue;
    if (f.provenance.extractor !== EXTRACTOR) continue;
    if (f.type === 'package' || f.type === 'workspace' || f.type === 'build_target') ((s ??= {}).x ??= []).push(f);
    else if (f.type === 'file' && a.msbuild_properties) (s ??= {}).mp = a.msbuild_properties;
    else if (f.type === 'module') {
      const m = { l: a.language };
      if (a.is_test) m.t = 1;
      if (a.package != null) m.p = a.package;
      if (a.namespaces?.length) m.n = a.namespaces;
      if (a.types?.length) m.y = a.types;
      const g = (a.imports ?? []).filter((i) => i.global);
      if (g.length) m.g = g;
      if (a.internals_visible_to) m.iv = a.internals_visible_to;
      if (a.decl_public) m.dp = a.decl_public;
      const tb = Object.entries(a.type_bases ?? {}).filter(([, b]) => b.length);
      if (tb.length) m.tb = Object.fromEntries(tb);
      if (a.acc) m.acc = a.acc;
      if (a.words) m.w = a.words;
      if (a.ef_relationships) m.er = a.ef_relationships;
      if (a.impls) m.im = a.impls;
      (s ??= {}).m = m;
      if (a.orm_entities?.length || a.orm_members?.length || a.orm_classes?.length) s.o = { e: a.orm_entities, m: a.orm_members, c: a.orm_classes };
    } else if (f.type === 'class' || f.type === 'interface') {
      const t = { k: f.type, n: f.name, s: a.start_line, e: a.end_line };
      if (f.id !== `${f.type}:${path}#${f.name}`) t.id = f.id;
      if (a.exported) t.x = 1;
      if (a.extends?.length) t.ex = a.extends;
      if (a.implements?.length) t.im = a.implements;
      if (a.bases?.length) t.b = a.bases;
      if (a.partial) t.pa = 1;
      if (a.cs_namespace !== undefined) t.ns = a.cs_namespace;
      if (a.method_set) t.ms = a.method_set;
      if (a.embeds) t.em = a.embeds;
      ((s ??= {}).t ??= []).push(t);
    } else if (f.type === 'method' && a.owner) me.push([a.owner, f.name, a.params]);
  }
  const http = httpSummary(facts);
  if (http) (s ??= {}).http = http;
  if (!s) return null;
  // A type nested in an interface is public without saying so (build-graph.mjs): part of what a lookup of it gets.
  for (const t of s.t ?? []) if (s.t.some((o) => o !== t && o.k === 'interface' && o.s <= t.s && o.e >= t.e)) t.ni = 1;
  const partial = new Set((s.t ?? []).filter((t) => t.pa).map((t) => t.n));
  const structural = s.m && genericSyntax(s.m.l).structuralInterfaces;
  const kept = me.filter(([owner]) => structural || partial.has(owner));
  if (kept.length) s.me = kept;
  return s;
}

/** `s` with its member accesses and words narrowed to `names`, the members some file's unused-member evidence names. */
function filterSum(s, names) {
  if (!s?.m || (!s.m.acc && !s.m.w)) return s;
  const { acc, w, ...m } = s.m;
  const a = Object.fromEntries(Object.entries(acc ?? {}).filter(([n]) => names.has(n)));
  if (Object.keys(a).length) m.acc = a;
  const words = (w ?? []).filter((n) => names.has(n));
  if (words.length) m.w = words;
  return { ...s, m };
}

/** The module attributes the link reads of a file it does not link again, from its summary. */
const modAttrs = (m) => ({
  language: m.l, is_test: Boolean(m.t), package: m.p ?? null, namespaces: m.n ?? NO_ITEMS, namespace: m.n?.[0] ?? null, types: m.y ?? NO_ITEMS,
  imports: m.g ?? NO_ITEMS, internals_visible_to: m.iv, decl_public: m.dp, type_bases: m.tb ?? NO_ATTRS, acc: m.acc ?? NO_ATTRS, words: m.w ?? NO_ITEMS, ef_relationships: m.er, impls: m.im,
});
const typeOf = (path, t, language) => ({
  kind: 'node', type: t.k, id: t.id ?? `${t.k}:${path}#${t.n}`, name: t.n, path,
  attrs: {
    language, start_line: t.s, end_line: t.e, exported: Boolean(t.x), extends: t.ex ?? NO_ITEMS, implements: t.im ?? NO_ITEMS, bases: t.b ?? NO_ITEMS,
    ...(t.pa && { partial: true }), ...(t.ns !== undefined && { cs_namespace: t.ns }), ...(t.ms && { method_set: t.ms }), ...(t.em && { embeds: t.em }),
  },
});

/**
 * What a file's summary puts in the linker's indexes, as key → what a lookup of that key gets from
 * this file: another file's link reads only that, and notes the keys it looked up. Values are
 * canonical JSON: a cached fact has its keys sorted, a fresh one does not.
 */
function keysOf(path, s) {
  const keys = new Map();
  const put = (k, v = 1) => (keys.get(k) ?? keys.set(k, []).get(k)).push(v);
  httpKeys(s?.http, put);
  for (const [impl, properties, line] of s?.di ?? []) put(`di.wired:${impl}`, [properties, line]);
  for (const t of s?.t ?? []) {
    // C# file linking reads type names and visibility. Source locations are used by
    // the repository-wide pass below, which runs on every map.
    const value = s.m?.l === LANGUAGE_IDS.CSHARP ? [t.k, t.x, t.ni] : t;
    put(`types:${t.n}`, value);
  }
  const m = s?.m;
  if (m) {
    const syn = genericSyntax(m.l);
    const types = m.y ?? [];
    // What other files' links read of a module they reach: its language, test flag, package, namespaces.
    // Every key a link finds the module by carries it, so a link notes the module itself only when it
    // finds it otherwise (an existence probe, a scan over every path).
    const mod = [m.l, m.t ?? 0, m.p ?? null, m.n ?? null];
    put(`mod:${path}`, mod);
    if (m.p) {
      put(`pkg:${m.p}`, mod);
      for (const t of types) put(`fq:${m.p}.${t}`, mod);
    }
    const conv = syn.sourceConvention?.exec(path);
    if (conv) put(`fq:${conv[1].replace(/\//g, '.')}`, mod);
    for (const ns of m.n ?? []) {
      if (syn.namespaceIndex) for (const t of types) put(`nsq:${ns}\\${t}`, mod);
      if (syn.memberLinker === 'namespace') for (const n of prefixes(ns)) put(`cs.ns:${n}`);
    }
    // A type is found by name, or by namespace and name (C#).
    for (const t of types) put(`types:${t}`, mod);
    if (syn.directoryIndex && !m.t) put(`dir:${dirname(path)}`, mod);
    if (m.g) put('cs.globals', m.g);
    for (const n of Object.keys(m.acc ?? {})) put(`reach:${n}`, ['acc', Object.keys(m.acc[n]).sort()]);
    for (const n of m.w ?? []) put(`reach:${n}`, ['word', types]);
    if (!m.t) put(`subj:${mirror(path)}|${stemOf(path).toLowerCase()}`);
  }
  return new Map([...keys].map(([k, v]) => [k, canonicalJSON(v)]));
}

/** The link-only attributes a link drops from a file's facts; run on files read after a link that read few (#145 M4). */
function finish(path, facts) {
  for (const f of facts) {
    if (f.kind !== 'node' || f.type !== 'module' || !String(f.provenance?.extractor ?? '').startsWith('generic@')) continue;
    if (f.provenance.extractor === EXTRACTOR) dropMemberAttrs(f.attrs);
    for (const k of ['route_calls', 'route_mounts', 'controller_routes', 'ef_relationships', ...ORM_KEYS]) delete f.attrs[k];
  }
}

const sumsOf = (fbf, staging) => {
  const raw = staging?.records('generic:summaries');
  const sums = new Map();
  const names = new Set();
  for (const [path, facts] of fbf) {
    const s = summarize(path, facts);
    if (!s) continue;
    if (raw) raw.set(path, s);
    else sums.set(path, s);
    for (const ms of Object.values(s.m?.dp ?? {})) for (const m of ms) names.add(m);
  }
  if (!raw) {
    for (const [p, s] of sums) sums.set(p, filterSum(s, names));
    return { sums, names };
  }
  const stagedSums = staging.records('generic:filtered-summaries');
  // Point reads let the destination flush batches on the same connection.
  for (const path of [...raw.keys()]) stagedSums.set(path, filterSum(raw.get(path), names));
  raw.clear();
  return { stagedSums, names };
};

/**
 * The ORM tables (orm-maps ormIndex) of the summaries: the ORM records of every file and the bases of
 * every type, the latter worked out for a name when it is looked up. Every file's ORM access resolves through them.
 */
function ormOf(sums, stagedRows, types) {
  let declared;
  const declarations = () => {
    if (!declared) {
      declared = new Map(); // type name → [path, type summary], in no order
      for (const [p, s] of sums) for (const t of s.t ?? []) {
        (declared.get(t.n) ?? declared.set(t.n, []).get(t.n)).push([p, baseNames({ extends: t.ex, implements: t.im, bases: t.b })]);
      }
    }
    return declared;
  };
  const bases = new Map();
  const typeBases = {
    // The ORM lookup records its own key even when it shares the staged type index.
    has: (n) => types ? Map.prototype.has.call(types, n) : declarations().has(n),
    get(n) {
      if (!bases.has(n)) {
        const found = types ? Map.prototype.get.call(types, n)?.flatMap((t) => baseNames(t.attrs))
          : declarations().get(n)?.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([, names]) => names);
        bases.set(n, found);
      }
      return bases.get(n);
    },
  };
  if (stagedRows) return ormIndex(stagedRows, typeBases);
  const rows = [];
  for (const [p, s] of sums) if (s.o) rows.push([p, { lang: s.m.l, ...s.o }]);
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return ormIndex(rows, typeBases);
}

/**
 * What the changed files change in the ORM tables: the `orm.*` keys a file's ORM access looks up whose
 * value differs, and the files whose inherited table facts differ. Only a changed file's records and
 * types change a key directly; a type that is an entity through its bases changes with any file of its chain.
 */
function ormChanges(changed, prevSums, sums) {
  const entities = new Set();
  const members = new Set();
  const mapped = new Set();
  const types = new Set();
  let recordsChanged = false;
  const basesOf = (s) => (s?.t ?? []).map((t) => [t.n, t.ex, t.im, t.b]);
  for (const p of changed) {
    const old = prevSums.get(p);
    const now = sums.get(p);
    if (canonicalJSON([old?.o, old?.o && old.m.l]) !== canonicalJSON([now?.o, now?.o && now.m.l])) recordsChanged = true;
    if (canonicalJSON(basesOf(old)) !== canonicalJSON(basesOf(now))) {
      for (const t of old?.t ?? []) types.add(t.n);
      for (const t of now?.t ?? []) types.add(t.n);
    }
    for (const s of [old, now]) {
      for (const e of s?.o?.e ?? []) entities.add(e.n);
      for (const m of s?.o?.m ?? []) {
        members.add(m.n);
        if (!m.nav) mapped.add(m.e);
      }
    }
  }
  if (!recordsChanged && !types.size) return { dirty: new Set(), forced: new Set(), is: null };
  const was = ormOf(prevSums);
  const is = ormOf(sums);
  const inherited = (idx) => {
    const by = new Map();
    for (const i of idx.inherited) {
      entities.add(i.name);
      by.set(i.r.path, [...(by.get(i.r.path) ?? []), [i.name, i.row.orm, i.table, i.basis, i.r.l]]);
    }
    return by;
  };
  const a = inherited(was);
  const b = inherited(is);
  const forced = new Set([...a.keys(), ...b.keys()].filter((p) => canonicalJSON(a.get(p) ?? null) !== canonicalJSON(b.get(p) ?? null)));
  const dirty = new Set();
  const differ = (tag, names, get) => {
    for (const n of names) if (canonicalJSON(get(was, n) ?? null) !== canonicalJSON(get(is, n) ?? null)) dirty.add(`${tag}:${n}`);
  };
  differ('orm.e', entities, (x, n) => x.entities.get(n));
  differ('orm.m', members, (x, n) => x.members.get(n));
  differ('orm.n', members, (x, n) => x.navs.get(n));
  differ('orm.h', members, (x, n) => (x.holders.has(n) ? [...x.holders.get(n)].sort() : null));
  differ('orm.sm', mapped, (x, n) => x.setMapped.has(n) || null);
  differ('orm.tb', types, (x, n) => x.typeBases.get(n));
  return { dirty, forced, is };
}

/**
 * The summaries a re-map reads instead of every file, and the keys its changed files changed; null to
 * link every file: no kept state of this version, no SCIP verdict digests to compare, a manifest or friend assembly that
 * changed, or unused-member evidence naming a member the kept summaries dropped.
 */
function changedSums(ctx, semd) {
  const inc = ctx.incremental;
  const prev = inc?.previous;
  if (!inc?.changed || prev?.v !== STATE || !semd || !prev.semd) return { full: 'no kept state' };
  const fbf = ctx.factsByFile;
  const known = inc.summaries(ctx.staging?.records('generic:kept-summaries'));
  if (known.size !== prev.summaryCount) return { full: 'missing summaries' };
  const names = new Set(prev.names);
  const updates = new Map();
  const dirty = new Set();
  const delta = new Set(); // type names a changed file declares now or before, not both
  for (const path of inc.changed) {
    const old = known.get(path);
    const now = fbf.has(path) ? filterSum(summarize(path, fbf.get(path)), names) : null;
    for (const ms of Object.values(now?.m?.dp ?? {})) {
      if (ms.some((m) => !names.has(m))) return { full: 'unused-member name' };
    }
    if (canonicalJSON(old ?? null) !== canonicalJSON(now)) updates.set(path, now);
    if (old?.x || now?.x || old?.mp || now?.mp) return { full: 'manifest' };
    if (canonicalJSON(old?.m?.iv ?? null) !== canonicalJSON(now?.m?.iv ?? null)) return { full: 'friend assembly' };
    const ko = keysOf(path, old);
    const kn = keysOf(path, now);
    for (const k of new Set([...ko.keys(), ...kn.keys()])) if (ko.get(k) !== kn.get(k)) dirty.add(k);
    // A module that came or went changes what a scan over every path finds.
    if (ko.has(`mod:${path}`) !== kn.has(`mod:${path}`)) dirty.add('scan');
    if (canonicalJSON(old?.m?.tb ?? null) !== canonicalJSON(now?.m?.tb ?? null)) dirty.add('reach');
    // Member reach tells a type's name from a member's (C# counts the types of files with a namespace).
    const yo = new Set(old?.m?.y);
    const yn = new Set(now?.m?.y);
    const ns = Boolean(old?.m?.n) !== Boolean(now?.m?.n);
    for (const n of [...yo, ...yn]) if (ns || yo.has(n) !== yn.has(n)) delta.add(n);
  }
  const sums = revisedSummaries(known, updates);
  // A namespace's files read only whether it is declared at all: a file declaring it now or before is no change otherwise.
  const spaces = [...dirty].filter((k) => k.startsWith('cs.ns:')).map((k) => k.slice(6));
  if (spaces.length) {
    const was = namespacesOf(known);
    const is = namespacesOf(sums);
    for (const n of spaces) if (was.has(n) === is.has(n)) dirty.delete(`cs.ns:${n}`);
  }
  if (delta.size) {
    for (const n of delta) dirty.add(`reach:${n}`);
    for (const s of sums.values()) for (const [n, recvs] of Object.entries(s.m?.acc ?? {})) if (Object.keys(recvs).some((r) => r.startsWith('~') && delta.has(r.slice(1)))) dirty.add(`reach:${n}`);
  }
  // A file whose SCIP verdict changed links again: the verdict reaches no other file's link (#145).
  const verdicts = new Set([...Object.keys(semd), ...Object.keys(prev.semd)].filter((p) => semd[p] !== prev.semd[p]));
  // So does a file whose inherited ORM tables changed; a file whose ORM access looked up a changed key is reached (link_refs).
  const orm = prev.hasOrm !== false || [...updates.values()].some((s) => s?.o) ? ormChanges(inc.changed, known, sums) : null;
  if (orm) {
    for (const k of orm.dirty) dirty.add(k);
    for (const path of orm.forced) verdicts.add(path);
  }
  return { sums, names, updates, dirty, verdicts, orm: ctx.staging ? null : orm?.is };
}

// Overlay the changed files without reading the whole summary table into the heap.
function revisedSummaries(known, updates) {
  const added = [...updates.keys()].filter((p) => updates.get(p) && !known.get(p));
  return {
    get(path) { return updates.has(path) ? updates.get(path) : known.get(path); },
    *keys() {
      for (const path of known.keys()) if (updates.get(path) !== null) yield path;
      yield* added;
    },
    *[Symbol.iterator]() {
      for (const [path, old] of known) {
        const now = updates.has(path) ? updates.get(path) : old;
        if (now) yield [path, now];
      }
      for (const path of added) yield [path, updates.get(path)];
    },
    *values() { for (const [, value] of this) yield value; },
  };
}

/** Each file's SCIP verdict digest (scip/index.mjs `digest`); null when one has none to compare. */
function verdictDigests(semantic) {
  const out = {};
  for (const [path, s] of semantic ?? []) {
    if (typeof s?.digest !== 'string') return null;
    out[path] = s.digest;
  }
  return out;
}

const unpackPage = (record, path) => record.facts.map((e) => unpackFact(e, path, EXTRACTOR));
const httpReplay = (rows) => (path, facts) => rewriteHttp(path, facts, rows[path]);

function link(ctx) {
  const inc = ctx.incremental;
  const fbf = ctx.factsByFile;
  // --- what each file gives the others: its summary, kept between maps (#145 M4) -----------
  // A re-map summarizes its changed files and links again those and the files whose link looked up
  // a key a changed file declares, now or before (link_refs). Every other file keeps its result,
  // read only when projection asks for it, and is not read at all.
  const semd = verdictDigests(ctx.semantic);
  let { sums, names, updates, dirty, verdicts, full, orm } = changedSums(ctx, semd);
  let stagedSums = ctx.staging ? sums : null;
  let kept = dirty && inc.kept?.();
  let again = null; // the files linked again; null: every file
  if (kept) {
    const reached = inc.refsTo([...dirty]);
    if (reached) again = new Set([...inc.changed, ...reached, ...verdicts]);
    else kept = null;
  }
  full ??= again ? undefined : 'no kept results';
  if (!again) {
    inc?.resetFiles?.();
    ({ sums, names, stagedSums } = sumsOf(fbf, ctx.staging));
    orm = null;
  }

  const mods = new Map();
  const types = new Map();
  const pkgs = [];
  const directories = new Map(); // directory → the properties its Directory.Build files set (manifests.mjs)
  const targets = new Map();
  const receivers = new Map(); // `${dir}|${type}` → method name → { params, dir }, for structural interfaces
  const methodsOf = new Map(); // type name → [{ name, path }], the methods of partial types
  const wiring = new Map(); // implementation → registrations that inject its properties (di-ops propertyWiring)
  const summaryPaths = [...(stagedSums ?? sums).keys()].sort();
  const httpSums = Object.create(null);
  const ormRows = [];
  const inheritance = new Map();
  const partialsByName = new Map();
  const typeOrder = new Map();
  const implPaths = [];
  const relationshipPaths = [];
  const csharpPaths = [];
  const memberLanguages = new Map();
  let structuralInterface = false;
  for (const path of summaryPaths) {
    const s = (stagedSums ?? sums).get(path);
    if (s.http || s.m?.g) httpSums[path] = { http: s.http, m: { g: s.m?.g } };
    if (s.o) ormRows.push([path, { lang: s.m.l, ...s.o }]);
    for (const [impl, properties, line] of s.di ?? []) (wiring.get(impl) ?? wiring.set(impl, []).get(impl)).push({ properties, path, at: `${path}:${line}` });
    if (s.mp) directories.set(dirname(path), { ...directories.get(dirname(path)), ...s.mp });
    for (const f of s.x ?? []) {
      if (f.type === 'build_target') targets.set(f.name, f);
      else pkgs.push(f);
    }
    const m = s.m;
    if (m) {
      mods.set(path, { id: `module:${path}`, attrs: modAttrs(m) });
      if (m.im?.length) implPaths.push(path);
      if (m.er) relationshipPaths.push(path);
      if (genericSyntax(m.l).memberLinker === 'namespace') csharpPaths.push(path);
      else if (MEMBER_SYNTAX[m.l] && !memberLanguages.has(FAMILY[m.l])) memberLanguages.set(FAMILY[m.l], m.l);
    }
    for (const t of s.t ?? []) {
      const row = typeOf(path, t, m?.l);
      if (!types.has(t.n)) typeOrder.set(t.n, types.size);
      (types.get(t.n) ?? types.set(t.n, []).get(t.n)).push(row);
      if (t.ex || t.im || t.b) (inheritance.get(t.n) ?? inheritance.set(t.n, []).get(t.n)).push(row);
      if (t.pa) (partialsByName.get(t.n) ?? partialsByName.set(t.n, []).get(t.n)).push(row);
      if (t.k === 'interface' && genericSyntax(m?.l).structuralInterfaces) structuralInterface = true;
    }
    for (const [owner, name, params] of s.me ?? []) {
      if (genericSyntax(m?.l).structuralInterfaces) {
        const k = `${dirname(path)}|${owner}`;
        if (!receivers.has(k)) receivers.set(k, new Map());
        receivers.get(k).set(name, { params, dir: dirname(path) });
      }
      (methodsOf.get(owner) ?? methodsOf.set(owner, []).get(owner)).push({ name, path });
    }
  }
  const out = [];
  const seen = new Set();
  const firstObservation = ctx.staging?.seen('generic');
  const push = (fact) => {
    const k = fact.kind === 'node' ? fact.id : `${fact.type}|${fact.from}|${fact.to}`;
    if (firstObservation ? !firstObservation(k) : seen.has(k)) return;
    if (!firstObservation) seen.add(k);
    out.push(fact);
  };
  let depCalls = null; // the dependency() calls of the file being linked, in order
  const sortedMods = [...mods.keys()]; // inserted in path order
  const has = (p) => mods.has(p);
  const modulePaths = new Set(sortedMods);
  // While one file is linked, every key it looks up is noted (see `changedSums`).
  let reads = null;
  const rec = (k) => reads?.add(k);
  const dependency = (name, path, line) => {
    rec(`dep:${name}`);
    depCalls?.push([name, path, line]);
    return `dependency:${name}`;
  };
  const noting = (m, tag, gets = true) => {
    const get = m.get?.bind(m);
    const hasKey = m.has.bind(m);
    if (get && gets) m.get = (k) => (reads?.add(`${tag}:${k}`), get(k));
    m.has = (k) => (reads?.add(`${tag}:${k}`), hasKey(k));
    return m;
  };
  // A module's attributes are read once a key found it, and that key carries them (`keysOf`).
  noting(mods, 'mod', false);
  noting(types, 'types');
  noting(modulePaths, 'mod');

  // --- indexes ----------------------------------------------------------------------
  const fq = noting(new Map(), 'fq');
  const pkgIndex = noting(new Map(), 'pkg');
  const directoryModules = noting(new Map(), 'dir');
  const phpFq = noting(new Map(), 'nsq');
  const add = (m, k, v) => {
    if (!m.has(k)) m.set(k, []);
    if (!m.get(k).includes(v)) m.get(k).push(v);
  };
  for (const path of sortedMods) {
    const a = mods.get(path).attrs;
    if (a.package) {
      add(pkgIndex, a.package, path);
      for (const t of a.types) add(fq, `${a.package}.${t}`, path);
    }
    const conv = genericSyntax(a.language).sourceConvention?.exec(path);
    if (conv) add(fq, conv[1].replace(/\//g, '.'), path);
    for (const ns of a.namespaces ?? []) {
      if (genericSyntax(a.language).namespaceIndex) for (const t of a.types) add(phpFq, `${ns}\\${t}`, path);
    }
    if (genericSyntax(a.language).directoryIndex && !a.is_test) add(directoryModules, dirname(path), path);
  }
  // Only test files look up a subject by name.
  let bySubject;
  const subjects = () => {
    if (!bySubject) {
      const index = new Map();
      for (const path of sortedMods) {
        if (!mods.get(path).attrs.is_test) add(index, `${mirror(path)}|${stemOf(path).toLowerCase()}`, path);
      }
      bySubject = noting(index, 'subj');
    }
    return bySubject;
  };
  const modulePackages = pkgs.filter((p) => p.attrs.go_module).sort((a, b) => b.attrs.go_module.length - a.attrs.go_module.length);
  const psr4 = pkgs.flatMap((p) => p.attrs.psr4 ?? []).sort((a, b) => b.prefix.length - a.prefix.length);
  const cargo = pkgs.filter((p) => p.attrs.ecosystem === 'cargo' && p.attrs.crate_root !== null && p.attrs.crate_root !== undefined);
  const cmake = pkgs.filter((p) => p.attrs.ecosystem === 'cmake');
  const crateOf = (path) => cargo.filter((c) => !c.attrs.dir || path.startsWith(`${c.attrs.dir}/`)).sort((a, b) => b.attrs.dir.length - a.attrs.dir.length)[0] ?? null;
  const swiftTargets = [...targets.values()].filter((t) => t.attrs.ecosystem === 'swiftpm');

  const crateFind = (base, segs, extension) => {
    for (let k = segs.length; k >= 1; k--) {
      const p = resolvePath(base, segs.slice(0, k).join('/'));
      if (has(`${p}${extension}`)) return `${p}${extension}`;
      if (has(`${p}/mod${extension}`)) return `${p}/mod${extension}`;
    }
    return null;
  };
  // Modules a scan over every path found: no key found them.
  const noted = (paths) => {
    for (const p of paths) rec(`mod:${p}`);
    return paths;
  };
  const loadPathFind = (spec, extension) => {
    rec('scan');
    const hits = sortedMods.filter((p) => p === `${spec}${extension}` || p.endsWith(`/${spec}${extension}`));
    const lib = hits.filter((p) => p.includes('lib/'));
    return noted((lib.length ? lib : hits).slice(0, 1));
  };

  /** @returns {{ paths: string[], via?: string, low?: boolean, external?: string|null, package_level?: boolean }} package_level: the import names a whole package, so every file in it is a target */
  const resolve = (path, a, imp) => {
    const lang = a.language;
    const spec = imp.spec;
    const dir = dirname(path);
    const syntax = genericSyntax(lang);
    switch (syntax.resolver) {
      case 'module_paths': {
        const gm = modulePackages.find((g) => spec === g.attrs.go_module || spec.startsWith(`${g.attrs.go_module}/`));
        if (gm) {
          const sub = spec.slice(gm.attrs.go_module.length + 1);
          return { paths: directoryModules.get(resolvePath(gm.attrs.dir, sub)) ?? [], package_level: true };
        }
        const segs = spec.split('/');
        return { paths: [], external: segs[0].includes('.') ? segs.slice(0, 3).join('/') : null };
      }
      case 'qualified_type': {
        if (/\.[*_]$/.test(spec)) return { paths: (pkgIndex.get(spec.slice(0, -2)) ?? []).slice(0, 50), package_level: true };
        const parts = spec.split('.');
        for (let k = parts.length; k >= 2; k--) {
          const hit = fq.get(parts.slice(0, k).join('.'));
          if (hit) return { paths: hit };
        }
        return { paths: [], external: JVM_SKIP.test(spec) ? null : parts.slice(0, 2).join('.') };
      }
      case 'crate': {
        const extension = language(lang)?.extensions[0] ?? '';
        const crate = crateOf(path);
        const src = crate ? `${crate.attrs.dir ? `${crate.attrs.dir}/` : ''}src` : 'src';
        if (imp.kind === 'mod') {
          const base = rustModuleDir(path);
          const hit = [`${base}/${spec}${extension}`, `${base}/${spec}/mod${extension}`].find(has);
          return { paths: hit ? [hit] : [] };
        }
        const segs = spec.split('::').filter((s) => s && s !== '*');
        const head = segs[0];
        if (head === 'crate') { const h = crateFind(src, segs.slice(1), extension); return { paths: h ? [h] : [] }; }
        if (head === 'self') { const h = crateFind(rustModuleDir(path), segs.slice(1), extension); return { paths: h ? [h] : [] }; }
        if (head === 'super') { const h = crateFind(dirname(rustModuleDir(path)), segs.slice(1), extension); return { paths: h ? [h] : [] }; }
        const other = cargo.find((c) => c.name.replace(/-/g, '_') === head);
        if (other) {
          const h = crateFind(`${other.attrs.dir ? `${other.attrs.dir}/` : ''}src`, segs.slice(1), extension);
          return { paths: h ? [h] : [has(`${other.attrs.dir ? `${other.attrs.dir}/` : ''}src/lib${extension}`) ? `${other.attrs.dir ? `${other.attrs.dir}/` : ''}src/lib${extension}` : null].filter(Boolean) };
        }
        const local = crateFind(src, segs, extension);
        if (local) return { paths: [local] };
        return { paths: [], external: /^(?:std|core|alloc|proc_macro|test)$/.test(head) ? null : head };
      }
      case 'require': {
        const extension = language(lang)?.extensions[0] ?? '';
        if (imp.kind === 'require_relative') {
          const p = resolvePath(dir, spec);
          return { paths: [`${p}${extension}`, p].filter(has).slice(0, 1) };
        }
        const bare = spec.replace(new RegExp(`${extension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), '');
        const hit = loadPathFind(bare, extension);
        // A file found by the tail of its path is a guess among same-named files (#77).
        return { paths: hit, external: hit.length || imp.kind === 'load' ? null : spec.split('/')[0], low: hit.length > 0 && hit[0] !== `${bare}${extension}` };
      }
      case 'psr4': {
        const extension = language(lang)?.extensions[0] ?? '';
        if (imp.kind !== 'use') {
          const p = [resolvePath(dir, spec), resolvePath('', spec)].find(has);
          return { paths: p ? [p] : [] };
        }
        const pm = psr4.find((e) => spec === e.prefix || spec.startsWith(`${e.prefix}\\`));
        if (pm) {
          const p = `${resolvePath(pm.dir, spec.slice(pm.prefix.length + 1).replace(/\\/g, '/'))}${extension}`;
          if (has(p)) return { paths: [p] };
        }
        if (phpFq.has(spec)) return { paths: phpFq.get(spec) };
        return { paths: [], external: pm ? null : spec.split('\\')[0] };
      }
      case 'targets': {
        const tg = swiftTargets.find((t) => t.name === spec);
        rec('scan');
        const hit = tg ? noted(sortedMods.filter((p) => mods.get(p).attrs.language === lang && (p.includes(`/${spec}/`) || p.startsWith(`${spec}/`))).slice(0, 200)) : [];
        return { paths: hit, external: tg ? null : spec, package_level: true };
      }
      case 'includes': {
        if (imp.kind === 'include_local') {
          const incs = cmake.filter((c) => !c.attrs.dir || path.startsWith(`${c.attrs.dir}/`)).flatMap((c) => c.attrs.include_dirs ?? []);
          const cands = [resolvePath(dir, spec), ...incs.map((d) => resolvePath(d, spec)), resolvePath('include', spec), resolvePath('src', spec), resolvePath('', spec)];
          const hit = cands.find(has);
          if (hit) return { paths: [hit] };
          rec('scan');
          const tail = noted(sortedMods.filter((p) => p.endsWith(`/${spec}`)));
          return { paths: tail.length === 1 ? tail : [], external: tail.length ? null : spec, low: tail.length === 1 };
        }
        const std = !spec.includes('/') && (!/\./.test(spec) || syntax.systemIncludePattern?.test(spec));
        return { paths: [], external: std ? null : spec.split('/')[0] };
      }
      default: {
        const sibling = resolveFlatSiblingImport(lang, path, spec, modulePaths);
        return sibling ? { paths: [sibling.path], via: sibling.via, low: true } : { paths: [] };
      }
    }
  };

  // --- build graph: which projects each project references (build-graph.mjs) -------------
  const { resolved: projectPages, blocked: blockedProperties } = dotnetReferences(pkgs, directories);
  for (const [i, p] of pkgs.entries()) if (projectPages.has(p.path)) pkgs[i] = projectPages.get(p.path);
  const projectSignatures = new Map([...projectPages].map(([path, p]) => [path, digest(p.attrs)]));
  const projectReplay = (path, facts) => {
    const project = projectPages.get(path);
    return facts.map((f) => f.kind === 'node' && f.id === project.id && f.provenance.extractor === EXTRACTOR ? project : f);
  };
  if (fbf.rewritePages) fbf.rewritePages(projectSignatures, projectReplay);
  else for (const path of projectPages.keys()) fbf.set(path, projectReplay(path, fbf.get(path)));
  const nameIndex = new Map();
  for (const p of pkgs) if (p.type === 'package') add(nameIndex, p.name, p);
  const gradleRoot = (p) => pkgs.filter((w) => w.type === 'workspace' && w.attrs.ecosystem === 'gradle' && (w.attrs.dir === '' || p.attrs.dir === w.attrs.dir || p.attrs.dir.startsWith(`${w.attrs.dir}/`)))
    .sort((a, b) => b.attrs.dir.length - a.attrs.dir.length)[0]?.attrs.dir ?? '';
  /** The packages a package references: by name, by local path, or as a Gradle project. */
  const references = (p) => {
    const others = pkgs.filter((q) => q !== p && q.type === 'package');
    const local = (p.attrs.local_deps ?? []).flatMap((l) => {
      if (p.attrs.ecosystem !== 'dotnet') return others.filter((q) => q.attrs.dir === l || q.attrs.manifest?.toLowerCase() === l.toLowerCase());
      const exact = others.filter((q) => q.attrs.ecosystem === 'dotnet' && q.path === l);
      if (exact.length) return exact;
      // Project files written on Windows may spell a reference's case differently from the tree.
      const folded = others.filter((q) => q.attrs.ecosystem === 'dotnet' && q.path.toLowerCase() === l.toLowerCase());
      return folded.length === 1 ? folded : [];
    });
    return [
      // A name two units share resolves to the one the manifest names by path, when it names one (#109).
      ...[...(p.attrs.deps ?? []), ...(p.attrs.dev_deps ?? [])].flatMap((name) => {
        const hits = (nameIndex.get(name) ?? []).filter((q) => q !== p);
        return hits.length > 1 && hits.some((q) => local.includes(q)) ? [] : hits;
      }),
      ...local,
      ...(p.attrs.gradle_projects ?? []).flatMap((gp) => {
        const dir = resolvePath(gradleRoot(p), gp.replace(/:/g, '/'));
        return others.filter((q) => q.attrs.ecosystem === 'gradle' && q.attrs.dir === dir);
      }),
    ];
  };
  const units = pkgs.filter((p) => p.type === 'package');
  const dependsOn = new Map(units.map((p) => [p, references(p)]));
  const build = buildGraph(units, dependsOn, mods, types);
  const allowedBy = build.allowed;
  build.allowed = (from, to, name) => {
    if (name) rec(`types:${name}`);
    return allowedBy(from, to, name);
  };

  // --- members: a type held only through a member nothing reads (members.mjs) --------------
  // C# resolves types through namespaces (csharp.mjs). Java, Kotlin and Go resolve a mentioned
  // type name to a file in the same package or directory, or one the file imports by class name.
  const reachers = new Map();
  const reachFor = (lang) => {
    const fam = FAMILY[lang];
    lang = memberLanguages.get(fam) ?? lang;
    if (!reachers.has(fam)) {
      const files = sortedMods.filter((p) => FAMILY[mods.get(p).attrs.language] === fam && MEMBER_SYNTAX[mods.get(p).attrs.language]).map((p) => ({ path: p, attrs: mods.get(p).attrs }));
      reachers.set(fam, notedReach(rec, memberReach(files, new Set(files.flatMap((f) => f.attrs.types ?? [])), (a) => MEMBER_SYNTAX[a.language]?.bare ?? false, genericSyntax(lang).sameDirectoryMembers ? (x, y) => dirname(x) === dirname(y) : undefined, (m) => Boolean(MEMBER_SYNTAX[lang]?.scopePrivate?.test(m)))));
    }
    return reachers.get(fam);
  };
  const visibleType = (path, a, c) => {
    if (c.path === path) return false;
    const cm = mods.get(c.path)?.attrs;
    if (!cm || FAMILY[cm.language] !== FAMILY[a.language] || (cm.is_test && !a.is_test)) return false;
    if (genericSyntax(a.language).sameDirectoryMembers) return dirname(c.path) === dirname(path);
    if (!cm.package) return false;
    if (a.package === cm.package) return true;
    return (a.imports ?? []).some((i) => i.kind !== 'static' && (i.spec === `${cm.package}.${c.name}` || i.spec === `${cm.package}.*`));
  };
  /** Per module reached through types: whether every mention of its types in the file is an unused member, and what the file's members say. */
  const typeHits = (path, a, syn) => {
    const hits = new Map();
    for (const ref of a.refs ?? []) {
      if (ref.includes('.')) continue;
      for (const c of types.get(ref) ?? []) {
        if (!visibleType(path, a, c) || !build.allowed(path, c.path, ref)) continue;
        let h = hits.get(c.path);
        if (!h) hits.set(c.path, (h = { spec: ref, decl: true, members: new Set(), pub: new Set(), line: c.attrs.start_line ?? 1 }));
        if (ref in (a.decl_only ?? {})) {
          for (const m of a.decl_only[ref].split(', ')) h.members.add(m);
          for (const m of a.decl_public?.[ref] ?? []) h.pub.add(m);
        } else h.decl = false;
      }
    }
    const reach = reachFor(a.language);
    const owners = a.public_owners ?? {};
    const out = new Map();
    for (const [to, h] of hits) out.set(to, { ...declaredEdge(path, h, owners, reach, syn), spec: h.spec, line: h.line });
    return out;
  };

  // --- imports, tests -----------------------------------------------------------------
  // The first language in path order supplies the member syntax for each non-C# family.

  let resolvedHere;
  // path → qualifier → files of the package it names there: the alias, else the package clause; '' for a dot import.
  const qualified = new Map();
  const csLink = csharpLinker(mods, csharpPaths, ctx.semantic, build.allowed, rec, wiring);
  // ORM: a file's access resolves through tables of every file's ORM records, noting the keys it looks up;
  // a type that is an entity through its bases gets its table in its own file's share (`ormChanges`).
  const source = (p, line, confidence = 'medium') => prov_(p, line, confidence, 'inference');
  const linkHttp = httpLinker([...fbf.keys()], httpSums, source, build.visible);
  const httpRows = again ? { ...inc.previous.http } : {};
  for (const path of again ?? []) delete httpRows[path];
  orm ??= ormOf(sums, ormRows, types);
  const inheritedIn = new Map(inheritedFacts(orm, source).map(({ path, facts }) => [path, facts]));
  for (const [k, tag] of [['entities', 'orm.e'], ['members', 'orm.m'], ['navs', 'orm.n'], ['holders', 'orm.h'], ['setMapped', 'orm.sm'], ['typeBases', 'orm.tb']]) noting(orm[k], tag);
  // A kept result, read only for the files a pass over every file needs it of.
  const keptRows = ctx.staging ? new BoundedMap(128) : new Map();
  const keptRow = (path) => {
    if (!keptRows.has(path)) {
      const r = kept.get(path);
      if (!r) throw new Error(`the kept generic link of ${path} changed during the map: map again`);
      keptRows.set(path, r);
    }
    return keptRows.get(path);
  };
  if (again) for (const p of sortedMods) if (!kept.index.has(p)) again.add(p);
  const linkedNow = ctx.staging?.records('generic:packed') ?? new Map();
  const cachedQualifications = ctx.staging ? new BoundedMap(128) : qualified;
  const qualifiedOf = (path) => {
    if (!cachedQualifications.has(path)) {
      const q = again && !again.has(path) && kept.index.has(path) ? keptRow(path).qualified
        : ctx.staging ? linkedNow.get(path)?.qualified : null;
      if (q) cachedQualifications.set(path, new Map(q.map(([k, ps]) => [k, new Set(ps)])));
      else if (ctx.staging || again) cachedQualifications.set(path, undefined);
    }
    return cachedQualifications.get(path);
  };
  const stagedPages = ctx.staging && !ctx.importsReadGraph;
  const counts = new Map();
  const readNow = ctx.staging?.records('generic:refs') ?? new Map();
  // Each file's share: what projection keeps while the file is not linked again (#145 M4).
  out.pages = new Map();
  for (const path of again ? [...again].filter(has).sort() : sortedMods) {
    reads = inc ? new Set() : null;
    depCalls = [];
    const from = out.length;
    linkOne(path);
    const page = stagedPages ? out.splice(from) : out.slice(from);
    if (!stagedPages || page.length) out.pages.set(path, stagedPages ? linkedNow.reader(path, unpackPage) : page);
    const rejected = build.rejected.has(path) ? [...build.rejected.get(path)] : null;
    linkedNow.set(path, {
      facts: page.map((f) => packFact(f, path, EXTRACTOR)),
      deps: depCalls,
      resolved: [...resolvedHere],
      qualified: qualified.has(path) ? [...qualified.get(path)].map(([q, ps]) => [q, [...ps]]) : null,
      rejected,
    });
    if (ctx.staging) {
      qualified.delete(path);
      build.rejected.delete(path);
    }
    counts.set(path, page.length);
    if (reads) readNow.set(path, [...reads]);
  }
  reads = null;
  depCalls = null;
  function linkOne(path) {
    delete httpRows[path];
    const facts = fbf.get(path);
    let mod = null;
    for (const f of facts) if (f.kind === 'node' && f.type === 'module' && f.provenance.extractor === EXTRACTOR) mod = f;
    const a = mod.attrs;
    const resolved = new Set();
    const sem = ctx.semantic?.get(path) ?? null;
    if (genericSyntax(a.language).memberLinker === 'namespace') {
      const cs = csLink(path, a);
      for (const e of withSemantic(sem, cs.edges)) {
        resolved.add(e.to);
        // C# links by type name through namespaces: every such edge is name-matched.
        push(edgeFact('IMPORTS', mod.id, mods.get(e.to).id, e.attrs, byName(sem, e, path)));
      }
      for (const c of cs.calls) push(edgeFact('CALLS', mod.id, mods.get(c.to).id, { via: 'member-call', count: c.count }, prov_(path, c.line, c.weak ? 'low' : 'medium', 'inference')));
      for (const imp of cs.externals) {
        const first = imp.spec.split('.');
        const ext = first[0] === 'System' ? null : first[0] === 'Microsoft' ? first.slice(0, 2).join('.') : first[0];
        if (ext) push(edgeFact('IMPORTS', mod.id, dependency(ext, path, imp.line), { spec: imp.spec }, prov_(path, imp.line)));
      }
    } else {
      // The edges imports make, then what the member analysis (or the index) says about them.
      const items = [];
      const seenTo = new Set();
      const unplain = new Set(); // targets an import reaches other than by a class name
      for (const imp of a.imports ?? []) {
        const r = resolve(path, a, imp);
        if (r.paths.length && imp.alias !== '_' && genericSyntax(a.language).structuralInterfaces) {
          // Every package clause in the directory names it: a build-ignored `package main` generator does not decide.
          const names = imp.alias === '.' ? [''] : imp.alias ? [imp.alias] : [...new Set(r.paths.map((p) => mods.get(p).attrs.package ?? basename(imp.spec)))];
          if (!qualified.has(path)) qualified.set(path, new Map());
          for (const q of names) qualified.get(path).set(q, new Set([...(qualified.get(path).get(q) ?? []), ...r.paths]));
        }
        for (const p of r.paths) {
          // The type an import names is its first capitalised segment (`y.Helper.CONSTANT` names `Helper`).
          if (p === path || !build.allowed(path, p, imp.spec.split('.').find((s) => /^[A-Z]/.test(s)))) continue;
          resolved.add(p);
          if (r.package_level || imp.kind === 'static' || !/(?:^|\.)[A-Z]\w*$/.test(imp.spec)) unplain.add(p);
          if (seenTo.has(p)) continue;
          seenTo.add(p);
          items.push({ to: p, line: imp.line, attrs: { spec: imp.spec, ...(r.via ? { via: r.via } : {}), ...(r.package_level ? { package_level: true } : {}) }, low: r.low });
        }
        if (!r.paths.length && r.external) {
          items.push({ fact: edgeFact('IMPORTS', mod.id, dependency(r.external, path, imp.line), { spec: imp.spec }, prov_(path, imp.line)) });
        }
      }
      const syn = MEMBER_SYNTAX[a.language];
      if (syn && !sem && (a.refs ?? []).length) {
        // A type of the same package or directory needs no import, yet using it is a dependency.
        for (const [to, h] of typeHits(path, a, syn)) {
          const ex = items.find((i) => i.to === to);
          if (!ex) items.push({ to, line: h.line, attrs: { spec: h.spec, via: 'type', ...(genericSyntax(a.language).packageUnit && dirname(to) === dirname(path) && { intra_package: true }), ...h.attrs } });
          else if (Object.keys(h.attrs).length && !(h.declared && unplain.has(to))) Object.assign(ex.attrs, h.attrs);
        }
      }
      // Emitted in the order the imports gave them; an edge only the index or the member analysis found comes last.
      const mapped = withSemantic(sem, items.filter((i) => i.to));
      let k = 0;
      const emit = (e) => {
        resolved.add(e.to);
        // A type named without an import, or a sibling guessed from a bare name, is name-matched; an import's resolved path is read.
        push(edgeFact('IMPORTS', mod.id, mods.get(e.to).id, e.attrs, e.attrs.via === 'type' || e.low ? byName(sem, e, path, e.low ? 'low' : 'medium') : e.semantic ? prov_(path, e.line, 'high', 'lsp') : prov_(path, e.line)));
      };
      for (const i of items) {
        if (i.fact) push(i.fact);
        else emit(mapped[k++]);
      }
      for (const e of mapped.slice(k)) emit(e);
    }
    resolvedHere = resolved;
    if (a.is_test) {
      for (const p of [...resolved].sort()) {
        if (!mods.get(p).attrs.is_test) push(edgeFact('TESTS', mod.id, mods.get(p).id, {}, prov_(path, 1)));
      }
      // Same-package tests (Go) and naming-convention tests rarely import their subject.
      const stem = stemOf(path).replace(/(?:_test|_spec|Tests?|Spec|IT)$/, '').toLowerCase();
      const same = subjects().get(`${mirror(path)}|${stem}`);
      if (same?.length === 1 && same[0] !== path && !resolved.has(same[0])) push(edgeFact('TESTS', mod.id, `module:${same[0]}`, { by: 'name' }, prov_(path, 1, 'low')));
    }
    const owner = build.ownerOf(path);
    if (owner) push(edgeFact('CONTAINS', owner.id, mod.id, {}, prov_(owner.path, 1)));
    if (a.orm_access?.length) out.push(...resolveAccess(orm, path, a.orm_access, source));
    out.push(...(inheritedIn.get(path) ?? []));
    const http = linkHttp(path, facts, rec);
    if (http) {
      // Include the rewrite in the extraction page's signature. The linker and
      // projection publish separately and may see different previous maps on retry.
      httpRows[path] = { ...http, sig: digest([http.routes, http.controllers, http.dropped]) };
    }
  }

  // --- passes over every file, from the summaries ------------------------------------
  if (relationshipPaths.length) for (const f of linkEfRelationships(mods, types, build, (path, line, confidence = 'medium') => prov_(path, line, confidence, 'inference'), relationshipPaths)) push(f);

  // --- inheritance across files ------------------------------------------------------
  const inTypeOrder = (rows) => [...rows.keys()].sort((a, b) => typeOrder.get(a) - typeOrder.get(b)).flatMap((name) => rows.get(name));
  for (const t of inTypeOrder(inheritance)) {
    for (const [names, kind] of [[t.attrs.extends, 'extends'], [t.attrs.implements, 'implements'], [t.attrs.bases, 'bases']]) {
      for (const name of names ?? []) {
        // Only an unambiguous name ever linked, so only then is a refusal a rejected edge.
        const all = types.get(name) ?? [];
        const cands = all.filter((c) => (all.length === 1 ? build.allowed : build.visible)(t.path, c.path, name));
        if (cands.some((c) => c.path === t.path) || cands.length !== 1 || cands[0].id === t.id) continue;
        push(edgeFact(inheritEdge(t.type, kind, cands[0].type), t.id, cands[0].id, { by: 'name' }, prov_(t.path, t.attrs.start_line ?? 1, 'low')));
      }
    }
  }
  for (const path of implPaths) {
    const m = mods.get(path);
    // A qualified name (an assertion's `pkg.T`) is a type of the package that qualifier names in this file.
    const under = (q, c) => !q || qualifiedOf(path)?.get(q)?.has(c.path);
    for (const im of m.attrs.impls ?? []) {
      const concrete = (types.get(im.type) ?? []).filter((c) => c.type !== 'interface' && under(im.type_qualifier, c));
      const own = concrete.filter((c) => c.path === path);
      const srcs = own.length ? own : concrete;
      const trs = (types.get(im.trait) ?? []).filter((c) => c.type === 'interface' && under(im.trait_qualifier, c));
      const near = trs.filter((c) => c.path === path);
      const tr = near.length ? near : trs;
      if (srcs.length === 1 && tr.length === 1) push(edgeFact('IMPLEMENTS', srcs[0].id, tr[0].id, { by: 'impl' }, prov_(path, im.line, 'low')));
    }
  }
  if (structuralInterface) for (const f of structuralImplements(types, receivers, qualifiedOf)) push(f);

  // A partial type declared in several files of one project and namespace is one logical type (#75):
  // a node naming its files and the members of every part. It contains nothing, so each part keeps its
  // module as its only container. Projects are told apart by manifest: two can share a name.
  const partials = new Map();
  const typesIn = new Map();
  const partialTypes = inTypeOrder(partialsByName);
  for (const t of partialTypes) typesIn.set(t.path, []);
  if (partialTypes.length) for (const list of types.values()) for (const t of list) typesIn.get(t.path)?.push(t);
  for (const t of partialTypes) {
    const unit = build.ownerOf(t.path);
    // A nested partial type is merged under its containing type: `Order.Builder`, not every `Builder`.
    const outer = (typesIn.get(t.path) ?? []).filter((o) => o !== t && o.attrs.start_line <= t.attrs.start_line && o.attrs.end_line >= t.attrs.end_line)
      .sort((a, b) => a.attrs.start_line - b.attrs.start_line).map((o) => o.name);
    const ns = [mods.get(t.path)?.attrs.namespace, ...outer].filter(Boolean).join('.');
    const k = `${unit?.attrs.manifest ?? ''}|${ns}|${t.name}`;
    if (!partials.has(k)) partials.set(k, { unit, ns, name: t.name, parts: [] });
    partials.get(k).parts.push(t);
  }
  for (const { unit, ns, name, parts } of [...partials.values()].sort((a, b) => (a.parts[0].id < b.parts[0].id ? -1 : 1))) {
    const files = [...new Set(parts.map((t) => t.path))].sort();
    if (files.length < 2) continue;
    const members = [...new Set((methodsOf.get(name) ?? []).filter((f) => files.includes(f.path)).map((f) => f.name))].sort();
    const shared = unit && units.filter((u) => u.name === unit.name).length > 1;
    const key = `${ns ? `${ns}.` : ''}${name}${unit ? `@${shared ? unit.attrs.manifest : unit.name}` : ''}`;
    push(nodeFact(parts[0].type, key, { name, attrs: { language: parts[0].attrs.language, partial: true, files, members } }, prov_(files[0], parts[0].attrs.start_line ?? 1)));
  }

  // Keep the first interface observation in path order, as in the repository-wide pass.
  for (const path of fbf.keys()) for (const f of httpRows[path]?.linked ?? []) push(f);
  const httpPages = new Map(Object.entries(httpRows).map(([path, row]) => [path, row.sig]));
  const replay = httpReplay(httpRows);
  if (fbf.rewritePages) fbf.rewritePages(httpPages, replay);
  else for (const path of httpPages.keys()) fbf.set(path, replay(path, fbf.get(path)));

  // --- packages ---------------------------------------------------------------------
  // Each dependency node from the first file that names it (in path order), else the first manifest.
  const firstDep = again ? { ...inc.previous.deps } : {};
  if (again) {
    // The names a file linked now names, or a file not kept any more named: their first file is found again.
    const gone = new Set([...again, ...[...kept.index.keys()].filter((p) => !mods.has(p))]);
    out.pages = linkedPages(out.pages, kept, gone, 'generic', unpackPage);
    const changedNames = new Set();
    for (const p of gone) {
      if (kept.index.has(p)) for (const [n] of keptRow(p).deps) changedNames.add(n);
      for (const [n] of linkedNow.get(p)?.deps ?? []) changedNames.add(n);
    }
    for (const n of changedNames) {
      delete firstDep[n];
      let first = [...linkedNow].find(([, r]) => r.deps.some(([x]) => x === n))?.[0];
      for (const p of inc.refsTo([`dep:${n}`]) ?? []) if (!gone.has(p) && !(first <= p)) first = p;
      if (first !== undefined) firstDep[n] = [first, (linkedNow.get(first) ?? keptRow(first)).deps.find(([x]) => x === n)[2]];
    }
  } else {
    for (const [, r] of linkedNow) for (const [n, p, line] of r.deps) firstDep[n] ??= [p, line];
  }
  const declared = new Set(pkgs.flatMap((p) => [...(p.attrs.deps ?? []), ...(p.attrs.dev_deps ?? [])]));
  const deps = new Map();
  for (const [n, [p, line]] of Object.entries(firstDep)) if (!declared.has(n)) deps.set(n, nodeFact('dependency', n, { name: n, attrs: {} }, prov_(p, line)));
  const manifestDep = (name, path, line) => {
    if (!deps.has(name) && !declared.has(name)) deps.set(name, nodeFact('dependency', name, { name, attrs: {} }, prov_(path, line)));
    return `dependency:${name}`;
  };
  for (const p of pkgs) {
    const src = p.path ?? p.attrs.manifest;
    const others = pkgs.filter((q) => q !== p && q.type === 'package');
    for (const m of p.attrs.members ?? []) {
      const glob = m.endsWith('/*') ? m.slice(0, -2) : null;
      for (const q of others) {
        if (glob !== null ? dirname(q.attrs.dir) === glob : q.attrs.dir === m) push(edgeFact('CONTAINS', p.id, q.id, {}, prov_(src, 1)));
      }
    }
    for (const f of p.attrs.member_files ?? []) {
      for (const q of others) if (q.attrs.manifest === f) push(edgeFact('CONTAINS', p.id, q.id, {}, prov_(src, 1)));
    }
    if (p.type !== 'package') continue;
    for (const q of dependsOn.get(p)) push(edgeFact('DEPENDS_ON', p.id, q.id, {}, prov_(src, 1)));
    for (const [tname, libs] of Object.entries(p.attrs.extra_links ?? {})) {
      for (const l of libs) {
        const to = targets.has(l) ? `build_target:${l}` : manifestDep(l, src, 1);
        push(edgeFact('DEPENDS_ON', `build_target:${tname}`, to, {}, prov_(src, 1)));
      }
    }
  }
  for (const t of [...targets.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const l of t.attrs.links ?? []) {
      if (l !== t.name && targets.has(l) && targets.get(l).path !== t.path) push(edgeFact('DEPENDS_ON', t.id, `build_target:${l}`, {}, prov_(t.path ?? '', 1)));
    }
  }

  // A refused pair another reference linked after all is no rejected edge: per file, what its link
  // refused and did not link (kept), then what the passes over every file refused besides.
  const rj = again ? { ...inc.previous.rj } : {};
  for (const p of again ?? []) delete rj[p];
  for (const [p, r] of linkedNow) {
    const n = r.rejected?.filter((to) => !r.resolved.includes(to)).length;
    if (n) rj[p] = n;
  }
  for (const p of Object.keys(rj)) if (!mods.has(p)) delete rj[p];
  let rejected = Object.values(rj).reduce((a, b) => a + b, 0);
  for (const [from, tos] of build.rejected) {
    const r = linkedNow.get(from) ?? keptRow(from);
    const known = new Set([...(r.rejected ?? []), ...r.resolved]);
    rejected += [...tos].filter((to) => !known.has(to)).length;
  }
  if (units.length && ctx.stats) ctx.stats.build_graph = { rejected };
  const propertyNote = blockedProperties.length ? `. Unresolved MSBuild properties include ${blockedProperties.join(', ')}` : '';
  if (build.unread.length) ctx.notes?.push(`the project references of ${build.unread.length} .NET project(s) could not be read (${build.unread.slice(0, 3).join(', ')}${build.unread.length > 3 ? ', ...' : ''}), so their files link by name as before${propertyNote}`);

  for (const name of [...deps.keys()].sort()) out.push(deps.get(name));
  if (fbf.finish) fbf.finish(finish);
  else for (const [path, facts] of fbf) finish(path, facts);
  if (inc) {
    inc.saveSummaries(again ? updates : stagedSums ?? sums, !again);
    inc.save({ v: STATE, hasOrm: ormRows.length > 0, summaryCount: summaryPaths.length, names: [...names].sort(), deps: firstDep, rj, http: httpRows, ...(semd && { semd }) });
    inc.saveFiles(linkedNow, counts);
    inc.saveRefs(readNow);
    if (ctx.stats) (ctx.stats.link ??= {}).generic = { relinked: linkedNow.size, modules: sortedMods.length, ...(full && { full }) };
  }
  return out;
}
export default {
  id: 'generic',
  version: VERSION,
  kind: 'language',
  capabilities: {
    get generated_evidence() { return language(LANGUAGE_IDS.CSHARP).globs; },
    get files() {
      return [
        ...genericGlobs(), ...DIRECTORY_FILES.map((name) => '**/' + name),
        '**/go.mod', '**/Cargo.toml', '**/pom.xml', '**/build.gradle', '**/build.gradle.kts', '**/settings.gradle',
        '**/settings.gradle.kts', '**/*.csproj', '**/*.sln', '**/Gemfile', '**/composer.json', '**/Package.swift',
        '**/CMakeLists.txt',
      ];
    },
    executes: [],
    network: false,
  },
  extract,
  link,
  // Link reads the files this adapter extracted, and registrations that inject a type's properties,
  // and keeps one result per file (#145 M4).
  linkFactSource: { extractor: EXTRACTOR, layout: 'facts' },
  linkInput: { own: true, single: true, indexed: true, reads: (f) => f.kind === 'node' && Boolean(f.attrs?.di_candidates?.some((c) => c.properties)) },
};
