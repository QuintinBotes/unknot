import { tableFacts } from '../orm-maps.mjs';
import { edgeFact } from '../../../runtime/graph/facts.mjs';

const TYPE = String.raw`(?:global::)?[A-Za-z_]\w*(?:\.\w+)*`;
const COLLECTION = /^(?:I?Collection|I?List|HashSet|I?Set|IEnumerable|IReadOnlyCollection|IReadOnlyList)$/;
const simple = (name) => name.split(/::|\./).at(-1);
const MEMBER_DECLARATION = new RegExp(
  String.raw`\b(?:public|internal|protected|private)\s+(?:(?:virtual|override|new|required|sealed|readonly)\s+)*(?<type>${TYPE})(?:\s*<\s*(?<element>${TYPE})\s*\??\s*>)?(?<suffix>\s*\[\s*\])?\s*\??\s+(?<name>\w+)\s*(?=\{|=>|[;=])`, 'g',
);
const AUTO_ACCESSORS = /^(?:\s*(?:(?:private|protected|internal)\s+)*(?:get|set|init)\s*;)+\s*$/;
const ATTRIBUTE = /(?:\b(?:\w+\.)*)?(ForeignKey|NotMapped)(?:Attribute)?\s*(?:\(\s*(?:"(\w+)"|nameof\(\s*(?:\w+\.)*(\w+)\s*\))\s*\))?\s*\]/g;
const MEMBER = /\b\w+\s*=>\s*\w+\.(\w+)/g;
const memberNames = (args) => [...args.matchAll(/\.\s*(\w+)|"([\w]+)"/g)].map((m) => m[1] ?? m[2]);

function readChain(lx, an, start) {
  const calls = [];
  const method = new RegExp(String.raw`\s*\.\s*(\w+)\s*(?:<\s*(${TYPE})\s*>)?\s*\(`, 'y');
  method.lastIndex = start;
  for (let m; (m = method.exec(lx.code));) {
    const from = method.lastIndex;
    const end = an.pm[from - 1];
    if (end < from) break;
    calls.push({ name: m[1], type: m[2], from, end, args: lx.plain.slice(from, end), line: lx.lineOf(m.index + m[0].indexOf('.')) });
    method.lastIndex = end + 1;
  }
  return calls;
}

function fluentChains(lx, an, f) {
  const text = lx.code.slice(f.nameOff, f.end);
  const out = [];
  const from = f.nameOff;
  const scan = (receiver, entity, begin, end) => {
    const roots = new RegExp(String.raw`\b${receiver}(?=\s*\.\s*(?:ToTable|HasOne|HasMany|Ignore)\b)`, 'g');
    for (const m of lx.code.slice(begin, end).matchAll(roots)) {
      out.push({ entity, calls: readChain(lx, an, begin + m.index + m[0].length) });
    }
  };
  if (f.name === 'Configure') {
    const cfg = new RegExp(String.raw`^Configure\s*\(\s*(?:\w+\.)*EntityTypeBuilder\s*<\s*(${TYPE})\s*>\s+(\w+)\s*\)`).exec(text);
    if (cfg) {
      out.push({ entity: cfg[1], calls: [] });
      scan(cfg[2], cfg[1], from + cfg[0].length, f.end);
    }
  } else {
    const model = /^OnModelCreating\s*\(\s*(?:\w+\.)*ModelBuilder\s+(\w+)\s*\)/.exec(text);
    if (!model) return out;
    const roots = new RegExp(String.raw`\b${model[1]}(?=\s*\.\s*(?:Entity|Ignore)\s*<)`, 'g');
    for (const m of text.matchAll(roots)) {
      const [entity, ...calls] = readChain(lx, an, from + m.index + m[0].length);
      if (!entity?.type) continue;
      if (entity.name === 'Ignore') {
        out.push({ entity: entity.type, calls: [], ignored: true });
        continue;
      }
      out.push({ entity: entity.type, calls });
      const lambda = /^\s*\(?\s*(\w+)\s*\)?\s*=>/.exec(entity.args);
      if (lambda) scan(lambda[1], entity.type, entity.from + lambda[0].length, entity.end);
    }
  }
  return out;
}

export function efRelationships(lx, an) {
  const properties = [];
  for (const m of lx.code.matchAll(MEMBER_DECLARATION)) {
    const owner = an.types.findLast((t) => t.start < m.index && m.index < t.end);
    if (!owner || an.funcs.some((f) => f.nameOff < m.index && m.index < f.end)) continue;
    const { type, element, suffix, name } = m.groups;
    if (element && !COLLECTION.test(simple(type))) continue;
    const open = m.index + m[0].length;
    const accessorEnd = an.bm[open];
    const accessors = lx.code[open] === '{' && accessorEnd > open ? lx.code.slice(open + 1, accessorEnd) : '';
    const auto = AUTO_ACCESSORS.test(accessors) && /\b(?:set|init)\s*;/.test(accessors);
    const before = lx.plain.slice(Math.max(0, m.index - 1000), m.index);
    const attrs = before.match(/(?:\[[^\[\]]*\]\s*)+$/)?.[0] ?? '';
    const markers = [...attrs.matchAll(ATTRIBUTE)];
    if (markers.some((a) => a[1] === 'NotMapped')) continue;
    const fk = markers.find((a) => a[1] === 'ForeignKey');
    properties.push({
      owner: owner.name, ownerLine: owner.startLine, name, type: element ?? type,
      line: lx.lineOf(m.index), ...(auto && { auto: true }), ...(element || suffix ? { many: true } : {}), ...(fk && { fk: fk[2] ?? fk[3] }),
    });
  }
  const fluent = [];
  const tables = [];
  const registrations = new Map();
  const ignores = [];
  for (const f of an.funcs) {
    if (f.name !== 'OnModelCreating' && f.name !== 'Configure') continue;
    for (const { entity, calls, ignored } of fluentChains(lx, an, f)) {
      const first = calls[0];
      if (ignored) {
        ignores.push({ entity });
        continue;
      }
      registrations.set(entity, first?.line ?? lx.lineOf(f.nameOff));
      for (const call of calls.filter((c) => c.name === 'Ignore')) {
        const [member] = memberNames(call.args);
        if (member) ignores.push({ entity, member });
      }
      const mapping = calls.find((c) => c.name === 'ToTable');
      const table = /^\s*@?"([^"]+)"/.exec(mapping?.args ?? '')?.[1];
      if (table) tables.push({ entity: simple(entity), qualified: entity, table, line: mapping.line, orm: 'efcore', basis: 'declared', deferred: true });
      if (!first || !['HasOne', 'HasMany'].includes(first.name)) continue;
      if (first.type) registrations.set(first.type, first.line);
      const inverse = calls.find((c) => c.name === 'WithOne' || c.name === 'WithMany');
      const fk = calls.find((c) => c.name === 'HasForeignKey');
      fluent.push({
        entity, target: first.type, navigation: [...first.args.matchAll(MEMBER)][0]?.[1] ?? /^\s*"([^"]+)"\s*$/.exec(first.args)?.[1],
        inverse: inverse && ([...inverse.args.matchAll(MEMBER)][0]?.[1] ?? /^\s*"([^"]+)"\s*$/.exec(inverse.args)?.[1]),
        line: first.line, ...(fk && { fk: { entity: fk.type, members: memberNames(fk.args), line: fk.line, reverse: first.name === 'HasMany' } }),
      });
    }
  }
  const imports = an.imports.filter((i) => !i.global && (i.kind === 'using' || i.kind === 'alias'))
    .map(({ spec, alias }) => [spec, alias]);
  return { properties, fluent, registrations: [...registrations], ignores, imports, tables };
}

export function* linkEfRelationships(mods, types, build, pv, paths = mods.keys()) {
  const records = [...paths].flatMap((path) => {
    const mod = mods.get(path);
    return mod.attrs.ef_relationships ? [[path, mod]] : [];
  });
  if (!records.some(([, m]) => m.attrs.ef_relationships.mappings.length || m.attrs.ef_relationships.registrations.length)) return;
  const globals = [...mods.values()].flatMap((m) => (m.attrs.imports ?? []).filter((i) => i.global && i.kind !== 'static').map(({ spec, alias }) => [spec, alias]));
  const resolve = (path, name, namespace) => {
    if (!name) return [];
    const attrs = mods.get(path).attrs;
    const imports = [...attrs.ef_relationships.imports, ...globals];
    const [head, ...tail] = name.split('.');
    const alias = imports.find(([, key]) => key === head)?.[0];
    const bare = (alias ? [alias, ...tail].join('.') : name).replace(/^global::/, '');
    const all = (types.get(simple(bare)) ?? []).filter((t) => t.type === 'class'
      && t.attrs.cs_namespace !== undefined && build.visible(path, t.path, t.name));
    const fullName = (t) => [t.attrs.cs_namespace, t.name].filter(Boolean).join('.');
    const here = namespace ?? attrs.namespace ?? '';
    const nearby = all.filter((t) => t.attrs.cs_namespace === here);
    const used = all.filter((t) => imports.some(([spec, key]) => !key && spec === t.attrs.cs_namespace));
    const local = all.filter((t) => t.path === path);
    const matches = bare.includes('.') || name.startsWith('global::') ? all.filter((t) => fullName(t) === bare)
      : nearby.length ? nearby : used.length ? used : local.length ? local : all;
    if (matches.length <= 1) return matches;
    const [first] = matches;
    return matches.every((t) => t.attrs.partial && fullName(t) === fullName(first) && build.ownerOf(t.path)?.id === build.ownerOf(first.path)?.id)
      ? matches : [];
  };

  const ignoredEntities = new Set();
  const ignoredMembers = new Map();
  for (const [path, { attrs }] of records) for (const { entity, member } of attrs.ef_relationships.ignores) {
    for (const t of resolve(path, entity)) {
      if (member) (ignoredMembers.get(t.id) ?? ignoredMembers.set(t.id, new Set()).get(t.id)).add(member);
      else ignoredEntities.add(t.id);
    }
  }
  const mappings = new Map();
  const observations = [];
  for (const [path, { attrs }] of records) for (const m of attrs.ef_relationships.mappings) {
    const own = m.ownerLine && (types.get(simple(m.entity)) ?? []).find((t) => t.path === path && t.attrs.start_line === m.ownerLine);
    const declarations = resolve(path, m.entity, own?.attrs.cs_namespace);
    if (declarations.some((t) => ignoredEntities.has(t.id))) continue;
    const rank = m.fluent ? 2 : m.ownerLine ? 1 : 0;
    observations.push({ ...m, path, declarations, rank });
    for (const entity of declarations) {
      const entry = mappings.get(entity.id);
      if (!entry || entry.rank < rank) mappings.set(entity.id, { rank, tables: new Map([[m.table, { path, line: m.line }]]) });
      else if (entry.rank === rank) entry.tables.set(m.table, { path, line: m.line });
    }
  }
  for (const { path, declarations, rank, table, line, fluent } of observations) {
    if (declarations.length && declarations.every((t) => mappings.get(t.id).rank > rank)) continue;
    const owner = fluent && declarations.length ? declarations[0].path : path;
    yield edgeFact('OWNS_DATA', `module:${owner}`, `table:${table}`, { orm: 'efcore' }, pv(path, line, rank ? 'medium' : 'low'));
  }
  for (const [path, { attrs }] of records) for (const [name, line] of attrs.ef_relationships.registrations) {
    for (const entity of resolve(path, name)) {
      if (mappings.has(entity.id) || ignoredEntities.has(entity.id)) continue;
      const table = entity.name;
      mappings.set(entity.id, { rank: 0, tables: new Map([[table, { path, line }]]) });
      yield* tableFacts({ basis: 'convention' }, {
        key: table, spec: { name: table, attrs: { orm: 'efcore', model: entity.name } },
        from: `module:${entity.path}`, edgeAttrs: { orm: 'efcore' }, pv: pv(path, line, 'low'),
      });
    }
  }
  for (const [id, { tables }] of mappings) for (const [table, at] of tables) {
    yield edgeFact('REFERENCES', id, `table:${table}`, { orm: 'efcore', relation: 'table_mapping' }, pv(at.path, at.line));
  }
  const entities = (path, name, ns) => resolve(path, name, ns).filter((t) => mappings.has(t.id));
  const properties = new Map();
  for (const [path, { attrs }] of records) for (const p of attrs.ef_relationships.properties) {
    const owner = (types.get(p.owner) ?? []).find((t) => t.path === path && t.attrs.start_line === p.ownerLine && mappings.has(t.id));
    if (owner && !ignoredMembers.get(owner.id)?.has(p.name)) {
      (properties.get(owner.id) ?? properties.set(owner.id, []).get(owner.id)).push(p);
    }
  }
  const links = new Map();
  const add = (from, to, relation, members, path, line) => {
    if (from.id === to.id) return;
    const key = `${from.id}|${to.id}`;
    const link = links.get(key) ?? { from: from.id, to: to.id, path, line, navigation: new Map(), foreign_key: new Map() };
    links.set(key, link);
    for (const member of members.length ? members : [null]) {
      if (!link[relation].has(member)) link[relation].set(member, { ...(member && { member }), source_ref: `${path}:${line}` });
    }
  };
  for (const [id, props] of properties) {
    const from = (types.get(props[0].owner) ?? []).find((t) => t.id === id);
    for (const nav of props) {
      if (!nav.auto) continue;
      const targets = entities(from.path, nav.type, from.attrs.cs_namespace);
      const to = targets[0];
      if (!to) continue;
      add(from, to, 'navigation', [nav.name], from.path, nav.line);
      if (nav.many) continue;
      const own = entities(from.path, from.attrs.cs_namespace ? `${from.attrs.cs_namespace}.${from.name}` : from.name);
      const names = new Set([`${nav.name}Id`, `${to.name}Id`].map((n) => n.toLowerCase()));
      const scalars = own.flatMap((t) => (properties.get(t.id) ?? []).filter((p) => p.auto && !p.many).map((p) => [t, p]));
      const annotated = scalars.filter(([, p]) => p.fk === nav.name || p.name === nav.fk);
      const keys = nav.fk || annotated.length ? annotated : scalars.filter(([, p]) => !p.fk && names.has(p.name.toLowerCase()));
      for (const [part, p] of keys) add(from, to, 'foreign_key', [p.name], part.path, p.line);
      if (nav.fk && !ignoredMembers.get(from.id)?.has(nav.fk) && !keys.some(([, p]) => p.name === nav.fk)) {
        add(from, to, 'foreign_key', [nav.fk], from.path, nav.line);
      }
    }
  }
  for (const [path, { attrs }] of records) for (const f of attrs.ef_relationships.fluent) {
    const sources = entities(path, f.entity);
    const declared = sources.flatMap((t) => (properties.get(t.id) ?? []).filter((p) => p.name === f.navigation).map((p) => [t, p]));
    const [part, nav] = declared[0] ?? [];
    const from = part ?? sources[0];
    const targets = entities(path, f.target ?? nav?.type, f.target ? undefined : part?.attrs.cs_namespace);
    const to = targets.find((t) => (properties.get(t.id) ?? []).some((p) => p.name === f.inverse)) ?? targets[0];
    if (!from || !to) continue;
    if (f.navigation && !ignoredMembers.get(from.id)?.has(f.navigation)) add(from, to, 'navigation', [f.navigation], path, f.line);
    if (f.inverse && !ignoredMembers.get(to.id)?.has(f.inverse)) add(to, from, 'navigation', [f.inverse], path, f.line);
    if (!f.fk) continue;
    const dependent = f.fk.entity ? entities(path, f.fk.entity) : [f.fk.reverse ? to : from];
    if (dependent.some((t) => t.id === to.id)) add(to, from, 'foreign_key', f.fk.members, path, f.fk.line);
    else if (dependent.some((t) => t.id === from.id)) add(from, to, 'foreign_key', f.fk.members, path, f.fk.line);
  }
  for (const { from, to, path, line, navigation, foreign_key } of links.values()) {
    yield edgeFact('REFERENCES', from, to, {
      orm: 'efcore', relation: navigation.size && foreign_key.size ? 'navigation_and_foreign_key' : navigation.size ? 'navigation' : 'foreign_key',
      ...(navigation.size && { navigations: [...navigation.values()] }),
      ...(foreign_key.size && { foreign_keys: [...foreign_key.values()] }),
    }, pv(path, line));
  }
}
