import { globToRegExp } from '../core/glob.mjs';
import { enclosingRoots } from '../core/paths.mjs';

const toolingDir = /(?:^|\/)(?:scripts|build-scripts|lint-rules|eslint-rules|test-setup|e2e)\//i;
// A package for tests by its name or folder: test-tools, test-utils, testing, e2e, test-helpers.
const TEST_PACKAGE = /(?:^|[/@-])(?:tests?|testing|e2e)(?:[-_.]?(?:tools?|utils?|utilities|helpers?|kit|support|setup|harness))?$/i;
const testPackage = (pkg) => Boolean(pkg && (TEST_PACKAGE.test(pkg.attrs.name ?? '') || TEST_PACKAGE.test(pkg.attrs.dir ?? '')));
const toolingFile = /^(?:(?:[\w.-]+\.)?config\.|\.?(?:eslint(?:rc)?|jest|vitest|prettier(?:rc)?|babel(?:rc)?|webpack|rollup)(?:\.|$)|(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$|(?:tests?[._-]?setup|setup[._-]?tests?)(?:\.|$)|\.?build\.)/i;
const toolingPath = (path) => toolingDir.test(path) || toolingFile.test(path.split('/').at(-1));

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

  const runtimeDependencies = new Set(packages.flatMap(({ attrs }) =>
    ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((group) =>
      Object.keys(attrs.dependencies?.[group] ?? {}).filter((name) => name !== attrs.name))));
  // Packages others use only as devDependencies are development tools: build CLIs, test runners.
  const devOnly = new Set(packages.flatMap(({ attrs }) => Object.keys(attrs.dependencies?.devDependencies ?? {})).filter((name) => !runtimeDependencies.has(name)));
  const devTool = (pkg) => Boolean(pkg?.attrs.private && devOnly.has(pkg.attrs.name));
  // A package for tests is not protected by being declared a runtime dependency; only a production import protects it.
  const candidates = new Set(packages.filter((pkg) => pkg.attrs.private && pkg.attrs.dir
    && (!runtimeDependencies.has(pkg.attrs.name) || testPackage(pkg)) && workspaces.some((matches) => matches(pkg.attrs.dir))));
  if (!candidates.size) return { packages: [], modules: new Map() };

  const isTooling = (n, pkg) => tests.has(n.id) || testPackage(pkg) || toolingPath(pkg?.attrs.dir ? n.path.slice(pkg.attrs.dir.length + 1) : n.path);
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
    if (isTooling(n, pkg)) evidence.add(pkg);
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
