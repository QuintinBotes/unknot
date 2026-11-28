// MSBuild and NuGet search upward for the nearest file of each name independently.
export const DIRECTORY_FILES = ['Directory.Build.props', 'Directory.Packages.props', 'Directory.Build.targets'];

function nearest(graph, directory, name) {
  let dir = directory;
  while (true) {
    const path = dir ? dir + '/' + name : name;
    const value = graph.node('file:' + path)?.attrs.dotnet_settings;
    if (value) return { path, value };
    if (!dir) return null;
    const parent = dir.lastIndexOf('/');
    dir = parent < 0 ? '' : dir.slice(0, parent);
  }
}

// Preserve declarations and their paths. Only attach a central version when the static
// evidence identifies exactly one unconditional declaration and explicitly enables CPM.
export function projectDeclarations(graph, project) {
  const shared = DIRECTORY_FILES.map((name) => nearest(graph, project.attrs.dir, name)).filter(Boolean);
  const direct = project.attrs.dotnet_project;
  const inputs = [{ path: project.path, value: direct }, ...shared];
  const settings = inputs.flatMap((x) => x.value.central_settings ?? []);
  const enabled = settings.length && settings.every((s) => s.value === 'true' && !s.conditional) &&
    inputs.every((x) => !x.value.custom_imports);
  const versions = new Map();
  for (const { path, value } of inputs) {
    for (const v of value.versions ?? []) {
      const key = v.name.toLowerCase();
      if (!versions.has(key)) versions.set(key, []);
      versions.get(key).push({ ...v, path });
    }
  }
  const declared = (key) => inputs.flatMap(({ path, value }) => value[key].map((row) => path === project.path ? row : { ...row, path }));
  const packages = declared('packages').map((p) => {
    const candidates = versions.get(p.name.toLowerCase());
    if (p.version || !enabled || candidates?.length !== 1 || candidates[0].conditional || !candidates[0].version) return p;
    const v = candidates[0];
    return { ...p, version: v.version, version_source: { path: v.path, line: v.line } };
  });
  return { frameworks: declared('frameworks'), packages, assemblies: declared('assemblies'), settings_files: shared.map((s) => s.path) };
}
