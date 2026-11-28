// Read declarations without evaluating MSBuild, expanding properties or following imports.
// Keep the source line of each declaration, including those in conditional property groups.
export function dotnetProject(text) {
  const frameworks = [];
  const packages = [];
  const assemblies = [];
  let style = 'unknown', styleLine = null, activePackage = null;
  let offset = 0, line = 1;
  const tags = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)([\w:.-]+)\b((?:"[^"]*"|'[^']*'|[^'"<>])*)>/g;
  for (const m of text.matchAll(tags)) {
    for (; offset < m.index; offset++) if (text.charCodeAt(offset) === 10) line++;
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      if (tag === 'packagereference') activePackage = null;
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([^\s=/'"]+)\s*=\s*(["'])([\s\S]*?)\2/g)) attrs[a[1].toLowerCase()] = a[3];
    const end = m.index + m[0].length;
    const value = () => {
      const next = text.indexOf('<', end);
      return next < 0 ? '' : text.slice(end, next).trim();
    };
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
    } else if (tag === 'packagereference' && (attrs.include || attrs.update)) {
      const pkg = { name: attrs.include || attrs.update, version: attrs.versionoverride ?? attrs.version ?? null, line };
      packages.push(pkg);
      activePackage = m[3].trimEnd().endsWith('/') ? null : pkg;
    } else if (activePackage && (tag === 'version' || tag === 'versionoverride')) {
      activePackage.version = value() || null;
    } else if (tag === 'reference' && attrs.include) {
      assemblies.push({ name: attrs.include.split(',')[0].trim(), line });
    }
  }
  return { style, style_line: styleLine, frameworks, packages, assemblies };
}
