// Opening a project and its effective config, the same way for every command.

import { UnknotError } from '../../core/errors.mjs';
import { openProject } from '../../context.mjs';
import { loadConfig } from '../../policy/config.mjs';
import { runOwnerState } from '../../state/run-owner.mjs';
import { abandonStaleRun } from '../../state/runs.mjs';
import { currentActor } from '../util.mjs';

export function open(flags = {}, options = {}) {
  const ctx = openProject(flags.cwd ?? process.cwd(), options);
  const abandonedRun = options.readOnly ? null : abandonStaleRun(ctx);
  const cfg = loadConfig(ctx);
  if (cfg.notice && !flags.json) process.stderr.write(`unknot: ${cfg.notice}\n`);
  return { ctx, cfg, config: cfg.config, actor: currentActor(), abandonedRun };
}

export function runOwnerWarning(run, abandonedRun) {
  if (abandonedRun) return {
    detail: `Stale active run ${abandonedRun.id} (${abandonedRun.command}) was ended as abandoned because its owner exited.`,
  };
  if (!run) return null;
  const state = runOwnerState(run);
  const end = `unknot run end ${run.id}`;
  if (state === 'dead') return {
    stale: true, end_command: end,
    detail: `Stale active run ${run.id} (${run.command}) has lost its owner. A regular unknot status will end it, or run \`${end}\` in a project terminal.`,
  };
  if (state === 'unverified' || state === 'unrecorded') return {
    end_command: end,
    detail: `Active run ${run.id} (${run.command}) has ${state === 'unrecorded' ? 'no recorded owner' : 'an owner that could not be verified'}. If it was interrupted, run \`${end}\` in a project terminal.`,
  };
  return null;
}

export function requireCampaign(ctx, id) {
  if (!ctx.store.get('SELECT id FROM campaigns WHERE id = ?', id)) throw new UnknotError('UK_NOT_FOUND', `unknown campaign ${id}`);
}

export function sliceRow(ctx, id) {
  const row = ctx.store.get('SELECT * FROM slices WHERE id = ?', id);
  return row ? { ...row, body: JSON.parse(row.body) } : null;
}
