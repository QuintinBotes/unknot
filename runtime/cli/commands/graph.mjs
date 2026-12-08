import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { edgeNameId, textBind } from '../../state/dictionary-keys.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { matchAny } from '../../core/glob.mjs';
import { emptyScopeWarning, resolveScope, scopePredicate } from '../../core/scope.mjs';
import { compareComponentSize, cycleBreakdown, neighbourhood, explainRef, stronglyConnected, stronglyConnectedIds } from '../../graph/algorithms.mjs';
import { MAX_CYCLES, cycleView, impossibleByBuild, impossibleWarning, lookupGraph, readDerived, storedSccs, storeGraph, DERIVED_EDGE_TYPES } from '../../graph/derived.mjs';

const ALL_CYCLES = 5000;
import { EDGE_TYPES } from '../../graph/facts.mjs';
import { exportGraph, FORMATS, LEVELS } from '../../graph/export.mjs';
import { storedHubs } from '../../graph/hubs.mjs';
import { Graph } from '../../graph/graph.mjs';
import { graphFromDocument, loadWorkspaceGraph } from '../../enterprise/workspace.mjs';
import { ENTRY_TYPES, HUB_FAN_IN, MAX_SLICE_DEPTH, SLICE_DEPTH, SLICE_EDGE_TYPES, slice, tableMatrix, useCases } from '../../graph/slice.mjs';
import { output, table } from '../util.mjs';
import { open } from './_shared.mjs';

export const USAGE = 'usage: unknot graph stats|nodes [type] [--type T,..] [--name text] [--path glob]|node <id>|edges [TYPE|node [--direction in|out|both]] [--type T,..] [--from X] [--to X] [--evidence] [--workspace]|cycles [EDGE] [--max-cycles N|all] [--no-tests] [scope...]|hubs [EDGE] [--type T,..] [--within] [--no-tests] [scope...]|neighbourhood <id|path|Type> [--depth N] [--type T,..]|export [--format graphml|dot|csv] [--level module|component] [--type T,..] [--out file] [scope...]|slice [<route|job|handler>] [--depth N]  (--limit N)';

const usage = (message) => new UnknotError('UK_SCHEMA_INVALID', message);

/** A whole-number flag; a flag given without a value is an error, never NaN. */
function intFlag(flags, name, fallback, max = Infinity) {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (v === true || !/^\d+$/.test(String(v)) || Number(v) < 1) throw usage(`--${name.replace(/_/g, '-')} needs a whole number of at least 1`);
  return Math.min(max, Number(v));
}

function listFlag(flags, name) {
  const v = flags[name];
  if (v === undefined) return [];
  if (v === true || !String(v).trim()) throw usage(`--${name} needs a value`);
  return String(v).split(',').map((t) => t.trim()).filter(Boolean);
}

/** Edge types from an optional positional and --type, checked against the vocabulary. */
function edgeTypesOf(arg, flags) {
  const types = [...(arg ? [arg] : []), ...listFlag(flags, 'type')];
  const bad = types.filter((t) => !EDGE_TYPES.has(t));
  if (bad.length) throw usage(`unknown edge type ${bad.join(', ')} (known: ${[...EDGE_TYPES].join(', ')})`);
  return [...new Set(types)];
}

/** Ids a reference names: an id, a module path or a declared type, else anything the scope language selects (a glob, a directory, a namespace); an error when none. */
function refIds(g, flag, ref) {
  if (ref === true || !ref) throw usage(`--${flag} needs a node id or path`);
  const { ids, note, suggestions } = explainRef(g, ref);
  if (note) {
    process.stderr.write(`unknot: ${note}\n`);
  }
  if (ids.length) return ids;
  for (const entry of [ref, `ns:${ref}`]) {
    const res = resolveScope(g, [entry]);
    if (res.matched) return [...res.ids].sort();
  }
  throw usage(`--${flag} ${ref}: no node matches (no such node). Accepted: a path, module:<path>, a glob, ns:<namespace>, <type>:<path>#<Name>, or a bare type name.${suggestions.length ? ` Did you mean ${suggestions.slice(0, 2).join(', ')}?` : ''}`);
}

/** `--within` may swallow the next scope entry as its value; give it back. */
function scopeOf(rest, flags) {
  return typeof flags.within === 'string' ? [flags.within, ...rest] : rest;
}

/** Words joined to lines of at most 100 columns, each after the first indented. */
function wrap(text, first, indent) {
  const out = [];
  let line = first;
  for (const word of text.split(' ')) {
    if (line.length + word.length + 1 > 100 && line.trim() && line !== first && line !== indent) { out.push(line.trimEnd()); line = indent; }
    line += `${word} `;
  }
  out.push(line.trimEnd());
  return out;
}

/**
 * The node `graph slice` starts from: an id, an entry point named without its type
 * (`GET /api/items`, a job name), an endpoint any method serves (`POST /graphql/` → `ANY /graphql/`),
 * else a path or symbol taken as the handler itself.
 */
function sliceEntry(g, ref) {
  if (g.node(ref)) return ref;
  const typed = ENTRY_TYPES.map((t) => `${t}:${ref}`).find((id) => g.node(id));
  if (typed) return typed;
  const verb = /^[A-Z]+ (\/.*)$/.exec(ref);
  if (verb && g.node(`endpoint:ANY ${verb[1]}`)) return `endpoint:ANY ${verb[1]}`;
  const { ids } = explainRef(g, ref);
  if (ids.length) return ids[0];
  const like = ENTRY_TYPES.flatMap((t) => g.nodes(t)).map((n) => n.id).filter((id) => id.toLowerCase().includes(ref.toLowerCase())).sort().slice(0, 3);
  throw usage(`no entry point ${ref}: name an endpoint (GET /path), route, job or event, its node id, or a handler's path or symbol.${like.length ? ` Did you mean ${like.join(', ')}?` : ''}`);
}

export async function run({ positional, flags }) {
  const [sub = 'stats', arg] = positional;
  const { ctx, config } = open(flags);
  const limit = intFlag(flags, 'limit', 50);
  if (sub === 'stats') {
    const nodes = ctx.store.all('SELECT type, COUNT(*) AS n FROM nodes GROUP BY type ORDER BY n DESC');
    const edges = ctx.store.all('SELECT type, COUNT(*) AS n FROM edges GROUP BY type ORDER BY n DESC');
    return output({ generation: ctx.store.meta('generation'), mapped_commit: ctx.store.meta('mapped_commit'), mapped_at: ctx.store.meta('mapped_at'), nodes, edges }, { json: true });
  }
  if (sub === 'nodes') {
    const where = [];
    const params = [];
    // `--type T,..` selects node types as it selects edge types elsewhere; a positional type is one more.
    const types = [...(arg ? [arg] : []), ...listFlag(flags, 'type')];
    if (types.length) {
      where.push(`type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
    if (flags.name !== undefined) {
      if (flags.name === true) throw usage('--name needs text to look for');
      where.push("(lower(id) LIKE ? ESCAPE '\\' OR lower(name) LIKE ? ESCAPE '\\')");
      const like = `%${String(flags.name).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    let rows = ctx.store.all(`SELECT id, type, label, path FROM nodes ${clause} ORDER BY id`, ...params);
    if (flags.path !== undefined) rows = rows.filter((r) => r.path && matchAny(r.path, [String(flags.path)]));
    const total = rows.length;
    rows = rows.slice(0, limit);
    if (flags.json) return output({ total, nodes: rows }, { json: true });
    return output(`${table(rows, ['id', 'type', 'label'])}${total > rows.length ? `\n(${rows.length} of ${total} nodes; raise --limit or narrow with a type, --name or --path)` : ''}`);
  }
  if (sub === 'node') {
    if (!arg) throw new UnknotError('UK_USAGE', 'usage: unknot graph node <id>');
    const n = ctx.store.get(`SELECT * FROM nodes WHERE ${textBind('id')}`, arg);
    if (!n) throw new UnknotError('UK_NOT_FOUND', `no node ${arg}`);
    const out = ctx.store.all(`SELECT type, dst, label FROM edges WHERE ${textBind('src')} LIMIT ?`, arg, limit);
    const inn = ctx.store.all(`SELECT type, src, label FROM edges WHERE ${textBind('dst')} LIMIT ?`, arg, limit);
    const facts = ctx.store.all(`SELECT source_type, source_ref, extractor, confidence FROM facts_by_key WHERE id_key IN (SELECT unknot_fact_key(value) FROM json_each(?)) ORDER BY object IS NOT NULL, id`, n.fact_ids);
    return output({ ...n, attrs: JSON.parse(n.attrs), out, in: inn, provenance: facts }, { json: true });
  }
  if (sub === 'edges' && flags.workspace) {
    // The combined graph of `unknot workspace map`: ids carry the repository (`contract:app:GET /v1/orders/:id`);
    // a repository-less id (`contract:GET /v1/orders/:id`) names that node in every repository.
    const doc = loadWorkspaceGraph(ctx);
    if (!doc) throw new UnknotError('UK_NOT_FOUND', 'no workspace graph yet; run unknot workspace map');
    const g = graphFromDocument(doc);
    const types = edgeTypesOf(arg && !EDGE_TYPES.has(arg) ? null : arg, flags);
    const nodeArg = arg && !EDGE_TYPES.has(arg) ? arg : null;
    let ids = null;
    if (nodeArg) {
      ids = new Set(g.nodes().filter((n) => n.id === nodeArg || n.attrs?.local_id === nodeArg).map((n) => n.id));
      if (!ids.size) throw usage(`no node ${nodeArg} in the workspace graph (use the repository-qualified id, e.g. contract:<repo>:GET /v1/orders/:id)`);
    }
    const dir = flags.direction ?? 'both';
    if (!['in', 'out', 'both'].includes(dir)) throw usage('--direction is in, out or both');
    const rows = g.edges()
      .filter((e) => (!types.length || types.includes(e.type)) && (!ids || (dir !== 'in' && ids.has(e.from)) || (dir !== 'out' && ids.has(e.to))))
      .map((e) => ({ type: e.type, src: e.from, dst: e.to, label: e.attrs?.cross_repo ? `${e.attrs.via} ${e.attrs.from_repo}->${e.attrs.to_repo}${e.attrs.route ? ` ${e.attrs.route}` : ''}` : null,
        ...(flags.json && e.type === 'CO_CHANGES' && { shared: e.attrs.shared, degree: e.attrs.degree }) }))
      .sort((a, b) => `${a.src}${a.dst}${a.type}`.localeCompare(`${b.src}${b.dst}${b.type}`))
      .slice(0, limit);
    return output(flags.json ? rows : table(rows, ['type', 'src', 'dst', 'label']), { json: flags.json });
  }
  if (sub === 'edges') {
    // A first argument that is not an edge type names a node: its edges in both directions.
    const nodeArg = arg && !EDGE_TYPES.has(arg) ? arg : null;
    const types = edgeTypesOf(nodeArg ? null : arg, flags);
    const where = [];
    const params = [];
    // json_each keeps one parameter per list, however many nodes a selector matches.
    const addIn = (col, values) => {
      where.push(`${col} IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(values));
    };
    if (types.length) addIn('type', types);
    if (flags.from !== undefined || flags.to !== undefined || nodeArg) {
      const g = lookupGraph(ctx.store);
      if (flags.from !== undefined) addIn('src', refIds(g, 'from', flags.from));
      if (flags.to !== undefined) addIn('dst', refIds(g, 'to', flags.to));
      if (nodeArg) {
        const ids = refIds(g, 'node', nodeArg);
        const dir = flags.direction ?? 'both';
        if (!['in', 'out', 'both'].includes(dir)) throw usage('--direction is in, out or both');
        const list = '(SELECT value FROM json_each(?))';
        where.push(dir === 'out' ? `src IN ${list}` : dir === 'in' ? `dst IN ${list}` : `(src IN ${list} OR dst IN ${list})`);
        params.push(JSON.stringify(ids), ...(dir === 'both' ? [JSON.stringify(ids)] : []));
      }
    }
    const attrs = flags.json && (!types.length || types.includes('CO_CHANGES')) ? ", CASE WHEN type = 'CO_CHANGES' THEN attrs END AS change_attrs" : '';
    const found = ctx.store.all(`SELECT type, src, dst, label${attrs} FROM edges ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY src, dst, type LIMIT ?`, ...params, limit + 1);
    const rows = found.slice(0, limit);
    if (flags.evidence) {
      const facts = ctx.store.db.prepare(`SELECT source_type, source_ref, extractor, confidence, attrs
        FROM facts_by_key WHERE kind = 'edge' AND subject_key=${edgeNameId} AND predicate = ? AND object_key=${edgeNameId} ORDER BY extractor, source_ref, id`);
      for (const r of rows) r.evidence = facts.all(r.src, r.type, r.dst).map(({ attrs, ...provenance }) => {
        if (r.type === 'RUNTIME_TABLE_ACCESS') return { ...provenance, ...JSON.parse(attrs) };
        if (!provenance.extractor.startsWith('dependencies/')) return provenance;
        return { ...provenance, ...JSON.parse(attrs).external_dependency };
      });
    }
    const capped = found.length > limit ? `(first ${limit} edges shown, more match; raise --limit or narrow the selector)` : null;
    if (capped && flags.json) process.stderr.write(`unknot: ${capped}\n`);
    if (flags.evidence && !flags.json) {
      const lines = rows.flatMap((r) => [`${r.type} ${r.src} → ${r.dst}`, ...r.evidence.map((e) =>
        `  ${e.extractor} ${e.source_ref ?? ''}${e.producer ? ' (' + e.evidence + ', revision ' + e.revision + ', manifest ' + e.manifest + ', SHA-256 ' + e.input_digest + ')' : ''}`)]);
      return output([...lines, ...(capped ? [capped] : [])].join('\n'));
    }
    if (flags.json) return output(rows.map(({ change_attrs, ...row }) => {
      if (!change_attrs) return row;
      const { shared, degree } = JSON.parse(change_attrs);
      return { ...row, shared, degree };
    }), { json: true });
    return output(`${table(rows, ['type', 'src', 'dst', 'label'])}${capped ? `\n${capped}` : ''}`);
  }
  if (sub === 'cycles') return ctx.store.tx(() => {
    const edgeArg = positional[1] && EDGE_TYPES.has(positional[1]) ? positional[1] : null;
    const types = edgeTypesOf(edgeArg, flags);
    const edgeTypes = types.length ? types : ['IMPORTS'];
    const scope = positional.slice(edgeArg ? 2 : 1);
    const imports = edgeTypes.length === 1 && edgeTypes[0] === 'IMPORTS';
    const useStored = imports && !scope.length;
    let stored = useStored ? storedSccs(ctx) : null;
    const g = stored ? storeGraph(ctx.store) : Graph.fromStore(ctx.store, {
      edgeTypes: useStored ? DERIVED_EDGE_TYPES : imports ? ['IMPORTS', 'CONTAINS', 'DEPENDS_ON'] : edgeTypes,
    });
    if (useStored && !stored) stored = readDerived(ctx, 'scc', { graph: g }).map((r) => r.body);
    const cg = cycleView(g);
    let components = stored;
    if (stored && flags.no_tests) {
      const testIds = new Set(ctx.store.all("SELECT id FROM nodes WHERE type = 'module' AND json_extract(attrs, '$.is_test') = 1").map((r) => r.id));
      components = stored.flatMap((component) => {
        const source = component.members.filter((id) => !testIds.has(id));
        if (source.length === component.members.length) return [component];
        return stronglyConnectedIds(cg, source, edgeTypes).map((members) => ({ members }));
      });
    }
    if (!components) {
      const pred = scopePredicate(g, scope, { edgeTypes });
      const warn = emptyScopeWarning(pred.scope);
      if (warn) process.stderr.write(`unknot: ${warn}\n`);
      const accept = (n) => pred(n) && (!flags.no_tests ||
        !(n.attrs?.is_test === true || (n.path && g.node(`module:${n.path}`)?.attrs?.is_test === true)));
      components = stronglyConnected(cg, { edgeTypes, nodeFilter: accept }).map((members) => ({ members }));
    }
    const all = components.sort(compareComponentSize);
    // --limit caps the components listed; --max-cycles the elementary cycles per component
    // (0 or "all": as many as the work budget allows).
    const rawMax = flags.max_cycles ?? flags['max-cycles'];
    // "all" is bounded too: at most ALL_CYCLES listed, and the enumeration's own work budget.
    const maxCycles = rawMax === undefined ? MAX_CYCLES : rawMax === 'all' || Number(rawMax) === 0 ? ALL_CYCLES : intFlag({ max_cycles: rawMax }, 'max_cycles', MAX_CYCLES, ALL_CYCLES);
    const comps = all.slice(0, limit).map((component) => {
      const c = component.members;
      // More cycles than were stored for a component: list that one deeper.
      const cached = component.cycles !== undefined;
      const b = cached && (maxCycles <= MAX_CYCLES || !component.truncated)
        ? { ...component, cycles: component.cycles.slice(0, maxCycles), truncated: component.truncated || component.cycles.length > maxCycles }
        : cycleBreakdown(cg, c, { edgeTypes, maxCycles });
      // Every listed cycle names the edges that would break it, the ones shared by most cycles first.
      const key = (e) => `${e.from}->${e.to}`;
      const share = new Map();
      for (const y of b.cycles) for (const e of y.edges) share.set(key(e), (share.get(key(e)) ?? 0) + 1);
      const cycles = b.cycles.map((y) => ({ ...y, cut_candidates: [...y.edges].sort((a, z) => share.get(key(z)) - share.get(key(a)) || key(a).localeCompare(key(z))).slice(0, 3).map((e) => ({ ...e, in_cycles: share.get(key(e)) })) }));
      // The check reads import edges: a component over other edge types is not judged by it.
      const build = cached ? (component.impossible_by_build ? { units: component.build_units, closing: component.closing_edges } : null) : imports ? impossibleByBuild(g, c, cg) : null;
      return { size: c.length, members: c, ...(build && { impossible_by_build: true, build_units: build.units, closing_edges: build.closing }), cycles, cycles_truncated: b.truncated, cut: b.cut, ...(b.cut_heuristic && { cut_heuristic: true }), ...(cached && { finding: component.finding, ...(component.reason && { reason: component.reason }) }) };
    });
    for (const c of comps) if (c.impossible_by_build) process.stderr.write(`unknot: warning: ${impossibleWarning(c)}\n`);
    if (flags.json) return output(comps, { json: true });
    if (!comps.length) return output('no cycles');
    const nameOf = (id) => g.node(id)?.path ?? id;
    const edgeText = (e) => `${nameOf(e.from)} → ${nameOf(e.to)}${e.declared_only ? ` (declared only: ${nameOf(e.to)} member ${e.unused_member ?? '(unnamed)'} is never used)` : ''}`;
    const lines = comps.flatMap((c, i) => [
      ...(i ? [''] : []),
      `cycle ${i + 1}: ${c.size} ${c.size === 1 ? 'module' : 'modules'}${c.impossible_by_build ? ` (impossible by build: spans ${c.build_units.join(', ')})` : ''}`,
      ...wrap(c.members.map(nameOf).join(', '), '  members: ', '    '),
      `  ${c.cycles.length}${c.cycles_truncated ? '+' : ''} elementary ${c.cycles.length === 1 ? 'cycle' : 'cycles'}, shortest first${c.cycles_truncated ? ` (stopped at ${c.cycles.length}; more exist${c.cycles.length >= ALL_CYCLES ? `, ${ALL_CYCLES} is the most listed` : ': raise --max-cycles, or --max-cycles all'})` : ''}:`,
      ...c.cycles.flatMap((y) => [
        `    ${[...y.nodes, y.nodes[0]].map(nameOf).join(' → ')}${y.edges.some((e) => e.declared_only) ? ' (has declared-only edges)' : ''}`,
        `      cut here: ${y.cut_candidates.map((e) => `${edgeText(e)} (in ${e.in_cycles} of the listed cycles)`).join('; ')}`,
      ]),
      ...(c.finding === false ? [`  no finding: ${c.reason}`] : []),
      `  edges to cut (${c.cut.length}${c.cut_heuristic ? ', by ordering heuristic' : ''}; removing them leaves no cycle):`,
      ...c.cut.map((e) => `    ${edgeText(e)}${e.closes ? ` [closes ${e.closes}]` : ''}`),
    ]);
    const note = all.length > comps.length ? `\n(${comps.length} of ${all.length} cycles; raise --limit)` : '';
    return output(lines.join('\n') + note);
  }, { deferred: true });
  if (sub === 'hubs') {
    const edgeArg = positional[1] && EDGE_TYPES.has(positional[1]) ? positional[1] : null;
    const types = edgeTypesOf(edgeArg, flags);
    const scope = scopeOf(positional.slice(edgeArg ? 2 : 1), flags);
    const within = flags.within !== undefined;
    const { hubs: h, warning } = storedHubs(ctx.store, {
      edgeTypes: types.length ? types : ['IMPORTS'], scope, limit: Math.min(limit, 200),
      within, noTests: Boolean(flags.no_tests), sharedKernel: config.decomposition.shared_kernel,
    });
    if (warning) process.stderr.write(`unknot: ${warning}\n`);
    for (const notice of h.shared_kernel_notices ?? []) process.stderr.write(`unknot: ${notice}\n`);
    if (flags.json) return output(h, { json: true });
    // Full ids: the tail of a path is what tells two modules apart.
    const lines = (list) => (list.length ? list.map((x) => `${String(x.n).padStart(6)}  ${x.id}${x.name ? ` (${x.name}, ${x.members.length} files)` : ''}`) : ['     (none)']);
    const n = h.shared_kernel_excluded;
    const note = n !== undefined ? [`Excluded ${n} shared-kernel module${n === 1 ? '' : 's'}.`, ''] : [];
    return output([...note, `fan-in (${h.edge_type}, distinct sources${within ? ', in scope' : ''}):`, ...lines(h.fan_in), '', `fan-out (${h.edge_type}, distinct targets${within ? ', in scope' : ''}):`, ...lines(h.fan_out),
      ...(h.barrels_collapsed ? ['', `Collapsed ${h.barrels_collapsed} re-export barrel${h.barrels_collapsed === 1 ? '' : 's'}.`] : [])].join('\n'));
  }
  if (sub === 'neighbourhood') {
    if (!arg) throw usage('graph neighbourhood needs a node id, module path or type name');
    const g = lookupGraph(ctx.store);
    const { ids: roots, note, suggestions } = explainRef(g, arg);
    if (note) {
      process.stderr.write(`unknot: ${note}\n`);
    }
    if (!roots.length) {
      const msg = `no such node. Accepted: a path, module:<path>, <type>:<path>#<Name>, or a bare type name.${suggestions.length ? ` Did you mean ${suggestions.slice(0, 2).join(', ')}?` : ''}`;
      throw usage(msg);
    }
    const depth = intFlag(flags, 'depth', 1);
    if (depth > 3) throw usage('--depth is at most 3');
    const types = edgeTypesOf(null, flags);
    const hood = neighbourhood(g, roots, { depth, edgeTypes: types.length ? types : undefined });
    const rows = hood.edges.map((e) => ({ type: e.type, from: e.from, to: e.to }));
    if (flags.json) return output({ roots, depth, nodes: hood.nodes.map((n) => ({ id: n.id, type: n.type })), edges: rows.slice(0, limit), edge_count: rows.length, capped: hood.capped }, { json: true });
    const head = `${roots.join(', ')}: ${hood.nodes.length} nodes, ${rows.length} edges within ${depth} hop${depth > 1 ? 's' : ''}${hood.capped ? ' (node cap reached)' : ''}`;
    const counts = Object.entries(rows.reduce((m, r) => ((m[r.type] = (m[r.type] ?? 0) + 1), m), {})).map(([t, n]) => `${t} ${n}`).join(', ');
    // Say what the graph cannot show here, rather than letting an absence read as "none".
    const lexical = [...new Set(roots.map((id) => g.node(id)).filter((n) => n?.attrs?.parse_quality === 'lexical').map((n) => n.attrs.language))];
    const gap = !types.length && lexical.length && !rows.some((r) => r.type === 'CALLS') ? `\nNo CALLS edges: ${lexical.join(', ')} is read lexically here, so calls between files are not extracted (only imports and type references). The semantic tier adds them (docs/roadmap.md, item 1).` : '';
    return output(`${head}${counts ? ` (${counts})` : ''}${gap}\n${table(rows.slice(0, limit), ['type', 'from', 'to'])}${rows.length > limit ? `\n(${limit} of ${rows.length} edges; raise --limit or narrow with --type)` : ''}`);
  }
  if (sub === 'export') {
    const format = flags.format ?? 'graphml';
    if (!FORMATS.includes(format)) throw usage(`--format is ${FORMATS.join(', ')}`);
    const level = flags.level ?? 'module';
    if (!LEVELS.includes(level)) throw usage(`--level is ${LEVELS.join(' or ')}`);
    if (flags.out === true) throw usage('--out needs a file');
    const edgeTypes = edgeTypesOf(null, flags);
    const stream = flags.out ? createWriteStream(String(flags.out)) : process.stdout;
    if (flags.out) await once(stream, 'open');
    const r = await exportGraph(ctx.store, stream, { format, level, edgeTypes, scope: positional.slice(1) });
    if (flags.out) { stream.end(); await once(stream, 'finish'); }
    for (const note of r.notes) process.stderr.write(`unknot: ${note}\n`);
    process.stderr.write(`unknot: exported ${r.nodes} nodes and ${r.edges} edges (${level} level, ${format})${flags.out ? ` to ${flags.out}` : ''}\n`);
    return 0;
  }
  if (sub === 'slice') {
    const depth = intFlag(flags, 'depth', SLICE_DEPTH, MAX_SLICE_DEPTH);
    const g = Graph.fromStore(ctx.store, { edgeTypes: SLICE_EDGE_TYPES });
    if (!arg) {
      // No entry point: the use-case × table read/write matrix over all of them.
      const m = tableMatrix(useCases(g, { depth }));
      if (flags.json) return output({ depth, ...m }, { json: true });
      const rows = m.rows.map((r) => ({ entry: r.entry, reads: Object.values(r.tables).filter((c) => c.includes('R')).length, writes: Object.values(r.tables).filter((c) => c.includes('W')).length }));
      return output(`${m.entry_points} entry points with code behind them, ${m.rows.length} reach ${m.tables.length} tables (depth ${depth}; --json for the matrix)\n${table(rows.slice(0, limit), ['entry', 'reads', 'writes'])}${rows.length > limit ? `\n(${limit} of ${rows.length}; raise --limit)` : ''}`);
    }
    const id = sliceEntry(g, arg);
    const s = slice(g, id, { depth });
    if (!s.handlers.length) process.stderr.write(`unknot: ${id} has no non-test code behind it in the graph (nothing exposes, renders, runs or consumes it)\n`);
    if (flags.json) return output(s, { json: true });
    const hubs = s.modules.filter((x) => x.hub).length;
    return output([
      `${id}: ${s.modules.length} modules, ${s.tables.length} tables within ${depth} hops of ${s.handlers.join(', ') || '(no handler)'}${s.capped ? ' (node cap reached)' : ''}`,
      'Static CALLS/REFERENCES/IMPORTS edges from the handler; tables from the ORM QUERIES/MUTATES edges of the modules reached (module-level, inferred).' + (hubs ? ` ${hubs} hub module${hubs === 1 ? '' : 's'} (fan-in over ${HUB_FAN_IN}) listed but not walked through.` : ''),
      '', 'modules:', table(s.modules.slice(0, limit).map((x) => ({ ...x, via: `${x.via}${x.hub ? ' (hub)' : ''}` })), ['id', 'depth', 'via', 'label']),
      ...(s.modules.length > limit ? [`(${limit} of ${s.modules.length} modules; raise --limit)`] : []),
      '', 'tables:', table(s.tables.slice(0, limit).map((t) => ({ ...t, access: t.access.join('+'), via: t.via.slice(0, 2).join(', ') + (t.via.length > 2 ? ` +${t.via.length - 2}` : '') })), ['id', 'access', 'label', 'via']),
      ...(s.tables.length > limit ? [`(${limit} of ${s.tables.length} tables; raise --limit)`] : []),
    ].join('\n'));
  }
  output('usage: unknot graph stats|nodes [type] [--type T,..] [--name text] [--path glob]|node <id>|edges [TYPE|node [--direction in|out|both]] [--type T,..] [--from X] [--to X]|cycles [EDGE] [--max-cycles N|all] [--no-tests] [scope...]|hubs [EDGE] [--type T,..] [--within] [--no-tests] [scope...]|neighbourhood <id|path|Type> [--depth N] [--type T,..]|export [--format graphml|dot|csv] [--level module|component] [--type T,..] [--out file] [scope...]|slice [<route|job|handler>] [--depth N]  (--limit N)');
  return 2;
}
