// #422: a worker's final message must reach the parent even when it disconnects right after sending.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const ipc = new URL('../../../runtime/core/ipc.mjs', import.meta.url).href;
const child = `
const { sendAll } = await import(${JSON.stringify(ipc)});
await sendAll({ result: 'x'.repeat(32 * 1024 * 1024) });
process.disconnect();
`;

test('a large final message is delivered before the worker disconnects', async () => {
  const worker = spawn(process.execPath, ['--input-type=module', '--eval', child], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let size = 0;
  worker.on('message', (msg) => { size = msg.result.length; });
  const [code] = await new Promise((resolve) => worker.on('close', (...args) => resolve(args)));
  assert.equal(code, 0);
  assert.equal(size, 32 * 1024 * 1024);
});
