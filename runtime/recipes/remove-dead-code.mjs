// Built-in transform recipe for code.remove-dead-code (#530): delete named top-level functions or
// classes from one JavaScript, TypeScript or Python file, or the whole file when no name is given.
// It reads the file with Unknot's own adapters (no dependencies) and refuses, exit 2, whatever it
// cannot remove exactly: a name it cannot find once, a declaration sharing a line with other code,
// a multi-binding declaration, or a name the file still uses after the removal (in code or, in Python,
// an f-string or a string that is the name or a dotted path to it). A licence, copyright or
// top-of-file comment header always stays.
//
//   node remove-dead-code.mjs <file> [name ...]

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tokenize } from '../../adapters/language/javascript/tokenizer.mjs';
import { buildMatch } from '../../adapters/language/javascript/tokutil.mjs';
import { analyze } from '../../adapters/language/javascript/structure.mjs';
import { lexicalAnalyze, scan } from '../../adapters/language/python/lexical.mjs';
import { LANGUAGE_IDS, languageForPath } from '../graph/languages.mjs';

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };
const MODIFIERS = new Set(['export', 'default', 'declare', 'abstract', 'async']);
// A Python string that is the name, or a dotted path through it, looks it up (`__all__`, `getattr`, "pkg.mod.name").
// Names are validated identifiers, but JavaScript allows `$`, a regex anchor.
const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pathTo = (name) => new RegExp(`^(?:\\w+[.:])*${escape(name)}(?:[.:]\\w+)*$`);

/** Line ranges [first, last] (1-based, inclusive) of each named declaration in a JS/TS file. */
function jsRanges(path, text, names) {
  const ts = languageForPath(path)?.id === LANGUAGE_IDS.TYPESCRIPT;
  const { tokens, n, issues } = tokenize(text, { ts });
  const { match, bad } = buildMatch(tokens, n);
  if (issues.length || bad) refuse(`${path} does not tokenize cleanly`);
  const { functions, classes } = analyze(tokens, n, match, { ts });
  const decls = [...functions.filter((f) => f.type === 'function' && !f.parent), ...classes.filter((c) => !c.parent)];
  const end = (t) => t.e ?? t.l;
  const ranges = names.map((name) => {
    const hits = decls.filter((d) => d.qname === name);
    if (hits.length !== 1) refuse(`${path}: ${hits.length ? 'more than one' : 'no'} top-level function or class named ${name}`);
    const d = hits[0];
    const first = Math.min(d.start_line, ...(d.decorators ?? []).map((x) => x.line).filter(Number.isInteger));
    const last = d.end_line;
    const i0 = tokens.findIndex((t, i) => i < n && t.l >= first);
    let i1 = i0;
    while (i1 + 1 < n && end(tokens[i1 + 1]) <= last) i1++;
    // The declaration owns its lines: nothing before it on its first line, nothing after it on its last.
    if ((i0 > 0 && end(tokens[i0 - 1]) >= first) || (i1 + 1 < n && tokens[i1 + 1].l <= last)) refuse(`${path}:${first}: ${name} shares a line with other code`);
    let i = i0;
    while (tokens[i].t === 'p' && tokens[i].v === '@') { // decorators
      i += 2;
      while (tokens[i].t === 'p' && tokens[i].v === '.' && tokens[i + 1].t === 'id') i += 2;
      if (tokens[i].t === 'p' && tokens[i].v === '(') i = match[i] + 1;
    }
    while (tokens[i].t === 'id' && MODIFIERS.has(tokens[i].v)) i++;
    const keyword = tokens[i].v;
    if (!['function', 'class', 'const', 'let', 'var'].includes(keyword) || tokens[i].t !== 'id') refuse(`${path}:${first}: ${name} is not a plain declaration`);
    i++;
    if (tokens[i].t === 'p' && tokens[i].v === '*') i++;
    if (tokens[i].t !== 'id' || tokens[i].v !== name) refuse(`${path}:${first}: ${name} is not a plain declaration`);
    // One declaration, one binding: no second statement or declarator at the top level of the range.
    for (let j = i + 1; j <= i1; j++) {
      const t = tokens[j];
      if (t.t === 'p' && ['(', '[', '{'].includes(t.v)) { j = match[j]; continue; }
      if (t.t === 'p' && (t.v === ',' || (t.v === ';' && j !== i1))) refuse(`${path}:${first}: ${name} is not the only declaration on its lines`);
    }
    // A comment directly above goes with it, never a line that holds code.
    return { name, first, last, from: i0, to: i1, floor: i0 > 0 ? end(tokens[i0 - 1]) : 0, comment: /^\s*(?:\/\/|\/\*|\*)/ };
  });
  for (let j = 0; j < n; j++) {
    const t = tokens[j];
    if (t.t !== 'id' || !names.includes(t.v) || ranges.some((r) => j >= r.from && j <= r.to)) continue;
    if (!(j > 0 && tokens[j - 1].t === 'p' && ['.', '?.'].includes(tokens[j - 1].v))) refuse(`${path}:${t.l}: ${t.v} is still referenced`);
  }
  return ranges;
}

/** The same for a Python file, from the adapter's lexical reader. */
function pyRanges(path, text, names) {
  const { functions, classes } = lexicalAnalyze(path, text);
  const lines = text.split('\n');
  const ranges = names.map((name) => {
    const hits = [...functions.filter((f) => !f.parent), ...classes.filter((c) => !c.parent)].filter((d) => d.name === name);
    if (hits.length !== 1) refuse(`${path}: ${hits.length ? 'more than one' : 'no'} top-level function or class named ${name}`);
    const d = hits[0];
    const first = Math.min(d.start_line, ...(d.decorators ?? []).map((x) => x.line).filter(Number.isInteger));
    if (!/^(?:@|def\s|async\s+def\s|class\s)/.test(lines[first - 1])) refuse(`${path}:${first}: ${name} is not a top-level declaration`);
    return { name, first, last: d.end_line, floor: 0, comment: /^#(?!!)/ };
  });
  // Logical lines from the adapter's scanner: comments dropped and string contents blanked, so a `#`
  // inside a string cannot hide the code after it. An f-string runs code, and a string naming it is a
  // lookup: both count as references.
  for (const l of scan(text).lines) {
    if (ranges.some((r) => l.line >= r.first && l.line <= r.last)) continue;
    for (const name of names) {
      const word = new RegExp(`(?<![\\w.])${escape(name)}\\b`);
      if (word.test(l.code) || l.strings.some((s) => pathTo(name).test(s.value) || (s.f && word.test(s.value)))) refuse(`${path}:${l.line}: ${name} is still referenced`);
    }
  }
  return ranges;
}

/** Remove the ranges, the comment block directly above each, and one blank line they leave doubled. */
export function removeRanges(text, ranges) {
  const lines = text.split('\n');
  const drop = new Set();
  for (const { first, last, floor, comment } of ranges) {
    let top = first;
    while (top - 1 > floor && comment.test(lines[top - 2]) && !drop.has(top - 1)) top--;
    // A file header (licence, copyright, encoding) stays even when it sits directly on the declaration.
    const header = top === 1 || /^#!/.test(lines[top - 2] ?? '') || lines.slice(top - 1, first - 1).some((l) => /SPDX|copyright|licen[cs]e|\(c\)/i.test(l));
    if (top < first && header) top = first;
    for (let k = top; k <= last; k++) drop.add(k);
    // Keep the wider of the blank runs around the removal, not both (none at the top of the file).
    let above = 0;
    while (top - 1 - above >= 1 && lines[top - 2 - above].trim() === '') above++;
    for (let k = last + 1, n = top === 1 ? Infinity : above; n > 0 && k < lines.length && lines[k - 1].trim() === ''; k++, n--) drop.add(k);
  }
  const out = lines.filter((_, k) => !drop.has(k + 1)).join('\n');
  return text.endsWith('\n') && !text.endsWith('\n\n') ? out.replace(/\n+$/, '\n') : out;
}

export function removeDeadCode(path, text, names) {
  for (const name of names) if (!/^[A-Za-z_$][\w$]*$/.test(name)) refuse(`${JSON.stringify(name)} is not a declaration name`);
  const id = languageForPath(path)?.id;
  if (id === LANGUAGE_IDS.JAVASCRIPT || id === LANGUAGE_IDS.TYPESCRIPT) return removeRanges(text, jsRanges(path, text, names));
  if (id === LANGUAGE_IDS.PYTHON) return removeRanges(text, pyRanges(path, text, names));
  return refuse(`${path}: only JavaScript, TypeScript and Python declarations can be removed`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [path, ...names] = process.argv.slice(2);
  try {
    if (!path) refuse('usage: remove-dead-code.mjs <file> [name ...]');
    if (!names.length) rmSync(path);
    else writeFileSync(path, removeDeadCode(path, readFileSync(path, 'utf8'), names));
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    process.stderr.write(`remove-dead-code: ${err.message}\n`);
    process.exitCode = 2;
  }
}
