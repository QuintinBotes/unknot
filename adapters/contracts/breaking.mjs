// Built-in breaking-change diff between two versions of one contract file (#535). Each version
// is read into a surface (a map from a named element to its type, required-ness and direction):
// operations, servers, packages, channels, RPCs, messages, fields, parameters and enum values. A removed
// element and a changed type break consumers; so does an element a client sends ('in') made required or
// added as required, and one a client receives ('out') made optional. With no known direction, both.

import { posix } from 'node:path';
import { parseYAML } from '../../runtime/core/yaml.mjs';
import { asArray, blank, isObj, matchBrace } from './util.mjs';
import { METHODS } from './structured.mjs';

const DOC = /\.(ya?ml|json)$/;
const JSON_TYPES = ['object', 'array', 'string', 'integer', 'number', 'boolean'];

function parseDoc(path, text) {
  try {
    return path.endsWith('.json') ? JSON.parse(text.replace(/^\uFEFF/, '')) : parseYAML(text, { filename: path });
  } catch {
    return null;
  }
}

/** A JSON document's top-level `openapi`, `swagger` or `asyncapi` key, minified or not: one at brace depth 1, outside strings. */
function jsonKey(text) {
  let depth = 0;
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    if (m[0] === '{' || m[0] === '[') depth++;
    else if (m[0] === '}' || m[0] === ']') depth--;
    else if (depth === 1 && /^"(openapi|swagger|asyncapi)"$/.test(m[0]) && /^\s*:/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 64))) return m[0].slice(1, -1);
  }
  return null;
}

/** The format a document declares with a top-level key, or null: not a nested key, nor a package.json script named "openapi". */
function declaredFormat(path, text) {
  if (!text) return null;
  const key = path.endsWith('.json') ? jsonKey(text) : /^\uFEFF?["']?(openapi|swagger|asyncapi)["']?\s*:/m.exec(text)?.[1];
  return key ? (key === 'asyncapi' ? 'asyncapi' : 'openapi') : null;
}

/** A schema split out of a contract to be `$ref`'d from it: a top-level JSON Schema shape. */
function schemaShaped(path, text) {
  const d = parseDoc(path, text);
  return isObj(d) && (['properties', 'allOf', 'oneOf', 'anyOf', 'items', 'enum'].some((k) => k in d) || JSON_TYPES.includes(d.type));
}

/**
 * 'openapi' | 'asyncapi' | 'proto' | 'graphql' | null. Documents are told by content: `read(p)` returns the
 * text of a repository path, `list(dir)` the repository paths in a directory ('' is the root).
 */
export function contractFormat(path, read = () => null, list = () => []) {
  if (path.endsWith('.proto')) return 'proto';
  if (/\.(graphql|gql|graphqls)$/.test(path)) return 'graphql';
  if (!DOC.test(path)) return null;
  const text = read(path);
  const own = declaredFormat(path, text);
  if (own || !text || !schemaShaped(path, text)) return own;
  // A schema-shaped file anywhere under a directory that holds a contract is taken as part of it.
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    for (const p of list(dir === '.' ? '' : dir)) {
      const f = p !== path && DOC.test(p) ? declaredFormat(p, read(p)) : null;
      if (f) return f;
    }
    if (dir === '.' || dir === '/') return null;
  }
}

const typeOf = (s) => (!isObj(s) ? '' : s.$ref ?? [s.type, s.format].flat().filter(Boolean).join(' ') + (s.items ? `<${typeOf(s.items)}>` : ''));

// The first request or response marker on the way to a schema; a property name is not one.
const DIRECTION = { responses: 'out', requestBody: 'in', requestBodies: 'in', parameters: 'in' };
const directionAt = (at) => DIRECTION[at.find((seg, i) => at[i - 1] !== 'properties' && DIRECTION[seg])];

function documentSurface(path, text) {
  const doc = path.endsWith('.json') ? JSON.parse(text.replace(/^\uFEFF/, '')) : parseYAML(text, { filename: path });
  const out = new Map();
  if (!isObj(doc)) return out;
  // Where an API is served: moving it moves every operation.
  const servers = Array.isArray(doc.servers) ? doc.servers : isObj(doc.servers) ? Object.values(doc.servers) : [];
  for (const s of servers) if (isObj(s)) out.set(`server ${s.url ?? `${s.host ?? ''}${s.pathname ?? ''}`}`, {});
  if (typeof doc.basePath === 'string') out.set(`basePath ${doc.basePath}`, {});
  for (const [p, item] of Object.entries(isObj(doc.paths) ? doc.paths : {})) {
    // A path parameter is positional on the wire, so it is named by its place in the template.
    const slots = p.match(/\{[^}]*\}/g) ?? [];
    for (const m of METHODS) {
      if (!isObj(item?.[m])) continue;
      const op = `${m.toUpperCase()} ${p}`;
      out.set(op, {});
      for (const prm of [...asArray(item.parameters), ...asArray(item[m].parameters)]) {
        if (!isObj(prm) || !prm.name) continue;
        const slot = prm.in === 'path' ? slots.indexOf(`{${prm.name}}`) : -1;
        out.set(`${op} parameter ${slot >= 0 ? `path #${slot + 1}` : `${prm.in}.${prm.name}`}`, { type: typeOf(prm.schema ?? prm), required: prm.required === true, dir: 'in' });
      }
    }
  }
  for (const c of Object.keys(isObj(doc.channels) ? doc.channels : {})) out.set(`channel ${c}`, {});
  if (doc.asyncapi) for (const o of Object.keys(isObj(doc.operations) ? doc.operations : {})) out.set(`operation ${o}`, {});
  // Every schema in the document, inline or under components/definitions, named by where it sits.
  const walk = (node, at, depth) => {
    if (depth > 64) return;
    if (Array.isArray(node)) return node.forEach((x, i) => walk(x, [...at, i], depth + 1));
    if (!isObj(node)) return;
    if (isObj(node.properties)) {
      const req = asArray(node.required);
      const dir = directionAt(at);
      for (const [name, s] of Object.entries(node.properties)) out.set([...at, 'properties', name].join('.'), { type: typeOf(s), required: req.includes(name), dir });
    }
    if (Array.isArray(node.enum)) for (const v of node.enum) out.set(`${at.join('.')} enum ${JSON.stringify(v)}`, {});
    for (const [k, v] of Object.entries(node)) walk(v, [...at, k], depth + 1);
  };
  walk(doc, [], 0);
  return out;
}

const RPC = /\brpc\s+(\w+)\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?([\w.]+)\s*\)/g;
const FIELD = /^\s*(?:(optional|required|repeated)\s+)?(map\s*<[^>]+>|[\w.]+)\s+(\w+)\s*=\s*(\d+)(?:\s*\[([^\]]*)\])?/gm;

function protoSurface(text) {
  const out = new Map();
  // Records the blocks declared directly in `body` and returns it with them blanked out.
  const walk = (body, prefix) => {
    const re = /\b(message|enum|service|extend)\s+([\w.]+)\s*\{/g;
    let own = '';
    let from = 0;
    let m;
    while ((m = re.exec(body))) {
      const open = m.index + m[0].length - 1;
      const end = matchBrace(body, open);
      // An extension's fields belong to the extended type, never to the message it is declared in.
      const name = prefix + (m[1] === 'extend' ? `(${m[2]})` : m[2]);
      const inner = body.slice(open + 1, end);
      out.set(`${m[1]} ${name}`, {});
      if (m[1] === 'service') for (const r of inner.matchAll(RPC)) out.set(`rpc ${name}/${r[1]}`, { type: `(${r[2] ?? ''}${r[3]}) returns (${r[4] ?? ''}${r[5]})` });
      else if (m[1] === 'enum') for (const v of inner.matchAll(/^\s*(\w+)\s*=\s*(-?\w+)/gm)) { if (v[1] !== 'option') out.set(`enum value ${name}.${v[1]}`, { type: v[2] }); }
      else for (const f of walk(inner, `${name}.`).matchAll(FIELD)) {
        // `optional` only adds presence tracking on the wire; json_name renames the field in JSON.
        const json = /\bjson_name\s*=\s*"([^"]*)"/.exec(f[5] ?? '')?.[1];
        out.set(`field ${name}.${f[3]}`, { type: `${f[1] === 'repeated' ? 'repeated ' : ''}${f[2].replace(/\s+/g, '')} = ${f[4]}${json ? ` json_name=${json}` : ''}`, required: f[1] === 'required' });
      }
      own += body.slice(from, m.index) + blank(body.slice(m.index, end + 1));
      from = end + 1;
      re.lastIndex = end + 1;
    }
    return own + body.slice(from);
  };
  const src = text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/\/\/[^\n]*/g, '');
  // The package is part of every RPC's and message's full name.
  const pkg = /\bpackage\s+([\w.]+)\s*;/.exec(src);
  if (pkg) out.set(`package ${pkg[1]}`, {});
  walk(src, '');
  return out;
}

function graphqlSurface(text) {
  const src = text.replace(/"""[\s\S]*?"""/g, blank).replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/#[^\n]*/g, '');
  const out = new Map();
  const re = /\b(?:extend\s+)?(type|interface|input|enum|union|scalar)\s+(\w+)[^{=\n]*(\{|=[^\n]*)?/g;
  let m;
  while ((m = re.exec(src))) {
    const [, kind, name, tail] = m;
    out.set(`${kind} ${name}`, {});
    for (const i of /\bimplements\s+([^{]*)/.exec(m[0])?.[1].match(/\w+/g) ?? []) out.set(`${name} implements ${i}`, {});
    if (tail?.startsWith('=')) for (const t of tail.slice(1).split('|').map((x) => x.trim()).filter(Boolean)) out.set(`union ${name} member ${t}`, {});
    if (tail !== '{') continue;
    const open = m.index + m[0].length - 1;
    const end = matchBrace(src, open);
    re.lastIndex = end + 1;
    // Directives say nothing about shape.
    const body = src.slice(open + 1, end).replace(/@\w+(\s*\([^)]*\))?/g, ' ');
    if (kind === 'enum') {
      for (const v of body.matchAll(/\w+/g)) out.set(`enum value ${name}.${v[0]}`, {});
      continue;
    }
    for (const f of body.matchAll(/(\w+)\s*(?:\(([^)]*)\))?\s*:\s*([[\]\w!]+)(\s*=)?/g)) {
      // What a client sends (input fields, arguments) is required when non-null with no default; what it
      // receives (output fields) may gain a non-null but never lose it.
      if (kind === 'input') out.set(`${name}.${f[1]}`, { type: f[3], required: f[3].endsWith('!') && !f[4], dir: 'in' });
      else out.set(`${name}.${f[1]}`, { type: f[3].replace(/!$/, ''), required: f[3].endsWith('!'), dir: 'out' });
      for (const a of (f[2] ?? '').matchAll(/(\w+)\s*:\s*([[\]\w!]+)(\s*=)?/g)) out.set(`${name}.${f[1]}(${a[1]})`, { type: a[2], required: a[2].endsWith('!') && !a[3], dir: 'in' });
    }
  }
  return out;
}

/** The surface of one version of a contract file; throws when it does not parse. */
export function contractSurface(format, path, text) {
  return format === 'proto' ? protoSurface(text) : format === 'graphql' ? graphqlSurface(text) : documentSurface(path, text);
}

// A renamed path template variable (`{id}` to `{petId}`) is the same path to a client.
const byPath = (surface) => new Map([...surface].map(([k, v]) => [k.replace(/\{[^}]*\}/g, '{}'), [k, v]]));

/** What `after` breaks for a consumer of `before`, one line per change. */
export function breakingChanges(before, after) {
  const out = [];
  const was = byPath(before);
  const now = byPath(after);
  for (const [n, [k, b]] of was) {
    const a = now.get(n)?.[1];
    if (!a) out.push(`removed ${k}`);
    else {
      if (b.type && a.type !== b.type) out.push(`${k}: type ${b.type} → ${a.type || '(none)'}`);
      if (b.dir !== 'out' && !b.required && a.required) out.push(`${k}: optional → required`);
      if (b.dir !== 'in' && b.required && !a.required) out.push(`${k}: required → optional`);
    }
  }
  for (const [n, [k, a]] of now) if (a.dir !== 'out' && a.required && !was.has(n)) out.push(`${k}: new required element`);
  return out;
}
