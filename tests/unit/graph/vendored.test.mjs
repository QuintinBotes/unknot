import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { census, looksVendored } from '../../../runtime/graph/census.mjs';
import { mkTmp } from '../../helpers/tmp.mjs';

test('looksVendored: bundle banners and unchecked third-party headers, not ordinary project files', () => {
  assert.equal(looksVendored('/*! @license DOMPurify 3.4.14 | (c) Cure53 | Apache-2.0 */\n(function(){})();'), true);
  assert.equal(looksVendored('/* eslint-disable */\n// @ts-nocheck\n\n/**\n * Slightly modified emscripten bindings of a library\n */\nexport const a = 1;'), true);
  assert.equal(looksVendored('/* eslint-disable */\n// @ts-nocheck\n// copied from https://example.org/lib\nexport const a = 1;'), true);
  // A lone @ts-nocheck, lint disabled alone, a plain license header and a `/*!` note without a license are project code.
  assert.equal(looksVendored('// @ts-nocheck\nexport const a = 1;'), false);
  assert.equal(looksVendored('/* eslint-disable */\nexport const a = 1;'), false);
  assert.equal(looksVendored('/**\n * Copyright (c) 2024 Acme. Licensed under MIT.\n */\nexport const a = 1;'), false);
  assert.equal(looksVendored('/*! note: keep this */\nexport const a = 1;'), false);
});

test('census: vendored libraries are recognised by banner, header and directory', () => {
  const root = mkTmp(join(tmpdir(), 'unknot-census-'));
  try {
    const put = (p, c) => {
      mkdirSync(join(root, p.split('/').slice(0, -1).join('/') || '.'), { recursive: true });
      writeFileSync(join(root, p), c);
    };
    put('Content/js/purify.js', '/*! @license DOMPurify 3.4.14 | (c) Cure53 */\nvar a = 1;\n');
    put('src/wasm.ts', '/* eslint-disable */\n// @ts-nocheck\n// emscripten output\nexport const a = 1;\n');
    put('js/tiny_mce/themes/mobile/theme.js', 'var a = 1;\n');
    put('js/tinymce/plugins/x.js', 'var a = 1;\n');
    put('web/wwwroot/lib/jquery/jquery.js', 'var a = 1;\n');
    put('src/own.ts', '// @ts-nocheck\nexport const a = 1;\n');
    const { files } = census(root, { config: {} });
    const by = Object.fromEntries(files.map((f) => [f.path, f.kind]));
    for (const p of ['Content/js/purify.js', 'src/wasm.ts', 'js/tiny_mce/themes/mobile/theme.js', 'js/tinymce/plugins/x.js', 'web/wwwroot/lib/jquery/jquery.js']) assert.equal(by[p], 'vendored', p);
    assert.equal(by['src/own.ts'], 'source');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('census: vendor directories in any case, minified files, versioned library directories and committed bundles (#539)', () => {
  const root = mkTmp(join(tmpdir(), 'unknot-census-'));
  try {
    const put = (p, c = 'var a = 1;\n') => {
      mkdirSync(join(root, p.split('/').slice(0, -1).join('/') || '.'), { recursive: true });
      writeFileSync(join(root, p), c);
    };
    const vendored = ['a/b/vendor/x.js', 'src/web/wwwroot/Vendor/popper-1.16.1/popper.js', 'Assets/Vendor/x.css', 'vendors/y.js', 'lib/z.min.js', 'site/z.min.css', 'wwwroot/lib-1.2.3/q.js', 'public/font-awesome-4.7.0/fa.js', 'web/static/js/lib/jquery-3.1.0/jquery.js'];
    // A source map with `mappings` mid-file (after `sourcesContent`) and `version` at the end, as OrchardCore's are.
    const generated = ['wwwroot/Scripts/bundle.js', 'wwwroot/Scripts/app.js', 'wwwroot/Scripts/late.js'];
    // A capitalised `Vendors/` in C# is the project's own namespace (nopCommerce's Nop.Services/Vendors), and
    // outside a static-assets root it is the project's own folder; so is a versioned folder deeper in one.
    // A `.map` that is not a JSON source map (a game level, a linker map) says nothing about its namesake.
    const source = ['src/vendored_helpers.js', 'src/vendor.ts', 'src/lib-1.2.3/q.js', 'wwwroot/Scripts/own.js', 'wwwroot/Scripts/v1.2.3.js', 'src/Nop.Services/Vendors/VendorService.cs', 'src/Shop/Vendor/VendorModel.cs', 'c/d/Vendor/x.js', 'ClientApp/src/pages/Vendors/List.js', 'wwwroot/js/admin/Vendor/list.js', 'public/releases/app-2.0.0/main.js', 'web/static/js/app-2.0.0/main.js', 'game/levels.js', 'game/linker.js'];
    for (const p of [...vendored, ...generated, ...source]) put(p);
    put('wwwroot/Scripts/bundle.map', '{"version":3,"sources":["<anon>"],"mappings":"AAAA"}');
    put('wwwroot/Scripts/app.js.map', '{"version":3,"sources":["app.ts"],"names":[],"mappings":"AAAA"}');
    put('wwwroot/Scripts/late.js.map', `{"mappings":"${'AAAA,'.repeat(3000)}","sources":["late.ts"],"names":[],"version":3,"file":"late.js"}`);
    put('game/levels.map', '{"version":3,"tiles":[[0,1],[1,0]],"spawn":{"x":1,"y":2}}');
    put('game/linker.map', 'Archive member included to satisfy reference by file (symbol)\n.text 0x0000 main.o\n');
    const { files } = census(root, { config: {} });
    const by = Object.fromEntries(files.map((f) => [f.path, f.kind]));
    for (const p of vendored) assert.equal(by[p], 'vendored', p);
    for (const p of generated) assert.equal(by[p], 'generated', p);
    for (const p of source) assert.equal(by[p], 'source', p);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
