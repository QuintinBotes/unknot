// Phase one shares signed decisions, never private keys, patch worktrees or
// approval grants. Each clone still enforces its local evidence and policy.
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJSON, randomId } from '../core/canonical.mjs';
import { nowISO } from '../core/clock.mjs';
import { auditPublicKeyPem } from '../core/keys.mjs';
import { sharedCheckpointPath, SHARED_PROJECTION_CURSOR } from '../core/project.mjs';
import { UnknotError } from '../core/errors.mjs';
import { appendEvent, verifyLedger } from './ledger.mjs';
import { projectShared, sharedRoster, signSharedEvent } from './shared-events.mjs';
import { advanceRef, appendSharedFile, createAnchor, INCOMING_REF, LEDGER_REF, mergeSharedTips, readSharedFiles, refTip, verifyAnchor, verifyExtension } from './shared-ref.mjs';

const HOLD = 'BLOCKED_SHARED_CONFLICT';
const refuse = (reason) => { throw new UnknotError('UK_STATE_CONFLICT', reason); };

function enrolled(ctx) {
  const file = sharedCheckpointPath(ctx.root);
  if (!existsSync(file)) refuse('enroll this checkout before using the shared ledger');
  const { roster, anchor, local, remote } = JSON.parse(readFileSync(file, 'utf8'));
  return { trust: sharedRoster(roster), anchor, cursor: { local, remote } };
}

function saveCheckpoint(root, record, initial = false) {
  const file = sharedCheckpointPath(root), dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, 'ledger-' + randomId());
  writeFileSync(tmp, canonicalJSON(record), { flag: 'wx', mode: 0o600 });
  try {
    if (initial) linkSync(tmp, file);
    else renameSync(tmp, file);
  } finally { if (existsSync(tmp)) unlinkSync(tmp); }
}

export function enrollShared(ctx, roster, checkpoint) {
  const { root, store } = ctx;
  const trust = sharedRoster(roster);
  return store.tx(() => {
    const previous = existsSync(sharedCheckpointPath(root)) ? enrolled(ctx) : null;
    const anchor = checkpoint === 'new' ? (previous?.anchor ?? createAnchor(root)) : checkpoint;
    verifyAnchor(root, anchor);
    if (previous && (previous.anchor !== anchor || previous.trust.id !== trust.id)) refuse('this checkout already has a different ledger enrollment');
    const ref = refTip(root, LEDGER_REF);
    if (!previous && ref && ref !== anchor) refuse('fetch incoming history into refs/unknot/incoming before enrollment');
    const last = previous?.cursor.local ?? anchor;
    if (ref) verifyExtension(root, ref, last, anchor);
    else if (last !== anchor) refuse('the previously accepted local ledger ref is missing');
    if (!previous) saveCheckpoint(root, { roster: trust.roster, anchor, local: anchor, remote: anchor }, true);
    if (!ref) advanceRef(root, null, anchor);
    if (last === anchor && !store.meta(SHARED_PROJECTION_CURSOR)) store.meta(SHARED_PROJECTION_CURSOR, anchor);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS shared_holds (campaign TEXT, slice TEXT, prior TEXT, PRIMARY KEY(campaign,slice));
      CREATE TABLE IF NOT EXISTS shared_resolutions (campaign TEXT, slice TEXT, resolution TEXT, PRIMARY KEY(campaign,slice));
      CREATE TRIGGER IF NOT EXISTS shared_hold_insert BEFORE INSERT ON slices
        WHEN EXISTS (SELECT 1 FROM shared_holds WHERE campaign=NEW.campaign_id AND slice=NEW.id)
        BEGIN SELECT RAISE(ABORT, 'unresolved shared ledger conflict'); END;
      CREATE TRIGGER IF NOT EXISTS shared_hold_update BEFORE UPDATE ON slices
        WHEN EXISTS (SELECT 1 FROM shared_holds WHERE campaign=OLD.campaign_id AND slice=OLD.id)
          AND (NEW.state!='BLOCKED_SHARED_CONFLICT' OR NEW.id!=OLD.id OR NEW.campaign_id IS NOT OLD.campaign_id)
        BEGIN SELECT RAISE(ABORT, 'unresolved shared ledger conflict'); END;
    `);
    return { repository: trust.roster.repository, roster: trust.id, anchor };
  });
}

function projection(ctx, trust, tip) {
  const files = readSharedFiles(ctx.root, tip);
  const view = projectShared(trust, files);
  if (view.rejected.length) throw new UnknotError('UK_INTEGRITY', 'shared ledger contains rejected events', { details: view });
  return { files, view };
}

function holdSlices(ctx, slices) {
  const { store } = ctx;
  for (const s of slices) {
    const row = store.get('SELECT state FROM slices WHERE campaign_id=? AND id=?', s.campaign, s.slice);
    const held = store.get('SELECT prior FROM shared_holds WHERE campaign=? AND slice=?', s.campaign, s.slice);
    const winner = s.state === 'conflict' ? null : s.heads[0];
    const last = winner?.resolution && store.get('SELECT resolution FROM shared_resolutions WHERE campaign=? AND slice=?', s.campaign, s.slice);
    let to;
    if (s.state === 'conflict' && !held) {
      store.run('INSERT INTO shared_holds VALUES(?,?,?)', s.campaign, s.slice, row?.state ?? null);
      to = HOLD;
    } else if (winner && (held || (winner.resolution && last?.resolution !== winner.resolution))) {
      store.run('INSERT OR REPLACE INTO shared_resolutions VALUES(?,?,?)', s.campaign, s.slice, winner.resolution);

      store.run('DELETE FROM shared_holds WHERE campaign=? AND slice=?', s.campaign, s.slice);
      // A resolution is not a local approval grant. A local decision with a
      // different source must go back through planning and its ordinary guards.
      const local = store.get(`SELECT hash,payload FROM events WHERE campaign_id=? AND slice_id=? AND type='state.transition'
        AND actor!='runtime:shared-ledger' ORDER BY seq DESC LIMIT 1`, s.campaign, s.slice);
      const prior = held ? held.prior : row?.state;
      if (local?.hash === winner.source && JSON.parse(local.payload).to === s.state && prior === s.state) to = prior;
      else if (prior === 'ABANDONED' || s.state === 'ABANDONED') to = 'ABANDONED';
      else to = 'NEEDS_REPLAN';
    } else continue;
    if (!row || row.state === to) continue;
    store.run('UPDATE slices SET state=?,version=version+1,updated_at=? WHERE campaign_id=? AND id=?', to, nowISO(), s.campaign, s.slice);
    appendEvent(ctx, { type: 'state.transition', actor: 'runtime:shared-ledger', campaign_id: s.campaign, slice_id: s.slice,
      payload: { entity: 'slice', from: row.state, to, reason: 'shared ledger projection', heads: s.heads.map((h) => h.id) } });
  }
}

function current(ctx) {
  const { trust, anchor, cursor } = enrolled(ctx);
  const local = refTip(ctx.root, LEDGER_REF);
  verifyExtension(ctx.root, local, cursor.local, anchor);
  return { trust, anchor, cursor, local };
}

export function sharedStatus(ctx) {
  const { trust, cursor, local } = current(ctx);
  if (local !== cursor.local || local !== ctx.store.meta(SHARED_PROJECTION_CURSOR)) refuse('the ref has advanced; sync before reading the accepted projection');
  return { tip: local, ...projection(ctx, trust, local).view };
}

function publish(ctx, trust, anchor, old, tip, remote) {
  const { view } = projection(ctx, trust, tip);
  holdSlices(ctx, view.slices);
  ctx.store.meta(SHARED_PROJECTION_CURSOR, tip);
  // If SQLite rolls back after update-ref, the next sync verifies the ref
  // against the previous cursor and reapplies the projection idempotently.
  advanceRef(ctx.root, old, tip);
  saveCheckpoint(ctx.root, { roster: trust.roster, anchor, local: tip, remote });
  return { tip, ...view };
}

export function syncShared(ctx) {
  return ctx.store.tx(() => {
    const { trust, anchor, cursor, local } = current(ctx);
    const incoming = refTip(ctx.root, INCOMING_REF);
    if (!incoming && cursor.remote !== anchor) refuse('the previously fetched ledger ref is missing');
    if (incoming) verifyExtension(ctx.root, incoming, cursor.remote, anchor);
    const tip = incoming ? mergeSharedTips(ctx.root, local, incoming) : local;
    return publish(ctx, trust, anchor, local, tip, incoming ?? cursor.remote);
  });
}

export function recordShared(ctx, { campaign, slice, actor, privateKey, source, choice, heads }) {
  return ctx.store.tx(() => {
    const { trust, anchor, local, cursor } = current(ctx);
    if (local !== cursor.local || local !== ctx.store.meta(SHARED_PROJECTION_CURSOR)) refuse('sync the outstanding ref before recording');
    const { view, files } = projection(ctx, trust, local);
    const currentSlice = view.slices.find((s) => s.campaign === campaign && s.slice === slice);
    const parents = currentSlice?.heads.map((h) => h.id) ?? [];
    let data;
    if (choice !== undefined) {
      if (currentSlice?.state !== 'conflict' || !Array.isArray(heads) || canonicalJSON(heads.slice().sort()) !== canonicalJSON(parents)) refuse('resolution must name every current competing head');
      data = { kind: 'resolve', choice };
    } else {
      if (!verifyLedger(ctx.store, auditPublicKeyPem(ctx.projectId)).ok) refuse('the local ledger signature chain is invalid');
      const row = ctx.store.get("SELECT payload,actor FROM events WHERE type='state.transition' AND campaign_id=? AND slice_id=? AND hash=?", campaign, slice, source);
      if (!row || row.actor === 'runtime:shared-ledger') refuse('record a guarded transition from the verified local slice ledger');
      const transition = JSON.parse(row.payload);
      if (transition.entity !== 'slice') refuse('source event is not a slice transition');
      for (const [id, text] of files) {
        const published = JSON.parse(text).event;
        if (published.source === source && published.campaign === campaign && published.slice === slice) return { id, tip: local, ...view };
      }
      if (currentSlice?.state === 'conflict') refuse('resolve the competing heads first');
      if (heads && canonicalJSON(heads) !== canonicalJSON(parents)) refuse('the slice changed after confirmation; review its current head');
      if (currentSlice && currentSlice.state !== transition.from) refuse('local transition does not extend the shared slice state');
      data = { kind: 'transition', from: transition.from, to: transition.to, source };
    }
    const { id, text } = signSharedEvent(trust, { ...data, campaign, slice, actor, parents }, privateKey);
    const tip = appendSharedFile(ctx.root, local, id, text);
    return { id, ...publish(ctx, trust, anchor, local, tip, cursor.remote) };
  });
}
