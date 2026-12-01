import { nodeFact, edgeFact } from '../../../runtime/graph/facts.mjs';
import { parseArgs } from '../http-ops.mjs';

const attributeName = (name) => name.replace(/^global::/, '').replace(/Attribute$/, '');
const teamId = /^(?:@[\w.-]+\/[\w.-]+|[\w.-]+(?:\/[\w.-]+)?)$/;
const literal = /^"([^"\\\r\n]*)"$/;

/** Match configured C# attributes by name, then read one literal or mapped argument. */
export function teamReader(rules) {
  return (markers) => {
    const teams = new Map();
    for (const { name, args, line } of markers) {
      const qualified = attributeName(name);
      for (const rule of rules) {
        const wanted = attributeName(rule.name);
        // A qualified rule (`Acme.Attributes.Team`) also matches the short form written under a `using` (`[Team(...)]`).
        const short = (n) => n.split('.').at(-1);
        if (wanted !== qualified && wanted !== short(qualified) && (qualified.includes('.') || short(wanted) !== qualified)) continue;
        const argument = rule.argument ?? 0;
        const keyName = String(argument).toLowerCase();
        const raw = typeof argument === 'number' ? args.positional[argument]
          : Object.hasOwn(args.named, keyName) ? args.named[keyName] : null;
        if (!raw) continue;
        const value = literal.exec(raw)?.[1];
        const key = value ?? raw;
        // Without a map, an enum member (`PlatformTeam.HqCore`) names its team by the member (`HqCore`).
        const member = /^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)$/.exec(raw)?.[1];
        const team = rule.teams ? (Object.hasOwn(rule.teams, key) ? rule.teams[key] : null) : value ?? member;
        if (team && teamId.test(team)) teams.set(team, { name: wanted, line });
      }
    }
    return teams;
  };
}

/** Attribute objects passed directly to a Minimal API route's WithMetadata call. */
export function routeMetadata(lx, pairs, from) {
  const markers = [];
  const next = /\s*\.\s*(\w+)\s*\(/y;
  const attribute = /^\s*new\s+((?:global::)?[\w.]+)\s*\(/;
  next.lastIndex = from;
  let call;
  while ((call = next.exec(lx.code))) {
    const open = next.lastIndex - 1;
    const close = pairs[open];
    if (close < 0) break;
    next.lastIndex = close + 1;
    if (call[1] !== 'WithMetadata') continue;
    // Keep the new-expression offset in the original file so the edge cites the metadata.
    let start = open + 1;
    let depth = 0;
    for (let i = start; i <= close; i++) {
      const ch = lx.code[i];
      if (ch === '(' && pairs[i] > i) i = pairs[i];
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth--;
      else if (!depth && (ch === ',' || i === close)) {
        const m = attribute.exec(lx.code.slice(start, i));
        if (m) {
          const argOpen = start + m[0].length - 1;
          const argClose = pairs[argOpen];
          if (argClose > argOpen && !lx.code.slice(argClose + 1, i).trim()) {
            markers.push({ name: m[1], args: parseArgs(lx.plain.slice(argOpen + 1, argClose)), line: lx.lineOf(start + m[0].indexOf('new')) });
          }
        }
        start = i + 1;
      }
    }
  }
  return markers;
}

export function teamFacts(id, teams, source) {
  const facts = [];
  for (const [team, { name, line }] of teams) {
    const provenance = source(line);
    facts.push(nodeFact('team', team, { name: team }, provenance));
    facts.push(edgeFact('OWNED_BY', id, `team:${team}`, { source: 'attribute', attribute: name }, provenance));
  }
  return facts;
}
