// Built-in breaking-change diff between two versions of one contract file (#535). Each version
// is read into a surface (a map from a named element to its type and required-ness): operations,
// channels, RPCs, messages, fields, parameters and enum values. A removed element, a changed type,
// an optional element made required and a new required one break consumers. Conservative: a
// response field that becomes required is reported too, and a person or a configured tool settles it.

import { parseYAML } from '../../runtime/core/yaml.mjs';
import { asArray, blank, isObj, matchBrace } from './util.mjs';
import { METHODS } from './structured.mjs';

/** 'openapi' | 'asyncapi' | 'proto' | 'graphql' | null. Documents are told by content, as the adapter does; `read` returns it. */
export function contractFormat(path, read = () => null) {
  if (path.endsWith('.proto')) return 'proto';
  if (/\.(graphql|gql|graphqls)$/.test(path)) return 'graphql';
  if (!/\.(ya?ml|json)$/.test(path)) return null;
  const m = /^[\s{]*["']?(openapi|swagger|asyncapi)["']?\s*:/m.exec(read() ?? '');
  return m ? (m[1] === 'asyncapi' ? 'asyncapi' : 'openapi') : null;
}

const typeOf = (s) => (!isObj(s) ? '' : s.$ref ?? [s.type, s.format].flat().filter(Boolean).join(' ') + (s.items ? `<${typeOf(s.items)}>` : ''));

function documentSurface(path, text) {
  const doc = path.endsWith('.json') ? JSON.parse(text) : parseYAML(text, { filename: path });
  const out = new Map();
  if (!isObj(doc)) return out;
  for (const [p, item] of Object.entries(isObj(doc.paths) ? doc.paths : {})) {
    for (const m of METHODS) {
      if (!isObj(item?.[m])) continue;
      const op = `${m.toUpperCase()} ${p}`;
      out.set(op, {});
      for (const prm of [...asArray(item.parameters), ...asArray(item[m].parameters)]) {
        if (isObj(prm) && prm.name) out.set(`${op} parameter ${prm.in}.${prm.name}`, { type: typeOf(prm.schema ?? prm), required: prm.required === true });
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
      for (const [name, s] of Object.entries(node.properties)) out.set([...at, 'properties', name].join('.'), { type: typeOf(s), required: req.includes(name) });
    }
    if (Array.isArray(node.enum)) for (const v of node.enum) out.set(`${at.join('.')} enum ${JSON.stringify(v)}`, {});
    for (const [k, v] of Object.entries(node)) walk(v, [...at, k], depth + 1);
  };
  walk(doc, [], 0);
  return out;
}

const RPC = /\brpc\s+(\w+)\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?([\w.]+)\s*\)/g;
const FIELD = /^\s*(?:(optional|required|repeated)\s+)?(map\s*<[^>]+>|[\w.]+)\s+(\w+)\s*=\s*(\d+)/gm;

function protoSurface(text) {
  const out = new Map();
  // Records the blocks declared directly in `body` and returns it with them blanked out.
  const walk = (body, prefix) => {
    const re = /\b(message|enum|service)\s+(\w+)\s*\{/g;
    let own = '';
    let from = 0;
    let m;
    while ((m = re.exec(body))) {
      const open = m.index + m[0].length - 1;
      const end = matchBrace(body, open);
      const name = prefix + m[2];
      const inner = body.slice(open + 1, end);
      out.set(`${m[1]} ${name}`, {});
      if (m[1] === 'service') for (const r of inner.matchAll(RPC)) out.set(`rpc ${name}/${r[1]}`, { type: `(${r[2] ?? ''}${r[3]}) returns (${r[4] ?? ''}${r[5]})` });
      else if (m[1] === 'enum') for (const v of inner.matchAll(/^\s*(\w+)\s*=\s*(-?\w+)/gm)) { if (v[1] !== 'option') out.set(`enum value ${name}.${v[1]}`, { type: v[2] }); }
      else for (const f of walk(inner, `${name}.`).matchAll(FIELD)) out.set(`field ${name}.${f[3]}`, { type: `${f[1] ? `${f[1]} ` : ''}${f[2].replace(/\s+/g, '')} = ${f[4]}`, required: f[1] === 'required' });
      own += body.slice(from, m.index) + blank(body.slice(m.index, end + 1));
      from = end + 1;
      re.lastIndex = end + 1;
    }
    return own + body.slice(from);
  };
  walk(text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/\/\/[^\n]*/g, ''), '');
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
      // Required-ness binds only what a client sends: input fields and arguments without a default.
      out.set(`${name}.${f[1]}`, { type: f[3], required: kind === 'input' && f[3].endsWith('!') && !f[4] });
      for (const a of (f[2] ?? '').matchAll(/(\w+)\s*:\s*([[\]\w!]+)(\s*=)?/g)) out.set(`${name}.${f[1]}(${a[1]})`, { type: a[2], required: a[2].endsWith('!') && !a[3] });
    }
  }
  return out;
}

/** The surface of one version of a contract file; throws when it does not parse. */
export function contractSurface(format, path, text) {
  return format === 'proto' ? protoSurface(text) : format === 'graphql' ? graphqlSurface(text) : documentSurface(path, text);
}

/** What `after` breaks for a consumer of `before`, one line per change. */
export function breakingChanges(before, after) {
  const out = [];
  for (const [k, was] of before) {
    const now = after.get(k);
    if (!now) out.push(`removed ${k}`);
    else {
      if (was.type && now.type !== was.type) out.push(`${k}: type ${was.type} → ${now.type || '(none)'}`);
      if (!was.required && now.required) out.push(`${k}: optional → required`);
    }
  }
  for (const [k, now] of after) if (now.required && !before.has(k)) out.push(`${k}: new required element`);
  return out;
}
