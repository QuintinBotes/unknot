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
 * A batch has `2 * fileMs + fileMs / 30` per file (60 s + 1 s per file by default). Past it the
 * worker is terminated and the batch's files are retried one at a time in a fresh worker, each
 * with `fileMs`; a file that exceeds it becomes `{path, error: 'timed out after N s'}` (#618).
 * @returns {Promise<Array<{path, blob, bytes, facts} | {path, error, unparsed?}>>}
 */
export async function extractParallel({ moduleURL, root, files, commit, options, workers, batch = 64, consume = null, adapter = moduleURL, fileMs = Number(process.env.UNKNOT_EXTRACT_TIMEOUT_MS) || 30_000 }) {
  const count = Math.ceil(files.length / batch);
  const results = [];
  const take = consume ?? ((rows) => pushAll(results, rows));
  // An early slow batch can hold at most one window of completed results. Emit
  // in input order so the extraction pages are identical regardless of workers.
  const pending = new Map();
  const pool = [];
  const idle = new Set();
  // Worker -> { job, timers } while it runs a job; a job is one batch, run whole or file by file.
  const busy = new Map();
  const stopped = [];
  let next = 0, emitted = 0;
  try {
    await new Promise((resolve, reject) => {
      let done = false;
      const fail = (err) => { done = true; reject(err); };
      const spawn = () => {
        const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { moduleURL } });
        w.on('message', ({ results: rows }) => {
          if (done) return;
          try {
            const { job } = stop(w);
            if (job.single) pushAll(job.rows, rows);
            else job.rows = rows;
            if (job.rows.length < job.items.length) run(w, job);
            else finish(w, job);
          } catch (err) { fail(err); }
        });
        w.on('error', fail);
        w.on('exit', (code) => {
          if (!done) fail(new Error(`extraction worker exited (code ${code}) before finishing`));
        });
        return w;
      };
      const stop = (w) => {
        const state = busy.get(w);
        busy.delete(w);
        for (const t of state.timers) clearTimeout(t);
        return state;
      };
      const run = (w, job) => {
        const items = job.single ? [job.items[job.rows.length]] : job.items;
        const ms = job.single ? fileMs : 2 * fileMs + items.length * fileMs / 30;
        const timers = [setTimeout(() => expire(w), ms)];
        if (process.env.UNKNOT_DEBUG && !job.single) {
          timers.push(setTimeout(() => process.stderr.write(`unknot: extraction batch of ${items.length} files (${adapter}, first ${items[0].path}) is past half its ${ms / 1000} s deadline\n`), ms / 2));
        }
        busy.set(w, { job, timers });
        w.postMessage({ id: job.id, root, items, commit, options });
      };
      // A hung `extract` cannot be interrupted inside the thread: replace the whole worker.
      const expire = (w) => {
        if (done) return;
        try {
          const { job } = stop(w);
          w.removeAllListeners();
          stopped.push(w.terminate());
          const fresh = spawn();
          pool[pool.indexOf(w)] = fresh;
          if (!job.single) Object.assign(job, { single: true, rows: [] });
          else job.rows.push({ path: job.items[job.rows.length].path, error: `timed out after ${fileMs / 1000} s` });
          if (job.rows.length < job.items.length) run(fresh, job);
          else finish(fresh, job);
        } catch (err) { fail(err); }
      };
      const finish = (w, job) => {
        idle.add(w);
        pending.set(job.id, job.rows);
        while (pending.has(emitted)) {
          take(pending.get(emitted));
          pending.delete(emitted++);
        }
        dispatch();
      };
      const dispatch = () => {
        if (emitted === count) { done = true; resolve(); return; }
        for (const w of idle) {
          if (next === count || next - emitted >= 2 * pool.length) break;
          idle.delete(w);
          const id = next++;
          run(w, { id, items: files.slice(id * batch, (id + 1) * batch), single: false, rows: [] });
        }
      };
      for (let i = 0; i < Math.min(workers, count); i++) pool.push(spawn());
      for (const w of pool) idle.add(w);
      dispatch();
    });
  } finally {
    for (const { timers } of busy.values()) for (const t of timers) clearTimeout(t);
    await Promise.all([...stopped, ...pool.map((w) => w.terminate())]);
  }
  return results;
}
