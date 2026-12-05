// A small worker pool for per-file extraction (spec §28: bounded by configured workers).

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { pushAll } from '../core/arrays.mjs';
import { YAMLError } from '../core/yaml.mjs';

// The file's content does not parse (malformed YAML or JSON): unparsed input, not a failed extraction (#589).
export const unparsable = (err) => err instanceof YAMLError || err instanceof SyntaxError;

export function defaultWorkers(configured) {
  if (configured) return Math.max(1, Math.floor(configured));
  return Math.max(1, Math.min(8, availableParallelism() - 1));
}

/**
 * Run `adapter.extract` over `files` in `workers` threads, `batch` files per message.
 * @returns {Promise<Array<{path, blob, bytes, facts} | {path, error, unparsed?}>>}
 */
export async function extractParallel({ moduleURL, root, files, commit, options, workers, batch = 64, consume = null }) {
  const count = Math.ceil(files.length / batch);
  const pool = Array.from({ length: Math.min(workers, count) }, () => new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { moduleURL } }));
  const results = [];
  const take = consume ?? ((rows) => pushAll(results, rows));
  // An early slow batch can hold at most one window of completed results. Emit
  // in input order so the extraction pages are identical regardless of workers.
  const pending = new Map();
  const idle = new Set(pool);
  let next = 0, emitted = 0;
  try {
    await new Promise((resolve, reject) => {
      let done = false;
      const fail = (err) => { done = true; reject(err); };
      const dispatch = () => {
        if (emitted === count) { done = true; resolve(); return; }
        for (const w of idle) {
          if (next === count || next - emitted >= 2 * pool.length) break;
          idle.delete(w);
          const id = next++;
          w.postMessage({ id, root, items: files.slice(id * batch, (id + 1) * batch), commit, options });
        }
      };
      for (const w of pool) {
        w.on('message', ({ id, results: rows }) => {
          if (done) return;
          try {
            idle.add(w);
            pending.set(id, rows);
            while (pending.has(emitted)) {
              take(pending.get(emitted));
              pending.delete(emitted++);
            }
            dispatch();
          } catch (err) { fail(err); }
        });
        w.on('error', fail);
        w.on('exit', (code) => {
          if (!done) fail(new Error(`extraction worker exited (code ${code}) before finishing`));
        });
      }
      dispatch();
    });
  } finally {
    await Promise.all(pool.map((w) => w.terminate()));
  }
  return results;
}
