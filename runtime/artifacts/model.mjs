// Graph helpers shared by the architecture views, style classifier and reports: scoping,
// the container (deployable / package / directory) model, module-to-container mapping and
// evidence-label tallies. Pure functions over a Graph; nothing here writes.

import { posix } from 'node:path';
import { Graph } from '../graph/graph.mjs';
import { distinctNames, isStaticToolingPath, underRoot } from '../core/paths.mjs';
import { isDotnetTestProjectPath } from '../graph/census.mjs';

export const DEPLOY_TYPES = ['service', 'deployable', 'workload'];
export const LABELS = ['observed', 'corroborated', 'inferred', 'unknown', 'contradicted'];
export const WRITE_EDGES = ['MUTATES', 'WRITES', 'OWNS_DATA'];
export const READ_EDGES = ['QUERIES', 'READS'];
export const DATA_EDGES = [...READ_EDGES, ...WRITE_EDGES];

// Directory names that group several containers, so the container is the child directory.
const CONTAINER_ROOTS = new Set(['apps', 'packages', 'services', 'libs', 'modules', 'crates', 'cmd', 'internal', 'pkg', 'src', 'lib', 'app']);
// A project under tools/ or scripts/, or one named *.Cli / *.Tool(s): not a deployable of the system.
const TOOL_PROJECT = /(?:^|\/)(?:tools?|scripts?)\/|[._-](?:cli|tools?)\.\w+proj$/i;
const testProject = (p) => isTestNode(p) || isDotnetTestProjectPath(p.attrs?.manifest ?? p.path ?? '');
export const systemDeployables = (set) => set.units.filter((u) => !u.external && !u.auxiliary);

export const isTestNode = (n) => n.attrs?.is_test === true
  || /(^|\/)(tests?|__tests__|spec|specs)\//i.test(n.path ?? '')
  || /\.(test|spec)\.[a-z]+$/i.test(n.path ?? '');

/** Non-test source modules. */
export const appModules = (graph) => graph.nodes('module').filter((n) => !isTestNode(n) && !n.attrs?.placeholder && !isStaticToolingPath(n.path));

export const dirOf = (path) => (path && path.includes('/') ? posix.dirname(path) : '');

function inScope(node, scope) {
  if (!scope?.length || !node.path) return true;
  return scope.some((s) => {
    const p = s.replace(/\/+$/, '');
    return node.path === p || node.path.startsWith(`${p}/`);
  });
}

/** A new Graph holding only nodes under `scope` (path-less nodes stay) and edges between them. */
export function scopedGraph(graph, scope) {
  if (!scope?.length) return graph;
  const g = new Graph();
  for (const n of graph.nodeMap.values()) {
    if (!inScope(n, scope)) continue;
    g.nodeMap.set(n.id, n);
    g.index(g.typeIdx, n.type, n.id);
  }
  for (const e of graph.edgeMap.values()) {
    if (!g.nodeMap.has(e.from) || !g.nodeMap.has(e.to)) continue;
    g.edgeMap.set(e.id, e);
    g.indexEdge(e);
  }
  return g;
}

/** Counts of evidence labels over nodes and edges (a missing label counts as unknown). */
export function tally(items) {
  const out = Object.fromEntries(LABELS.map((l) => [l, 0]));
  for (const it of items) {
    if (!it) continue;
    out[LABELS.includes(it.label) ? it.label : 'unknown']++;
  }
  return out;
}

/** The enclosing module of any code-level node (function, class, endpoint...). */
export function moduleOf(graph, id) {
  let cur = graph.node(id);
  for (let i = 0; cur && i < 5; i++) {
    if (cur.type === 'module' || cur.type === 'file') return cur;
    cur = graph.parent(cur.id);
  }
  return null;
}

function rootOf(n) {
  if (n.attrs?.root) return String(n.attrs.root).replace(/^\.\//, '').replace(/\/+$/, '');
  if (n.attrs?.dir && n.attrs.dir !== '.') return String(n.attrs.dir).replace(/\/+$/, '');
  if (!n.path) return null;
  return /\.[A-Za-z0-9]+$/.test(posix.basename(n.path)) ? dirOf(n.path) : n.path;
}

function deployUnits(graph) {
  const byName = new Map();
  const unitOf = new Map();
  const add = (n, key, extra = {}) => {
    let u = byName.get(key);
    if (!u) byName.set(key, (u = { id: `unit:${key}`, name: n.name ?? n.id, type: n.type, root: null, nodeIds: [], moduleCount: 0, node: n, ...extra }));
    u.nodeIds.push(n.id);
    unitOf.set(n.id, u.id);
    return u;
  };
  const nodes = graph.nodes().filter((x) => DEPLOY_TYPES.includes(x.type) && !x.attrs?.placeholder);
  // A CI job is evidence of delivery, not a thing that runs: a deployable inferred from one only joins a container that exists.
  const inferred = (n) => n.type === 'deployable' && n.attrs?.inferred === true && !n.attrs?.delivery;
  for (const n of nodes.filter((x) => !inferred(x))) {
    // A Deployment, its Service and a traced service of the same name are one container.
    const u = add(n, String(n.name ?? n.id).toLowerCase());
    if (n.type === 'service' && !n.attrs?.ports) { u.type = 'service'; u.node = n; }
    // Source roots come from the node that knows the source tree (a deployable's build
    // context or a declared root), not from a Kubernetes manifest's directory.
    if (n.attrs?.runtime === 'compose') u.root ??= n.attrs.build_context ?? n.attrs.repository_image_root ?? null;
    else if (n.type === 'deployable' || n.attrs?.root) u.root ??= rootOf(n);
  }
  // Projects that run: a web or executable project, or one an app host orchestrates (#79).
  const pkgs = graph.nodes('package').filter((p) => !p.attrs?.placeholder && !testProject(p));
  const hosted = new Set(pkgs.filter((p) => p.attrs?.app_host).flatMap((p) => p.attrs.local_deps ?? []));
  for (const p of pkgs) {
    const manifest = p.attrs?.manifest ?? p.path;
    if (!(p.attrs?.runnable || (hosted.has(manifest) && !p.attrs?.aspire_shared && !p.attrs?.app_host))) continue;
    let key = String(p.name ?? p.id).toLowerCase();
    const same = byName.get(key);
    if (same?.manifest && same.manifest !== manifest) key = manifest.toLowerCase();
    const u = add(p, key, { manifest });
    u.manifest ??= manifest;
    u.root ??= rootOf(p);
    u.project ??= p;
    u.auxiliary ||= p.attrs?.app_host || /simulator|sample/i.test(`${p.name} ${manifest}`) || TOOL_PROJECT.test(manifest ?? '');
  }
  for (const n of nodes.filter(inferred)) {
    const u = byName.get(String(n.name ?? n.id).toLowerCase());
    if (u) { u.nodeIds.push(n.id); unitOf.set(n.id, u.id); }
  }
  for (const img of graph.nodes('image').filter((i) => i.attrs?.publishes?.length)) {
    const dir = dirOf(img.path ?? '');
    for (const u of byName.values()) {
      if (u.manifest && !u.dockerfile && img.attrs.publishes.some((p) => u.manifest === p || u.manifest === posix.join(dir, p))) u.dockerfile = img.path;
    }
  }
  // A compose service that builds a Dockerfile is the project that Dockerfile publishes.
  for (const [key, c] of [...byName]) {
    const df = c.node?.attrs?.dockerfile;
    const target = df && !c.manifest ? [...byName.values()].find((u) => u.manifest && u.dockerfile === df) : null;
    if (!target) continue;
    target.nodeIds.push(...c.nodeIds);
    for (const id of c.nodeIds) unitOf.set(id, target.id);
    byName.delete(key);
  }
  const units = [...byName.values()];
  const hasHostedApp = units.some((u) => !u.auxiliary && ['web', 'worker'].includes(u.project?.attrs.runnable));
  for (const u of units) {
    const compose = u.nodeIds.map((id) => graph.node(id).attrs).filter((a) => a.runtime === 'compose');
    u.external = !u.manifest && u.root === null && compose.length > 0 && !compose.some((a) => a.deployable);
    // Alongside a web/worker host, a bare console project needs packaging evidence to count as an application deployment.
    if (hasHostedApp && u.project?.attrs.runnable === 'exe' && !u.project.attrs.mvvm_framework && !u.dockerfile &&
        u.nodeIds.every((id) => graph.node(id).type === 'package' || inferred(graph.node(id)))) u.auxiliary = true;
  }
  return { units, unitOf, moduleUnit: new Map() };
}

function mapDeployModules(graph, set, mods) {
  const byRoot = set.units.filter((u) => u.root !== null && !u.external).map((u) => ({ root: u.root, unit: u }));
  const projects = new Map(graph.nodes('package').filter((p) => p.attrs?.ecosystem === 'dotnet' && !testProject(p))
    .map((p) => [p.attrs.manifest ?? p.path, p]));
  const owners = new Map();
  for (const u of systemDeployables(set)) {
    const seen = new Set([u.manifest]);
    const todo = [...(projects.get(u.manifest)?.attrs.local_deps ?? [])];
    for (const path of todo) {
      if (seen.has(path)) continue;
      seen.add(path);
      const p = projects.get(path);
      if (!p) continue;
      if (!owners.has(path)) owners.set(path, new Set());
      owners.get(path).add(u);
      todo.push(...(p.attrs.local_deps ?? []));
    }
  }
  for (const [path, units] of owners) {
    const root = rootOf(projects.get(path));
    if (root && units.size === 1) byRoot.push({ root, unit: units.values().next().value });
  }
  byRoot.sort((a, b) => b.root.length - a.root.length);
  for (const m of mods) {
    const p = m.path ?? m.id.replace(/^module:/, '');
    const hit = byRoot.find((u) => underRoot(p, u.root))?.unit;
    if (hit) { set.moduleUnit.set(m.id, hit.id); hit.moduleCount++; }
  }
}

function directoryUnits(mods) {
  const units = new Map();
  const moduleUnit = new Map();
  for (const m of mods) {
    const segs = dirOf(m.path ?? '').split('/').filter(Boolean);
    const key = !segs.length ? 'root' : CONTAINER_ROOTS.has(segs[0]) && segs.length > 1 ? `${segs[0]}/${segs[1]}` : segs[0];
    let u = units.get(key);
    if (!u) units.set(key, (u = { id: `unit:dir/${key}`, name: key, type: 'directory', root: key === 'root' ? '' : key, nodeIds: [], moduleCount: 0, node: null }));
    u.moduleCount++;
    moduleUnit.set(m.id, u.id);
  }
  return { units: [...units.values()].sort((a, b) => b.moduleCount - a.moduleCount || a.name.localeCompare(b.name)), moduleUnit, unitOf: new Map() };
}

function packageUnits(graph, mods) {
  const pkgs = graph.nodes('package').filter((x) => !x.attrs?.placeholder && !testProject(x)).map((p) => ({ p, root: rootOf(p) })).filter((x) => x.root && x.root !== '.');
  // Two packages may share a name (#109): each keeps its own unit, under its shortest distinguishing path.
  const names = distinctNames(pkgs.map(({ p, root }) => ({ id: p.id, name: p.name, dir: root, path: p.path })));
  const units = pkgs.map(({ p, root }) => ({ id: `unit:pkg/${names.get(p.id)}`, name: names.get(p.id), type: 'package', root, nodeIds: [p.id], moduleCount: 0, node: p }));
  const byRoot = [...units].sort((a, b) => b.root.length - a.root.length);
  const moduleUnit = new Map();
  for (const m of mods) {
    const parent = graph.parent(m.id);
    const p = m.path ?? '';
    const u = (parent?.type === 'package' ? units.find((x) => x.nodeIds[0] === parent.id) : null)
      ?? byRoot.find((x) => p === x.root || p.startsWith(`${x.root}/`));
    if (u) { moduleUnit.set(m.id, u.id); u.moduleCount++; }
  }
  units.sort((a, b) => b.moduleCount - a.moduleCount || a.name.localeCompare(b.name));
  return { units, moduleUnit, unitOf: new Map(units.map((u) => [u.nodeIds[0], u.id])) };
}

const memo = new WeakMap();

/**
 * Deployable, package and directory readings of "what are the containers". `primary` is
 * the first with content: deployables, else packages (2+), else directories.
 */
export function unitModel(graph) {
  if (memo.has(graph)) return memo.get(graph);
  const mods = appModules(graph);
  const deploy = deployUnits(graph);
  mapDeployModules(graph, deploy, mods);
  const pkg = packageUnits(graph, mods);
  const dirs = directoryUnits(mods);
  let primary = dirs;
  let kind = 'directories';
  if (deploy.units.length) { primary = deploy; kind = 'deployables'; } else if (pkg.units.length >= 2) { primary = pkg; kind = 'packages'; }
  const model = { kind, primary, deploy, pkg, dirs };
  memo.set(graph, model);
  return model;
}

/** The unit (within a unit set) owning a node: a deployable itself, or a code node via its module. */
export function unitOf(graph, set, id) {
  const direct = set.unitOf.get(id);
  if (direct) return direct;
  const m = moduleOf(graph, id);
  return m ? set.moduleUnit.get(m.id) ?? null : null;
}

/**
 * Directed unit-to-unit edge weights for the given edge types.
 * @returns {Map<string, {from: string, to: string, count: number, types: Set<string>, edges: object[]}>}
 */
export function unitEdges(graph, set, types) {
  const out = new Map();
  for (const e of graph.edges()) {
    if (!types.includes(e.type)) continue;
    const a = unitOf(graph, set, e.from);
    const b = unitOf(graph, set, e.to);
    if (!a || !b || a === b) continue;
    const k = `${a}\0${b}`;
    let w = out.get(k);
    if (!w) out.set(k, (w = { from: a, to: b, count: 0, types: new Set(), edges: [] }));
    w.count += e.attrs?.calls ?? e.attrs?.count ?? 1;
    w.types.add(e.type);
    w.edges.push(e);
  }
  return out;
}

/** Edges that read or write a table, with the table and the acting node. */
export function dataAccess(graph) {
  const out = [];
  for (const e of graph.edges()) {
    if (!DATA_EDGES.includes(e.type)) continue;
    const t = graph.node(e.to);
    if (!t || !['table', 'collection', 'view'].includes(t.type)) continue;
    const a = graph.node(e.from);
    if (!a || a.type === 'migration') continue;
    out.push({ edge: e, table: t, actor: a, write: WRITE_EDGES.includes(e.type) });
  }
  return out;
}

/** Nodes facing the outside: ingress, gateways, load balancers, public endpoints and rules. */
export function publicEntries(graph) {
  const out = [];
  for (const n of graph.nodes()) {
    const a = n.attrs ?? {};
    if (['ingress', 'gateway'].includes(n.type) && a.internal !== true) out.push({ node: n, why: `${n.type} entry point` });
    else if (n.type === 'load_balancer' && a.internal !== true && a.scheme !== 'internal') out.push({ node: n, why: 'load balancer' });
    else if (n.type === 'endpoint' && (a.public === true || a.exposed === true)) out.push({ node: n, why: 'public endpoint' });
    else if (n.type === 'net_endpoint' && a.public === true) out.push({ node: n, why: 'public network endpoint' });
    else if (n.type === 'firewall_rule' && a.public_ingress === true) out.push({ node: n, why: `public ingress ${(a.ports ?? []).join(',') || 'any port'}` });
    else if (n.type === 'resource' && !a.drift && (a.public_ingress === true || a.public_principal === true)) out.push({ node: n, why: a.public_principal ? 'public principal' : 'public ingress' });
  }
  return out;
}

/** Why a role/policy is broader than least privilege (empty when it is not). */
export function riskyRole(n) {
  const a = n.attrs ?? {};
  const reasons = [];
  if (a.cluster_admin) reasons.push('cluster-admin');
  if (a.namespace_admin) reasons.push('namespace admin');
  if (a.admin) reasons.push('admin');
  if (a.wildcard_verbs || a.wildcard_resources === true) reasons.push('wildcard verbs or resources');
  if (Array.isArray(a.wildcard_actions) && a.wildcard_actions.length) reasons.push(`wildcard actions ${a.wildcard_actions.slice(0, 3).join(' ')}`);
  if (a.escalation_risk) reasons.push('privilege escalation');
  if (a.secrets_read) reasons.push('reads secrets');
  if (a.pods_exec) reasons.push('pod exec');
  return reasons;
}

/** Edges of any of the given types (Graph.edges takes a single type). */
export const edgesOf = (graph, types) => graph.edges().filter((e) => types.includes(e.type));

export const dedupe = (arr) => [...new Set(arr)];
