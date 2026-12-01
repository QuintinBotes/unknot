import { readFileSync } from 'node:fs';
import { resolveInside } from '../../../runtime/core/paths.mjs';
import { LANGUAGE_IDS } from '../../../runtime/graph/languages.mjs';
import { lex } from '../../language/generic/lexer.mjs';
import { analyze, csharpEnumMembers, csharpMemberDeclarations, matchPairs } from '../../language/generic/structure.mjs';
import { descriptors } from './symbols.mjs';

const key = (namespace, parts) => JSON.stringify([namespace, parts]);
// The lexical scan names constructors `<ctor>`; scip-dotnet names them `.ctor` / `.cctor`.
const part = ({ name, suffix }) => [name === '.ctor' || name === '.cctor' ? '<ctor>' : name, suffix];

function csharpMatcher(root, path) {
  let text;
  try { text = readFileSync(resolveInside(root, path).real, 'utf8'); }
  catch { return () => false; }
  const lx = lex(text, LANGUAGE_IDS.CSHARP);
  const structure = analyze(lx, LANGUAGE_IDS.CSHARP);
  structure.brackets = matchPairs(lx.code, 91, 93);
  const names = new Set();
  const scopes = [];
  for (const t of structure.types) {
    while (scopes.length && scopes.at(-1).type.end <= t.start) scopes.pop();
    const parents = scopes.at(-1)?.parts ?? [[]];
    // scip-dotnet leaves out a generic type's arity; other indexers write it.
    const spellings = t.csArity ? [t.name, `${t.name}\`${t.csArity}`] : [t.name];
    const types = parents.flatMap((parent) => spellings.map((name) => [...parent, [name, 'type']]));
    scopes.push({ type: t, parts: types });
    const members = t.typeKind === 'enum' ? csharpEnumMembers(lx.code, structure, t) : csharpMemberDeclarations(lx.code, structure, t);
    const segments = (t.csNamespace ?? '').split('.');
    for (const own of types) {
      for (const parts of [own, ...members.map((member) => [...own, member])]) {
        // scip-dotnet names only the innermost segment of a namespace.
        for (let i = 0; i < segments.length; i++) names.add(key(segments.slice(i).join('.'), parts));
      }
    }
  }
  return (symbol) => {
    const parts = descriptors(symbol);
    if (!parts) return false;
    const namespace = parts.filter((d) => d.suffix === 'namespace').map((d) => d.name).join('.');
    return names.has(key(namespace, parts.filter((d) => d.suffix !== 'namespace').map(part)));
  };
}

/** Match indexed definitions only against declarations in the same file. */
export function declarationMatcher(root, path, facts = []) {
  const language = facts.find((f) => f.kind === 'node' && f.type === 'module')?.attrs.language;
  if (language === LANGUAGE_IDS.CSHARP) return csharpMatcher(root, path);
  const names = new Set();
  for (const f of facts) {
    if (f.kind !== 'node') continue;
    if (f.type === 'class' || f.type === 'interface' || f.type === 'type') names.add(key(null, [[f.name, 'type']]));
    if (f.type === 'method' || f.type === 'function') {
      const owner = f.attrs.owner ?? f.attrs.class;
      const name = owner && f.name.startsWith(`${owner}.`) ? f.name.slice(owner.length + 1) : f.name;
      names.add(key(null, [...(owner ? [[owner, 'type']] : []), [name, 'method']]));
    }
  }
  return (symbol) => {
    const parts = descriptors(symbol);
    return Boolean(parts && names.has(key(null, parts.filter((d) => d.suffix !== 'namespace').map(part))));
  };
}
