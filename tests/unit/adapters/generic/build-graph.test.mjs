// Lexical references follow the declared build graph (#71): a file in project P links only to
// declarations in P or in a project P reaches through project references, and never to a type
// the language hides from P.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import adapter from '../../../../adapters/language/generic/index.mjs';
import { assertFact } from '../../../../runtime/graph/facts.mjs';
import { mapRepository } from '../../../../runtime/graph/builder.mjs';
import { Graph } from '../../../../runtime/graph/graph.mjs';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as K from '../../../helpers/kernel.mjs';

after(() => K.cleanup());

function build(sources) {
  const files = new Map();
  const factsByFile = new Map();
  for (const [path, text] of Object.entries(sources)) {
    const entry = { path, size: text.length, language: null, kind: 'source', blob: path };
    files.set(path, entry);
    const facts = adapter.extract(entry, text, { commit: 'test', options: {} });
    facts.forEach(assertFact);
    factsByFile.set(path, facts);
  }
  const notes = [];
  const stats = {};
  const linked = adapter.link({ files, factsByFile, options: {}, resolve: null, notes, stats });
  linked.forEach(assertFact);
  const all = [...[...factsByFile.values()].flat(), ...linked];
  const targets = (type, from) => all.filter((f) => f.kind === 'edge' && f.type === type && f.from === `module:${from}` && f.to.startsWith('module:')).map((e) => e.to.slice(7)).sort();
  return { all, notes, stats, imports: (from) => targets('IMPORTS', from), calls: (from) => targets('CALLS', from) };
}

const cls = (ns, name, body = '', head = '', mod = 'public ') => `${head}namespace ${ns}\n{\n    ${mod}class ${name}\n    {\n${body}\n    }\n}\n`;
const proj = (...refs) => `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${refs.map((r) => `    <ProjectReference Include="${r}" />`).join('\n')}\n  </ItemGroup>\n</Project>\n`;

test('scenario 1: of two same-named types, only the one in the user\'s own project links', () => {
  const g = build({
    'A/A.csproj': proj(),
    'A/Order.cs': cls('Shared.Models', 'Order', '        public void Ship() { }'),
    'A/Use.cs': cls('Shared.Models', 'Use', '        void F() { Order o = new Order(); o.Ship(); }'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Shared.Models', 'Order', '        public void Ship() { }'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['A/Order.cs']);
  assert.deepEqual(g.calls('A/Use.cs'), ['A/Order.cs']);
});

test('scenario 2: a type declared only in a referenced project links to it', () => {
  const g = build({
    'A/A.csproj': proj('..\\B\\B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Invoice i;', 'using Shop.Billing;\n'),
    'B/B.csproj': proj(),
    'B/Invoice.cs': cls('Shop.Billing', 'Invoice'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Invoice.cs']);
});

test('scenario 3: an internal type of a referenced project is hidden unless InternalsVisibleTo names the user', () => {
  const sources = (extra = {}) => ({
    'A/A.csproj': proj('../B/B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Helper h; Quiet q;', 'using Shop.Core;\n'),
    'B/B.csproj': proj(),
    'B/Helper.cs': cls('Shop.Core', 'Helper', '', '', 'internal '),
    'B/Quiet.cs': cls('Shop.Core', 'Quiet', '', '', ''),
    ...extra,
  });
  assert.deepEqual(build(sources()).imports('A/Use.cs'), []);
  // A friend assembly, named in the project file or by an assembly attribute, sees them.
  const friendProj = '<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n    <InternalsVisibleTo Include="A" />\n  </ItemGroup>\n</Project>\n';
  assert.deepEqual(build(sources({ 'B/B.csproj': friendProj })).imports('A/Use.cs'), ['B/Helper.cs', 'B/Quiet.cs']);
  const attr = '[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("A, PublicKey=0024")]\n';
  assert.deepEqual(build(sources({ 'B/Properties/AssemblyInfo.cs': attr })).imports('A/Use.cs'), ['B/Helper.cs', 'B/Quiet.cs']);
  // Another assembly named as a friend changes nothing for A.
  assert.deepEqual(build(sources({ 'B/Properties/AssemblyInfo.cs': attr.replace('"A,', '"A.Tests,') })).imports('A/Use.cs'), []);
});

test('scenario 3: a public partial declaration makes every part of the type visible', () => {
  const g = build({
    'A/A.csproj': proj('../B/B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Basket b;', 'using Shop.Core;\n'),
    'B/B.csproj': proj(),
    'B/Basket1.cs': cls('Shop.Core', 'Basket', '', '', 'public partial '),
    'B/Basket2.cs': cls('Shop.Core', 'Basket', '', '', 'partial '),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Basket1.cs', 'B/Basket2.cs']);
});

test('scenario 4: a name after a member access is never a type reference', () => {
  for (const access of ['order.Status', 'order. Status', 'order.\n            Status', 'order?. Status']) {
    const g = build({
      'A/Use.cs': cls('Shop.App', 'Use', `        object F(Order order) { return ${access}; }`, 'using Shop.Models;\n'),
      'A/Order.cs': cls('Shop.Models', 'Order'),
      'A/Status.cs': cls('Shop.Models', 'Status'),
    });
    assert.deepEqual(g.imports('A/Use.cs'), ['A/Order.cs'], access);
  }
});

test('scenario 5: a namespace declared in two projects resolves through the referenced one', () => {
  const g = build({
    'A/A.csproj': proj('../B/B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Customer c;', 'using Shared.Models;\n'),
    'B/B.csproj': proj(),
    'B/Customer.cs': cls('Shared.Models', 'Customer'),
    'C/C.csproj': proj(),
    'C/Customer.cs': cls('Shared.Models', 'Customer'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Customer.cs']);
});

test('scenario 6: a public type of a transitively referenced project is reachable', () => {
  const g = build({
    'A/A.csproj': proj('../B/B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Ledger l;', 'using Shop.Data;\n'),
    'B/B.csproj': proj('../C/C.csproj'),
    'C/C.csproj': proj(),
    'C/Ledger.cs': cls('Shop.Data', 'Ledger'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['C/Ledger.cs']);
});

test('the build graph never limits a file that belongs to no project', () => {
  const g = build({
    'scripts/Tool.cs': cls('Shared.Models', 'Tool', '        Order o;'),
    'A/A.csproj': proj(),
    'A/Order.cs': cls('Shared.Models', 'Order'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Shared.Models', 'Order'),
  });
  assert.deepEqual(g.imports('scripts/Tool.cs'), ['A/Order.cs', 'B/Order.cs']);
});

test('a project file that cannot be read keeps name matching, and the map says so', () => {
  const g = build({
    'A/A.csproj': 'not a project file\n',
    'A/Use.cs': cls('Shared.Models', 'Use', '        Order o;'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Shared.Models', 'Order'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Order.cs']);
  assert.ok(g.notes.some((n) => n.includes('A/A.csproj')), JSON.stringify(g.notes));
});

test('a reference through an MSBuild property leaves the project unrestricted; a reference spelled in another case still counts', () => {
  const g = build({
    'A/A.csproj': proj('$(SolutionDir)B\\B.csproj'),
    'A/Use.cs': cls('Shared.Models', 'Use', '        Order o;'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Shared.Models', 'Order'),
    'C/C.csproj': proj('..\\b\\b.csproj'),
    'C/Use.cs': cls('Shared.Models', 'Other', '        Order o;'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Order.cs']);
  assert.deepEqual(g.imports('C/Use.cs'), ['B/Order.cs']);
  assert.ok(g.notes.some((n) => n.includes('A/A.csproj')), JSON.stringify(g.notes));
});

test('a nopCommerce-style plugin resolves SolutionDir references against the solution directory on map and remap', async () => {
  const project = 'src/Plugins/Nop.Plugin.ExternalAuth.Facebook/Nop.Plugin.ExternalAuth.Facebook.csproj';
  const plugin = 'src/Plugins/Nop.Plugin.ExternalAuth.Facebook/Auth.cs';
  const web = 'src/Presentation/Nop.Web.Framework/Nop.Web.Framework.csproj';
  const webSource = 'src/Presentation/Nop.Web.Framework/Widget.cs';
  const solution = 'src/NopCommerce.sln';
  const sln = 'Microsoft Visual Studio Solution File, Format Version 12.00\n';
  const p = K.makeProject({ files: {
    [solution]: sln,
    [project]: proj('$(SolutionDir)\\Presentation\\Nop.Web.Framework\\Nop.Web.Framework.csproj'),
    [plugin]: cls('Plugin', 'Auth', '        Widget widget;', 'using Nop.Web;\n'),
    [web]: proj(),
    [webSource]: cls('Nop.Web', 'Widget'),
    'other/Other.csproj': proj(),
    'other/Widget.cs': cls('Nop.Web', 'Widget'),
  } });
  const map = () => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan', map: { staged: true } }), configDigest: 'd', history: false });
  const references = (g) => g.out(`package:${project}`, 'DEPENDS_ON').map((e) => e.to);
  const imports = (g) => g.out(`module:${plugin}`, 'IMPORTS').map((e) => e.to).sort();
  const summary = await map();
  let graph = Graph.fromStore(p.ctx.store);
  assert.deepEqual(references(graph), [`package:${web}`]);
  assert.deepEqual(imports(graph), [`module:${webSource}`]);
  assert.deepEqual(graph.node(`package:${project}`).attrs.local_deps, [web]);
  assert.equal(graph.node(`package:${project}`).attrs.references_unresolved, undefined);
  assert.ok(!summary.notices?.some((n) => n.includes('project references')));

  rmSync(join(p.dir, solution));
  const removed = await map();
  graph = Graph.fromStore(p.ctx.store);
  assert.deepEqual(references(graph), []);
  assert.deepEqual(imports(graph), ['module:other/Widget.cs', `module:${webSource}`].sort());
  assert.equal(graph.node(`package:${project}`).attrs.references_unresolved, true);
  assert.ok(removed.notices.some((n) => n.includes(project) && n.includes('$(SolutionDir)')));

  writeFileSync(join(p.dir, solution), sln);
  await map();
  assert.deepEqual(references(Graph.fromStore(p.ctx.store)), [`package:${web}`]);
});

test('project directory properties resolve independently and report every blocked property', () => {
  const g = build({
    'A/A.csproj': proj(
      '$(MSBuildThisFileDirectory)..\\b\\B.csproj',
      '$(MSBuildProjectDirectory)\\..\\C\\C.csproj',
      '$(SolutionDir)\\Missing.csproj',
      '$(OtherRoot)/B/B.csproj',
    ),
    'B/B.csproj': proj(),
    'C/C.csproj': proj(),
    'App.sln': 'Microsoft Visual Studio Solution File, Format Version 12.00\n',
  });
  const a = g.all.find((f) => f.id === 'package:A/A.csproj');
  assert.deepEqual(a.attrs.local_deps, ['B/B.csproj', 'C/C.csproj']);
  assert.equal(a.attrs.references_unresolved, true);
  assert.deepEqual(g.all.filter((f) => f.type === 'DEPENDS_ON' && f.from === a.id).map((f) => f.to), ['package:B/B.csproj', 'package:C/C.csproj']);
  assert.match(g.notes.join('\n'), /Unresolved MSBuild properties include \$\(OtherRoot\), \$\(SolutionDir\)/);
});

const repoRoot = (value = '$(MSBuildThisFileDirectory)', name = 'RepoRoot') => `<Project>\n  <PropertyGroup>\n    <${name} Condition=" '$(${name})' == '' OR !HasTrailingSlash('$(${name})') ">${value}</${name}>\n  </PropertyGroup>\n</Project>\n`;

test('a property a Directory.Build.props sets to its own directory resolves like a literal path (#592)', () => {
  const g = build({
    'Directory.Build.props': repoRoot(),
    'A/src/A.csproj': proj('$(RepoRoot)X/X.csproj'),
    'A/src/Use.cs': cls('Shared.Models', 'Use', '        Order o;'),
    'X/X.csproj': proj(),
    'X/Order.cs': cls('Shared.Models', 'Order'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Shared.Models', 'Order'),
  });
  const a = g.all.find((f) => f.id === 'package:A/src/A.csproj');
  assert.deepEqual(a.attrs.local_deps, ['X/X.csproj']);
  assert.equal(a.attrs.references_unresolved, undefined);
  assert.deepEqual(g.imports('A/src/Use.cs'), ['X/Order.cs']);
  assert.ok(!g.notes.some((n) => n.includes('A/src/A.csproj')), JSON.stringify(g.notes));
});

test('a property in a nested Directory.Build.props applies only below it, and a suffix is kept', () => {
  const g = build({
    'Directory.Build.props': repoRoot(),
    'N/Directory.Build.props': `${repoRoot('$(MSBuildThisFileDirectory)..\\lib\\', 'LibRoot')}`,
    'N/P/P.csproj': proj('$(LibRoot)L\\L.csproj', '$(RepoRoot)X\\X.csproj'),
    'Q/Q.csproj': proj('$(LibRoot)L\\L.csproj'),
    'lib/L/L.csproj': proj(),
    'X/X.csproj': proj(),
  });
  const pkg = (path) => g.all.find((f) => f.id === `package:${path}`);
  assert.deepEqual(pkg('N/P/P.csproj').attrs.local_deps, ['X/X.csproj', 'lib/L/L.csproj']);
  assert.equal(pkg('N/P/P.csproj').attrs.references_unresolved, undefined);
  assert.deepEqual(pkg('Q/Q.csproj').attrs.local_deps, []);
  assert.equal(pkg('Q/Q.csproj').attrs.references_unresolved, true);
  assert.match(g.notes.join('\n'), /Unresolved MSBuild properties include \$\(LibRoot\)/);
});

test('a property set to two values, or to anything but the file directory, stays unresolved', () => {
  const twice = '<Project>\n  <PropertyGroup>\n    <RepoRoot>$(MSBuildThisFileDirectory)</RepoRoot>\n    <RepoRoot Condition="x">elsewhere/</RepoRoot>\n    <Other>$(Root)src/</Other>\n  </PropertyGroup>\n</Project>\n';
  const g = build({
    'Directory.Build.props': twice,
    'A/A.csproj': proj('$(RepoRoot)X/X.csproj', '$(Other)X/X.csproj'),
    'X/X.csproj': proj(),
  });
  assert.equal(g.all.find((f) => f.id === 'package:A/A.csproj').attrs.references_unresolved, true);
  assert.match(g.notes.join('\n'), /Unresolved MSBuild properties include \$\(Other\), \$\(RepoRoot\)/);
});

test('a re-map after a Directory.Build.props change reads the project references again', async () => {
  const p = K.makeProject({ files: {
    'Directory.Build.props': repoRoot(),
    'A/src/A.csproj': proj('$(RepoRoot)X\\X.csproj'),
    'A/src/Use.cs': cls('Shared.Models', 'Use', '        Order o;'),
    'X/X.csproj': proj(),
    'X/Order.cs': cls('Shared.Models', 'Order'),
    'other/X/X.csproj': proj(),
    'other/X/Order.cs': cls('Shared.Models', 'Order'),
  } });
  const map = () => mapRepository(p.ctx, { config: K.cfg({ mode: 'plan', map: { staged: true } }), configDigest: 'd', history: false });
  const references = () => Graph.fromStore(p.ctx.store).out('package:A/src/A.csproj', 'DEPENDS_ON').map((e) => e.to);
  const imports = () => Graph.fromStore(p.ctx.store).out('module:A/src/Use.cs', 'IMPORTS').map((e) => e.to).sort();
  await map();
  assert.deepEqual(references(), ['package:X/X.csproj']);
  assert.deepEqual(imports(), ['module:X/Order.cs']);
  writeFileSync(join(p.dir, 'Directory.Build.props'), repoRoot('$(MSBuildThisFileDirectory)other/'));
  await map();
  assert.deepEqual(references(), ['package:other/X/X.csproj']);
  assert.deepEqual(imports(), ['module:other/X/Order.cs']);
  rmSync(join(p.dir, 'Directory.Build.props'));
  const removed = await map();
  assert.deepEqual(references(), []);
  assert.deepEqual(imports(), ['module:X/Order.cs', 'module:other/X/Order.cs']);
  assert.ok(removed.notices.some((n) => n.includes('A/src/A.csproj') && n.includes('$(RepoRoot)')));
});

test('SolutionDir follows listed membership across directories and avoids ambiguous targets', () => {
  const sln = 'Project("{0}") = "App", "..\\App\\App.csproj", "{1}"\nEndProject\n';
  const files = {
    'App/App.csproj': proj('$(SolutionDir)Library\\Library.csproj'),
    'one/App.sln': sln,
    'one/Library/Library.csproj': proj(),
    'two/Library/Library.csproj': proj(),
  };
  const references = (g) => g.all.filter((f) => f.type === 'DEPENDS_ON' && f.from === 'package:App/App.csproj').map((f) => f.to);
  assert.deepEqual(references(build(files)), ['package:one/Library/Library.csproj']);
  const ambiguous = build({ ...files, 'two/App.sln': sln });
  assert.deepEqual(references(ambiguous), []);
  assert.match(ambiguous.notes.join('\n'), /Unresolved MSBuild properties include \$\(SolutionDir\)/);
});

test('a linked source file belongs to every project that compiles it', () => {
  const linked = (projects) => build({
    'Shared/Link.cs': cls('Shop.Shared', 'Link', '        Widget w;', 'using Shop.Ui;\n'),
    'A/A.csproj': projects.includes('A') ? proj().replace('<ItemGroup>', '<ItemGroup>\n    <Compile Include="..\\Shared\\Link.cs" Link="Link.cs" />') : proj(),
    'B/B.csproj': projects.includes('B') ? proj().replace('<ItemGroup>', '<ItemGroup>\n    <Compile Include="../Shared/Link.cs" />') : proj(),
    'B/Widget.cs': cls('Shop.Ui', 'Widget'),
  });
  assert.deepEqual(linked(['A']).imports('Shared/Link.cs'), []);
  assert.deepEqual(linked(['A', 'B']).imports('Shared/Link.cs'), ['B/Widget.cs']);
});

test('Java: a package-private class is not linked from another package', () => {
  const g = build({
    'a/src/main/java/com/x/Use.java': 'package com.x;\nimport com.y.Helper;\nimport com.y.Open;\npublic class Use { Helper h; Open o; }\n',
    'b/src/main/java/com/y/Helper.java': 'package com.y;\nclass Helper { }\n',
    'b/src/main/java/com/y/Open.java': 'package com.y;\npublic class Open { }\n',
    'b/src/main/java/com/y/Near.java': 'package com.y;\npublic class Near { Helper h; }\n',
  });
  assert.deepEqual(g.imports('a/src/main/java/com/x/Use.java'), ['b/src/main/java/com/y/Open.java']);
  assert.deepEqual(g.imports('b/src/main/java/com/y/Near.java'), ['b/src/main/java/com/y/Helper.java']);
});

test('Kotlin: an internal class is not linked from another module', () => {
  const g = build({
    'app/build.gradle': "dependencies { implementation project(':core') }\n",
    'app/src/main/kotlin/com/x/Use.kt': 'package com.x\nimport com.y.Helper\nimport com.y.Open\nclass Use(val h: Helper, val o: Open)\n',
    'core/build.gradle': '\n',
    'core/src/main/kotlin/com/y/Helper.kt': 'package com.y\ninternal class Helper\n',
    'core/src/main/kotlin/com/y/Open.kt': 'package com.y\nclass Open\n',
  });
  assert.deepEqual(g.imports('app/src/main/kotlin/com/x/Use.kt'), ['core/src/main/kotlin/com/y/Open.kt']);
});

test('FR-005: the map summary counts the candidate edges the build graph rejected', async () => {
  const p = K.makeProject({ files: {
    'A/A.csproj': proj(),
    'A/Order.cs': cls('Shared.Models', 'Order'),
    'A/Use.cs': cls('Shared.Models', 'Use', '        Order o; Invoice i;'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Shared.Models', 'Order'),
    'B/Invoice.cs': cls('Shared.Models', 'Invoice'),
  } });
  const r = await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', scope: [], history: false });
  assert.deepEqual(r.build_graph, { rejected: 2 });
});

test('two project files with one name keep their own references', () => {
  const g = build({
    'svc1/Api/Api.csproj': proj('../Billing/Billing.csproj'),
    'svc1/Api/Use.cs': cls('Svc1.Api', 'Use', '        Charge c;', 'using Svc1.Billing;\n'),
    'svc1/Billing/Billing.csproj': proj(),
    'svc1/Billing/Charge.cs': cls('Svc1.Billing', 'Charge'),
    'svc2/Api/Api.csproj': proj(),
    'svc2/Api/Use.cs': cls('Svc2.Api', 'Use', '        Charge c;', 'using Svc1.Billing;\n'),
  });
  assert.deepEqual(g.imports('svc1/Api/Use.cs'), ['svc1/Billing/Charge.cs']);
  assert.deepEqual(g.imports('svc2/Api/Use.cs'), []);
  const gradle = build({
    'feature-a/api/build.gradle': "dependencies { implementation project(':shared:model') }\n",
    'feature-b/api/build.gradle': "dependencies { implementation project(':shared:util') }\n",
    'shared/model/build.gradle': '\n',
    'shared/util/build.gradle': '\n',
  });
  const deps = (from) => gradle.all.filter((f) => f.kind === 'edge' && f.type === 'DEPENDS_ON' && f.from === from).map((e) => e.to);
  assert.deepEqual(deps('package:feature-a/api/build.gradle'), ['package:shared/model/build.gradle']);
  assert.deepEqual(deps('package:feature-b/api/build.gradle'), ['package:shared/util/build.gradle']);
});

test('a reference attribute in single quotes counts', () => {
  const g = build({
    'A/A.csproj': "<Project Sdk='Microsoft.NET.Sdk'>\n  <ItemGroup>\n    <ProjectReference Include='../B/B.csproj' />\n  </ItemGroup>\n</Project>\n",
    'A/Use.cs': cls('Shop.App', 'Use', '        Helper h;', 'using Shop.Core;\n'),
    'B/B.csproj': proj(),
    'B/Helper.cs': cls('Shop.Core', 'Helper'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Helper.cs']);
});

test('a friend named by an AssemblyAttribute item sees internal types', () => {
  const friend = '<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n    <AssemblyAttribute Include="System.Runtime.CompilerServices.InternalsVisibleTo">\n      <_Parameter1>A</_Parameter1>\n    </AssemblyAttribute>\n  </ItemGroup>\n</Project>\n';
  const g = build({
    'A/A.csproj': proj('../B/B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Helper h;', 'using Shop.Core;\n'),
    'B/B.csproj': friend,
    'B/Helper.cs': cls('Shop.Core', 'Helper', '', '', 'internal '),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['B/Helper.cs']);
});

test('an internal type stays hidden when a public type of the same name lives in another namespace', () => {
  const g = build({
    'A/A.csproj': proj('../B/B.csproj'),
    'A/Use.cs': cls('Shop.App', 'Use', '        Helper h;', 'using Shop.Y;\n'),
    'B/B.csproj': proj(),
    'B/Y/Helper.cs': cls('Shop.Y', 'Helper', '', '', 'internal '),
    'B/Z/Helper.cs': cls('Shop.Z', 'Helper'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), []);
});

test('Java: a type nested in an interface is public; a static import of a package-private class is not linked', () => {
  const g = build({
    'a/src/main/java/com/x/Use.java': 'package com.x;\nimport com.y.Api.Request;\nimport static com.y.Hidden.LIMIT;\npublic class Use { Request r; }\n',
    'b/src/main/java/com/y/Api.java': 'package com.y;\npublic interface Api {\n  class Request { }\n}\n',
    'b/src/main/java/com/y/Hidden.java': 'package com.y;\nclass Hidden { static final int LIMIT = 1; }\n',
  });
  assert.deepEqual(g.imports('a/src/main/java/com/x/Use.java'), ['b/src/main/java/com/y/Api.java']);
});

test('FR-005: a declaration name matching would never have linked is not counted as rejected', () => {
  const g = build({
    'A/A.csproj': proj(),
    'A/Use.cs': cls('Shop.App', 'Use', '        Order o;', 'using Shop.Models;\n', 'public class Use : Base { } public '),
    'A/Order.cs': cls('Shop.Models', 'Order'),
    'B/B.csproj': proj(),
    'B/Order.cs': cls('Other.Place', 'Order'),
    'B/Base.cs': cls('Other.Place', 'Base'),
    'C/C.csproj': proj(),
    'C/Base.cs': cls('Third.Place', 'Base'),
  });
  assert.deepEqual(g.imports('A/Use.cs'), ['A/Order.cs']);
  assert.deepEqual(g.stats.build_graph, { rejected: 0 });
});

test('the projects whose references cannot be read are named in one notice', () => {
  const g = build({
    'A/A.csproj': proj('$(RepoRoot)B/B.csproj'),
    'B/B.csproj': 'not a project file\n',
    'C/C.csproj': proj('$(RepoRoot)B/B.csproj'),
    'A/X.cs': cls('Shop', 'X'),
  });
  const notes = g.notes.filter((n) => n.includes('could not be read'));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /3 \.NET project\(s\).*A\/A\.csproj, B\/B\.csproj, C\/C\.csproj/);
});

test('a dependency name two crates share resolves to the crate the manifest names by path (#109)', () => {
  const crate = (name, deps = '') => `[package]\nname = "${name}"\n\n[dependencies]\n${deps}`;
  const g = build({
    'ws1/app/Cargo.toml': crate('app', 'common = { path = "../common" }\n'),
    'ws1/common/Cargo.toml': crate('common'),
    'ws2/common/Cargo.toml': crate('common'),
  });
  const deps = g.all.filter((f) => f.kind === 'edge' && f.type === 'DEPENDS_ON' && f.from === 'package:ws1/app/Cargo.toml' && f.to.startsWith('package:')).map((f) => f.to);
  assert.deepEqual(deps, ['package:ws1/common/Cargo.toml']);
});
