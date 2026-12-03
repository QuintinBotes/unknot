// Switches over a type code (#562): each `switch (x) { case A.B: ... }` statement and each C#
// `x switch { A.B => ... }` expression, with the enum its labels name (`on`) or, for literal and bare
// labels, none. `code.repeated-switch` compares them across a repository. Reads the generic lexer's
// output: `code` has strings and comments blanked, `text` keeps the literals at the same offsets.

const OPEN = { '(': ')', '{': '}', '[': ']' };
const QUALIFIED = /^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/;
const LITERAL = /^(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|-?\d[\w.]*|[A-Za-z_]\w*)$/;

/** The offset of the bracket closing the one at `open`, or -1. */
function closing(code, open) {
  const stack = [];
  for (let k = open; k < code.length; k++) {
    const c = code[k];
    if (OPEN[c]) stack.push(OPEN[c]);
    else if (c === ')' || c === '}' || c === ']') {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return k;
    }
  }
  return -1;
}

/** Split `code[from, to)` at `sep` (a regex matching at a position) outside brackets: [start, end] pairs. */
function topLevel(code, from, to, sep) {
  const parts = [];
  let depth = 0;
  let start = from;
  for (let k = from; k < to; k++) {
    const c = code[k];
    if (OPEN[c]) depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (!depth) {
      sep.lastIndex = k;
      const m = sep.exec(code);
      if (m) {
        parts.push([start, k]);
        start = k + m[0].length;
        k = start - 1;
      }
    }
  }
  parts.push([start, to]);
  return parts;
}

/** `{ on, labels }` from label texts: `on` is the enum most labels qualify, else null with the raw labels. */
function labelled(texts) {
  const heads = [];
  for (const t of texts) {
    for (const one of t.split(/\s+or\s+|\s*\|\|\s*/)) {
      const s = one.replace(/\s+when\s[\s\S]*$/, '').trim().replace(/^(['"`])(.*)\1$/, '"$2"');
      if (s && s !== '_' && s !== 'default') heads.push(s);
    }
  }
  const byOn = new Map();
  for (const h of heads) {
    const m = QUALIFIED.exec(h);
    if (m) (byOn.get(m[1]) ?? byOn.set(m[1], new Set()).get(m[1])).add(m[2]);
  }
  const [on, labels] = [...byOn].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))[0] ?? [];
  if (on && labels.size * 2 >= heads.length) return { on, labels: [...labels].sort() };
  // Literal or bare labels only: a type pattern (`case Foo f:`) or an expression is not a tag.
  if (!heads.length || !heads.every((h) => LITERAL.test(h))) return null;
  return { on: null, labels: [...new Set(heads)].sort() };
}

/**
 * The switches in a lexed file: `[{ line, on, labels }]` (1-based line of the `switch` keyword),
 * each with at least two labels. `default` and the discard arm are not labels.
 */
export function switchSites({ code, text, lineOf }) {
  const out = [];
  const re = /\bswitch\s*([({])/g;
  for (let m; (m = re.exec(code));) {
    let open = m.index + m[0].length - 1;
    const expression = code[open] === '{';
    if (!expression) {
      const c = closing(code, open);
      if (c < 0) continue;
      open = c + 1;
      while (/\s/.test(code[open] ?? '')) open++;
      if (code[open] !== '{') continue;
    }
    const close = closing(code, open);
    if (close < 0) continue;
    const texts = [];
    if (expression) {
      // C# arms: `head => value`, separated by commas.
      for (const [a, b] of topLevel(code, open + 1, close, /,/y)) {
        const arrow = code.indexOf('=>', a);
        if (arrow >= 0 && arrow < b) texts.push(text.slice(a, arrow));
      }
    } else {
      // `case <label>:` (or Java's `case <label> ->`) at the top level of the body (a nested switch's cases sit inside its braces).
      const caseRe = /\bcase\b/y;
      for (const [a, b] of topLevel(code, open + 1, close, caseRe).slice(1)) {
        const colon = topLevel(code, a, b, /:(?!:)|->/y)[0][1];
        texts.push(text.slice(a, colon));
      }
    }
    const site = labelled(texts);
    if (site && site.labels.length >= 2) out.push({ line: lineOf(m.index), ...site });
  }
  return out;
}
