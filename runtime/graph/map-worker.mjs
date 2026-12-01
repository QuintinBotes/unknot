import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { toErrorJSON } from '../core/errors.mjs';
import { sendAll } from '../core/ipc.mjs';
import { MAP_PHASES } from './map-memory.mjs';

if (process.send) {
  const disconnected = () => process.exit(1);
  process.once('disconnect', disconnected);
  process.once('message', async ({ context, options, reportProgress, budgeted }) => {
    let store;
    let subprocessPermission;
    const phaseIndex = new Int32Array(new SharedArrayBuffer(4));
    const sampler = new Worker(new URL('./map-memory.mjs', import.meta.url), {
      workerData: { mapRss: { phase: phaseIndex.buffer, fd: 4 } },
    });
    const permit = async (check) => {
      const permission = once(process, 'message');
      process.send({ check, rss: process.memoryUsage.rss() });
      const [message] = await permission;
      if (message.permit !== check) throw new Error(`map ${check} was not authorized`);
    };
    try {
      const [{ openStore }, { mapRepository }] = await Promise.all([
        import('../state/store.mjs'),
        import('./builder.mjs'),
      ]);
      store = openStore(context.file);
      const onPhase = (phase) => {
        Atomics.store(phaseIndex, 0, MAP_PHASES.indexOf(phase));
        process.send({ phase, rss: process.memoryUsage.rss() });
      };
      const result = await mapRepository({ ...context, store }, {
        ...options,
        onPhase,
        onProgress: reportProgress ? (...progress) => process.send({ progress }) : null,
        beforePublish: budgeted ? () => permit('publish') : null,
        beforeExec: budgeted ? () => (subprocessPermission ??= permit('exec')) : null,
      });
      store.close();
      await sendAll({ result, rss: process.memoryUsage.rss(), osPeakRss: process.resourceUsage().maxRSS });
    } catch (err) {
      store?.close();
      await sendAll({ error: toErrorJSON(err) });
    } finally {
      await sampler.terminate();
      process.off('disconnect', disconnected);
      if (process.connected) process.disconnect();
    }
  });
}
