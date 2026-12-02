import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';

after(() => {
  K.clock.resetClock();
  K.cleanup();
});

const at = (iso) => K.clock.setClock(() => new Date(iso));
const attrs = (p) => JSON.parse(p.ctx.store.get('SELECT attrs FROM nodes WHERE id = ?', 'module:src/a.js').attrs);
const map = (p) => {
  const config = K.cfg({ mode: 'plan' });
  config.decomposition = { ...config.decomposition, history_days: 1, history_min_commits: 0 };
  return mapRepository(p.ctx, { config, configDigest: 'd' });
};

function project() {
  // makeProject's first commit is dated before the window, the same for every project.
  Object.assign(process.env, { GIT_AUTHOR_DATE: '2026-06-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-06-01T00:00:00Z' });
  let p;
  try {
    p = K.makeProject();
  } finally {
    delete process.env.GIT_AUTHOR_DATE;
    delete process.env.GIT_COMMITTER_DATE;
  }
  const commit = (when, body) => {
    writeFileSync(join(p.dir, 'src/a.js'), body);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'c'], {
      cwd: p.dir, env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
    });
  };
  // Inside a one-day window counted to the second at 10:00 on the 10th, outside it at 12:00.
  commit('2026-06-09T11:00:00Z', 'export const a = 2;\n');
  commit('2026-06-10T09:00:00Z', 'export const a = 3;\n');
  return p;
}

test('a re-map later the same UTC day counts the same history as a cold map; a new day moves the window (#469)', async () => {
  const inc = project();
  at('2026-06-10T10:00:00Z');
  await map(inc);
  at('2026-06-10T12:00:00Z');
  writeFileSync(join(inc.dir, 'src/b.js'), 'export const b = 3;\n');
  await map(inc);
  const cold = project();
  await map(cold);
  assert.deepEqual(attrs(inc), attrs(cold));
  const sameDay = attrs(cold).churn_commits;

  at('2026-06-11T01:00:00Z');
  await map(inc);
  const nextDay = project();
  await map(nextDay);
  assert.deepEqual(attrs(inc), attrs(nextDay));
  assert.ok(attrs(inc).churn_commits < sameDay);
});
