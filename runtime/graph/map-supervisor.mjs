import { execFile, fork } from 'node:child_process';
import { totalmem } from 'node:os';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { UnknotError } from '../core/errors.mjs';
import { usesMapStaging } from '../state/map-staging.mjs';
import { withSpan } from '../telemetry/otel.mjs';
import { MAP_PHASES, SAMPLE_INTERVAL_MS } from './map-memory.mjs';

const MIB = 2 ** 20;
const exec = promisify(execFile);
const hasHeapLimit = (execArgv, nodeOptions) => /--max[-_]old[-_]space[-_]size\b/.test(`${execArgv.join(' ')} ${nodeOptions}`);

async function processTree(pid) {
  const ps = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
  const { stdout } = await exec(ps, ['-axo', 'pid=,ppid=,pgid=,rss='], { timeout: 1000, maxBuffer: 4 * MIB });
  const byParent = new Map();
  for (const line of stdout.trim().split('\n')) {
    const [id, parent, group, rss] = line.trim().split(/\s+/).map(Number);
    if (!parent || !Number.isFinite(rss)) continue;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push({ id, group, rss });
  }
  const tree = (byParent.get(process.pid) ?? []).filter((row) => row.id === pid);
  const seen = new Set([pid]);
  for (const { id } of tree) {
    for (const row of byParent.get(id) ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      tree.push(row);
    }
  }
  return tree;
}

function kill(pid, signal) {
  try { process.kill(pid, signal); } catch { /* the process may have exited */ }
}

/** Run one map in a fresh process. Extraction threads share its RSS. */
export function superviseMap(ctx, options) {
  return withSpan('map', {}, () => runWorker(ctx, options));
}

/**
 * Node flags for the map worker. A forked child gets V8's default old-space limit (~4 GB), which a
 * large repository's map exceeds while still fitting in RAM (#249): size it to half the machine's
 * memory (at least V8's default), unless the caller already chose a limit.
 */
export function workerExecArgv(execArgv = process.execArgv, nodeOptions = process.env.NODE_OPTIONS ?? '', mem = totalmem()) {
  if (hasHeapLimit(execArgv, nodeOptions)) return execArgv;
  const mb = Math.max(4096, Math.floor(mem / 1048576 / 2));
  return [...execArgv, `--max-old-space-size=${mb}`];
}

function runWorker({ root, paths, projectId, store }, { onProgress, ...options }) {
  const budget = options.config.limits?.max_map_rss_mb;
  const budgeted = Number.isFinite(budget);
  const execArgv = budgeted ? [...process.execArgv] : [...workerExecArgv()];
  const heapMb = budgeted && !hasHeapLimit(execArgv, process.env.NODE_OPTIONS ?? '')
    ? Math.max(512, Math.floor(budget - 1024)) : null; // ~1 GiB of the budget stays for SQLite, buffers and native memory
  if (heapMb !== null) execArgv.push(`--max-old-space-size=${heapMb}`);
  // The actual staging decision needs the census, which runs in the worker.
  if (usesMapStaging(store, options) && !execArgv.includes('--expose-gc')) execArgv.push('--expose-gc');
  const child = fork(new URL('./map-worker.mjs', import.meta.url), {
    detached: true,
    execArgv,
    stdio: ['ignore', 'inherit', budgeted ? 'pipe' : 'inherit', 'ipc', 'pipe'],
    serialization: 'advanced',
  });

  return new Promise((resolve, reject) => {
    const phases = { startup: { peak_rss_mb: null } };
    let phase = 'startup';
    let sampling;
    let samples = 0;
    let mapperSamples = 0;
    let failure;
    let result;
    let osPeakRss;
    let tree = [];
    let closed = false;
    let approved = false;
    let treeError;
    let external = false;
    let heapAborted = false;
    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      process.stderr.write(chunk);
      const message = stderrTail + chunk.toString();
      heapAborted ||= /heap out of memory/i.test(message);
      stderrTail = message.slice(-128);
    });

    const stop = async (error) => {
      if (failure || closed) return;
      failure = error;
      clearInterval(timer);
      if (!child.pid) return;
      // Freeze the mapper so it cannot start another detached broker command while we
      // enumerate its subprocesses. Cancel private process groups as well as the mapper.
      kill(child.pid, 'SIGSTOP');
      const descendants = await processTree(child.pid).catch(() => tree);
      const ids = new Set(descendants.map(({ id }) => id));
      const groups = new Set([child.pid]);
      for (const { id, group } of descendants) {
        if (group > 0 && ids.has(group)) groups.add(group);
        else kill(id, 'SIGKILL');
      }
      for (const group of groups) kill(-group, 'SIGKILL');
      child.kill('SIGKILL');
    };

    const record = (at, bytes) => {
      const rss = bytes / MIB;
      const entry = phases[at] ??= { peak_rss_mb: null };
      entry.peak_rss_mb = Math.max(entry.peak_rss_mb ?? 0, rss);
      if (budgeted && !approved && rss > budget) {
        void stop(new UnknotError('UK_BUDGET_EXCEEDED', `map exceeded limits.max_map_rss_mb (${budget} MiB) during ${at}: sampled ${rss.toFixed(1)} MiB`, {
          run_id: options.run?.id,
          details: { phase: at, limit_mb: budget, sampled_rss_mb: rss, sample_interval_ms: SAMPLE_INTERVAL_MS },
        }));
      }
    };

    const sample = () => {
      if (sampling || treeError || failure || closed || !child.pid) return sampling;
      const at = phase;
      sampling = processTree(child.pid).then((snapshot) => {
        if (closed || failure) return;
        if (!snapshot.length) throw new Error('mapper process missing from RSS sample');
        tree = snapshot;
        samples++;
        record(at, tree.reduce((sum, { rss }) => sum + rss, 0) * 1024);
      }).catch((err) => {
        treeError = err;
        if (budgeted && external && !approved) void unavailable(at);
      }).finally(() => { sampling = null; });
      return sampling;
    };

    const unavailable = (at) => stop(new UnknotError('UK_TOOL_FAILED', `cannot measure map subprocess RSS during ${at}: ${treeError.message}`));
    const timer = setInterval(sample, SAMPLE_INTERVAL_MS);
    let firstSample;
    const samplerStarted = new Promise((resolve) => { firstSample = resolve; });
    createInterface({ input: child.stdio[4] }).on('line', (line) => {
      if (failure || closed) return;
      const [index, bytes] = line.split(' ').map(Number);
      mapperSamples++;
      record(MAP_PHASES[index], bytes);
      firstSample();
    });
    const interrupt = () => { void stop(new UnknotError('UK_TOOL_FAILED', 'map interrupted')); };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    child.on('error', (err) => { void stop(err); });
    child.on('message', async (msg) => {
      if (failure) return;
      if (msg.phase) {
        record(phase, msg.rss);
        phase = msg.phase;
        phases[phase] ??= { peak_rss_mb: null };
      } else if (msg.check) {
        // Check again with all generation writes still uncommitted. Also ensure we
        // can sample subprocesses before any brokered extraction command can start.
        record(phase, msg.rss);
        await samplerStarted;
        await sampling;
        if (msg.check === 'publish' || !external) await sample();
        if (failure || closed) return;
        if (msg.check === 'exec') {
          if (treeError) return void unavailable(phase);
          external = true;
        } else approved = true;
        child.send({ permit: msg.check });
      } else if (msg.progress) {
        onProgress?.(...msg.progress);
      } else if (msg.error) {
        const { code, message, ...extra } = msg.error;
        failure = new UnknotError(code, message, extra);
      } else if (msg.result) {
        record(phase, msg.rss);
        result = msg.result;
        osPeakRss = msg.osPeakRss / 1024;
      }
    });
    child.on('close', (code, signal) => {
      closed = true;
      clearInterval(timer);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      if (failure || code !== 0 || !result) {
        reject(failure ?? (budgeted && heapAborted && signal === 'SIGABRT'
          ? new UnknotError('UK_BUDGET_EXCEEDED', `map exceeded limits.max_map_rss_mb (${budget} MiB) during ${phase}: the worker ran out of heap`, {
            run_id: options.run?.id,
            details: { phase, limit_mb: budget, ...(heapMb !== null && { heap_mb: heapMb }) },
          })
          : new UnknotError('UK_TOOL_FAILED', `map worker exited during ${phase} (${signal ?? code})`)));
        return;
      }
      const peak = Math.max(...Object.values(phases).map(({ peak_rss_mb }) => peak_rss_mb ?? 0));
      resolve({
        ...result,
        memory: {
          phases,
          sample_interval_ms: SAMPLE_INTERVAL_MS,
          mapper_samples: mapperSamples,
          process_tree_samples: samples,
          sampled_peak_rss_mb: peak,
          os_peak_rss_mb: osPeakRss,
          os_minus_sampled_rss_mb: osPeakRss - peak,
        },
      });
    });
    child.send({ context: { file: store.file, root, paths, projectId }, options, reportProgress: !!onProgress, budgeted });
  });
}
