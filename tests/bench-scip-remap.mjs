// Alternate warm one-file remaps of two source trees against the same synthetic fixture.
// Usage: node tests/bench-scip-remap.mjs <baseline-tree> [documents] [rounds] [padding-bytes]
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { closeSync, openSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import * as S from './helpers/scip.mjs';

const pathOf = (i) => `web/Item${i}.cs`;
const symbolOf = (i) => S.sym('Bench', `Item${i}`);
const source = (i, ref = i % 2 === 1) => `namespace Bench { public class Item${i} { ${ref ? `private Item${i - 1} peer;` : 'private int value;'} } }\n`;

async function worker(root, count, padding) {
  const { cleanup, cfg, makeProject } = await import(pathToFileURL(join(root, 'tests/helpers/kernel.mjs')));
  const { mapRepository } = await import(pathToFileURL(join(root, 'runtime/graph/builder.mjs')));
  const { default: scip } = await import(pathToFileURL(join(root, 'adapters/semantic/scip/index.mjs')));
  const originalLink = scip.link;
  let scipLinkMs;
  scip.link = async (ctx) => {
    const start = performance.now();
    try { return await originalLink(ctx); }
    finally { scipLinkMs = Math.round(performance.now() - start); }
  };
  const files = { 'Bench.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n' };
  for (let i = 0; i < count; i++) files[pathOf(i)] = source(i);
  const p = makeProject({ files });
  const index = join(p.dir, 'index.scip');
  const fd = openSync(index, 'w');
  const ignoredField = S.lfield(90, Buffer.alloc(padding));
  let first;
  try {
    writeSync(fd, S.index({}));
    for (let i = 0; i < count; i++) {
      const symbol = symbolOf(i);
      const occurrences = [{ range: [0, 31, 35], symbol, roles: S.ROLE.Definition }];
      if (i % 2) occurrences.push({ range: [0, 47, 51], symbol: symbolOf(i - 1) });
      for (let j = 0; j < 18; j++) occurrences.push({ range: [j + 1, 0, 3], symbol: `local ${j}` });
      const doc = S.document({ path: pathOf(i), occurrences, symbols: [{ symbol, kind: S.KIND.Class }] });
      const record = S.lfield(2, Buffer.concat([doc, ignoredField]));
      writeSync(fd, record);
      first ??= record;
    }
    // A multi-target solution can list the same source document in two targets.
    writeSync(fd, first);
  } finally {
    closeSync(fd);
  }
  const time = new Date(Date.now() + 86_400_000);
  utimesSync(index, time, time);
  const options = { config: cfg({ mode: 'plan' }), configDigest: 'bench', history: false };
  async function map() {
    const start = performance.now();
    const summary = await mapRepository(p.ctx, options);
    assert.equal(summary.status, 'complete', JSON.stringify(summary.failures));
    return { wall_ms: Math.round(performance.now() - start), scip_link_ms: scipLinkMs, scip: summary.scip, derived: summary.derived, phases: summary.phases, generic: summary.link?.generic, load: loadavg()[0] };
  }
  const cold = await map();
  assert.equal(cold.scip.covered, count);
  process.send({ ready: true, bytes: statSync(index).size, cold });
  let edited = false;
  process.on('message', async (msg) => {
    if (msg === 'stop') {
      cleanup();
      process.disconnect();
      return;
    }
    edited = !edited;
    writeFileSync(join(p.dir, pathOf(1)), source(1, !edited));
    process.send(await map());
  });
}

const receive = (child) => new Promise((ok, fail) => {
  const gone = (code) => fail(new Error(`benchmark worker exited with code ${code}`));
  child.once('exit', gone);
  child.once('message', (message) => { child.off('exit', gone); ok(message); });
});

if (process.argv[2] === '--worker') {
  await worker(process.argv[3], Number(process.argv[4]), Number(process.argv[5]));
} else {
  assert.ok(process.argv[2], 'provide the baseline source tree');
  const count = Number(process.argv[3] ?? 20_000);
  const rounds = Number(process.argv[4] ?? 3);
  const padding = Number(process.argv[5] ?? 24_576);
  assert.ok(Number.isInteger(count) && count >= 2 && Number.isInteger(rounds) && rounds >= 1);
  assert.ok(Number.isInteger(padding) && padding >= 0);
  const roots = [resolve(process.argv[2]), fileURLToPath(new URL('../', import.meta.url))];
  const children = [];
  console.log(JSON.stringify({ node: process.version, cpus: availableParallelism(), documents: count + 1, rounds }));
  try {
    for (const [i, root] of roots.entries()) {
      const child = fork(fileURLToPath(import.meta.url), ['--worker', root, String(count), String(padding)]);
      children.push(child);
      console.log(JSON.stringify({ version: i ? 'after' : 'before', ...await receive(child) }));
    }
    for (let n = 0; n < rounds; n++) for (const i of [0, 1]) {
      const pending = receive(children[i]);
      children[i].send('edit');
      console.log(JSON.stringify({ version: i ? 'after' : 'before', round: n + 1, ...await pending }));
    }
  } finally {
    for (const child of children) if (child.connected) child.send('stop');
  }
}
