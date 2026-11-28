// Read declarations without evaluating MSBuild, expanding properties or following imports.
// Keep the source line of each declaration, including those in conditional property groups.
const importSettings = new Set([
  'directorybuildpropspath', 'directorybuildtargetspath', 'directorypackagespropspath',
  'importdirectorybuildprops', 'importdirectorybuildtargets', 'importdirectorypackagesprops',
]);

export function dotnetProject(text) {
  const frameworks = [], compile = new Set(), projectReferences = new Set();
  const packages = [];
  const assemblies = [], versions = [], centralSettings = [];
  const conditions = [];
  let customImports = false;
  let style = 'unknown', styleLine = null, activePackage = null;
  let offset = 0, line = 1;
  const tags = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)([\w:.-]+)\b((?:"[^"]*"|'[^']*'|[^'"<>])*)>/g;
  for (const m of text.matchAll(tags)) {
    for (; offset < m.index; offset++) if (text.charCodeAt(offset) === 10) line++;
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      conditions.pop();
      if (tag === 'packagereference' || tag === 'packageversion') activePackage = null;
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([^\s=/'"]+)\s*=\s*(["'])([\s\S]*?)\2/g)) attrs[a[1].toLowerCase()] = a[3];
    const conditional = conditions.at(-1) || attrs.condition !== undefined || tag === 'choose' || tag === 'target';
    const selfClosing = m[3].trimEnd().endsWith('/');
    if (!selfClosing) conditions.push(conditional);
    const end = m.index + m[0].length;
    const value = () => {
      const next = text.indexOf('<', end);
      return next < 0 ? '' : text.slice(end, next).trim();
    };
    if ((tag === 'import' && !attrs.sdk) || importSettings.has(tag)) customImports = true;
    if (tag === 'managepackageversionscentrally') centralSettings.push({ value: value().toLowerCase(), line, conditional });
    if (tag === 'project') {
      style = attrs.sdk ? 'sdk' : 'legacy';
      styleLine = line;
    } else if ((tag === 'sdk' && attrs.name) || (tag === 'import' && attrs.sdk)) {
      style = 'sdk';
      styleLine = line;
    } else if (['targetframework', 'targetframeworks', 'targetframeworkversion'].includes(tag)) {
      for (const raw of value().split(';').map((v) => v.trim()).filter(Boolean)) {
        const tfm = tag === 'targetframeworkversion' && /^v?\d+(?:\.\d+)+$/i.test(raw)
          ? 'net' + raw.replace(/[v.]/gi, '') : raw;
        frameworks.push({ value: tfm, line });
      }
    } else if ((tag === 'packagereference' || tag === 'packageversion') && (attrs.include || attrs.update || attrs.remove)) {
      const pkg = { name: attrs.include || attrs.update || attrs.remove, version: attrs.versionoverride ?? attrs.version ?? null, line };
      if (tag === 'packageversion') {
        pkg.conditional = conditional || !attrs.include;
        versions.push(pkg);
      } else if (!attrs.remove) packages.push(pkg);
      activePackage = selfClosing ? null : pkg;
    } else if (activePackage && (tag === 'version' || tag === 'versionoverride')) {
      activePackage.version = value() || null;
      if (conditional && Object.hasOwn(activePackage, 'conditional')) activePackage.conditional = true;
    } else if (tag === 'projectreference' && attrs.include) {
      for (const ref of attrs.include.split(';').map((r) => r.trim()).filter(Boolean)) projectReferences.add(ref);
    } else if (tag === 'compile' && !conditional) {
      // Literal Include/Remove items are evidence of ownership even for linked designer files.
      for (const item of (attrs.include ?? attrs.remove ?? '').split(';')) {
        const name = item.trim().replaceAll('\\', '/');
        if (!name || /[$@%*?]/.test(name)) continue;
        if (attrs.remove) compile.delete(name);
        else if (!attrs.exclude) compile.add(name);
      }
    } else if (tag === 'reference' && attrs.include) {
      assemblies.push({ name: attrs.include.split(',')[0].trim(), line });
    }
  }
  return { style, style_line: styleLine, frameworks, packages, assemblies, versions, central_settings: centralSettings, custom_imports: customImports, compile_files: [...compile], project_references: [...projectReferences] };
}
