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

// Headers of libraries Odoo copies under static/lib/ (#596).
const LAME = '/**\n * lamejs, a Javascript mp3 encoder library\n * V.1.2.1\n * https://github.com/zhuker/lamejs/blob/master/LICENSE\n */\nvar a = 1;\n';
const UMD_LIB = '(function (global, factory) {\n  typeof exports === "object" ? factory(exports) : factory(global.lib = {});\n})(this, function (exports) {});\n';
const CLOSURE = '(function(){/*\n\n Copyright The Closure Library Authors.\n SPDX-License-Identifier: Apache-2.0\n*/\nvar a = 1;})();\n';
const ACE = '/* ***** BEGIN LICENSE BLOCK *****\n * Distributed under the BSD license:\n *\n * Copyright (c) 2010, Ajax.org B.V.\n * All rights reserved.\n */\nvar a = 1;\n';
const LICENSED_SOURCE = '/*\n * Chart.js Geo\n * Copyright (c) 2019 Samuel Gratzl\n * https://github.com/sgratzl/chartjs-chart-geo\n */\nvar a = 1;\n';

test('looksVendored: JavaScript license headers naming a source or version, UMD wrappers and compiler output (#596)', () => {
  for (const text of [LAME, UMD_LIB, CLOSURE, ACE, LICENSED_SOURCE, '/** @license MIT, version 4.2.0 */\nvar a = 1;\n', 'var Module = typeof Module != "undefined" ? Module : {};\n']) {
    assert.equal(looksVendored(text, 'javascript'), true, text);
    // Only JavaScript is judged by these rules.
    assert.equal(looksVendored(text, 'typescript'), false, text);
  }
  // The project's own license, with no source or version of its own, is project code; so is a marked project module.
  for (const text of [
    '/**\n * Copyright (c) 2024 Acme. Licensed under MIT.\n */\nvar a = 1;\n',
    '/*\n * Copyright 2024 Acme\n *\n * Licensed under the Apache License, Version 2.0 (the "License");\n * You may obtain a copy of the License at\n *\n *     http://www.apache.org/licenses/LICENSE-2.0\n */\nvar a = 1;\n',
    '/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not\n * distributed with this file, You can obtain one at http://mozilla.org/MPL/2.0/. */\nvar a = 1;\n',
    '// Part of Odoo. See LICENSE file for full copyright and licensing details.\n// https://www.odoo.com version 17.0\nvar a = 1;\n',
    '/** @odoo-module */\n/*\n * Copyright (c) 2024 Odoo, version 1.0.0, https://www.odoo.com\n */\nexport const a = 1;\n',
    '/** @odoo-module alias=@odoo/hoot-dom */\n(function (global, factory) {})(this, function () {});\n',
    'var a = 1;\n/* see https://example.org/spec v1.2 */\n',
  ]) assert.equal(looksVendored(text, 'javascript'), false, text);
});

test('census: libraries under an Odoo-style static/lib/ are vendored by header; .gitattributes decides either way (#596)', () => {
  const root = mkTmp(join(tmpdir(), 'unknot-census-'));
  const put = (p, c) => {
    mkdirSync(join(root, p.split('/').slice(0, -1).join('/') || '.'), { recursive: true });
    writeFileSync(join(root, p), c);
  };
  put('addons/mail/static/lib/lame/lame.js', LAME);
  put('addons/web/static/lib/zxing-library/zxing-library.js', UMD_LIB);
  put('addons/mail/static/lib/selfie_segmentation/selfie_segmentation.js', CLOSURE);
  put('addons/web/static/lib/hoot-dom/hoot-dom.js', '/** @odoo-module alias=@odoo/hoot-dom default=false */\nexport const a = 1;\n');
  put('addons/web/static/lib/own/own.js', '/** @odoo-module */\n/*\n * Copyright (c) 2024 Odoo, version 1.0.0\n */\nexport const a = 1;\n');
  put('addons/web/static/src/core/utils.js', '/**\n * Copyright (c) 2024 Odoo. Licensed under LGPL.\n */\nexport const a = 1;\n');
  put('addons/web/static/lib/kept/kept.js', LAME);
  put('addons/web/static/lib/marked/marked.js', 'var a = 1;\n');
  put('.gitattributes', 'addons/web/static/lib/kept/** linguist-vendored=false\naddons/web/static/lib/marked/** linguist-vendored\n');
  const { files } = census(root, { config: {} });
  const by = Object.fromEntries(files.map((f) => [f.path, f.kind]));
  for (const p of ['addons/mail/static/lib/lame/lame.js', 'addons/web/static/lib/zxing-library/zxing-library.js', 'addons/mail/static/lib/selfie_segmentation/selfie_segmentation.js', 'addons/web/static/lib/marked/marked.js']) assert.equal(by[p], 'vendored', p);
  for (const p of ['addons/web/static/lib/hoot-dom/hoot-dom.js', 'addons/web/static/lib/own/own.js', 'addons/web/static/src/core/utils.js', 'addons/web/static/lib/kept/kept.js']) assert.equal(by[p], 'source', p);
});
