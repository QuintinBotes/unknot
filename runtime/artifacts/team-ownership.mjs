// Team ownership view (#533): which team owns each component, which co-change pairs cross a
// team line (socio-technical congruence) and how much of each component only inactive authors
// know. Components are source directories; the owner is the team most of a component's modules
// are declared to (CODEOWNERS, OWNERS, catalog code roots), else its top window author, shown
// only as the `email:<hash>` pseudonym the history and ownership adapters store.

import { IdMap, plain } from './mermaid.mjs';
import { appModules, dirOf, isTestNode, tally } from './model.mjs';

const pct = (x) => `${Math.round(x * 100)}%`;

/** Directory components: deepen (to depth 4) while one directory holds more than half the modules. */
function componentsOf(mods) {
  let depth = 1;
  const key = (m, d) => dirOf(m.path).split('/').filter(Boolean).slice(0, d).join('/') || '(root)';
  const largest = (d) => Math.max(0, ...[...Map.groupBy(mods, (m) => key(m, d)).values()].map((g) => g.length));
  while (depth < 4 && largest(depth) * 2 > mods.length && largest(depth + 1) < largest(depth)) depth++;
  return { groups: Map.groupBy(mods, (m) => key(m, depth)), keyOf: (m) => key(m, depth) };
}

/** The declared owner of a module: its own OWNED_BY, else the catalog entity whose code root holds it. */
function declaredOwners(graph) {
  const roots = graph.nodes().filter((n) => typeof n.attrs?.code_root === 'string' && graph.out(n.id, 'OWNED_BY').length)
    .map((n) => ({ root: n.attrs.code_root.replace(/\/+$/, ''), owner: graph.out(n.id, 'OWNED_BY')[0].to }))
    .sort((a, b) => b.root.length - a.root.length);
  return (m) => graph.out(m.id, 'OWNED_BY')[0]?.to
    ?? roots.find((r) => m.path === r.root || m.path?.startsWith(`${r.root}/`))?.owner ?? null;
}

const top = (counts) => [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? null;

export function teamOwnership(graph, maxNodes) {
  const used = [];
  const mods = appModules(graph).filter((m) => m.path);
  const declared = declaredOwners(graph);
  const name = (id) => graph.node(id)?.name ?? id;
  // Contributor history (window authors, inactive authors) is absent without git or with module.knowledge-concentration off.
  const measured = mods.some((m) => m.attrs?.effective_contributors !== undefined || m.attrs?.inactive_contributors !== undefined);
  const compOf = new Map();
  const comps = [];
  const { groups, keyOf } = componentsOf(mods);
  // A test inside a component's directory changes with that component's owner (it is their test); tests
  // elsewhere (a top-level spec/ or tests/) are no component, so their co-change is not counted.
  for (const t of graph.nodes('module')) if (isTestNode(t) && t.path && groups.has(keyOf(t))) compOf.set(t.id, keyOf(t));
  for (const [id, list] of groups) {
    const owners = new Map();
    const authors = new Map();
    let inactive = 0;
    for (const m of list) {
      compOf.set(m.id, id);
      const o = declared(m);
      if (o) owners.set(o, (owners.get(o) ?? 0) + 1);
      const a = m.attrs ?? {};
      if (a.top_author) authors.set(a.top_author, (authors.get(a.top_author) ?? 0) + (a.window_commits ?? 0) * (a.top_author_share ?? 0));
      if (a.inactive_contributors > 0) { inactive++; used.push(m); }
    }
    const [owner, n] = top(owners) ?? [];
    const [author] = top(authors) ?? [];
    comps.push({
      component: id,
      owner: owner ? name(owner) : author ?? null,
      owner_source: owner ? 'declared' : author ? 'history' : null,
      ...(owner && { owned_modules: n }),
      modules: list.length,
      knowledge_loss: measured ? { files: inactive, of: list.length, share: +(inactive / list.length).toFixed(3) } : null,
    });
  }
  const ownerOf = new Map(comps.map((c) => [c.component, c.owner]));
  const pairs = new Map();
  for (const e of graph.edges('CO_CHANGES')) {
    const a = compOf.get(e.from);
    const b = compOf.get(e.to);
    if (!a || !b || a === b || !ownerOf.get(a) || !ownerOf.get(b) || ownerOf.get(a) === ownerOf.get(b)) continue;
    const [x, y] = [a, b].sort();
    const k = `${x}\0${y}`;
    if (!pairs.has(k)) pairs.set(k, { a: x, a_owner: ownerOf.get(x), b: y, b_owner: ownerOf.get(y), weight: 0 });
    pairs.get(k).weight += e.attrs?.shared ?? 1;
    used.push(e);
  }
  const crossing = [...pairs.values()].sort((p, q) => q.weight - p.weight || p.a.localeCompare(q.a) || p.b.localeCompare(q.b));
  comps.sort((p, q) => q.modules - p.modules || p.component.localeCompare(q.component));

  // Diagram: owners as groups, components inside, the heaviest cross-team pairs as dotted edges.
  const drawnPairs = crossing.slice(0, Math.max(1, Math.floor(maxNodes / 4)));
  const onPair = new Set(drawnPairs.flatMap((p) => [p.a, p.b]));
  const shown = [...comps.filter((c) => onPair.has(c.component)), ...comps.filter((c) => !onPair.has(c.component))].slice(0, maxNodes);
  const ids = new IdMap('n');
  const gids = new IdMap('g');
  const lines = ['flowchart LR'];
  for (const [owner, list] of Map.groupBy(shown, (c) => c.owner ?? 'No owner evidence')) {
    lines.push(`  subgraph ${gids.get(owner)}["${plain(owner, 48)}"]`);
    for (const c of list) lines.push(`    ${ids.get(c.component)}["${plain(c.component, 48)}"]`);
    lines.push('  end');
  }
  for (const p of drawnPairs) lines.push(`  ${ids.get(p.a)} -.->|"co-change ${p.weight}"| ${ids.get(p.b)}`);
  if (comps.length > shown.length) lines.push(`  ${ids.get('__more__')}["+${comps.length - shown.length} more components"]`);

  const declaredCount = comps.filter((c) => c.owner_source === 'declared').length;
  const historyCount = comps.filter((c) => c.owner_source === 'history').length;
  const teams = new Set(comps.map((c) => c.owner).filter(Boolean));
  const notes = [
    `${comps.length} components by source directory and ${teams.size} owner${teams.size === 1 ? '' : 's'}. ${declaredCount} owned by declaration in CODEOWNERS or OWNERS or a catalog. ${historyCount} owned by their top author in the history window, shown as a hashed e-mail pseudonym. ${comps.length - declaredCount - historyCount} with no owner evidence.`,
    crossing.length ? `${crossing.length} cross-team co-change pairs. Weight is shared commits summed over the file pairs that co-change.` : 'No co-change pair crosses an owner line, or co-change was not measured.',
    ...crossing.slice(0, 10).map((p) => `Cross-team: ${p.a} owned by ${p.a_owner} changes with ${p.b} owned by ${p.b_owner} - co-change weight ${p.weight}.`),
    ...comps.slice(0, maxNodes).map((c) => `Component ${c.component}: owner ${c.owner ?? 'unknown'}${c.owner_source ? ` by ${c.owner_source === 'declared' ? 'declaration' : 'history'}` : ''} - ${c.modules} modules - knowledge loss ${c.knowledge_loss ? `${c.knowledge_loss.files} of ${c.knowledge_loss.of} files = ${pct(c.knowledge_loss.share)}` : 'unknown'}.`),
    measured ? 'Knowledge loss counts files with no commit in the history window whose most recent authors have not committed anywhere in the repository in that window.'
      : 'Contributor history was not measured (no git history, or module.knowledge-concentration is disabled): history owners and knowledge loss are unknown.',
  ];
  return { mermaid: lines.join('\n'), components: comps, cross_team_pairs: crossing, notes, evidence: tally([...mods, ...used]) };
}
