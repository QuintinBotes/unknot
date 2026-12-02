import { posix } from 'node:path';
import { globToRegExp } from '../core/glob.mjs';
import { enclosingRoots } from '../core/paths.mjs';

const toolingDir = /(?:^|\/)(?:scripts|build-scripts|lint-rules|eslint-rules|test-setup|test-?utils?|test-?helpers?|e2e)\//i;
// A package for tests by its name or folder: test-tools, test-utils, testing, e2e, test-helpers.
const TEST_PACKAGE = /(?:^|[/@-])(?:tests?|testing|e2e)(?:[-_.]?(?:tools?|utils?|utilities|helpers?|kit|support|setup|harness))?$/i;
const testPackage = (pkg) => Boolean(pkg && (TEST_PACKAGE.test(pkg.attrs.name ?? '') || TEST_PACKAGE.test(pkg.attrs.dir ?? '')));
const toolingFile = /^(?:(?:[\w.-]+\.)?config\.|\.?(?:eslint(?:rc)?|jest|vitest|prettier(?:rc)?|babel(?:rc)?|webpack|rollup)(?:\.|$)|(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$|(?:tests?[._-]?setup|setup[._-]?tests?)(?:\.|$)|\.?build\.)/i;
const toolingPath = (path) => toolingDir.test(path) || toolingFile.test(path.split('/').at(-1));
// package.json scripts that run the application: what they run is production code, not tooling.
const RUNS_APP = /^(?:pre|post)?(?:start|serve|dev|develop|preview|server|worker|prod|production)(?:$|[:_.-])/i;

export function javascriptPackages(graph) {
  return graph.nodes('package').filter((n) => /(?:^|\/)package\.json$/.test(n.path ?? '') && typeof n.attrs.dir === 'string');
}

/** Private JavaScript workspace packages with tooling files and no production consumers. */
export function toolingPackages(graph, tests) {
  const packages = javascriptPackages(graph);
  const byDir = new Map(packages.map((n) => [n.attrs.dir, n]));
  const roots = enclosingRoots(byDir);
  const packageOf = (path) => byDir.get(roots(path).at(-1));
  const declarations = [
    ...packages.filter((n) => n.attrs.workspaces?.length).map((n) => [n.attrs.dir, n.attrs.workspaces]),
    ...graph.nodes('workspace').filter((n) => Array.isArray(n.attrs.package_globs)).map((n) => [n.path ?? '', n.attrs.package_globs]),
  ];
  const workspaces = declarations.map(([dir, patterns]) => {
    const globs = patterns.flatMap((pattern) => {
      try {
        const excluded = pattern.startsWith('!');
        const path = (excluded ? pattern.slice(1) : pattern).replace(/\/$/, '');
        return [{ excluded, match: globToRegExp(path) }];
      } catch {
        return []; // Unrecognized workspace patterns provide no evidence for exclusion.
      }
    });
    return (path) => {
      const rel = dir ? (path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : '') : path;
      return rel && globs.some((g) => !g.excluded && g.match.test(rel)) && !globs.some((g) => g.excluded && g.match.test(rel));
    };
  });

  // A module a package.json script runs and nothing imports is tooling, unless the script runs the app (#474).
  const scriptEntries = new Set();
  for (const { attrs } of packages) {
    for (const [name, files] of Object.entries(attrs.script_files ?? {})) {
      if (RUNS_APP.test(name)) continue;
      for (const file of files) {
        const path = posix.join(attrs.dir, file);
        if (!path.startsWith('../') && graph.node(`module:${path}`) && !graph.in(`module:${path}`, 'IMPORTS').length) scriptEntries.add(`module:${path}`);
      }
    }
  }
  const isTooling = (n, pkg) => tests.has(n.id) || scriptEntries.has(n.id) || testPackage(pkg) || toolingPath(pkg?.attrs.dir ? n.path.slice(pkg.attrs.dir.length + 1) : n.path);
  const membersOf = new Map();
  for (const n of graph.nodes('module')) {
    const pkg = n.path && !n.attrs.placeholder ? packageOf(n.path) : null;
    if (pkg) (membersOf.get(pkg) ?? membersOf.set(pkg, []).get(pkg)).push(n.id);
  }
  const byName = new Map(packages.map((pkg) => [pkg.attrs.name, pkg]));
  // A declaration is no runtime use when every import of the dependency from the declaring package is tooling.
  const usedOnlyByTooling = (consumer, name) => {
    let used = false;
    for (const id of [`dependency:${name}`, ...(membersOf.get(byName.get(name)) ?? [])]) {
      for (const edge of graph.in(id, 'IMPORTS')) {
        const from = graph.node(edge.from);
        if (from?.type !== 'module' || !from.path || packageOf(from.path) !== consumer) continue;
        if (!isTooling(from, consumer)) return false;
        used = true;
      }
    }
    return used; // declared and never imported: the declaration still protects it
  };
  // The workspace root is never shipped: what it declares is not a runtime dependency.
  const root = (pkg) => pkg.attrs.workspaces?.length > 0 || (pkg.attrs.dir === '' && declarations.length > 0);
  const runtimeDependencies = new Set(packages.filter((pkg) => !root(pkg)).flatMap((pkg) =>
    ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((group) =>
      Object.keys(pkg.attrs.dependencies?.[group] ?? {}).filter((name) => name !== pkg.attrs.name && !usedOnlyByTooling(pkg, name)))));
  // Packages others declare only for development are development tools: build CLIs, test runners.
  const declared = packages.flatMap(({ attrs }) => Object.values(attrs.dependencies ?? {}).flatMap((group) => Object.keys(group ?? {})));
  const devOnly = new Set(declared.filter((name) => !runtimeDependencies.has(name)));
  const devTool = (pkg) => Boolean(pkg?.attrs.private && devOnly.has(pkg.attrs.name));
  // A package for tests is not protected by being declared a runtime dependency; only a production import protects it.
  const candidates = new Set(packages.filter((pkg) => pkg.attrs.private && pkg.attrs.dir
    && (!runtimeDependencies.has(pkg.attrs.name) || testPackage(pkg)) && workspaces.some((matches) => matches(pkg.attrs.dir))));
  if (!candidates.size) return { packages: [], modules: new Map() };

  const hasProductionImporter = (id, pkg) => graph.in(id, 'IMPORTS').some((edge) => {
    const from = graph.node(edge.from);
    if (from?.type !== 'module' || !from.path || from.attrs.placeholder) return false;
    const consumer = packageOf(from.path);
    return consumer !== pkg && !devTool(consumer) && !isTooling(from, consumer);
  });
  for (const pkg of candidates) {
    if (pkg.attrs.name && hasProductionImporter(`dependency:${pkg.attrs.name}`, pkg)) candidates.delete(pkg);
  }

  const modules = new Map();
  const evidence = new Set();
  for (const n of graph.nodes('module')) {
    if (!n.path || n.attrs.placeholder) continue;
    const pkg = packageOf(n.path);
    if (!candidates.has(pkg)) continue;
    modules.set(n.id, pkg);
    if (isTooling(n, pkg) || devTool(pkg)) evidence.add(pkg); // a package others declare only for development is tooling (#474)
    else if (!n.attrs.barrel) candidates.delete(pkg);
    if (candidates.has(pkg) && hasProductionImporter(n.id, pkg)) candidates.delete(pkg);
  }
  for (const n of graph.nodes('build_target')) {
    if (n.path && toolingPath(n.path)) evidence.add(packageOf(n.path));
  }
  return {
    packages: [...candidates].filter((p) => evidence.has(p)).sort((a, b) => a.path.localeCompare(b.path)),
    modules: new Map([...modules].filter(([, p]) => candidates.has(p) && evidence.has(p))),
  };
}
