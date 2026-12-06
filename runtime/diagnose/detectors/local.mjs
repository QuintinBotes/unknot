// Local (code-level) detectors: size, complexity, nesting, parameters, dead code, needless
// indirection and clones. Each reads only the graph, never the filesystem, and proposes a
// FindingDraft (runtime/diagnose/README.md). Thresholds are plain defaults overridable
// through config.detectors['local.<name>']; every threshold in effect is echoed back in the
// draft so a reviewer can see what the claim rests on, and heuristic ones say so.

import { extractionRegion } from '../../graph/extraction-region.mjs';
import { derivedFor } from '../../graph/derived.mjs';
import { LANGUAGE_IDS, language, languageForPath, lexicalLanguageIds, scriptLanguageIds } from '../../graph/languages.mjs';
import { inLibraryDir } from '../conventions.mjs';
import { simpleTypeName } from '../../../adapters/language/di-ops.mjs';

const SOURCE_NODE_TYPES = ['function', 'method'];
const DI_DECORATORS = /^(Component|Injectable|Directive|Pipe|NgModule|Controller|Resolver|Module|Service|Repository|Entity|Gateway)$/;

/** Option lookup: a configured number wins, anything else falls back to the default. */
// Titles mention data lines only when they are a real share of the size (a couple of
// literal lines in a long function are noise in the title; the measurement keeps them).
const notableData = (data, total) => data > 0 && data >= 0.1 * total;

export function opt(options, key, dflt) {
  const v = options?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Evidence quality: 0.9 for parser-derived facts, 0.6 when the module was read lexically. */
export function evidenceFor(attrs) {
  return attrs?.parse_quality === 'lexical' || attrs?.parse_quality === 'syntax_error' ? 0.6 : 0.9;
}

/** The module node that owns a symbol or file-level node. */
export function moduleOf(graph, node) {
  if (node.type === 'module') return node;
  if (node.path) {
    const m = graph.node(`module:${node.path}`);
    if (m) return m;
  }
  const parent = graph.parent(node.id);
  return parent && parent.type === 'module' ? parent : (parent ? moduleOf(graph, parent) : null);
}

export function isTestModule(mod) {
  return !mod || mod.attrs?.is_test === true;
}

/** Inbound TESTS edges on a node and (for symbols) its module: the `tests.present` signal. */
export function testsPresent(graph, node) {
  let n = graph.in(node.id, 'TESTS').length;
  if (node.type !== 'module') {
    const m = moduleOf(graph, node);
    if (m) n += graph.in(m.id, 'TESTS').length;
  }
  return n;
}

const srcRef = (node) => (node.path ? `${node.path}:${node.attrs?.start_line ?? 1}` : null);
const fileScope = (node) => (node.path ? [node.path] : []);
const nameOf = (node) => String(node.name ?? node.id).split('#').pop();

function verificationFor(tests, extra = []) {
  const first = tests === 0
    ? ['No tests cover this scope: write characterization tests that pin current behaviour before changing anything.']
    : [`Run the ${tests} covering test(s) before and after the change; results must match.`];
  return [...first, ...extra, 'Run the project type check and linter over the touched files.'];
}

/** Fields every local draft shares; detectors layer their specifics on top. */
function base(graph, node, { kind, title, summary, measurements, thresholds, benefit, cost, evidence, uncertain = 1, tests }) {
  const mod = moduleOf(graph, node);
  const t = tests ?? testsPresent(graph, node);
  const isPrivate = node.attrs?.exported === false;
  return {
    kind,
    title,
    scope: fileScope(node),
    key: node.id,
    evidence: [{ ref: node.id, label: 'observed', summary, source_ref: srcRef(node) }],
    measurements: { 'tests.present': t, ...measurements },
    thresholds,
    quality_impacts: { changeability: 'medium', reliability: 'low', security: 'low' },
    blast_radius: 'local',
    factors: { benefit: clamp(Math.round(benefit), 1, 5), evidence: evidence ?? evidenceFor(mod?.attrs ?? node.attrs), reversibility: 0.9, blast: 1, cost: clamp(Math.round(cost), 1, 5), uncertainty: uncertain },
    invariants: [
      'Observable behaviour (return values, side effects, thrown errors) is unchanged.',
      isPrivate ? 'The symbol is private, so callers inside its own module are the only compatibility surface.' : 'The public signature and import path are unchanged.',
    ],
    recovery: { type: 'revert', notes: 'A single reviewable commit; reverting restores the previous structure exactly.' },
    verification: verificationFor(t),
    uncertainties: parseUncertainty(mod?.attrs),
  };
}

function parseUncertainty(attrs) {
  if (attrs?.parse_quality === 'lexical') return ['The module was read lexically (no full parser), so metrics are approximate and confidence is low.'];
  if (attrs?.parse_quality === 'syntax_error') return ['The module has a syntax error; metrics may be incomplete.'];
  return [];
}

/** Functions and methods outside test modules, in stable id order. */
function* codeSymbols(graph, types = SOURCE_NODE_TYPES) {
  for (const type of types) {
    for (const node of [...graph.nodes(type)].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (node.attrs?.is_test === true || isTestModule(moduleOf(graph, node))) continue;
      yield node;
    }
  }
}

/** codeSymbols without functions the adapter recognised as generated (a decision tree as code, #599): nobody edits them by hand. */
function* handWritten(graph) {
  for (const n of codeSymbols(graph)) if (!n.attrs.generated) yield n;
}

/** Define a detector from a name and a run function; id/category/version are uniform. */
function define({ name, kinds, defaults = {}, run }) {
  return {
    id: `local.${name}`,
    version: '1.0.0',
    category: 'local',
    kinds,
    detect(ctx) {
      const options = {};
      for (const [k, v] of Object.entries(defaults)) options[k] = opt(ctx.options, k, v);
      return run(ctx.graph, options, ctx.options ?? {});
    },
  };
}

const symbolKind = (node) => (node.type === 'method' ? 'method' : 'function');

// ---------------------------------------------------------------------------------------
// Function-level size and complexity
// ---------------------------------------------------------------------------------------

const longFunction = define({
  name: 'long-function',
  kinds: ['code.long-function'],
  // UI components are measured against their own threshold: JSX markup is lines without
  // branching (dogfood round 2: 269 of 545 findings on one TSX app were components).
  defaults: { lines: 80, component_lines: 150, component_min_cyclomatic: 0 },
  run(graph, o) {
    const out = [];
    for (const n of handWritten(graph)) {
      const total = n.attrs.lines ?? 0;
      // Lines of pure data (literal tables, seed data) are size without logic.
      const dataLines = Math.min(n.attrs.data_lines ?? 0, total);
      const lines = total - dataLines;
      // UI components: markup inflates line counts (FB8). A component is a capitalised
      // function, a class's render method, or a file's default export, in a file with JSX.
      const last = nameOf(n).split('.').pop();
      const jsxFile = /\.(jsx|tsx|vue|svelte)$/.test(n.path ?? '') || graph.node(`module:${n.path}`)?.attrs?.has_jsx === true;
      const component = jsxFile && (/^[A-Z]/.test(last) || (last === 'render' && Boolean(n.attrs.class)) || nameOf(n) === 'default');
      const limit = component ? o.component_lines : o.lines;
      if (lines <= limit) continue;
      // A team can choose not to flag long components that hold little logic.
      if (component && o.component_min_cyclomatic > 0 && typeof n.attrs.cyclomatic === 'number' && n.attrs.cyclomatic < o.component_min_cyclomatic) continue;
      const dataNote = notableData(dataLines, total) ? ` (${dataLines} of them data; threshold ${limit})` : ` (threshold ${limit})`;
      // An anonymous default export is named after its file, so the title says where it is.
      const label = nameOf(n) === 'default' ? `The default export of ${n.path}` : nameOf(n);
      const region = n.attrs.extraction_region ?? extractionRegion(n.attrs.statement_flow);
      const advice = region.reason
        ? 'Review the statement boundaries before choosing an extraction. ' + region.reason
        : `Extract lines ${region.start}–${region.end} of ${n.path} into one helper. Pass ${region.inputs.join(', ')} and return ${region.outputs[0]}. The consecutive local assignments compute this single value used later in the function.`;
      const d = base(graph, n, {
        kind: 'code.long-function',
        title: `${component && nameOf(n) !== 'default' ? 'Component ' : ''}${label} is ${total} lines long${dataNote}`,
        summary: `${total} lines${dataLines ? ` (${dataLines} data)` : ''}, cyclomatic ${n.attrs.cyclomatic ?? '?'}, max nesting ${n.attrs.max_nesting ?? '?'}`,
        measurements: { 'function.extraction': region, 'function.lines': total, ...(dataLines > 0 && { 'function.data_lines': dataLines }), ...(n.attrs.cyclomatic != null && { 'function.cyclomatic': n.attrs.cyclomatic }) },
        thresholds: { lines: limit, 'lines.note': 'heuristic: a readability guideline, not a defect limit' },
        benefit: 1 + lines / 80,
        cost: lines > 300 ? 4 : lines > 150 ? 3 : 2,
      });
      out.push({
        ...d,
        why_accidental: `A ${symbolKind(n)} of ${total} lines${dataLines ? ` (${lines} excluding data)` : ''} mixes several steps that each need to be understood, tested and changed together.`,
        essential_considerations: ['A long linear sequence (a parser table, a declarative mapping) can be clearer unbroken than split into arbitrary pieces.'],
        smallest_simplification: advice,
        risks: ['Extraction can change variable capture or evaluation order if blocks share mutable locals.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it whole if the steps are strictly sequential and splitting would force passing many shared locals between pieces.' },
          { id: 'extract-functions', summary: 'Extract cohesive blocks into named helpers, one at a time.' },
          { id: 'guard-clauses', summary: 'Flatten leading validation into early returns to shorten the main path first.' },
        ],
        patterns: ['code.extract-function', 'code.guard-clauses'],
      });
    }
    return out;
  },
});

const complexFunction = define({
  name: 'complex-function',
  kinds: ['code.complex-function'],
  defaults: { cyclomatic: 15, cognitive: 20 },
  run(graph, o) {
    const out = [];
    for (const n of handWritten(graph)) {
      const cy = n.attrs.cyclomatic;
      const cg = n.attrs.cognitive;
      const overCy = typeof cy === 'number' && cy > o.cyclomatic;
      const overCg = typeof cg === 'number' && cg > o.cognitive;
      if (!overCy && !overCg) continue;
      const parts = [];
      if (overCy) parts.push(`cyclomatic ${cy} (threshold ${o.cyclomatic})`);
      if (overCg) parts.push(`cognitive ${cg} (threshold ${o.cognitive})`);
      const worst = Math.max(overCy ? cy / o.cyclomatic : 0, overCg ? cg / o.cognitive : 0);
      const d = base(graph, n, {
        kind: 'code.complex-function',
        title: `${nameOf(n)} is too complex: ${parts.join(', ')}`,
        summary: `cyclomatic ${cy ?? '?'}, cognitive ${cg ?? '?'}, ${n.attrs.lines ?? '?'} lines`,
        measurements: { ...(cy != null && { 'function.cyclomatic': cy }), ...(cg != null && { 'function.cognitive': cg }), ...(n.attrs.lines != null && { 'function.lines': n.attrs.lines }) },
        thresholds: { cyclomatic: o.cyclomatic, cognitive: o.cognitive, note: 'heuristic: widely used defaults, tune per codebase' },
        benefit: 1 + worst * 1.5,
        cost: worst > 2 ? 4 : 3,
      });
      out.push({
        ...d,
        why_accidental: 'Many independent branches in one body multiply the paths a reader and a test suite must cover.',
        essential_considerations: ['Some branching mirrors genuinely distinct business rules (tax, eligibility); those branches should stay, in a more legible shape.'],
        smallest_simplification: `Pull the deepest or most repeated branch of ${nameOf(n)} into a named function, or replace one type-switch with a lookup table; re-measure.`,
        risks: ['Branch reordering can alter short-circuit semantics.', 'Tests that exercise only the happy path will not notice a lost branch.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it when the branches enumerate a closed, stable set of rules that reads best in one place.' },
          { id: 'extract-functions', summary: 'Extract branch bodies into named helpers.' },
          { id: 'polymorphism', summary: 'Replace a type-code conditional with polymorphic dispatch if the same switch recurs elsewhere.' },
        ],
        patterns: ['code.extract-function', 'code.guard-clauses', 'code.replace-conditional-with-polymorphism'],
      });
    }
    return out;
  },
});

const deepNesting = define({
  name: 'deep-nesting',
  kinds: ['code.deep-nesting'],
  defaults: { max_nesting: 4 },
  run(graph, o) {
    const out = [];
    for (const n of handWritten(graph)) {
      const depth = n.attrs.max_nesting;
      if (typeof depth !== 'number' || depth <= o.max_nesting) continue;
      const d = base(graph, n, {
        kind: 'code.deep-nesting',
        title: `${nameOf(n)} nests ${depth} levels deep (threshold ${o.max_nesting})`,
        summary: `max nesting ${depth}, cyclomatic ${n.attrs.cyclomatic ?? '?'}`,
        measurements: { 'function.max_nesting': depth, ...(n.attrs.cyclomatic != null && { 'function.cyclomatic': n.attrs.cyclomatic }) },
        thresholds: { max_nesting: o.max_nesting, note: 'heuristic: indentation depth correlates with, but does not prove, hard-to-follow control flow' },
        benefit: 1 + (depth - o.max_nesting) * 0.8,
        cost: 2,
      });
      out.push({
        ...d,
        why_accidental: 'Each level of nesting adds a condition the reader must hold in mind; most of it is validation that could return early.',
        essential_considerations: ['Nested loops over genuinely multi-dimensional data are inherent to the problem.'],
        smallest_simplification: `Invert the outermost condition of ${nameOf(n)} into a guard clause (early return or continue) and re-measure nesting.`,
        risks: ['Early returns skip cleanup code placed after the nested block.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it if the nesting reflects a multi-dimensional traversal that flattening would obscure.' },
          { id: 'guard-clauses', summary: 'Replace nested conditions with guard clauses.' },
          { id: 'extract-functions', summary: 'Move the inner block into a named function.' },
        ],
        patterns: ['code.guard-clauses', 'code.extract-function'],
      });
    }
    return out;
  },
});

/** `Type.member`, unless the adapter already qualified the name. */
const qualifiedName = (graph, n) => {
  const t = graph.parent(n.id);
  return t && t.type !== 'module' && !nameOf(n).includes('.') ? `${nameOf(t)}.${nameOf(n)}` : nameOf(n);
};

/** The base-type member of the same name and arity that imposes this signature (topmost), or the node itself. */
function declaringMember(graph, n, seen = new Set()) {
  const t = graph.parent(n.id);
  if (!t || seen.has(t.id)) return n;
  seen.add(t.id);
  const short = nameOf(n).split('.').pop();
  for (const b of [...new Set(graph.out(t.id, ['EXTENDS', 'IMPLEMENTS']).map((e) => e.to))].sort()) {
    const m = graph.children(b).find((c) => c.type === n.type && nameOf(c).split('.').pop() === short && c.attrs?.params === n.attrs.params);
    if (m) return declaringMember(graph, m, seen);
  }
  return n;
}

/** A framework entry point (an exposed handler, a route, task or command): the framework injects its parameters. */
const entryPoint = (graph, n) => graph.out(n.id, 'EXPOSES').length > 0 || (n.attrs.decorators ?? []).some((d) => /route|get|post|put|patch|delete|api|endpoint|task|command/i.test(d));

const longParameterList = define({
  name: 'long-parameter-list',
  kinds: ['code.long-parameter-list'],
  // 6, not 5: idiomatic framework handlers (FastAPI dependencies, Express (req, res, next))
  // routinely take several injected parameters. Endpoint handlers are skipped below.
  defaults: { params: 6 },
  run(graph, o) {
    const out = [];
    const groups = new Map();
    const byDecl = new Map(); // declaring member id -> its draft; implementations fold in as evidence
    for (const n of codeSymbols(graph)) {
      // Count what callers must get right: required parameters when the adapter knows
      // them (optional keyword-only parameters cannot be passed in the wrong order), but
      // still flag very long lists outright (dogfood FB14).
      const total = n.attrs.params;
      // Dependency-injection constructors (Angular, NestJS): the framework supplies every
      // argument, so the count is not something callers can get wrong.
      if (nameOf(n).endsWith('constructor') && n.attrs.class) {
        const cls = graph.parent(n.id);
        if ((cls?.attrs?.decorators ?? []).some((d) => DI_DECORATORS.test(String(d)))) continue;
      }
      if (containerRegistration(graph, n)) continue; // the container is its only caller: constructor-over-injection reports it
      if (dataConstructor(graph, n)) continue;
      const required = Number.isInteger(n.attrs.params_required) ? n.attrs.params_required : total;
      if (typeof total !== 'number' || (required <= o.params && total < 2 * o.params + 1)) continue;
      const p = required > o.params ? required : total;
      if (entryPoint(graph, n)) continue;
      const decl = declaringMember(graph, n);
      const seenDraft = byDecl.get(decl.id);
      if (seenDraft) {
        if (decl.id !== n.id) seenDraft.evidence.push({ ref: n.id, label: 'observed', summary: `implements ${qualifiedName(graph, decl)} with ${p} parameters`, source_ref: srcRef(n) });
        continue;
      }
      const qn = qualifiedName(graph, decl);
      const d = base(graph, decl, {
        kind: 'code.long-parameter-list',
        title: required > o.params ? `${qn} takes ${p} ${p === total ? '' : 'required '}parameters (threshold ${o.params})` : `${qn} takes ${total} parameters, ${required} required (threshold ${o.params}; very long lists are flagged regardless)`,
        summary: `${p} parameters${Array.isArray(n.attrs.param_names) ? `: ${n.attrs.param_names.slice(0, 8).join(', ')}` : ''}`,
        measurements: { 'function.params': p },
        thresholds: { params: o.params, note: 'heuristic: argument-order mistakes grow with arity, but the limit is a convention' },
        benefit: 1 + (p - o.params) * 0.5,
        cost: 2 + (n.attrs.exported === false ? 0 : 1),
      });
      const draft = {
        ...d,
        why_accidental: 'Callers must remember an argument order and pass values that usually travel together.',
        essential_considerations: ['A framework-mandated signature (callback, handler, override) cannot be changed.'],
        smallest_simplification: `Group the parameters of ${nameOf(n)} that always travel together into one parameter object and migrate the callers.`,
        risks: ['Every caller changes; exported functions need a compatibility shim or a coordinated release.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the signature when it is dictated by a framework or a stable public API.' },
          { id: 'parameter-object', summary: 'Introduce a parameter object for the related arguments.' },
        ],
        patterns: ['code.introduce-parameter-object'],
      };
      byDecl.set(decl.id, draft);
      out.push(draft);
      // The extractor may emit no node for a bodyless interface member: group by interface, name and arity instead.
      // Only a public instance method can implement one (#593): a private, protected or static helper keeps its own finding.
      const canImplement = (n.attrs.visibility ? n.attrs.visibility === 'public' : n.attrs.exported !== false) && !n.attrs.static;
      const t = decl.id === n.id && canImplement && graph.parent(n.id);
      const iface = t && [...new Set(graph.out(t.id, ['EXTENDS', 'IMPLEMENTS']).map((e) => e.to))].sort().map((b) => graph.node(b)).find((b) => b && b.type === 'interface');
      if (iface) {
        const g = `${iface.id}#${nameOf(n).split('.').pop()}/${n.attrs.params}`;
        draft.group = { g, iface, qn };
        (groups.get(g) ?? groups.set(g, []).get(g)).push(draft);
      }
      if (decl.id !== n.id) draft.evidence.push({ ref: n.id, label: 'observed', summary: `implements ${qn} with ${p} parameters`, source_ref: srcRef(n) });
    }
    // Two or more implementations of one interface share the signature it imposes: one finding on the interface member. A lone implementation stays as is (nothing shows the interface declares it).
    for (const [g, ds] of groups) {
      if (ds.length < 2) continue;
      const [first] = ds;
      const member = first.group.qn.split('.').pop();
      Object.assign(first, {
        key: g,
        title: first.title.replace(first.group.qn, `${nameOf(first.group.iface)}.${member}`),
        scope: [...new Set(ds.flatMap((d) => d.scope))],
        evidence: ds.flatMap((d) => d.evidence),
      });
      for (const d of ds.slice(1)) out.splice(out.indexOf(d), 1);
    }
    for (const d of out) delete d.group;
    return out;
  },
});

/** Whether `n` is a constructor: `constructor`, `__init__`, or named as its owner type (C#, Java). */
export const isConstructor = (n) => ['constructor', '__init__', n.attrs?.owner].includes(nameOf(n).split('.').pop());

/** Where a container registers the class whose constructor `n` is: { edge, at } (`path:line`, or the registering module's path), or null. */
function containerRegistration(graph, n) {
  if (!isConstructor(n)) return null;
  const cls = graph.parent(n.id);
  return cls?.type === 'class' ? classRegistration(graph, cls) : null;
}

/** Where a DI container registers class `cls`: { edge, at }, or null. Also the `di_registered` trait of scoped exclusions (#529). */
export function classRegistration(graph, cls) {
  const viaContainer = (e) => e.attrs?.via === 'container';
  // A class registered as itself has no RESOLVES_TO edge, and a stored RESOLVES_TO keeps one registration's
  // attributes only: the registering modules' DEPENDS_ON edges name the rest.
  const regs = [
    ...graph.in(cls.id, 'RESOLVES_TO').filter(viaContainer).map((edge) => ({ edge, at: edge.attrs.registered_in ? `${edge.attrs.registered_in}:${edge.attrs.line ?? 1}` : null })),
    ...(cls.path ? graph.in(`module:${cls.path}`, 'DEPENDS_ON') : []).filter((e) => viaContainer(e) && simpleTypeName(e.attrs.implementation) === nameOf(cls)).map((edge) => ({ edge, at: edge.from.replace(/^module:/, '') })),
  ];
  // Cite a production registration over a test fixture's.
  return regs.find((r) => r.at && !isTestModule(graph.node(`module:${r.at.replace(/:\d+$/, '')}`))) ?? regs[0] ?? null;
}

// Constructor over-injection (Seemann): the container supplies every argument, so no caller
// can get the order wrong and there is nobody to migrate to a parameter object. What the count
// shows is a class with many collaborators, usually more than one responsibility (#523).
const constructorOverInjection = define({
  name: 'constructor-over-injection',
  kinds: ['code.constructor-over-injection'],
  // 6, as long-parameter-list: every constructor it reported before still has a finding.
  defaults: { dependencies: 6 },
  run(graph, o) {
    const out = [];
    for (const n of codeSymbols(graph)) {
      const total = n.attrs.params;
      // Value parameters (strings, numbers, cancellation tokens) are not services the container supplies.
      const value = Number.isInteger(n.attrs.params_value) ? n.attrs.params_value : 0;
      const p = typeof total === 'number' ? total - value : null;
      if (p === null || p <= o.dependencies) continue;
      const reg = containerRegistration(graph, n);
      if (!reg) continue;
      const cls = graph.parent(n.id);
      const name = nameOf(cls);
      const d = base(graph, n, {
        kind: 'code.constructor-over-injection',
        title: `${name} has ${p} constructor-injected dependencies (threshold ${o.dependencies})`,
        summary: `${total} constructor parameters${value ? `, ${p} of them services (${value} value or cancellation parameter${value === 1 ? '' : 's'} not counted)` : ''}${Array.isArray(n.attrs.param_names) ? `: ${n.attrs.param_names.slice(0, 8).join(', ')}` : ''}`,
        measurements: { 'class.dependencies': p, 'class.methods': methodCount(graph, cls) },
        thresholds: { dependencies: o.dependencies, note: 'heuristic: many collaborators suggest more than one responsibility, but the limit is a convention' },
        benefit: 1 + (p - o.dependencies) * 0.4,
        cost: 3,
      });
      out.push({
        ...d,
        evidence: [...d.evidence, { ref: reg.edge.from, label: 'inferred', summary: `the ${reg.edge.attrs.container ?? 'DI'} container registers ${name}, so it is the constructor's only caller`, source_ref: reg.at }],
        invariants: [d.invariants[0], 'Every service the container resolves today still resolves, with the same lifetime.'],
        why_accidental: 'A class that needs this many collaborators usually does more than one job; the container hides the cost of each new dependency, so the list only grows.',
        essential_considerations: ['An orchestrating service or facade may legitimately coordinate several collaborators; check whether its methods use disjoint groups of dependencies.'],
        smallest_simplification: `Find the methods of ${name} that use a group of dependencies the rest do not, and move them with those dependencies into a new service registered with the container; or put dependencies that are always used together behind one facade service.`,
        risks: ['Consumers that call the moved methods must resolve the new service instead.', 'The new service needs a registration with a compatible lifetime.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it when the class is a deliberate orchestrator whose methods each need most of the dependencies.' },
          { id: 'extract-class', summary: 'Split the class along the groups of dependencies its methods use.' },
          { id: 'facade-service', summary: 'Introduce a facade (aggregate) service for dependencies that are always used together.' },
        ],
        patterns: ['code.extract-class', 'code.facade'],
      });
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// Class and module size
// ---------------------------------------------------------------------------------------

// Adapters may state a lexical member count directly; older facts and semantic adapters can
// still derive it from containment. Invalid counts never suppress a structural finding.
const methodCount = (graph, c) => Number.isInteger(c.attrs?.methods) && c.attrs.methods >= 0
  ? c.attrs.methods
  : graph.children(c.id, 'method').length;

const shortName = (n) => nameOf(n).split('.').pop();
const CONSTRUCTOR = /^(constructor|__init__|__new__|__post_init__)$/;

/**
 * Method groups of a class from the adapters' member-access facts: methods are joined when
 * they touch the same own field or one uses the other (LCOM4 components). Constructors (they
 * touch every field) and Python dunders (`__str__`) are left out. Only groups of two or more
 * methods that share a field are returned, largest first; null when no method has the facts.
 */
function methodGroups(graph, c) {
  const methods = graph.children(c.id, 'method').filter((m) => !CONSTRUCTOR.test(shortName(m)) && !/^__\w+__$/.test(shortName(m)));
  if (!methods.some((m) => m.attrs?.member_access)) return null;
  const names = new Set(methods.map(shortName));
  const up = new Map([...names].map((n) => [n, n]));
  const find = (x) => (up.get(x) === x ? x : (up.set(x, find(up.get(x))), up.get(x)));
  const fieldsOf = new Map();
  for (const m of methods) {
    const own = new Set([...(m.attrs.member_access?.reads ?? []), ...(m.attrs.member_access?.writes ?? [])]);
    for (const f of own) {
      // A field is a node of its own (prefixed so it never collides with a method name).
      const key = names.has(f) ? f : `.${f}`;
      if (!up.has(key)) up.set(key, key);
      up.set(find(shortName(m)), find(key));
      if (!names.has(f)) (fieldsOf.get(shortName(m)) ?? fieldsOf.set(shortName(m), new Set()).get(shortName(m))).add(f);
    }
  }
  const groups = new Map();
  for (const n of [...names].sort()) {
    const g = groups.get(find(n)) ?? groups.set(find(n), { methods: [], fields: new Set() }).get(find(n));
    g.methods.push(n);
    for (const f of fieldsOf.get(n) ?? []) g.fields.add(f);
  }
  return [...groups.values()]
    .filter((g) => g.methods.length >= 2 && g.fields.size)
    .map((g) => ({ methods: g.methods, fields: [...g.fields].sort() }))
    .sort((a, b) => b.methods.length - a.methods.length || (a.methods[0] < b.methods[0] ? -1 : 1));
}

const listed = (xs, max = 6) => (xs.length > max ? `${xs.slice(0, max).join(', ')} and ${xs.length - max} more` : xs.join(', '));
const groupText = (g) => `${listed(g.methods)} (fields ${listed(g.fields)})`;

const largeClass = define({
  name: 'large-class',
  kinds: ['code.large-class'],
  defaults: { methods: 20, lines: 500 },
  run(graph, o) {
    const out = [];
    for (const c of codeSymbols(graph, ['class'])) {
      const methods = methodCount(graph, c);
      const total = c.attrs.lines ?? 0;
      const dataLines = Math.min(c.attrs.data_lines ?? 0, total);
      const lines = total - dataLines;
      if (methods <= o.methods && lines <= o.lines) continue;
      const dataNote = notableData(dataLines, total) ? `${total} lines, ${dataLines} of them data` : `${total} lines`;
      const groups = methodGroups(graph, c);
      const split = groups && groups.length >= 2;
      const d = base(graph, c, {
        kind: 'code.large-class',
        title: `${nameOf(c)} has ${methods} methods over ${dataNote} (thresholds ${o.methods} methods, ${o.lines} lines)`,
        summary: `${methods} methods, ${dataNote}${split ? `; ${groups.length} method groups share no field` : ''}`,
        measurements: {
          'class.methods': methods, 'class.lines': total, ...(dataLines > 0 && { 'class.data_lines': dataLines }),
          ...(groups && { 'class.method_groups': groups.slice(0, 5) }),
        },
        thresholds: { methods: o.methods, lines: o.lines, note: 'heuristic: size proxies for multiple responsibilities' },
        benefit: 2 + Math.max(methods / o.methods, lines / o.lines),
        cost: 4,
        uncertain: 2,
      });
      out.push({
        ...d,
        why_accidental: 'A class this size usually accumulates several responsibilities that change for different reasons.',
        essential_considerations: ['A facade or aggregate root may legitimately expose many methods over a small core.'],
        smallest_simplification: split
          ? `${nameOf(c)}'s methods fall into ${groups.length} groups that share no field: ${groups.slice(0, 3).map((g, i) => `(${i + 1}) ${groupText(g)}`).join('; ')}. Extract the second, ${groupText(groups[1])}, into a new class and delegate to it.`
          : `Move the group of ${nameOf(c)} methods that share the same fields into a new collaborator class and delegate to it.${groups ? ' Member-access facts join every method with fields into one group, so no disjoint split is evident; look for a subset that uses its fields mostly together.' : ''}`,
        risks: ['Hidden coupling through shared mutable fields; subclasses overriding moved methods.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it when the class is a deliberate facade or its methods are thin delegations over one cohesive state.' },
          { id: 'extract-class', summary: 'Split one cohesive responsibility into its own class.' },
        ],
        patterns: ['anti-pattern.god-object', 'code.extract-function'],
      });
    }
    return out;
  },
});

// Classes whose job is to read another class's data: mappers, serializers, GraphQL types and
// resolvers, admin and form definitions, views. Their envy is the design (the pattern card's
// dto-mapper and visitor contraindications).
const MAPPER_CLASS = /(Mapper|Serializer|Converter|Transformer|Presenter|Formatter|Builder|Factory|Type|Resolver|Mutation|Query|Admin|Form|View|ViewSet|Schema|Dto|DTO|Visitor|Filter|Validator)$/;
// Targets that carry data across a boundary (DTOs, inputs, payloads): behaviour does not belong on them.
const DATA_CARRIER = /(Dto|DTO|Input|Output|Request|Response|Command|Query|Event|Message|Options|Settings|Args|Params|Parameters|Model|Payload|Data|Info)(_[\d_]+)?$/;
const MAPPER_METHOD = /^(_*(to|from|map|serialize|deserialize|convert|transform|format|render|resolve|build|create|make|clean|validate|visit)([A-Z_]|$))/;

/**
 * The one class of that name in this method's module or a module it imports. A name that only
 * matches elsewhere is someone else's class (a generated ORM type shadowing a DTO), not this one.
 */
function classNamed(graph, byName, name, n) {
  const all = byName.get(name) ?? [];
  const mod = moduleOf(graph, n);
  const near = new Set([mod?.id, ...(mod ? graph.out(mod.id, 'IMPORTS').map((e) => e.to) : [])]);
  const close = all.filter((c) => near.has(moduleOf(graph, c)?.id));
  return close.length === 1 ? close[0] : null;
}

const featureEnvy = define({
  name: 'feature-envy',
  kinds: ['code.feature-envy'],
  // foreign: distinct fields of one other class the method reads; own: most own members it may use.
  defaults: { foreign: 4, own: 1 },
  run(graph, o) {
    const out = [];
    const byName = new Map();
    for (const c of graph.nodes('class')) (byName.get(shortName(c)) ?? byName.set(shortName(c), []).get(shortName(c))).push(c);
    for (const n of codeSymbols(graph, ['method'])) {
      const acc = n.attrs.member_access;
      if (!acc?.foreign || CONSTRUCTOR.test(shortName(n)) || MAPPER_METHOD.test(shortName(n))) continue;
      const home = graph.parent(n.id);
      if (!home || home.type !== 'class' || MAPPER_CLASS.test(shortName(home))) continue;
      const own = new Set([...(acc.reads ?? []), ...(acc.writes ?? [])]);
      if (own.size > o.own) continue;
      let best = null;
      for (const [type, fields] of Object.entries(acc.foreign).sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (fields.length < o.foreign || (best && fields.length <= best.fields.length)) continue;
        const target = classNamed(graph, byName, type, n);
        if (!target || target.id === home.id || isTestModule(moduleOf(graph, target)) || DATA_CARRIER.test(shortName(target))) continue;
        best = { target, fields };
      }
      if (!best) continue;
      const { target, fields } = best;
      const qn = qualifiedName(graph, n);
      const d = base(graph, n, {
        kind: 'code.feature-envy',
        title: `${qn} uses ${fields.length} fields of ${nameOf(target)} and ${own.size} member${own.size === 1 ? '' : 's'} of its own class`,
        summary: `uses ${listed(fields, 8)} of ${nameOf(target)}${own.size ? `; own: ${[...own].join(', ')}` : ''}`,
        measurements: { 'method.foreign_fields': fields.length, 'method.own_members': own.size },
        thresholds: { foreign: o.foreign, own: o.own, note: 'heuristic: counts parameters typed with a repository class; a deliberate mapper or visitor is not envy' },
        benefit: 1 + fields.length / o.foreign,
        cost: n.attrs.exported === false ? 2 : 3,
        uncertain: 2,
      });
      d.scope = [...new Set([...d.scope, ...fileScope(target)])];
      d.evidence.push({ ref: target.id, label: 'observed', summary: `${nameOf(target)} owns ${listed(fields, 8)}`, source_ref: srcRef(target) });
      out.push({
        ...d,
        why_accidental: `The behaviour lives in ${nameOf(home)} but the data it works on lives in ${nameOf(target)}, so a change to either class drags the other along.`,
        essential_considerations: ['A mapper, serializer, visitor or policy object reads another class by design.', 'Moving the method is wrong when it needs collaborators the target class must not depend on.'],
        smallest_simplification: `Move ${qn}, or the part of it that uses ${listed(fields, 6)}, onto ${nameOf(target)} (${target.path}) and call it from ${nameOf(home)}.`,
        risks: ['The moved method may pull its dependencies into the target class and create an import cycle.', 'Subclasses or callers that override or stub the method need the same move.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it when the method is a deliberate mapper, policy or visitor over the other class.' },
          { id: 'move-method', summary: `Move the method onto ${nameOf(target)} and leave a delegating call behind.` },
          { id: 'extract-and-move', summary: 'Extract only the part that uses those fields into a method on the target class.' },
        ],
        patterns: ['anti-pattern.feature-envy', 'code.extract-function'],
      });
    }
    return out;
  },
});

// Parameters a framework or a convention supplies: travelling together is not a choice.
const CONVENTIONAL_PARAM = /^(self|cls|this|_.*|\*.*|\{\}|\[\]|req|res|next|cancellationToken|cancellation|ct|signal|request|response|ctx|context|info|root|parent|args|kwargs|event|e|err|error|props|state|dispatch|t|i|j|k|n|x|y|key|value|index|callback|cb|done|scope|receive|send)$/;
// `(root, info, …)`: a GraphQL resolver, whose remaining parameters are the field's arguments.
const graphqlResolver = (n) => /^_?(root|parent|obj)$/.test(n.attrs.param_names[0] ?? '') && /^_?info$/.test(n.attrs.param_names[1] ?? '');
const MAX_CLUMP_PARAMS = 8; // C(8,3) = 56 triples per function at most

const dataClump = define({
  name: 'data-clump',
  kinds: ['code.data-clump'],
  // params: names that travel together; functions: differently named functions that all take them;
  // hook_files: a function name defined in this many files implements a hook whose signature the framework fixes.
  defaults: { params: 3, functions: 4, hook_files: 3 },
  run(graph, o) {
    const size = Math.max(2, Math.round(o.params));
    let fns = [];
    const filesOf = new Map(); // short name -> files defining it
    for (const n of codeSymbols(graph)) {
      if (!Array.isArray(n.attrs.param_names) || CONSTRUCTOR.test(shortName(n)) || entryPoint(graph, n) || graphqlResolver(n)) continue;
      const names = [...new Set(n.attrs.param_names.map(String).filter((p) => !CONVENTIONAL_PARAM.test(p)))].sort();
      if (names.length < size || names.length > MAX_CLUMP_PARAMS) continue;
      fns.push({ n, names });
      (filesOf.get(shortName(n)) ?? filesOf.set(shortName(n), new Set()).get(shortName(n))).add(n.path);
    }
    // Implementations of a hook (async_setup_entry in each integration) take what the caller passes: not a clump (#614).
    const hook = (f) => filesOf.get(shortName(f.n)).size >= o.hook_files;
    fns = fns.filter((f) => !hook(f));
    // Every `size`-subset of each signature, then the functions sharing it.
    const bySubset = new Map();
    const subsets = (xs, k, from = 0, acc = []) => (acc.length === k ? [acc] : xs.slice(from).flatMap((x, i) => subsets(xs, k, from + i + 1, [...acc, x])));
    for (const f of fns) for (const s of subsets(f.names, size)) (bySubset.get(s.join(',')) ?? bySubset.set(s.join(','), []).get(s.join(','))).push(f);
    // A clump is the full set of names its functions share; one per distinct set.
    const clumps = new Map();
    for (const members of bySubset.values()) {
      // Implementations of one signature (same short name) count once.
      if (new Set(members.map((f) => shortName(f.n))).size < o.functions) continue;
      const shared = members.slice(1).reduce((acc, f) => acc.filter((p) => f.names.includes(p)), members[0].names);
      const key = shared.join(',');
      clumps.set(key, members); // every subset of one shared set has the same functions
    }
    // Overlapping sets are one concept: the most widely taken set is reported, and a set that
    // shares all but one name with a reported set folds into it.
    const order = [...clumps.keys()].sort((a, b) => clumps.get(b).length - clumps.get(a).length || a.split(',').length - b.split(',').length || (a < b ? -1 : 1));
    const kept = [];
    for (const k of order) {
      const names = k.split(',');
      if (kept.every((s) => s.split(',').filter((p) => names.includes(p)).length < size - 1)) kept.push(k);
    }
    const out = [];
    for (const key of kept) {
      const names = key.split(',');
      const members = [...clumps.get(key)].sort((a, b) => (a.n.id < b.n.id ? -1 : 1));
      const [first] = members;
      const d = base(graph, first.n, {
        kind: 'code.data-clump',
        title: `${names.join(', ')} travel together through ${members.length} functions`,
        summary: `${members.length} functions take ${names.join(', ')}`,
        measurements: { 'clump.params': names.length, 'clump.functions': members.length },
        thresholds: { params: size, functions: o.functions, note: 'heuristic: parameter names, not types; framework-supplied parameters are ignored' },
        benefit: 1 + members.length / o.functions,
        cost: members.length > 10 ? 4 : 3,
        uncertain: 2,
        tests: members.reduce((t, f) => t + testsPresent(graph, f.n), 0),
      });
      out.push({
        ...d,
        key: `data-clump:${key}`,
        scope: [...new Set(members.map((f) => f.n.path).filter(Boolean))].sort().slice(0, 20),
        evidence: members.slice(0, 20).map((f) => ({ ref: f.n.id, label: 'observed', summary: `${qualifiedName(graph, f.n)}(${f.n.attrs.param_names.join(', ')})`, source_ref: srcRef(f.n) })),
        why_accidental: 'Values that always travel together are one concept without a name: every function restates them, and adding one more means editing every signature.',
        essential_considerations: ['Parameters that only share a name (an `id` that means different things) are not one concept.', 'A framework signature the code must match cannot take a parameter object.'],
        smallest_simplification: `Introduce one parameter object (or value type) for ${names.join(', ')} and pass it through ${listed(members.map((f) => qualifiedName(graph, f.n)), 4)}, one function at a time.`,
        risks: ['Every caller changes; exported functions need a compatibility overload or a coordinated release.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the separate parameters when the values merely share names or a framework fixes the signatures.' },
          { id: 'parameter-object', summary: 'Introduce a parameter object for the clump.' },
          { id: 'value-object', summary: 'Make the clump a value type with the behaviour that reads it.' },
        ],
        patterns: ['code.introduce-parameter-object', 'code.replace-primitive-with-value-object'],
      });
    }
    return out;
  },
});

// Types that are data by declaration: records, structs, enums, dataclasses, schema and settings types.
const DECLARED_DATA = /^(record|struct|enum|interface)/;
const DATA_DECORATOR = /^(dataclass|dataclasses\.dataclass|attr\.s|attrs|define|frozen|pydantic.*)$/;
const DATA_BASE = /(BaseModel|TypedDict|NamedTuple|Enum|IntEnum|StrEnum|Schema|ObjectType|InputObjectType|Settings|Options)$/;

const dataClass = define({
  name: 'data-class',
  kinds: ['code.data-class'],
  // fields: distinct fields other classes use; users: methods of other classes that use them; methods: most behaviour methods.
  defaults: { fields: 5, users: 3, methods: 1 },
  run(graph, o) {
    const byName = new Map();
    for (const c of graph.nodes('class')) (byName.get(shortName(c)) ?? byName.set(shortName(c), []).get(shortName(c))).push(c);
    // Who uses each class's fields: methods of other classes, through a parameter typed with it (member_access.foreign).
    const users = new Map();
    for (const n of codeSymbols(graph, ['method'])) {
      const foreign = n.attrs.member_access?.foreign;
      if (!foreign || CONSTRUCTOR.test(shortName(n)) || MAPPER_METHOD.test(shortName(n))) continue;
      const home = graph.parent(n.id);
      if (!home || home.type !== 'class' || MAPPER_CLASS.test(shortName(home))) continue;
      for (const [type, fields] of Object.entries(foreign)) {
        const target = classNamed(graph, byName, type, n);
        if (!target || target.id === home.id) continue;
        const u = users.get(target.id) ?? users.set(target.id, { target, fields: new Set(), methods: [], classes: new Set() }).get(target.id);
        for (const f of fields) u.fields.add(f);
        u.methods.push(n);
        u.classes.add(home.id);
      }
    }
    const out = [];
    for (const { target: c, fields, methods, classes } of [...users.values()].sort((a, b) => (a.target.id < b.target.id ? -1 : 1))) {
      if (fields.size < o.fields || methods.length < o.users || classes.size < 2) continue;
      const a = c.attrs ?? {};
      if (isTestModule(moduleOf(graph, c)) || DATA_CARRIER.test(shortName(c)) || DECLARED_DATA.test(a.type_kind ?? '') || a.abstract
        || (a.decorators ?? []).some((d) => DATA_DECORATOR.test(d)) || [a.extends, ...(a.bases ?? [])].some((b) => typeof b === 'string' && DATA_BASE.test(b))) continue;
      // Behaviour: methods other than constructors, dunders and the C# constructor named after the class.
      const behaviour = graph.children(c.id, 'method').filter((m) => !CONSTRUCTOR.test(shortName(m)) && !/^__\w+__$/.test(shortName(m)) && shortName(m) !== shortName(c));
      if (behaviour.length > o.methods) continue;
      const used = [...fields].sort();
      const d = base(graph, c, {
        kind: 'code.data-class',
        title: `${nameOf(c)} holds data that ${methods.length} methods in ${classes.size} other classes work on; it has ${behaviour.length} method${behaviour.length === 1 ? '' : 's'} of its own`,
        summary: `${methods.length} methods of ${classes.size} other classes use ${listed(used, 8)}; own methods: ${behaviour.length ? listed(behaviour.map(shortName)) : 'none'}`,
        measurements: { 'class.methods': behaviour.length, 'class.used_fields': used.length, 'class.foreign_users': methods.length },
        thresholds: { fields: o.fields, users: o.users, methods: o.methods, note: 'heuristic: uses through parameters typed with the class; records, structs, dataclasses and data carriers are data by design' },
        benefit: 1 + methods.length / o.users,
        cost: 3,
        uncertain: 2,
      });
      const sorted = [...methods].sort((x, y) => (x.id < y.id ? -1 : 1));
      for (const m of sorted.slice(0, 10)) d.evidence.push({ ref: m.id, label: 'observed', summary: `${qualifiedName(graph, m)} uses ${listed(m.attrs.member_access.foreign[shortName(c)] ?? [], 6)}`, source_ref: srcRef(m) });
      d.scope = [...new Set([...d.scope, ...sorted.map((m) => m.path).filter(Boolean)])].sort().slice(0, 20);
      out.push({
        ...d,
        why_accidental: `${nameOf(c)} only carries fields while the decisions about them live in other classes, so every rule about its data is repeated or scattered wherever it is used.`,
        essential_considerations: ['An ORM entity, view model or message kept anemic on purpose (a transaction-script design) is data by design.', 'Behaviour that needs services the class must not depend on belongs outside it.'],
        smallest_simplification: `Move the logic that ${listed(sorted.map((m) => qualifiedName(graph, m)), 3)} run on ${listed(used, 5)} onto ${nameOf(c)} (${c.path}), one method at a time, and call it from there.`,
        risks: ['Behaviour moved onto a persisted or serialized type can change what is loaded or serialized.', 'Callers that build the class by hand may need the new methods stubbed.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it when the class is a deliberate data carrier (an entity in a transaction-script design, a message or a view model).' },
          { id: 'move-method', summary: `Move the methods that envy ${nameOf(c)} onto it.` },
          { id: 'encapsulate', summary: 'Hide the fields behind methods that state the rules, then move callers to them.' },
        ],
        patterns: ['anti-pattern.feature-envy', 'domain.domain-model'],
      });
    }
    return out;
  },
});

/** The innermost function or method of `mod` around `line`, or null. */
function enclosingAt(graph, mod, line) {
  let best = null;
  const visit = (id) => {
    for (const ch of graph.children(id)) {
      const a = ch.attrs ?? {};
      if (!['class', 'interface', 'function', 'method'].includes(ch.type) || !(a.start_line <= line && line <= a.end_line)) continue;
      if (ch.type === 'function' || ch.type === 'method') best = ch;
      visit(ch.id);
    }
  };
  visit(mod.id);
  return best;
}

const repeatedSwitch = define({
  name: 'repeated-switch',
  kinds: ['code.repeated-switch'],
  // labels: cases a switch needs; places: functions that switch on the same type code.
  defaults: { labels: 3, places: 3 },
  run(graph, o) {
    // The same tag: the enum the labels qualify, or (literal labels) the same label set.
    const groups = new Map();
    for (const mod of [...graph.nodes('module')].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (isTestModule(mod) || !Array.isArray(mod.attrs?.switches)) continue;
      for (const s of mod.attrs.switches) {
        if (s.labels.length < o.labels) continue;
        const key = s.on ? `type:${s.on}` : `labels:${s.labels.join('|')}`;
        const at = enclosingAt(graph, mod, s.line);
        const g = groups.get(key) ?? groups.set(key, new Map()).get(key);
        const place = at?.id ?? `${mod.id}:${s.line}`;
        if (!g.has(place)) g.set(place, { mod, at, s });
      }
    }
    const out = [];
    for (const [key, g] of groups) {
      if (g.size < o.places) continue;
      const places = [...g.values()];
      const [first] = places;
      const { on } = first.s;
      const labels = [...new Set(places.flatMap((p) => p.s.labels))].sort();
      const what = on ?? `the labels ${listed(labels, 4)}`;
      const name = (p) => (p.at ? qualifiedName(graph, p.at) : `${p.mod.path}:${p.s.line}`);
      const d = base(graph, first.at ?? first.mod, {
        kind: 'code.repeated-switch',
        title: `${g.size} functions switch on ${what}`,
        summary: `${listed(places.map(name), 4)} each switch on ${what} (${labels.length} cases in all)`,
        measurements: { 'switch.places': g.size, 'switch.labels': labels.length },
        thresholds: { labels: o.labels, places: o.places, note: 'heuristic: switch statements and C# switch expressions whose case labels name the same enum, or literal labels with the same set' },
        benefit: 1 + g.size / o.places,
        cost: g.size > 6 ? 4 : 3,
        uncertain: 2,
        tests: places.reduce((t, p) => t + testsPresent(graph, p.at ?? p.mod), 0),
      });
      out.push({
        ...d,
        key: `repeated-switch:${key}`,
        scope: [...new Set(places.map((p) => p.mod.path).filter(Boolean))].sort().slice(0, 20),
        evidence: places.slice(0, 20).map((p) => ({ ref: (p.at ?? p.mod).id, label: 'observed', summary: `${name(p)} switches on ${p.s.on ?? 'a tag'}: ${listed(p.s.labels, 6)}`, source_ref: `${p.mod.path}:${p.s.line}` })),
        why_accidental: `Each new kind of ${on ?? 'the tag'} means finding and editing every one of these switches; missing one is a silent bug.`,
        essential_considerations: ['A switch that only maps each case to a constant (a label, a resource key) is a lookup table, not behaviour.', 'An enum owned by a library or a wire format cannot carry behaviour; one place that maps it into the domain still can.'],
        smallest_simplification: `Give each kind of ${on ?? 'the tag'} its own type (or a strategy looked up once) and move the branches of ${listed(places.map(name), 3)} into it, one switch at a time.`,
        risks: ['A case one switch handles and another falls through to default must keep its behaviour.', 'Persisted or serialized values of the tag still have to map to the new types.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the switches when the set of kinds is closed and small, or each switch is a plain lookup.' },
          { id: 'lookup-table', summary: 'Replace mapping-only switches with one table keyed by the tag.' },
          { id: 'polymorphism', summary: 'Replace the type code with a type per kind and move each branch into it.' },
        ],
        patterns: ['code.replace-conditional-with-polymorphism', 'code.strategy'],
      });
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  },
});

const largeModule = define({
  name: 'large-module',
  kinds: ['code.large-module'],
  defaults: { sloc: 1000 },
  run(graph, o) {
    const out = [];
    for (const m of [...graph.nodes('module')].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (isTestModule(m)) continue;
      const total = m.attrs.sloc ?? 0;
      const dataLines = Math.min(m.attrs.data_lines ?? 0, total);
      const sloc = total - dataLines;
      if (sloc <= o.sloc) continue;
      const d = base(graph, m, {
        kind: 'code.large-module',
        title: `${m.path ?? m.name} has ${total} source lines${notableData(dataLines, total) ? ` (${dataLines} of them data; threshold ${o.sloc})` : ` (threshold ${o.sloc})`}`,
        summary: `${total} source lines of ${m.attrs.loc ?? '?'} total`,
        measurements: { 'module.loc': m.attrs.loc ?? total, ...(dataLines > 0 && { 'module.data_lines': dataLines }) },
        thresholds: { sloc: o.sloc, note: 'heuristic: file length is a convention, not a defect' },
        benefit: 2 + sloc / o.sloc,
        cost: 4,
        uncertain: 2,
      });
      out.push({
        ...d,
        why_accidental: 'Unrelated concerns share one file, so unrelated changes collide and the file resists navigation.',
        essential_considerations: ['Generated-like tables or a single cohesive state machine can be long and still coherent.'],
        smallest_simplification: `Move the most self-contained group of definitions in ${m.path ?? m.name} to a sibling module and re-export it from the original.`,
        risks: ['Import cycles introduced by the split.', 'Public import paths change unless the original re-exports.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the file when its contents are one cohesive unit that is always read together.' },
          { id: 'split-module', summary: 'Split by responsibility, keeping the original path as a facade.' },
        ],
        patterns: ['anti-pattern.god-object', 'domain.module-facade'],
      });
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// Dead code
// ---------------------------------------------------------------------------------------

/**
 * Whether a module is the source of a programming language. Configuration, resource, locale,
 * template, data and documentation files are loaded by name or by a framework, never imported,
 * so "nothing imports it" says nothing about them. The registry's classification decides (a
 * file of an unregistered kind is not known to be code).
 */
function isCodeModule(m) {
  const row = language(m.attrs?.language) ?? languageForPath(m.path ?? '');
  return Boolean(row?.code);
}

const ENTRY_BASENAMES = new Set(['index', 'main', 'app', 'server', 'cli', '__main__', 'manage', '__init__', 'setup', 'conftest', 'wsgi', 'asgi', 'settings']);
const CONFIG_RE = /(^|\/)(\.?[\w-]*\.config|[\w-]+\.conf|(jest|vite|vitest|webpack|rollup|babel|eslint|prettier|tailwind|postcss|next|nuxt|svelte|astro|tsup|karma|gulpfile|gruntfile|Makefile|noxfile|tox|setup)[\w.-]*)\.(c?m?[jt]s|json|ya?ml|toml|py|rb|cfg)$/i;
// Files a tool loads by convention rather than by import.
const TOOL_ENTRY_RE = /(^|\/)(\.storybook\/|[^/]+\.stories\.[cm]?[jt]sx?$|[^/]+\.d\.[cm]?ts$|[^/]+\.(sample|example)\.[cm]?[jt]s$|mup\.[cm]?js$)/;
// Runtimes that execute a script given on their command line (load tests and the like).
const TOOL_RUNTIME_DEPS = new Set(['dependency:k6', 'dependency:artillery']);
const MIGRATION_PATH = /(^|\/)(migrations?|alembic\/versions|db\/migrate|supabase\/migrations)\//;
const STALE_SUFFIX = /^(.+?)[_.-](old|backup|bak|copy|orig|original|clean|new|tmp|v\d+|\d+)$/i;
/** `main_old.py` beside `main.py`: a leftover copy, not a script anyone runs on purpose. */
function isStaleCopy(graph, path) {
  const file = path.split('/').pop();
  const ext = file.includes('.') ? file.slice(file.lastIndexOf('.')) : '';
  const m = STALE_SUFFIX.exec(file.slice(0, file.length - ext.length));
  if (!m) return false;
  const dir = path.includes('/') ? `${path.slice(0, path.lastIndexOf('/'))}/` : '';
  return Boolean(graph.node(`module:${dir}${m[1]}${ext}`));
}
const meteorAppCache = new WeakMap();
/** Meteor apps in the repository: `{dir, eager}`, eager unless package.json names a mainModule. */
function meteorApps(graph) {
  if (!meteorAppCache.has(graph)) {
    const apps = graph.nodes('file').filter((f) => typeof f.attrs?.meteor_app === 'string').map((f) => {
      const dir = f.attrs.meteor_app;
      const pkg = graph.node(`file:${dir ? `${dir}/` : ''}package.json`);
      return { dir, eager: pkg?.attrs?.meteor_main_module !== true };
    });
    meteorAppCache.set(graph, apps);
  }
  return meteorAppCache.get(graph);
}
const ROUTE_DIR_RE = /(^|\/)(routes?|pages?|app|views|handlers|controllers|api|endpoints|commands|migrations|management)\//;
const ROUTE_FILE_RE = /(^|\/)(page|route|layout|loading|error|not-found|\+page|\+server|\+layout)\.[a-z]+$/;

const baseName = (p) => p.split('/').pop().replace(/\.[^.]+$/, '');

function collectStrings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => collectStrings(x, out));
  return out;
}

function declaredEntries(graph) {
  const entries = new Set();
  for (const p of graph.nodes('package')) {
    const dir = p.attrs?.dir && p.attrs.dir !== '.' ? p.attrs.dir : (p.path?.includes('/') ? p.path.slice(0, p.path.lastIndexOf('/')) : '');
    for (const key of ['main', 'module', 'bin', 'exports', 'types', 'entry', 'entrypoints', 'entry_points']) {
      for (const s of collectStrings(p.attrs?.[key])) {
        const rel = s.replace(/^\.\//, '');
        entries.add(dir ? `${dir}/${rel}` : rel);
      }
    }
  }
  return entries;
}

/**
 * A module that defines nothing another module could import (no exports where the language
 * declares them, otherwise no function or class) but calls something at top level is run, not
 * imported: "imported by nothing" is its normal state.
 */
function isScript(graph, m) {
  if (!(m.attrs?.calls ?? []).length && !m.attrs?.top_level_calls) return false;
  // A Meteor app with a main module runs only what that module imports.
  const path = m.path ?? '';
  if (meteorApps(graph).some((a) => !a.eager && (!a.dir || path.startsWith(`${a.dir}/`)))) return false;
  // A single-file component is mounted, never run: `<script setup>` exports nothing and calls `defineProps()`.
  if ([LANGUAGE_IDS.VUE, LANGUAGE_IDS.SVELTE].includes(languageForPath(path)?.id)) return false;
  if (Array.isArray(m.attrs?.exports)) return m.attrs.exports.length === 0;
  return !graph.children(m.id).some((c) => ['function', 'class', 'interface'].includes(c.type));
}

/** Why a module is exempt from the unreferenced-module check, or null when it is not. */
function moduleEntryReason(graph, m, entries) {
  const path = m.path ?? '';
  if (ENTRY_BASENAMES.has(baseName(path))) return 'entry-point name';
  if (entries.has(path) || [...entries].some((e) => e.replace(/\.[^./]+$/, '') === path.replace(/\.[^./]+$/, ''))) return 'declared package entry';
  if (ROUTE_DIR_RE.test(path) || ROUTE_FILE_RE.test(path)) return 'route/page/handler convention';
  if (CONFIG_RE.test(path)) return 'config file';
  if (TOOL_ENTRY_RE.test(path)) return 'tool convention (Storybook, type declarations, samples)';
  if (inLibraryDir(graph, path)) return 'generated component library (components.json)';
  if (m.attrs?.entry_script && !isStaleCopy(graph, path)) return 'script run directly (shebang or __main__ guard)';
  if (isScript(graph, m) && !isStaleCopy(graph, path)) return 'script (defines nothing to import, runs code when loaded)';
  if (m.attrs?.django_convention) return 'Django convention module';
  const own = graph.node(`file:${path}`);
  if (own?.attrs?.manifest) return 'package manifest';
  for (const app of meteorApps(graph)) {
    const rel = app.dir ? (path.startsWith(`${app.dir}/`) ? path.slice(app.dir.length + 1) : null) : path;
    if (rel === null) continue;
    if (/^(private|public)\//.test(rel)) return 'Meteor asset directory';
    // Without meteor.mainModule, Meteor loads every file outside imports/ (and outside
    // packages, node_modules and tests) when the app starts.
    // Eager loading runs the file, but a file that only defines things nobody imports is
    // still dead: only files that do something when loaded (top-level calls) are entries.
    if (app.eager && !/(^|\/)(imports|node_modules|packages|tests?)\//.test(rel) && (m.attrs?.calls ?? []).length > 0) return 'Meteor eager-loaded file';
  }
  for (const e of graph.out(m.id)) if (TOOL_RUNTIME_DEPS.has(e.to)) return 'script run by a tool runtime';
  for (const e of graph.out(m.id)) if (['EXPOSES', 'ROUTES_TO', 'BUILDS'].includes(e.type)) return 'exposes endpoints';
  for (const c of graph.children(m.id)) if (['endpoint', 'route', 'command', 'job', 'workflow', 'component'].includes(c.type)) return 'contains endpoints';
  for (const e of graph.in(m.id)) if (['BUILDS', 'DEPENDS_ON', 'ROUTES_TO', 'DEPLOYS', 'RENDERS', 'REFERENCES'].includes(e.type)) return 'referenced by build or runtime wiring';
  return null;
}

/** Names referenced by calls in a module, last dotted segment included (self.helper -> helper). */
function calledNames(graph) {
  const byModule = new Map();
  // A module's own calls are its top-level code (`server.listen()` in an entry file).
  for (const type of [...SOURCE_NODE_TYPES, 'module']) {
    for (const n of graph.nodes(type)) {
      const calls = Array.isArray(n.attrs?.calls) ? n.attrs.calls : [];
      if (!calls.length) continue;
      const set = byModule.get(n.path) ?? new Set();
      for (const c of calls) {
        const name = typeof c === 'string' ? c : c?.name ?? c?.callee;
        if (!name) continue;
        // A function that only calls itself is still unreferenced from outside.
        if (n.name === name || nameOf(n) === name) continue;
        set.add(name);
        set.add(String(name).split('.').pop());
      }
      byModule.set(n.path, set);
    }
  }
  // Templates and string literals call functions by name too (`onclick="Fn()"`, an inline
  // `<script>`, `$"Fn('{id}')"` in C#): a classic script's top-level functions are global (#522).
  for (const n of graph.nodes('file')) {
    const names = [...(n.attrs?.template_calls ?? []), ...(n.attrs?.string_calls ?? [])];
    if (!names.length) continue;
    const set = byModule.get(n.path) ?? byModule.set(n.path, new Set()).get(n.path);
    for (const name of names) set.add(name);
  }
  return byModule;
}

// Languages read by the generic lexical adapter resolve calls only within a file, so "no
// callers" there is not evidence.
const lexicalOnly = (m) => ['lexical', 'degraded'].includes(m?.attrs?.parse_quality) || lexicalLanguageIds().includes(m?.attrs?.language);

// Names that reach a function by convention rather than by a call the graph records:
// React components (used as JSX), hooks, event handlers and lifecycle callbacks, those of
// React class components and of custom elements included.
const CONVENTION_NAME = /^(use[A-Z]|handle[A-Z]|on[A-Z]|render[A-Z]?|get(Static|Server)Props$|generate(Metadata|StaticParams)$|loader$|action$|default$|component(Did|Will)[A-Z]|shouldComponentUpdate$|getSnapshotBeforeUpdate$|getDerivedState|UNSAFE_|(connected|disconnected|adopted|attributeChanged|form[A-Z]\w*)Callback$|observedAttributes$)/;

const deadCode = define({
  name: 'dead-code',
  kinds: ['code.dead-code'],
  run(graph) {
    const out = [];
    const called = calledNames(graph);
    // Any call by this name anywhere counts: cross-file resolution is incomplete, and a
    // false "dead" claim costs more than a missed one.
    const anywhere = new Set();
    for (const set of called.values()) for (const n of set) anywhere.add(n);
    const hasImports = graph.edges('IMPORTS').length > 0;
    const perModule = new Map();

    for (const n of codeSymbols(graph)) {
      if (n.attrs.exported !== false) continue;
      const mod = moduleOf(graph, n);
      if (!mod || isTestModule(mod)) continue;
      // Lexically parsed languages resolve calls within a file only; absence of callers
      // there says nothing.
      if (lexicalOnly(mod)) continue;
      const parent = graph.parent(n.id);
      if (parent && (parent.type === 'function' || parent.type === 'method')) continue; // closures are returned or passed, not called by name
      const short = nameOf(n).split('.').pop();
      if (/^__\w+__$/.test(short) || /^(main|init|setup|teardown)$/i.test(short) || /^test/i.test(short)) continue;
      if (CONVENTION_NAME.test(short)) continue;
      if (['constructor', 'getter', 'setter'].includes(n.attrs.kind)) continue; // run by `new` and by property access, not by a call
      if (/\.(jsx|tsx)$/.test(n.path ?? '') && /^[A-Z]/.test(short)) continue; // JSX components
      if ((n.attrs.decorators ?? []).length) continue; // registered by a decorator: reachable by convention
      if (graph.in(n.id, 'CALLS').length) continue;
      if (graph.in(n.id, ['INSTANTIATES', 'REFERENCES']).length) continue;
      if (called.get(n.path)?.has(short) || called.get(n.path)?.has(nameOf(n)) || anywhere.has(short)) continue;
      // Referenced by value in its own module (callback, map(fn), registry): JS counts the
      // declaration among the occurrences, Python does not.
      if (Number.isInteger(n.attrs.owner_occurrences) && n.attrs.owner_occurrences > 1) continue;
      const occ = n.attrs.name_occurrences;
      if (Number.isInteger(occ) && occ > (mod.attrs?.language === LANGUAGE_IDS.PYTHON ? 0 : 1)) continue;
      if (!perModule.has(mod.id)) perModule.set(mod.id, { mod, symbols: [] });
      perModule.get(mod.id).symbols.push(n);
    }
    for (const { mod, symbols } of perModule.values()) {
      const lines = symbols.reduce((a, n) => a + (n.attrs.lines ?? 0), 0);
      const names = symbols.map((n) => nameOf(n));
      const d = base(graph, mod, {
        kind: 'code.dead-code',
        title: symbols.length === 1 ? `Private ${symbolKind(symbols[0])} ${names[0]} in ${mod.path} has no callers` : `${symbols.length} private functions in ${mod.path} have no callers (${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''})`,
        summary: 'no inbound CALLS edge and no call by name anywhere in the repository',
        measurements: { 'symbol.references': 0, 'function.lines': lines },
        thresholds: { callers: 0, note: 'heuristic: absence of static references is not proof of unreachability' },
        benefit: 1 + Math.min(2, lines / 60),
        cost: 1,
        evidence: Math.min(0.6, evidenceFor(mod.attrs)),
        uncertain: 2,
      });
      out.push({
        ...d,
        key: `dead:${mod.id}`,
        members: names, // every dead member, for verify to tell a partial deletion from no change (#525)
        evidence: [...d.evidence, ...symbols.slice(0, 8).map((n) => ({ ref: n.id, label: 'inferred', summary: `${nameOf(n)}: ${n.attrs.lines ?? '?'} lines, no callers`, source_ref: n.attrs.start_line ? `${n.path}:${n.attrs.start_line}` : n.path }))],
        confidence: 'medium',
        why_accidental: 'Code nobody calls still has to be read, maintained and kept compiling.',
        essential_considerations: ['It may be reached dynamically (reflection, getattr, string dispatch, a framework convention) in ways static analysis cannot see.'],
        smallest_simplification: `Delete ${names.slice(0, 3).join(', ')}${names.length > 3 ? ' and the rest listed' : ''} (${lines} lines) after confirming nothing references them dynamically.`,
        risks: ['Dynamic dispatch or reflection may reach them.', 'Serialization or plugin hooks may look them up by name.'],
        verification: verificationFor(d.measurements['tests.present'], names.slice(0, 3).map((x) => `Search the repository for the string "${x.split('.').pop()}" to rule out dynamic references.`)),
        uncertainties: [...d.uncertainties, 'Confidence is medium: dynamic imports, reflection and framework conventions are invisible to the static graph.'],
        alternatives: [
          { id: 'retain', summary: 'Keep them if they are reached dynamically or are scaffolding for work already committed to.' },
          { id: 'remove', summary: 'Delete them; version control keeps the history.' },
        ],
        patterns: ['code.remove-dead-code', 'anti-pattern.lava-flow'],
      });
    }

    const entries = declaredEntries(graph);
    if (hasImports) {
      for (const m of [...graph.nodes('module')].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        if (isTestModule(m)) continue;
        if (lexicalOnly(m)) continue;
        if (!isCodeModule(m)) continue;
        if (graph.in(m.id, 'IMPORTS').length) continue;
        // Scripts are run, not imported, and an empty module has nothing to remove.
        if (scriptLanguageIds().includes(m.attrs?.language) || languageForPath(m.path ?? '')?.script || (m.attrs?.sloc ?? 1) === 0) continue;
        const reason = moduleEntryReason(graph, m, entries);
        if (reason) continue;
        const sloc = m.attrs.sloc ?? 0;
        const d = base(graph, m, {
          kind: 'code.dead-code',
          title: `Module ${m.path ?? m.name} is imported by nothing (${sloc} source lines)`,
          summary: 'zero inbound IMPORTS; not a test, entry point, route, endpoint host or config file',
          measurements: { 'symbol.references': 0, 'module.loc': m.attrs.loc ?? sloc, 'module.consumers': 0 },
          thresholds: { importers: 0, note: 'heuristic: entry points are recognised by name, manifest and convention only' },
          benefit: 1 + Math.min(3, sloc / 150),
          cost: 1 + (sloc > 300 ? 1 : 0),
          evidence: Math.min(0.6, evidenceFor(m.attrs)),
          uncertain: 2,
        });
        out.push({
          ...d,
          confidence: 'medium',
          why_accidental: 'A module nothing imports is either abandoned or reached by wiring the graph cannot see.',
          essential_considerations: ['It may be an entry point loaded by a runner, plugin loader, cron configuration or dynamic import.'],
          smallest_simplification: `Delete ${m.path ?? m.name} once its absence from build, deploy and plugin configuration is confirmed.`,
          risks: ['Loaded by name from configuration, a scheduler or a plugin registry.', 'Executed directly as a script.'],
          verification: verificationFor(d.measurements['tests.present'], [`Search the repository and deployment config for "${baseName(m.path ?? '')}" outside this file.`]),
          uncertainties: [...d.uncertainties, 'Confidence is medium: dynamic imports, reflection and framework conventions are invisible to the static graph.'],
          alternatives: [
            { id: 'retain', summary: 'Keep it if it is an entry point or loaded dynamically; record that in an entry-point list so it stops being flagged.' },
            { id: 'remove', summary: 'Delete the module; version control keeps the history.' },
          ],
          patterns: ['code.remove-dead-code', 'anti-pattern.lava-flow'],
        });
      }
    }
    return out;
  },
});

// A file that holds a type only through an injected member it never uses (the language adapters
// mark the IMPORTS edge declared_only, in any language, from source or from a SCIP index; a public member stays marked only if no other file
// touches the name). Deleting the member is the cheapest change Unknot can propose: when the
// edge sits in a strongly connected component it also opens a way to break the cycle.
const unusedInjectedMember = define({
  name: 'unused-injected-member',
  kinds: ['code.unused-injected-member'],
  run(graph) {
    // The stored declared-only edges and the component each sits in (one breakdown per component).
    const rows = derivedFor(graph, 'declared_only');
    const sccs = derivedFor(graph, 'scc').map((r) => r.body);
    const byKey = new Map(derivedFor(graph, 'scc').map((r) => [r.key, r.body]));
    const out = [];
    const report = (fromId, toId, { member = 'a member', pub, line = 1, bd = null, receivers = null, injectedBy = null }) => {
      const from = graph.node(fromId);
      const to = graph.node(toId);
      if (!from || !to || isTestModule(from) || isTestModule(to)) return;
      const comp = bd?.members ?? null;
      let closes = 0;
      let total = 0;
      let truncated = false;
      if (bd) {
        total = bd.cycles.length;
        truncated = bd.truncated;
        closes = bd.cycles.filter((c) => c.edges.some((x) => x.from === fromId && x.to === toId)).length;
      }
      const type = to.path ?? to.name;
      const maybe = Boolean(receivers);
      const d = base(graph, from, {
        kind: 'code.unused-injected-member',
        title: `${from.path} holds ${type} only through the ${maybe ? 'possibly ' : ''}unused member ${member}${comp ? ` (closes ${closes}${truncated ? '+' : ''} of ${total}${truncated ? '+' : ''} cycles in a ${comp.length}-module component)` : ''}`,
        summary: maybe
          ? `declares ${member} (public) of type ${type}; no use of it resolves to this type, but ${receivers.split(', ').length} file(s) read a member of that name on a receiver whose type is unknown: ${receivers}`
          : `declares ${member}${pub ? ' (public)' : ''} of type ${type}; the member is never used${pub ? ' in this repository' : ''}`,
        measurements: { 'member.public': pub, ...(maybe && { 'uses.name_only_files': receivers.split(', ').length }), ...(comp && { 'cycle.component_size': comp.length, 'cycle.closed': closes, 'cycle.listed': total }) },
        thresholds: { uses: 0, note: 'heuristic: reflection, serialization and consumers outside this repository are invisible to the graph' },
        benefit: 1 + (comp ? 1 + Math.min(2, Math.log2(1 + closes)) : 0),
        cost: 1,
        evidence: Math.min(maybe ? 0.4 : 0.7, evidenceFor(from.attrs)),
        uncertain: pub ? 2 : 1,
      });
      out.push({
        ...d,
        key: `unused-member:${fromId}>${toId}`,
        evidence: [
          ...d.evidence,
          { ref: toId, label: maybe ? 'inferred' : 'observed', summary: maybe ? `${type} is reached from ${from.path} only through ${member}; receivers of unknown type in ${receivers} may read it` : `${type} is reached from ${from.path} only through ${member}`, source_ref: `${from.path}:${line}` },
          // A public property counts as injected only because a container registration injects it.
          ...(injectedBy ? injectedBy.split(', ').map((at) => ({ ref: fromId, label: 'inferred', summary: `the container registration at ${at} injects ${member}`, source_ref: at })) : []),
        ],
        confidence: maybe ? 'low' : 'medium',
        why_accidental: 'An injected member nobody uses still pulls in its dependency, keeps the file coupled to the type and adds a registration to maintain.',
        essential_considerations: [pub ? 'The member is public: consumers outside this repository, reflection or serialization could still use it.' : 'It may be set or read by reflection or a container convention.'],
        smallest_simplification: `Remove the member ${member} from ${from.path} (and its registration if any); nothing else changes.`,
        invariants: ['Only the unused member is deleted; no other line of the file changes.', pub ? 'No other file in this repository references the member name.' : 'The member is private to the file.'],
        risks: [pub ? 'A caller outside this repository may use the public member.' : 'Reflection or a container convention may reach the member.'],
        verification: verificationFor(d.measurements['tests.present'], [`Search the repository for "${member.split(', ')[0]}" outside ${from.path} to confirm nothing reaches it.`]),
        uncertainties: [
          ...d.uncertainties,
          ...(maybe ? [`Receivers whose type Unknot cannot resolve (lambda parameters, call results, fields declared outside the mapped files) read a member named ${member} in ${receivers}; check those before removing it.`] : []),
          ...(truncated ? ['The component has more cycles than were listed; the count of cycles closed is a lower bound.'] : []),
        ],
        alternatives: [
          { id: 'retain', summary: 'Keep the member if it is reached by reflection, serialization or consumers outside this repository.' },
          { id: 'remove', summary: 'Delete the member and its registration; version control keeps the history.' },
        ],
        patterns: ['code.remove-dead-code'],
      });
    };
    for (const { body: r } of rows) {
      if (!r.modules) continue;
      report(r.from, r.to, { member: r.member ?? 'a member', pub: r.visibility === 'public', line: r.line ?? 1, bd: r.component !== null ? byKey.get(r.component) : null, injectedBy: r.injected_by ?? null });
    }
    // A public member that other files may reach only by name, on receivers of unknown type:
    // reported, at low confidence, naming those files (it is neither proven used nor unused).
    for (const e of graph.edges('IMPORTS')) {
      if (e.attrs?.use_evidence !== 'name-only' || e.attrs.declared_only || !e.attrs.possible_receivers) continue;
      if (graph.node(e.from)?.type !== 'module' || graph.node(e.to)?.type !== 'module') continue;
      const bd = sccs.find((c) => c.members.includes(e.from) && c.members.includes(e.to)) ?? null;
      report(e.from, e.to, { member: e.attrs.possible_use_of || 'a member', pub: true, line: e.attrs.line ?? 1, bd, receivers: e.attrs.possible_receivers });
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// Indirection that serves nothing
// ---------------------------------------------------------------------------------------

// A data carrier's fields arrive through its constructor: their number is the shape of the data, not an argument order to get wrong (#81).
const DATA_NAME = /(Dto|DTO|Request|Response|Command|Query|Event|Message|Options|Settings)$/;
function dataConstructor(graph, n) {
  const short = nameOf(n).split('.').pop();
  if (short !== 'constructor' && short !== n.attrs.owner) return false;
  const cls = graph.parent(n.id);
  if (!cls || cls.type !== 'class') return false;
  return /^(record|struct)\b/.test(cls.attrs?.type_kind ?? '') || DATA_NAME.test(cls.name ?? '');
}

const ABSTRACT_BASES = new Set(['ABC', 'Protocol', 'ABCMeta', 'abc.ABC', 'typing.Protocol']);

export function isInterfaceLike(n) {
  if (n.type === 'interface') return true;
  if (n.type !== 'class') return false;
  const a = n.attrs ?? {};
  return a.abstract === true || ['interface', 'abstract', 'abstract_class', 'protocol'].includes(a.kind) || (a.bases ?? []).some((b) => ABSTRACT_BASES.has(b));
}

/** Distinct modules, other than `selfModule`, that import `moduleId`. */
function importersOf(graph, moduleId) {
  return new Set(graph.in(moduleId, 'IMPORTS').map((e) => e.from).filter((f) => f !== moduleId));
}

// Test doubles a mocking library makes at run time declare no implementation (#81).
// Matched on the import as written (`spec`), so testify's assert is no mocking library and `Rhino.Mocks` is not cut to `Rhino`.
const MOCKING = /^(Moq|NSubstitute|FakeItEasy|Rhino\.Mocks|JustMock|Telerik\.JustMock|org\.mockito|io\.mockk|go\.uber\.org\/mock|github\.com\/golang\/mock|github\.com\/stretchr\/testify\/mock|sinon|testdouble|jest-mock|ts-mockito|pytest_mock)([./]|$)/;
/** Whether a test that uses a mocking library names the interface: its double is a second implementation. A C# test lists the type names it uses from the module, so the judgement is per interface. */
const mockedInTests = (graph, mod, name) => Boolean(mod) && graph.in(mod.id, 'IMPORTS').some((e) => {
  const t = graph.node(e.from);
  return t?.attrs?.is_test && (!e.attrs?.names || e.attrs.names.includes(name)) && graph.out(t.id, 'IMPORTS').some((d) => d.to.startsWith('dependency:') && MOCKING.test(d.attrs?.spec ?? d.to.slice(11)));
});

const oneImplementationInterface = define({
  name: 'one-implementation-interface',
  kinds: ['code.one-implementation-interface'],
  run(graph) {
    const out = [];
    for (const n of codeSymbols(graph, ['interface', 'class'])) {
      if (!isInterfaceLike(n)) continue;
      const impls = [...new Set(graph.in(n.id, ['EXTENDS', 'IMPLEMENTS']).map((e) => e.from))].sort();
      if (impls.length !== 1) continue;
      // A test double as the only implementation: the real one is a dependency's, generated or a framework proxy.
      if (moduleOf(graph, graph.node(impls[0]))?.attrs?.is_test) continue;
      const mod = moduleOf(graph, n);
      if (mockedInTests(graph, mod, nameOf(n))) continue;
      const consumers = mod ? importersOf(graph, mod.id).size : 0;
      const structural = Boolean(language(n.attrs?.language)?.genericSyntax?.structuralInterfaces);
      const d = base(graph, n, {
        kind: 'code.one-implementation-interface',
        title: `${nameOf(n)} has exactly one implementation (${nameOf(graph.node(impls[0]))})`,
        summary: `one implementer: ${impls[0]}`,
        measurements: { 'interface.implementations': 1, 'module.consumers': consumers, 'symbol.references': graph.in(n.id).length },
        thresholds: { implementations: 1, note: 'heuristic: a single implementer may still be a deliberate seam for tests or future variants' },
        benefit: 1.5 + Math.min(1.5, graph.in(n.id).length / 10),
        cost: 2,
        evidence: 0.9 * (mod?.attrs?.parse_quality === 'lexical' ? 0.66 : 1),
        uncertain: structural ? 3 : 2,
      });
      out.push({
        ...d,
        why_accidental: 'An abstraction with one implementer adds a layer to read and keep in sync without enabling any substitution today.',
        essential_considerations: ['It may be a dependency-inversion seam for tests, a published extension point, or have a second implementation already planned.'],
        smallest_simplification: `Merge ${nameOf(n)} into its only implementation ${nameOf(graph.node(impls[0]))} and retarget references to the concrete type.`,
        risks: ['External code may implement the interface.', 'Test doubles may rely on the interface.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the interface if it is a documented extension point, a test seam, or a second implementation is committed.' },
          { id: 'collapse-hierarchy', summary: 'Merge the interface into its single implementer.' },
        ],
        patterns: ['code.collapse-hierarchy', 'anti-pattern.speculative-generality', 'domain.dependency-inversion'],
        uncertainties: [...d.uncertainties, 'Consumers outside the analysed repository are not visible.',
          ...(structural ? ['Types outside the analysed repository (the standard library, dependencies) can implement this interface without naming it.'] : [])],
      });
    }
    return out;
  },
});

// Barrel and package-init files are mostly import/export lists; their "clones" are
// boilerplate, not copied logic.
const BARREL = /(^|\/)(__init__\.py|index\.(js|mjs|cjs|ts|tsx|jsx)|mod\.rs|lib\.rs)$/;
const TYPE_NODE_TYPES = ['class', 'struct', 'record', 'interface'];
const MAX_NAMED = 4;

/** Symbols of `types` by path, for naming the code a clone range covers. */
function symbolsByPath(graph, types) {
  const by = new Map();
  for (const type of types) {
    for (const n of graph.nodes(type)) {
      if (!n.path || !(n.attrs?.start_line > 0)) continue;
      (by.get(n.path) ?? by.set(n.path, []).get(n.path)).push(n);
    }
  }
  return by;
}

/** The functions (else the types) a clone's ranges cover by at least three lines, in source order (#524). */
function clonedCode(index, path, ranges) {
  for (const by of index) {
    const hit = (by.get(path) ?? []).filter((n) => {
      const s = n.attrs.start_line;
      const e = n.attrs.end_line ?? s;
      return ranges.some(([rs, re]) => Math.min(e, re) - Math.max(s, rs) + 1 >= Math.min(3, e - s + 1));
    });
    if (hit.length) return [...new Set(hit.sort((x, y) => x.attrs.start_line - y.attrs.start_line || (x.id < y.id ? -1 : 1)).map(nameOf))];
  }
  return [];
}

const listNames = (names) => (names.length > MAX_NAMED ? `${names.slice(0, MAX_NAMED).join(', ')} and ${names.length - MAX_NAMED} more` : names.join(', '));
const quote = (s) => `\`${s || '(nothing)'}\``;

/** One line on where two copies differ, or null when the map could not read them. */
function describeDiffs(diffs) {
  if (!diffs) return null;
  if (!diffs.length) return 'the copies are identical apart from layout and comments';
  return `differs in ${diffs.slice(0, 6).map((d) => `${quote(d.a)} vs ${quote(d.b)} (${d.param ? 'parameter candidate' : 'different code'})`).join(', ')}${diffs.length > 6 ? ` and ${diffs.length - 6} more` : ''}`;
}

const duplicatedCode = define({
  name: 'duplicated-code',
  kinds: ['code.duplicated-code'],
  // 0.5: below it, matches were route scaffolding and model declarations (five repositories).
  defaults: { min_lines: 20, min_similarity: 0.5 },
  run(graph, o) {
    // Pairs that pass the thresholds, then one finding per group of mutually cloned
    // modules: twelve copies of one block are one problem, not sixty-six.
    const pairs = [];
    const seen = new Set();
    let index = null;
    for (const m of [...graph.nodes('module')].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (isTestModule(m) || BARREL.test(m.path ?? '')) continue;
      for (const c of m.attrs.clones ?? []) {
        const other = graph.node(`module:${c.other}`);
        if (!other || isTestModule(other) || BARREL.test(c.other)) continue;
        const [a, b] = m.path < c.other ? [m.path, c.other] : [c.other, m.path];
        const key = `${a}|${b}`;
        if (seen.has(key)) continue;
        if ((c.lines ?? 0) < o.min_lines || (c.similarity ?? 0) < o.min_similarity) continue;
        // Migrations repeat the same scaffolding by convention and are never refactored.
        if (MIGRATION_PATH.test(a) && MIGRATION_PATH.test(b)) continue;
        seen.add(key);
        // Ranges and differences as seen from `a`.
        const ranges = (c.ranges ?? []).map((r) => (m.path === a ? r : [r[2], r[3], r[0], r[1]]));
        const diffs = c.diffs && (m.path === a ? c.diffs : c.diffs.map((d) => ({ ...d, a: d.b, b: d.a, line: d.other_line, other_line: d.line })));
        const r0 = ranges[0] ?? [1, 1, 1, 1];
        index ??= [symbolsByPath(graph, SOURCE_NODE_TYPES), symbolsByPath(graph, TYPE_NODE_TYPES)];
        const codeA = clonedCode(index, a, ranges.map((r) => [r[0], r[1]]));
        const codeB = clonedCode(index, b, ranges.map((r) => [r[2], r[3]]));
        // The copies' own names differ by definition; merging them is the point, not a parameter.
        const own = new Set([...codeA, ...codeB].map((x) => x.split('.').pop()));
        pairs.push({
          a, b, lines: c.lines, similarity: c.similarity ?? 0, lineA: r0[0], lineB: r0[2], codeA, codeB,
          diffs: diffs?.filter((d) => !(d.param && own.has(d.a) && own.has(d.b))),
        });
      }
    }
    const parent = new Map();
    const find = (x) => (parent.get(x) === x || !parent.has(x) ? (parent.set(x, parent.get(x) ?? x), parent.get(x)) : parent.set(x, find(parent.get(x))).get(x));
    for (const p of pairs) {
      const ra = find(p.a);
      const rb = find(p.b);
      if (ra !== rb) parent.set(rb, ra);
    }
    const groups = new Map();
    for (const p of pairs) {
      const r = find(p.a);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(p);
    }
    const out = [];
    for (const list of groups.values()) {
      const members = [...new Set(list.flatMap((p) => [p.a, p.b]))].sort();
      if (members.every((p) => inLibraryDir(graph, p))) continue;
      const lines = Math.max(...list.map((p) => p.lines));
      const sim = Math.max(...list.map((p) => p.similarity));
      const pct = Math.round(sim * 100);
      const tests = members.reduce((n, x) => n + graph.in(`module:${x}`, 'TESTS').length, 0);
      const title = members.length === 2 ? `${lines} duplicated lines (${pct}% similarity) between ${members[0]} and ${members[1]}` : `A ${lines}-line block is duplicated across ${members.length} modules (up to ${pct}% similarity)`;
      // The largest pair speaks for the group: which code to merge and what would become parameters.
      const top = list.reduce((x, y) => (y.lines > x.lines ? y : x));
      const named = top.codeA.length && top.codeB.length ? `${listNames(top.codeA)} (${top.a}) and ${listNames(top.codeB)} (${top.b})` : null;
      const params = [...new Map((top.diffs ?? []).filter((d) => d.param).map((d) => [`${d.a}\0${d.b}`, `${quote(d.a)}/${quote(d.b)}`])).values()].slice(0, 6);
      const structural = (top.diffs ?? []).filter((d) => !d.param).length;
      const extract = named
        ? `Merge ${named} into ${top.codeA.length === 1 && top.codeB.length === 1 ? 'one function' : 'shared functions'}${params.length ? ` taking ${params.join(', ')} as parameters` : ''}${structural ? `; ${structural} span${structural === 1 ? '' : 's'} of differing code must stay at the call sites or become a callback` : ''}.`
        : null;
      out.push({
        kind: 'code.duplicated-code',
        title,
        scope: members,
        key: `clone:${members.join('|')}`,
        evidence: list.slice(0, 8).map((p) => ({
          ref: `module:${p.a}`, label: 'observed', source_ref: `${p.a}:${p.lineA}`,
          summary: [`${p.lines} lines shared with ${p.b} (${Math.round(p.similarity * 100)}%)`,
            p.codeA.length || p.codeB.length ? `cloned code: ${listNames(p.codeA) || 'module-level code'} ~ ${listNames(p.codeB) || 'module-level code'}` : null,
            describeDiffs(p.diffs)].filter(Boolean).join('; '),
        })),
        measurements: { 'duplication.similarity': sim, 'duplication.instances': members.length, 'tests.present': tests },
        thresholds: { min_lines: o.min_lines, min_similarity: o.min_similarity, note: 'heuristic: token-fingerprint clones ignore identifier names and literals, so near-misses are included' },
        why_accidental: 'The same logic exists more than once, so a fix applied to one copy silently misses the others.',
        essential_considerations: ['The copies may be intentionally independent (different services, different release cadence) or may diverge soon.'],
        smallest_simplification: extract ?? (members.length === 2 ? `Extract the shared ${lines}-line block into one function used by both modules.` : `Extract the shared block into one function and replace the ${members.length} copies one at a time.`),
        invariants: ['Observable behaviour of every call site is unchanged.', 'Public signatures of the modules are unchanged.'],
        risks: ['The copies may differ in a subtle way the fingerprint ignores (names, literals).', 'A shared helper creates a new dependency between the modules.'],
        verification: verificationFor(tests, [top.diffs ? 'Confirm the listed differences are the only ones between the copies, and that each parameter candidate has no side effects, before merging them.' : 'Diff the cloned ranges by hand to confirm they are equivalent before merging them.']),
        recovery: { type: 'revert', notes: 'A single reviewable commit per copy replaced.' },
        quality_impacts: { changeability: 'medium', reliability: 'medium', security: 'low' },
        blast_radius: members.length > 3 ? 'moderate' : 'bounded',
        factors: { benefit: clamp(Math.round(1 + lines / 25 + sim * 2 + (members.length - 2) * 0.5), 1, 5), evidence: 0.6, reversibility: 0.9, blast: members.length > 3 ? 3 : 2, cost: clamp(members.length - 1, 1, 5), uncertainty: 2 },
        uncertainties: ['Clones are found by token fingerprints (medium confidence), not by semantic equivalence.'],
        alternatives: [
          { id: 'retain', summary: 'Keep the copies when they are expected to diverge or live in independently released components.' },
          { id: 'extract-shared-function', summary: 'Extract the common block into one shared function.' },
        ],
        patterns: ['code.extract-function', 'anti-pattern.copy-paste-programming'],
      });
    }
    return out;
  },
});

const speculativeGenerality = define({
  name: 'speculative-generality',
  kinds: ['code.speculative-generality'],
  defaults: { max_consumers: 2 },
  run(graph, o) {
    const out = [];
    const flaggedModules = new Set();
    const emit = (node, mod, implementations, consumers, what) => {
      const d = base(graph, node, {
        kind: 'code.speculative-generality',
        title: `${what} ${nameOf(node)} has ${implementations} implementation(s) and ${consumers} consumer(s)`,
        summary: `abstract ${what.toLowerCase()} with ${implementations} implementation(s) and ${consumers} importing module(s)`,
        measurements: { 'factory.products': implementations, 'interface.implementations': implementations, 'module.consumers': consumers, 'symbol.references': graph.in(node.id).length },
        thresholds: { max_consumers: o.max_consumers, implementations: 1, note: 'heuristic: abstract classes judged from the graph shape' },
        benefit: 1.5,
        cost: 2,
        evidence: 0.6,
        uncertain: 3,
      });
      out.push({
        ...d,
        confidence: 'low',
        why_accidental: 'A factory, manager or strategy with one product and almost no consumers is machinery built for variation that has not arrived.',
        essential_considerations: ['The name may be a domain term, or the seam may exist for a committed second implementation or external plugins.'],
        smallest_simplification: `Inline ${nameOf(node)} into its single consumer or implementation and delete the wrapper.`,
        risks: ['External consumers may rely on it.', 'The name may be legitimate domain vocabulary rather than a pattern.'],
        uncertainties: [...d.uncertainties, 'Confidence is low: this is inferred from naming and counts, not from behaviour.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it when a second implementation is planned or the name is real domain vocabulary.' },
          { id: 'inline-wrapper', summary: 'Inline the abstraction into its one implementation.' },
        ],
        patterns: ['anti-pattern.speculative-generality', 'code.inline-wrapper', 'code.collapse-hierarchy'],
      });
    };

    // Speculative generality is an abstraction with one (or no) implementation. A concrete
    // class named *Manager or *Factory that is instantiated and used is not one: the name
    // alone flagged Django model managers, script classes and bundled adapters on
    // unfamiliar repositories, so only abstract classes are judged now.
    const abstractClass = (c) => c.attrs?.abstract === true
      // typing.Protocol is excluded: protocols are implemented structurally, so "no explicit
      // subclass" is their normal state (16 false findings on a real repository).
      || (Array.isArray(c.attrs?.bases) && c.attrs.bases.some((b) => /(^|\.)(ABC|ABCMeta)$/.test(String(b))))
      || graph.children(c.id).some((m) => (m.attrs?.decorators ?? []).some((d) => /(^|\.)abstract(method|property)?$/.test(String(d))));
    for (const c of codeSymbols(graph, ['class'])) {
      if (!abstractClass(c)) continue;
      const mod = moduleOf(graph, c);
      const impls = new Set(graph.in(c.id, ['EXTENDS', 'IMPLEMENTS']).map((e) => e.from)).size;
      const consumers = mod ? importersOf(graph, mod.id).size : 0;
      if (impls > 1 || consumers > o.max_consumers) continue;
      if (mod) flaggedModules.add(mod.id);
      emit(c, mod, impls, consumers, 'Class');
    }
    return out;
  },
});

// ---------------------------------------------------------------------------------------
// Statements after an unconditional jump
// ---------------------------------------------------------------------------------------

const unreachableCode = define({
  name: 'unreachable-code',
  kinds: ['code.unreachable-code'],
  run(graph) {
    const out = [];
    for (const n of codeSymbols(graph)) {
      const spots = Array.isArray(n.attrs.unreachable) ? n.attrs.unreachable.filter((u) => Number.isFinite(u?.line)) : [];
      if (!spots.length) continue;
      const first = spots[0];
      const d = base(graph, n, {
        kind: 'code.unreachable-code',
        title: `${nameOf(n)} has ${spots.length === 1 ? 'unreachable code' : `${spots.length} unreachable statements`} after ${first.after} at line ${first.line}`,
        summary: `${spots.length} statement(s) follow an unconditional ${first.after} in the same block and can never run`,
        measurements: { 'symbol.references': 0 },
        thresholds: { note: 'syntactic: statements after return/throw/raise/break/continue in the same block' },
        benefit: 1 + Math.min(1, spots.length / 3),
        cost: 1,
        evidence: 0.9,
      });
      out.push({
        ...d,
        evidence: [{ ...d.evidence[0], summary: d.evidence[0].summary, source_ref: `${n.path}:${first.line}` }],
        why_accidental: 'Code that can never run misleads readers about what the function does and hides a likely logic slip.',
        essential_considerations: ['It may mark a branch the author meant to guard with a condition; check intent before deleting.'],
        smallest_simplification: `Delete the statements from line ${first.line} in ${nameOf(n)}, or fix the jump above them if they were meant to run.`,
        risks: ['The jump above may be the mistake, in which case the dead code holds the intended behaviour.'],
        alternatives: [
          { id: 'retain', summary: 'Keep it only if it documents intent; then turn it into a comment.' },
          { id: 'remove', summary: 'Delete the unreachable statements; version control keeps the history.' },
        ],
        patterns: ['code.remove-dead-code'],
      });
    }
    return out;
  },
});

export default [
  longFunction,
  complexFunction,
  deepNesting,
  longParameterList,
  constructorOverInjection,
  largeClass,
  featureEnvy,
  dataClump,
  dataClass,
  repeatedSwitch,
  largeModule,
  deadCode,
  unusedInjectedMember,
  unreachableCode,
  oneImplementationInterface,
  duplicatedCode,
  speculativeGenerality,
];
