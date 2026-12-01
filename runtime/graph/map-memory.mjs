import { writeSync } from 'node:fs';
import { workerData } from 'node:worker_threads';

export const SAMPLE_INTERVAL_MS = 100;
export const MAP_PHASES = ['startup', 'census', 'extraction', 'all_facts', 'link', 'quality', 'discovery', 'history', 'coverage', 'projection', 'derived', 'publish', 'cleanup'];

// Write directly to the supervisor's pipe so synchronous mapping work cannot delay samples.
if (workerData?.mapRss) {
  const { phase, fd } = workerData.mapRss;
  const view = new Int32Array(phase);
  const sample = () => writeSync(fd, `${Atomics.load(view, 0)} ${process.memoryUsage.rss()}\n`);
  sample();
  setInterval(sample, SAMPLE_INTERVAL_MS);
}
