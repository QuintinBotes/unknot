// A small parser for local declarations, arithmetic expressions and a final return. It consumes
// complete statements. Unsupported syntax cannot disappear between two recognised expressions.
import { FLOW_LIMIT } from '../../../runtime/graph/extraction-region.mjs';

const arithmetic = new Set(['+', '-', '*', '/', '%']);
const identifier = (t) => t?.t === 'id' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t.v);
const reserved = new Set(['this', 'super', 'new', 'await', 'yield', 'delete', 'typeof', 'void', 'arguments', 'eval']);
const number = (t) => t?.t === 'num' && /^(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0[xX][\da-fA-F]+)$/.test(t.v);

export function statementFlow(tokens, match, fn) {
  const open = fn._bodyStart;
  const close = match[open];
  if (tokens[open]?.v !== '{' || !(close > open)) return { reason: 'No complete statement body was parsed.' };
  if (close - open > 4096) return { reason: 'The function exceeds the statement parser token limit.' };
  const parameters = fn.param_names;
  const locals = new Set(parameters);
  const numeric = new Set();
  const statements = [];
  let i = open + 1;
  const take = (value) => i < close && ['p', 'id'].includes(tokens[i].t) && tokens[i].v === value && tokens[i++];

  // A throwing type guard establishes an exact primitive on the path reaching the calculation.
  // The throwing branch and its guard are outside every candidate.
  function numberGuard(reads) {
    if (!take('(')) return false;
    do {
      if (!take('typeof')) return false;
      const name = tokens[i++];
      if (!identifier(name) || !locals.has(name.v) || !take('!==') || tokens[i].t !== 'str' || tokens[i].v !== 'number') return false;
      i++;
      reads.push(name.v);
    } while (take('||'));
    if (!take(')')) return false;
    const block = take('{');
    if (!take('throw') || tokens[i].l !== tokens[i - 1].l) return false;
    if (tokens[i].t === 'str') i++;
    else if (take('new') && identifier(tokens[i]) && tokens[i + 1].v === '(') {
      // Regardless of what constructing the error does, this branch cannot fall through.
      i++;
      const end = match[i];
      if (!(end > i && end < close)) return false;
      i = end + 1;
    } else return false;
    take(';');
    if (block && !take('}')) return false;
    for (const name of reads) numeric.add(name);
    return true;
  }

  // Recognise a complete arithmetic expression. Precedence does not change the set of binding
  // reads or the primitive result of these operators. Parentheses must balance within the row.
  function expression(reads) {
    let depth = 0, operand = true, primitive = true, operated = false;
    while (i < close) {
      const t = tokens[i];
      if (operand) {
        if (take('(')) { depth++; continue; }
        if (number(t)) i++;
        else if (identifier(t) && !reserved.has(t.v)) {
          reads.push(t.v);
          primitive &&= numeric.has(t.v);
          i++;
        } else return { reason: 'An expression has an unresolved effect or binding.' };
        operand = false;
      } else if (depth && take(')')) depth--;
      else if (t.t === 'p' && arithmetic.has(t.v)) { operated = true; operand = true; i++; }
      else break;
    }
    const next = tokens[i];
    const terminates = (next.t === 'p' && [';', '}'].includes(next.v)) ||
      (next.t === 'id' && ['const', 'let', 'return'].includes(next.v) && next.l > tokens[i - 1].l);
    if (operand || depth || !terminates) return { reason: 'A call, member access or unsupported expression has unresolved effects.' };
    if (operated && !primitive) return { reason: 'Arithmetic may invoke object coercion on an input of unknown type.' };
    return { primitive };
  }

  while (i < close) {
    const start = tokens[i].l;
    let write = null, exit = 'next';
    const reads = [];
    if (take('if')) {
      exit = 'guard';
      if (statements.some((s) => s.write) || !numberGuard(reads)) return { reason: 'A conditional or early exit has unresolved control flow.' };
    } else {
      if (take('const') || take('let')) {
        const name = tokens[i++];
        if (!identifier(name) || reserved.has(name.v) || locals.has(name.v) || !take('=')) return { reason: 'The declaration does not introduce one distinct local binding.' };
        write = name.v;
      } else if (take('return')) {
        exit = 'return';
        if (tokens[i].l !== start) return { reason: 'A line break ends the return statement.' };
      } else {
        const first = tokens[i].v;
        if (['try', 'finally', 'throw', 'for', 'while', 'break', 'continue', 'switch'].includes(first)) return { reason: 'A control transfer or cleanup boundary crosses the function body.' };
        return { reason: 'A call, possible alias mutation or unsupported statement has unresolved effects.' };
      }
      const result = expression(reads);
      if (result.reason) return result;
      if (write) {
        locals.add(write);
        if (result.primitive) numeric.add(write);
      }
      take(';');
    }
    const end = tokens[i - 1].l;
    if (start === tokens[open].l || end === tokens[close].l) return { reason: 'A statement shares a source line with its function boundary.' };
    statements.push({ start, end, reads, write, exit, effect: 'local' });
    if (statements.length > FLOW_LIMIT) return { reason: 'The function exceeds the statement analysis limit.' };
  }
  return { parameters, statements };
}
