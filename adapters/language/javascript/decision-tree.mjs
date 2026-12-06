// A trained decision tree emitted as code (#599): one long function of nested `if (input[13] > 1e-35) {`
// with literal leaves. Nobody edits it by hand, so size and nesting advice does not apply. Recognised
// when the function is over 1,000 lines, every `if` compares an indexed input with a number, and more
// than 90% of its statements are `if`, `else`, or a return or assignment of a literal.

const MIN_LINES = 1000;
const SHARE = 0.9;
const CMP = new Set(['<', '<=', '>', '>=', '==', '===', '!=', '!==']);
const WORDS = new Set(['true', 'false', 'null', 'undefined']);
const ASSIGN = new Set(['=', '+=', '-=', '*=']);

/** Whether function `fn` (a structure.mjs record) is a generated decision tree. */
export function isDecisionTree(tokens, match, fn) {
  if (!(fn.lines > MIN_LINES)) return false;
  const open = fn._bodyStart;
  const close = match[open];
  if (tokens[open]?.v !== '{' || !(close > open)) return false;
  const is = (k, v) => tokens[k]?.v === v && (tokens[k].t === 'p' || tokens[k].t === 'id');
  // Index after a number at `k` (an optional sign, then a numeric literal), else -1.
  const number = (k) => {
    const j = is(k, '-') || is(k, '+') ? k + 1 : k;
    return tokens[j]?.t === 'num' ? j + 1 : -1;
  };
  // Index after a literal at `k`: a number, string, true/false/null/undefined, or an array of them; else -1.
  const literal = (k) => {
    const t = tokens[k];
    if (t?.t === 'str' || (t?.t === 'id' && WORDS.has(t.v))) return k + 1;
    if (is(k, '[') && match[k] > k) {
      for (let j = k + 1; j < match[k]; j++) if (!(is(j, ',') || is(j, '-') || tokens[j].t === 'num' || tokens[j].t === 'str')) return -1;
      return match[k] + 1;
    }
    return number(k);
  };
  // `( x[<int>] <op> <number> )` at `k`.
  const condition = (k) => {
    if (!is(k, '(') || tokens[k + 1]?.t !== 'id' || !is(k + 2, '[') || number(k + 3) !== k + 4 || !is(k + 4, ']') || !CMP.has(tokens[k + 5]?.v)) return false;
    const end = number(k + 6);
    return end > 0 && match[k] === end;
  };
  // Whether the statement at `k` is `return <literal>` or `[let|const|var] x[[<int>]] = <literal>`, ending at `j`.
  const plain = (k, j) => {
    if (is(k, 'return')) return literal(k + 1) === j;
    if (is(k, 'let') || is(k, 'const') || is(k, 'var')) k++;
    if (tokens[k]?.t !== 'id') return false;
    k++;
    if (is(k, '[') && match[k] > k) k = match[k] + 1;
    return ASSIGN.has(tokens[k]?.v) && literal(k + 1) === j;
  };
  let total = 0;
  let trivial = 0;
  for (let i = open + 1; i < close;) {
    if (is(i, '{') || is(i, '}')) { i++; continue; }
    total++;
    if (is(i, 'else')) { trivial++; i++; continue; }
    if (is(i, 'if')) {
      if (!condition(i + 1)) return false;
      trivial++;
      i = match[i + 1] + 1;
      continue;
    }
    // Any other statement runs to the next `;` at its depth, or to the `}` that closes its block.
    let j = i;
    while (j < close && !is(j, ';') && !is(j, '}')) j = (is(j, '(') || is(j, '[') || is(j, '{')) && match[j] > j ? match[j] + 1 : j + 1;
    if (plain(i, j)) trivial++;
    i = is(j, ';') ? j + 1 : Math.max(j, i + 1);
  }
  return total > 0 && trivial > SHARE * total;
}
