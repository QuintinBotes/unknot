// Cross-file linking and manifest parsing, run over facts from both parsers.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import adapter from '../../../../adapters/language/python/index.mjs';
import { manifestFacts, parseRequirement, parseToml } from '../../../../adapters/language/python/manifests.mjs';
import local from '../../../../runtime/diagnose/detectors/local.mjs';
import { Graph } from '../../../../runtime/graph/graph.mjs';
import {
  all, edges, extractFixture, find, hasPython, linkFacts, nodes, realExec, unsupportedExec,
} from './helpers.mjs';

const MODES = [
  { name: 'python3', exec: realExec },
  { name: 'lexical', exec: unsupportedExec },
];

const pairs = (facts, type) => edges(facts, type).map((e) => `${e.from} -> ${e.to}`).sort();

/** Build a synthetic repo from { path: text } and link it. */
async function repo(files, exec = unsupportedExec, options = {}) {
  const items = Object.entries(files).map(([path, text]) => ({ file: { path }, text }));
  const m = await adapter.extractBatch(items, { exec });
  return { m, linked: linkFacts(m, options) };
}

for (const mode of MODES) {
  const skip = mode.name === 'python3' && !hasPython ? 'python3 not available' : false;

  test(`[${mode.name}] an ordinary Python import can use toString as its local alias`, { skip }, async () => {
    const { linked } = await repo({
      'dep.py': 'def run():\n    return 1\n',
      'app.py': 'from dep import run as toString\ndef main():\n    return toString()\n',
    }, mode.exec);
    const [edge] = edges(linked, 'IMPORTS');
    assert.equal(edge.to, 'module:dep.py');
    assert.equal(edge.attrs.declared_only, undefined);
    assert.ok(pairs(linked, 'CALLS').includes('function:app.py#main -> function:dep.py#run'));
  });

  test(`[${mode.name}] src layout: absolute and relative imports resolve to modules`, { skip }, async () => {
    const m = await extractFixture('pkg_src', mode.exec);
    const linked = linkFacts(m);
    assert.deepEqual(pairs(linked, 'IMPORTS').filter((p) => p.includes('-> module:')), [
      'module:src/acme/__init__.py -> module:src/acme/core.py', // from .core import run
      'module:src/acme/core.py -> module:src/acme/config.py', // from . import config
      'module:src/acme/core.py -> module:src/acme/util/helpers.py', // absolute + relative, merged
      'module:src/acme/util/helpers.py -> module:src/acme/config.py', // from .. import config
      'module:tests/test_core.py -> module:src/acme/core.py', // from acme.core (src/ root)
    ]);
    const helpersEdge = edges(linked, 'IMPORTS').find((e) => e.to === 'module:src/acme/util/helpers.py');
    assert.deepEqual(helpersEdge.attrs.names, ['Normalizer', 'helpers', 'normalize']);
  });

  test(`[${mode.name}] external imports become dependencies; stdlib is namespaced`, { skip }, async () => {
    const linked = linkFacts(await extractFixture('pkg_src', mode.exec));
    const core = edges(linked, 'IMPORTS').filter((e) => e.from === 'module:src/acme/core.py' && e.to.startsWith('dependency:'));
    assert.deepEqual(core.map((e) => e.to).sort(), ['dependency:python:json', 'dependency:python:os', 'dependency:requests']);
    assert.equal(core.find((e) => e.to === 'dependency:python:os').attrs.stdlib, true);
    assert.equal(find(linked, 'dependency:requests').attrs.ecosystem, 'pypi');
    // import-name -> distribution aliases line up with manifest dependency names
    const flask = linkFacts(await extractFixture('flask_app', mode.exec));
    assert.ok(find(flask, 'dependency:pyyaml'));
    assert.ok(!find(flask, 'dependency:yaml'));
  });

  test(`[${mode.name}] calls resolve through imports, self, and base classes`, { skip }, async () => {
    const linked = linkFacts(await extractFixture('pkg_src', mode.exec));
    assert.deepEqual(pairs(linked, 'CALLS'), [
      'function:src/acme/core.py#run -> function:src/acme/util/helpers.py#normalize', // helpers.normalize (module binding)
      'function:tests/test_core.py#test_run -> function:src/acme/core.py#run',
      'method:src/acme/core.py#Runner.go -> function:src/acme/util/helpers.py#normalize', // symbol binding
      'method:src/acme/core.py#Runner.go -> method:src/acme/util/helpers.py#Normalizer.clean', // self.clean via base
    ]);
    assert.equal(edges(linked, 'CALLS')[0].provenance.confidence, mode.name === 'python3' ? 'medium' : 'low');
  });

  test(`[${mode.name}] EXTENDS, TESTS and package CONTAINS`, { skip }, async () => {
    const linked = linkFacts(await extractFixture('pkg_src', mode.exec));
    assert.deepEqual(pairs(linked, 'EXTENDS'), ['class:src/acme/core.py#Runner -> class:src/acme/util/helpers.py#Normalizer']);
    assert.deepEqual(pairs(linked, 'TESTS'), ['module:tests/test_core.py -> module:src/acme/core.py']);
    const contained = pairs(linked, 'CONTAINS');
    assert.ok(contained.includes('package:acme-widgets -> module:src/acme/core.py'));
    assert.ok(contained.includes('package:acme-widgets -> module:tests/test_core.py'));
    assert.equal(contained.length, 6); // every python module under the pyproject dir
    assert.equal(edges(linked, 'IMPORTS')[0].provenance.source_type, mode.name === 'python3' ? 'ast' : 'inference');
  });

  test(`[${mode.name}] Flask: imports and cross-module calls`, { skip }, async () => {
    const linked = linkFacts(await extractFixture('flask_app', mode.exec));
    assert.ok(pairs(linked, 'IMPORTS').includes('module:app.py -> module:auth/routes.py'));
    assert.ok(pairs(linked, 'CALLS').includes('function:auth/routes.py#me -> method:models.py#User.find'));
    assert.deepEqual(pairs(linked, 'EXTENDS'), ['class:models.py#Order -> class:models.py#Base', 'class:models.py#User -> class:models.py#Base']);
  });

  test(`[${mode.name}] Django: urlconf views are linked to endpoints`, { skip }, async () => {
    const linked = linkFacts(await extractFixture('django_project', mode.exec));
    assert.deepEqual(pairs(linked, 'EXPOSES'), [
      'class:shop/views.py#ProductDetail -> endpoint:ANY /products/:pk/',
      'function:shop/views.py#customer -> endpoint:ANY /customers/:cid/',
      'function:shop/views.py#product_list -> endpoint:ANY /products/',
    ]);
    assert.ok(pairs(linked, 'IMPORTS').includes('module:shop/urls.py -> module:shop/views.py'));
    assert.ok(pairs(linked, 'IMPORTS').includes('module:shop/views.py -> module:shop/models.py'));
  });

  test(`[${mode.name}] a unique flat sibling import is inferred; an ambiguous one is not guessed`, { skip }, async () => {
    const factsByFile = await extractFixture('flat_sibling', mode.exec);
    const linked = linkFacts(factsByFile);
    const edge = edges(linked, 'IMPORTS').find((fact) => fact.from === 'module:flows/helpers.py' && fact.to === 'module:flows/proc.py');
    assert.ok(edge, 'from proc import process reaches the sibling module');
    assert.equal(edge.attrs.via, 'flat-sibling');
    assert.equal(edge.attrs.inferred, true);
    assert.equal(edge.provenance.source_type, 'inference');
    const dead = local.find((entry) => entry.id === 'local.dead-code').detect({
      graph: Graph.fromFacts([...factsByFile.values()].flat().concat(linked)), options: {},
    });
    assert.ok(!dead.some((finding) => finding.scope.includes('flows/proc.py') && /imported by nothing/.test(finding.title)), 'the reached module is not reported unused');

    const ambiguous = linkFacts(await extractFixture('flat_sibling_ambiguous', mode.exec));
    assert.ok(!edges(ambiguous, 'IMPORTS').some((fact) => fact.from === 'module:flows/helpers.py' && fact.to.startsWith('module:flows/proc')), 'two sibling layouts do not become an arbitrary edge');
    assert.ok(edges(ambiguous, 'IMPORTS').some((fact) => fact.from === 'module:flows/helpers.py' && fact.to === 'dependency:proc'), 'the unresolved import remains external instead of inventing a local target');
  });

  test(`[${mode.name}] a standard-library name is never a flat sibling`, { skip }, async () => {
    const { linked } = await repo({
      'shop/types/__init__.py': '',
      'shop/types/collections.py': 'from .products import Product\n',
      'shop/types/products.py': 'from collections import defaultdict\nfrom pricing import price\n\nclass Product: pass\n',
      'shop/types/pricing.py': 'def price(): return 1\n',
    }, mode.exec);
    const from = (p) => pairs(linked, 'IMPORTS').filter((e) => e.startsWith(`module:${p} `));
    assert.ok(!from('shop/types/products.py').includes('module:shop/types/products.py -> module:shop/types/collections.py'), 'collections is the standard library');
    assert.ok(from('shop/types/products.py').includes('module:shop/types/products.py -> module:shop/types/pricing.py'), 'other bare names still reach a unique sibling');
  });
}

test('source roots: pyproject dirs, src/ and ctx.options.roots', async () => {
  const files = {
    'svc/pyproject.toml': '[project]\nname = "svc"\n',
    'svc/lib/util.py': 'def u(): pass\n',
    'svc/app.py': 'import lib.util\nfrom lib import util as u2\nu2.u()\nlib.util.u()\n',
    'vendor_root/zed/mod.py': 'def z(): pass\n',
    'main.py': 'import zed.mod\nimport lib.util\n',
  };
  const { linked } = await repo(files);
  const imports = pairs(linked, 'IMPORTS');
  assert.ok(imports.includes('module:svc/app.py -> module:svc/lib/util.py')); // svc/ is a source root
  assert.ok(imports.includes('module:main.py -> module:svc/lib/util.py'), 'svc root also serves repo-root modules');
  assert.ok(imports.includes('module:main.py -> dependency:zed')); // not importable without the extra root
  assert.ok(pairs(linked, 'CALLS').length === 0); // module-level calls are not function calls

  const withRoot = (await repo(files, unsupportedExec, { roots: ['vendor_root/'] })).linked;
  assert.ok(pairs(withRoot, 'IMPORTS').includes('module:main.py -> module:vendor_root/zed/mod.py'));
});

test('relative imports respect level and package boundaries', async () => {
  const { linked } = await repo({
    'pyproject.toml': '[project]\nname = "p"\n',
    'a/__init__.py': '',
    'a/x.py': 'from . import y\nfrom .. import top\nfrom ...way import too_far\nfrom .y import f\n',
    'a/y.py': 'def f(): pass\n',
    'a/sub/__init__.py': '',
    'a/sub/z.py': 'from .. import y\nfrom ..y import f\nfrom . import nothing_here\n',
    'top.py': 'T = 1\n',
  });
  const imports = pairs(linked, 'IMPORTS').filter((p) => p.includes('-> module:'));
  assert.deepEqual(imports, [
    'module:a/sub/z.py -> module:a/sub/__init__.py', // `from . import nothing_here` binds a symbol of the package
    'module:a/sub/z.py -> module:a/y.py',
    'module:a/x.py -> module:a/y.py',
    'module:a/x.py -> module:top.py',
  ]);
  assert.ok(!pairs(linked, 'IMPORTS').some((p) => p.includes('dependency:'))); // `...way` leaves the repo: dropped, not guessed
});

test('unresolvable internal-looking imports never invent dependencies', async () => {
  const { linked } = await repo({
    'pkg/__init__.py': '',
    'pkg/a.py': 'import pkg.missing\nfrom pkg import nothing\nimport numpy as np\nimport PIL.Image\nfrom __future__ import annotations\n',
  });
  const deps = nodes(linked, 'dependency').map((n) => n.id).sort();
  assert.deepEqual(deps, ['dependency:numpy', 'dependency:pillow', 'dependency:python:__future__']);
});

test('link is deterministic and tolerates facts from other adapters', async () => {
  const { m } = await repo({ 'a.py': 'import os\n', 'b.py': 'import a\n' });
  m.set('Dockerfile', []);
  m.set('other', [{ kind: 'node', id: 'service:x', type: 'service', name: 'x', path: null, attrs: {}, provenance: { source_type: 'config', source_ref: null, extractor: 'x@1', confidence: 'high', scope: [], contradicts: [] } }]);
  const a = JSON.stringify(linkFacts(m));
  const b = JSON.stringify(linkFacts(new Map([...m].reverse())));
  assert.equal(a, b);
  assert.equal(adapter.link({ files: new Map(), factsByFile: new Map(), options: {} }).length, 0);
});

// --- manifests ---------------------------------------------------------------------

test('pyproject.toml: project and poetry dependencies', () => {
  const text = [
    '[project]', 'name = "Acme_Widgets"', 'version = "1.2.0"',
    'dependencies = [', '  "requests>=2.31",', '  "PyYAML==6.0.1",  # pinned', "  \"click[extra]>=8; python_version >= '3.9'\",", ']',
    '[project.optional-dependencies]', 'dev = ["pytest>=8"]',
    '[tool.poetry.dependencies]', 'python = "^3.9"', 'rich = "^13.0"', 'httpx = { version = "^0.27", optional = true }',
    '[tool.poetry.group.test.dependencies]', 'hypothesis = "*"',
  ].join('\n');
  const facts = manifestFacts('pyproject.toml', text);
  const pkg = facts.find((f) => f.type === 'package');
  assert.equal(pkg.id, 'package:acme-widgets');
  assert.equal(pkg.attrs.version, '1.2.0');
  const deps = edges(facts, 'DEPENDS_ON').map((e) => [e.to, e.attrs.spec, e.attrs.group]);
  assert.deepEqual(deps, [
    ['dependency:requests', '>=2.31', 'main'], ['dependency:pyyaml', '==6.0.1', 'main'], ['dependency:click', '>=8', 'main'],
    ['dependency:pytest', '>=8', 'dev'], ['dependency:rich', '^13.0', 'main'], ['dependency:httpx', '^0.27', 'main'],
    ['dependency:hypothesis', '*', 'test'],
  ]);
  assert.ok(!deps.some(([d]) => d === 'dependency:python'));
  assert.equal(pkg.provenance.source_type, 'config');
});

test('requirements.txt: comments, options, urls and extras', () => {
  const text = [
    '# top comment', '-r base.txt', '--index-url https://example.invalid/simple', 'Flask==2.3  # web', 'requests[security]>=2',
    'git+https://example.invalid/x.git#egg=x', '-e .', './local', 'SQLAlchemy~=2.0 ; python_version >= "3.8"', '',
  ].join('\n');
  const facts = manifestFacts('services/api/requirements-dev.txt', text);
  assert.equal(facts[0].id, 'package:python:services/api');
  assert.deepEqual(edges(facts, 'DEPENDS_ON').map((e) => [e.to, e.attrs.spec]), [
    ['dependency:flask', '==2.3'], ['dependency:requests', '>=2'], ['dependency:sqlalchemy', '~=2.0'],
  ]);
});

test('setup.cfg and setup.py: name and install_requires', () => {
  const cfg = ['[metadata]', 'name = my.pkg', 'version = 0.3', '', '[options]', 'install_requires =', '    attrs>=21', '    click', '',
    '[options.extras_require]', 'dev =', '    black'].join('\n');
  const f = manifestFacts('setup.cfg', cfg);
  assert.equal(f[0].id, 'package:my-pkg');
  assert.deepEqual(edges(f, 'DEPENDS_ON').map((e) => [e.to, e.attrs.group]), [
    ['dependency:attrs', 'main'], ['dependency:click', 'main'], ['dependency:black', 'dev'],
  ]);
  const py = manifestFacts('setup.py', "from setuptools import setup\nsetup(name='legacy', install_requires=['six>=1.0', \"pytz\"])\n");
  assert.equal(py[0].id, 'package:legacy');
  assert.deepEqual(edges(py, 'DEPENDS_ON').map((e) => e.to), ['dependency:six', 'dependency:pytz']);
});

test('manifest helpers and the adapter route manifests without python3', async () => {
  assert.deepEqual(parseRequirement('Foo_Bar[x,y] >= 1.0 ; sys_platform == "win32"'), { name: 'Foo_Bar', spec: '>= 1.0' });
  assert.equal(parseRequirement('==nonsense'), null);
  const t = parseToml('a = 1\n[x.y]\nk = [\n "a", # c\n "b"\n]\n');
  assert.equal(t.get('x.y').get('k').replace(/\s+/g, ' '), '[ "a", "b" ]');
  const m = await adapter.extractBatch([
    { file: { path: 'requirements.txt' }, text: 'six\n' },
    { file: { path: 'setup.py' }, text: "setup(name='s')\n" },
  ], { exec: unsupportedExec });
  assert.deepEqual(all(m).filter((f) => f.type === 'package').map((f) => f.id), ['package:python:.', 'package:s']);
  assert.deepEqual(nodes(adapter.extract({ path: 'requirements.txt' }, 'six\n', {})).map((f) => f.id), ['package:python:.', 'dependency:six']);
  assert.equal(edges(adapter.extract({ path: 'requirements.txt' }, 'six\n', {}), 'DEPENDS_ON').length, 1);
  assert.equal(nodes(adapter.extract({ path: 'setup.py' }, "setup(name='s')\n", {}), 'module').length, 1);
});

test('entry scripts, lazy and type-only imports, django conventions', { skip: !hasPython ? 'python3 not available' : false }, async () => {
  const { m, linked } = await repo({
    'manage.py': '#!/usr/bin/env python\nimport os\n',
    'tool.py': 'def main():\n    pass\n\nif __name__ == \'__main__\':\n    main()\n',
    'lib.py': 'def f():\n    pass\n',
    'a.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import b\n\ndef g():\n    import c\n',
    'b.py': 'import a\n',
    'c.py': 'import a\n',
    'shop/__init__.py': '',
    'shop/models.py': 'x = 1\n',
    'shop/utils.py': 'x = 1\n',
    'shop/management/commands/run.py': 'x = 1\n',
    'lone/forms.py': 'from django import forms\n',
  }, realExec);
  const mod = (p) => find([...m.values()].flat(), `module:${p}`).attrs;
  assert.equal(mod('manage.py').entry_script, true);
  assert.equal(mod('tool.py').entry_script, true);
  assert.equal(mod('lib.py').entry_script, undefined);
  const imports = mod('a.py').imports;
  assert.equal(imports.find((i) => i.module === 'b').type_only, true);
  assert.equal(imports.find((i) => i.module === 'c').lazy, true);
  assert.equal(mod('c.py').imports.find((i) => i.module === 'a').lazy, undefined);
  const im = (from, to) => edges(linked, 'IMPORTS').find((e) => e.from === `module:${from}` && e.to === `module:${to}`);
  assert.equal(im('a.py', 'c.py').attrs.lazy, true);
  assert.equal(im('a.py', 'b.py').attrs.type_only, true);
  assert.equal(im('b.py', 'a.py').attrs.lazy, undefined);
  const dj = (p) => [...m.values(), linked].flat().some((f) => f.kind === 'node' && f.id === `module:${p}` && f.attrs.django_convention);
  assert.equal(dj('shop/models.py'), true); // manage.py exists
  assert.equal(dj('shop/management/commands/run.py'), true);
  assert.equal(dj('shop/utils.py'), false);
  assert.equal(dj('lone/forms.py'), true); // imports django
});

test('dependency-cycle ignores lazy and type-only imports', async () => {
  const { default: detectors } = await import('../../../../runtime/diagnose/detectors/module.mjs');
  const { Graph } = await import('../../../../runtime/graph/graph.mjs');
  const { edgeFact, nodeFact, prov } = await import('../../../../runtime/graph/facts.mjs');
  const P = prov({ source_type: 'ast', source_ref: 't.py:1', extractor: 't@0', confidence: 'high' });
  const mod = (p) => nodeFact('module', p, { name: p, path: p, attrs: { language: 'python', loc: 50, sloc: 40, is_test: false, parse_quality: 'ast' } }, P);
  const imp = (a, b, attrs = {}) => edgeFact('IMPORTS', `module:${a}`, `module:${b}`, attrs, P);
  const det = detectors.find((d) => d.id === 'module.dependency-cycle' || d.name === 'dependency-cycle' || d.id === 'dependency-cycle');
  const count = (facts) => det.detect({ graph: Graph.fromFacts(facts), options: {} }).filter((d) => d.kind === 'module.dependency-cycle').length;
  const mods = [mod('a.py'), mod('b.py')];
  assert.equal(count([...mods, imp('a.py', 'b.py'), imp('b.py', 'a.py')]), 1);
  assert.equal(count([...mods, imp('a.py', 'b.py'), imp('b.py', 'a.py', { lazy: true })]), 0);
  assert.equal(count([...mods, imp('a.py', 'b.py'), imp('b.py', 'a.py', { type_only: true })]), 0);
});

test('a module named by dotted path in settings is referenced (fresh-audit regression)', async () => {
  const { default: adapter } = await import('../../../../adapters/language/python/index.mjs');
  const files = { 'config/settings.py': 'REST_FRAMEWORK = {"DEFAULT_AUTHENTICATION_CLASSES": ["apps.core.authentication.SessionAuthentication"]}\n', 'apps/core/authentication.py': 'class SessionAuthentication:\n    pass\n', 'apps/__init__.py': '', 'apps/core/__init__.py': '' };
  const items = Object.entries(files).map(([path, text]) => ({ file: { path, language: 'python' }, text }));
  const { spawnSync } = await import('node:child_process');
  const exec = async (argv, { input }) => { const r = spawnSync(argv[0], argv.slice(1), { input, encoding: 'utf8' }); return { record: { exit_code: r.status }, stdout: Buffer.from(r.stdout), stderr: Buffer.from(r.stderr), stdoutTail: r.stdout, stderrTail: r.stderr }; };
  for (const ctx of [{ options: {}, exec }, { options: {} }]) { // AST, then the lexical fallback
  const out = await adapter.extractBatch(items, ctx);
  const facts = adapter.link({ files: new Map(Object.keys(files).map((p) => [p, { path: p }])), factsByFile: out, options: {} });
  assert.ok(facts.some((f) => f.type === 'REFERENCES' && f.from === 'module:config/settings.py' && f.to === 'module:apps/core/authentication.py'));
  }
});

test('Python calls resolve symbols supplied by another extractor for a census-only target module', () => {
  const py = { extractor: 'python@test' };
  const files = new Map([['app.py', {}], ['models.py', {}]]);
  const factsByFile = new Map([
    ['app.py', [
      { kind: 'node', id: 'module:app.py', type: 'module', attrs: { language: 'python', imports: [
        { kind: 'from', module: 'models', level: 0, names: [{ name: 'save' }], line: 1 },
      ] }, provenance: py },
      { kind: 'node', id: 'function:app.py#run', type: 'function', name: 'run', attrs: { calls: ['save'], start_line: 2 }, provenance: py },
    ]],
    ['models.py', [{ kind: 'node', id: 'function:models.py#save', type: 'function', name: 'save', attrs: {}, provenance: { extractor: 'other@test' } }]],
  ]);
  const facts = adapter.link({ files, factsByFile });
  assert.ok(facts.some((f) => f.type === 'CALLS' && f.to === 'function:models.py#save'));
});

test('duplicate dotted names prefer the enclosing root, then the first candidate in path order', async () => {
  const { linked } = await repo({
    'pkg/pyproject.toml': '[project]\nname = "outer"\n',
    'pkg/api.py': 'value = 1\n',
    'pkg/src/api.py': 'value = 2\n',
    'pkg/src/api/__init__.py': 'value = 3\n',
    'pkg/src/sub/app.py': 'import api\n',
    'pkg/other/app.py': 'import api\n',
    'pkg2/pyproject.toml': '[project]\nname = "sibling"\n',
    'pkg2/src/api.py': 'value = 4\n',
    'pkg2/src/app.py': 'import api\n',
    'pkg22/app.py': 'import api\n',
  });
  const imports = pairs(linked, 'IMPORTS');
  assert.deepEqual(imports, [
    'module:pkg/other/app.py -> module:pkg/api.py',
    'module:pkg/src/sub/app.py -> module:pkg/src/api.py',
    'module:pkg2/src/app.py -> module:pkg2/src/api.py',
    'module:pkg22/app.py -> module:pkg/api.py',
  ]);
  const contains = pairs(linked, 'CONTAINS');
  assert.ok(contains.some((e) => e.endsWith(' -> module:pkg/src/sub/app.py')));
  assert.ok(!contains.some((e) => e.endsWith(' -> module:pkg22/app.py')));
});
