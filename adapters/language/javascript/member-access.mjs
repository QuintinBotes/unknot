// Per-method member access: the own members a method reads or writes through `this`, and the
// members it reads or writes through a parameter typed with a class name (`o: Order` then `o.total`).
// Feeds the large-class split and the feature-envy detector (runtime/diagnose/detectors/local.mjs).

const WRITE = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '++', '--']);
const MAX = 60;
const isP = (t, v) => t?.t === 'p' && t.v === v;
const sorted = (s) => [...s].sort().slice(0, MAX);

/** `name: Type` parameters (also `name?: Type`, `Type | null`), by parameter name. */
function paramTypes(tokens, match, open) {
  const out = new Map();
  if (open == null || !isP(tokens[open], '(')) return out;
  const close = match[open];
  for (let k = open + 1; k < close; k++) {
    const t = tokens[k];
    if (t.t === 'p' && ['(', '[', '{'].includes(t.v) && match[k] > k) { k = match[k]; continue; }
    if (t.t !== 'id' || !(k === open + 1 || isP(tokens[k - 1], ','))) continue;
    let j = k + 1;
    if (isP(tokens[j], '?')) j++;
    const type = tokens[j + 1];
    if (!isP(tokens[j], ':') || type?.t !== 'id' || !/^[A-Z]/.test(type.v)) continue;
    let after = j + 2;
    if (isP(tokens[after], '|') && ['null', 'undefined'].includes(tokens[after + 1]?.v)) after += 2;
    if ([',', ')', '='].some((v) => isP(tokens[after], v))) out.set(t.v, type.v);
  }
  return out;
}

/** `{ reads, writes, foreign: { Type: [members] } }` for one method, or null when it touches nothing. */
export function memberAccess(tokens, match, fn) {
  const open = fn._bodyStart;
  if (open == null || !isP(tokens[open], '{') || !(match[open] > open)) return null;
  const typed = paramTypes(tokens, match, fn._paramOpen);
  const reads = new Set();
  const writes = new Set();
  const foreign = new Map();
  for (let k = open + 1, end = match[open] - 2; k < end; k++) {
    const t = tokens[k];
    if (t.t !== 'id' || !(isP(tokens[k + 1], '.') || isP(tokens[k + 1], '?.')) || tokens[k + 2].t !== 'id') continue;
    if (isP(tokens[k - 1], '.') || isP(tokens[k - 1], '?.')) continue;
    const member = tokens[k + 2].v;
    const next = tokens[k + 3];
    if (t.v === 'this') (next.t === 'p' && WRITE.has(next.v) ? writes : reads).add(member);
    else if (typed.has(t.v) && !isP(next, '(')) {
      const type = typed.get(t.v);
      if (!foreign.has(type)) foreign.set(type, new Set());
      foreign.get(type).add(member);
    }
  }
  if (!reads.size && !writes.size && !foreign.size) return null;
  return {
    ...(reads.size && { reads: sorted(reads) }),
    ...(writes.size && { writes: sorted(writes) }),
    ...(foreign.size && { foreign: Object.fromEntries([...foreign].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) }),
  };
}
