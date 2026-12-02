// Removed public declarations, read lexically, for languages whose public surface the graph does
// not model (#500); the language registry says which rule applies. The rule errs towards asking a
// person: it never says a public API is unchanged.

import { publicSurfaceRule } from '../graph/languages.mjs';

/** Whether the derived public_surface records this language's public API (the registry says). */
export const modelled = (language) => publicSurfaceRule(language) === 'modelled';

/** Old-side line numbers of the lines a unified diff removes, per file path (`b/` side). */
export function removedLines(patch) {
  const out = new Map();
  let path = null;
  let old = 0;
  for (const line of String(patch ?? '').split('\n')) {
    const file = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (file) {
      path = file[1];
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) {
      old = Number(hunk[1]);
      continue;
    }
    if (!path || !old || line.startsWith('---') || line.startsWith('+++')) continue;
    if (line.startsWith('-')) {
      (out.get(path) ?? out.set(path, []).get(path)).push(old);
      old++;
    } else if (line.startsWith(' ')) old++;
  }
  return out;
}

/**
 * For each line of `text` (C#, Java, Kotlin): whether it declares public API: a public or
 * protected declaration, a member inside an interface body (implicitly public), or a line of a
 * public signature's parameter list.
 */
function bracedPublicLines(text) {
  const lines = text.split('\n');
  const flags = new Array(lines.length).fill(false);
  const stack = []; // per open brace: 'interface' | 'other'
  let pendingInterface = false;
  let signatureDepth = 0; // open parentheses of a public signature still being read
  for (let i = 0; i < lines.length; i++) {
    const code = lines[i].replace(/\/\/.*$/, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const trimmed = code.trim();
    const inInterface = stack.at(-1) === 'interface';
    const publicDecl = /^(?:\[[^\]]*\]\s*)*(?:public|protected)\b/.test(trimmed);
    if (signatureDepth > 0) flags[i] = trimmed.length > 0;
    if (publicDecl || (inInterface && trimmed && !/^[{}]+$/.test(trimmed))) flags[i] = true;
    if (publicDecl && /\(/.test(code)) {
      const opens = (code.match(/\(/g) ?? []).length - (code.match(/\)/g) ?? []).length;
      if (opens > 0) signatureDepth = opens;
    } else if (signatureDepth > 0) {
      signatureDepth += (code.match(/\(/g) ?? []).length - (code.match(/\)/g) ?? []).length;
      if (signatureDepth < 0) signatureDepth = 0;
    }
    if (/\binterface\s+\w+/.test(code)) pendingInterface = true;
    for (const ch of code) {
      if (ch === '{') {
        stack.push(pendingInterface ? 'interface' : 'other');
        pendingInterface = false;
      } else if (ch === '}') stack.pop();
    }
  }
  return flags;
}

const GO_EXPORTED = /^\s*(?:func(?:\s*\([^)]*\))?\s+[A-Z]|type\s+[A-Z]|var\s+[A-Z]|const\s+[A-Z]|[A-Z]\w*\s+\S)/;

/**
 * Removed lines of `path` that declare public API, as `{ line, text }`, or null when the
 * language is not one this rule reads (the caller then treats any removal as unjudged).
 */
export function removedPublic(language, beforeText, removed) {
  const lines = String(beforeText ?? '').split('\n');
  let isPublic;
  const rule = publicSurfaceRule(language);
  if (rule === 'braced') {
    const flags = bracedPublicLines(beforeText ?? '');
    isPublic = (n) => flags[n - 1];
  } else if (rule === 'capitalised') isPublic = (n) => GO_EXPORTED.test(lines[n - 1] ?? '');
  else if (rule === 'pub') isPublic = (n) => /^\s*pub\b/.test(lines[n - 1] ?? '');
  else if (rule === 'public') isPublic = (n) => /\bpublic\b/.test(lines[n - 1] ?? '');
  else return null;
  return removed.filter(isPublic).map((n) => ({ line: n, text: (lines[n - 1] ?? '').trim() }));
}
