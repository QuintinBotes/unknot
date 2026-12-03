// Wiring adapter: source files that configuration starts by path (a plugin's hooks.json,
// package.json scripts, CI steps, Makefiles, Dockerfiles, Procfiles). Such a module is an
// entry point even though nothing imports it (dogfood FB16: Claude Code hook scripts were
// reported as unreferenced). Extraction records the path-like strings a config file
// mentions; link keeps the ones that name a file in the repository. A server-side template
// (Razor, HTML, Jinja) loads scripts the same way (`<script src="~/js/x.js">`,
// `{% static 'js/x.js' %}`) and calls their global functions (`onclick="Fn()"`, an inline
// `<script>`): extraction also records those names, for the dead-code check (#522).

import { edgeFact, nodeFact, prov } from '../../runtime/graph/facts.mjs';

const ID = 'wiring';
const VERSION = '0.1.4';
const EXTRACTOR = `${ID}@${VERSION}`;
const MAX_BYTES = 512 * 1024;
const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|bun\.lockb?)$/;
// A relative path ending in a source or script extension, optionally behind `./` or a
// variable such as ${CLAUDE_PLUGIN_ROOT}/ or $(pwd)/.
const MENTION = /(?:\$\{?\(?[A-Za-z_][A-Za-z0-9_]*\)?\}?\/|\.\/)?((?:[\w@.-]+\/)*[\w@.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|sh|bash|rb|go|php|pl|ps1))(?![\w/])/g;

const TEMPLATE = /\.(?:cshtml|razor|html?|jinja2?|j2)$/i;
const MAX_NAMES = 2000;

/** Names a template calls (`Fn(` anywhere) or names in an inline `<script>` or an `on…=` handler. */
export function templateCalls(text) {
  const out = new Set();
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) out.add(m[1]);
  for (const m of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>|\bon\w+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    for (const [id] of (m[1] ?? m[2] ?? m[3]).matchAll(/[A-Za-z_$][\w$]*/g)) out.add(id);
  }
  return [...out].sort().slice(0, MAX_NAMES);
}

const P = (path) => prov({ source_type: 'config', source_ref: `${path}:1`, extractor: EXTRACTOR, confidence: 'medium' });

export function mentions(text) {
  const out = new Set();
  for (const m of text.matchAll(MENTION)) {
    const p = m[1];
    if (p.startsWith('.') && !p.startsWith('./')) continue; // dotfiles and ../ escapes
    if (/^(https?|node_modules)\b/.test(p) || p.includes('node_modules/')) continue;
    out.add(p);
    if (out.size >= 500) break;
  }
  return [...out].sort();
}

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export default {
  id: ID,
  version: VERSION,
  kind: 'delivery',
  capabilities: {
    files: ['**/*.{cshtml,razor,html,htm,jinja,jinja2,j2}', '**/package.js', '**/.meteor/release', '**/*.json', '**/*.{yml,yaml,toml}', '**/Makefile', '**/Dockerfile', '**/Dockerfile.*', '**/*.dockerfile', '**/Procfile', '**/Justfile', '**/justfile', '**/Taskfile.{yml,yaml}'],
    executes: [],
    network: false,
  },

  extract(file, text) {
    if (LOCKFILES.test(file.path) || text.length > MAX_BYTES) return [];
    if (TEMPLATE.test(file.path)) {
      const list = mentions(text);
      const calls = templateCalls(text);
      return list.length || calls.length ? [nodeFact('file', file.path, { path: file.path, attrs: { mentions: list, template_calls: calls } }, P(file.path))] : [];
    }
    // A Meteor app: `private/` holds server assets and `public/` static files, not modules.
    if (/(^|\/)\.meteor\/release$/.test(file.path)) return [nodeFact('file', file.path, { path: file.path, attrs: { meteor_app: dirOf(dirOf(file.path)) } }, P(file.path))];
    const isPackageJs = /(^|\/)package\.js$/.test(file.path);
    // A Meteor package manifest (api.mainModule, api.addFiles) is the package's entry point;
    // any other package.js is ordinary code and not ours.
    if (isPackageJs && !/\bPackage\.(describe|onUse)\s*\(/.test(text)) return [];
    const list = mentions(text);
    // package.json `meteor.mainModule` switches a Meteor app from eager loading (every file
    // outside imports/ runs) to explicit entry modules.
    let meteor = null;
    if (/(^|\/)package\.json$/.test(file.path)) {
      try {
        const m = JSON.parse(text)?.meteor;
        if (m && typeof m === 'object') meteor = { meteor_main_module: Boolean(m.mainModule) };
      } catch {
        // Not JSON we can read: mentions still count.
      }
    }
    // shadcn/ui `components.json`: where the generated component library lives.
    let library = null;
    if (/(^|\/)components\.json$/.test(file.path)) {
      try {
        const j = JSON.parse(text);
        const ui = j?.aliases?.ui ?? (j?.aliases?.components ? `${j.aliases.components}/ui` : null);
        if (typeof ui === 'string' && (String(j.$schema ?? '').includes('shadcn') || j.aliases)) {
          const base = dirOf(file.path);
          const rel = ui.replace(/^[@~]\//, 'src/').replace(/^\.\//, '');
          library = { component_library: base ? `${base}/${rel}` : rel };
        }
      } catch {
        // Not JSON we can read.
      }
    }
    if (!list.length && !isPackageJs && !meteor && !library) return [];
    return [nodeFact('file', file.path, { path: file.path, attrs: { mentions: list, ...(isPackageJs && { manifest: 'meteor-package' }), ...meteor, ...library } }, P(file.path))];
  },

  // What link reads (#145 M4).
  linkInput: { copy: true, reads: (f) => f.kind === 'node' && f.type === 'file' && f.attrs?.mentions?.length > 0 && f.provenance?.extractor === EXTRACTOR },

  link(ctx) {
    const out = [];
    let byBase = null;
    for (const path of [...ctx.factsByFile.keys()].sort()) {
      for (const f of ctx.factsByFile.get(path)) {
        if (f.kind !== 'node' || f.type !== 'file' || !Array.isArray(f.attrs?.mentions) || f.provenance?.extractor !== EXTRACTOR) continue;
        const dir = dirOf(path);
        for (const m of f.attrs.mentions) {
          const rel = m.replace(/^\.\//, '');
          const target = [dir ? `${dir}/${rel}` : rel, rel].find((c) => ctx.files.has(c));
          if (target && target !== path) out.push(edgeFact('REFERENCES', `file:${path}`, `module:${target}`, { via: 'config path' }, P(path)));
          if (target || !TEMPLATE.test(path)) continue;
          // A template's script URL is relative to a web root (wwwroot/, static/) the repository
          // path does not show: the files sharing the longest tail with it are the ones it loads.
          if (!byBase) {
            byBase = new Map();
            for (const f of ctx.files.keys()) {
              const b = f.slice(f.lastIndexOf('/') + 1);
              (byBase.get(b) ?? byBase.set(b, []).get(b)).push(f);
            }
          }
          const segs = rel.split('/');
          const named = byBase.get(segs.at(-1)) ?? [];
          for (let k = 0; k < segs.length; k++) {
            const tail = segs.slice(k).join('/');
            const hits = named.filter((f) => f.endsWith(`/${tail}`));
            if (!hits.length) continue;
            for (const f of hits) out.push(edgeFact('REFERENCES', `file:${path}`, `module:${f}`, { via: 'template script' }, P(path)));
            break;
          }
        }
      }
    }
    return out;
  },
};
