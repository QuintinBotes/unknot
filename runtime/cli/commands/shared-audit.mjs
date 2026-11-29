import { readFileSync } from 'node:fs';
import { loadApproverKey } from '../../core/keys.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { sharedRoster } from '../../state/shared-events.mjs';
import { enrollShared, recordShared, sharedStatus, syncShared } from '../../state/shared-ledger.mjs';
import { output, prompt, requireHumanTTY } from '../util.mjs';

export async function sharedAudit(ctx, args, flags) {
  const [sub = 'status', ...params] = args;
  let result;
  if (sub === 'status') result = sharedStatus(ctx);
  else if (sub === 'sync') result = syncShared(ctx);
  else if (sub === 'enroll') {
    requireHumanTTY('enrolling a shared ledger');
    const [file, checkpoint] = params;
    if (!file || !checkpoint || params.length !== 2) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot audit shared enroll <roster.json> <new|trusted-genesis-commit>');
    const trust = sharedRoster(JSON.parse(readFileSync(file, 'utf8')));
    output(JSON.stringify({ ...trust.roster, roster_digest: trust.id, checkpoint }, null, 2));
    if (prompt('Type the roster digest to enroll this checkout: ').trim() !== trust.id) throw new UnknotError('UK_POLICY_DENIED', 'enrollment confirmation did not match');
    result = enrollShared(ctx, trust.roster, checkpoint);
  } else if (sub === 'record' || sub === 'resolve') {
    requireHumanTTY('signing a shared ledger event');
    const [campaign, slice, sourceOrChoice, ...heads] = params;
    const actor = flags.as;
    if (!campaign || !slice || !sourceOrChoice || typeof actor !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(actor)) throw new UnknotError('UK_CONFIG_INVALID', 'provide the campaign, slice, event hash and --as <registered key name>');
    if (sub === 'record' && heads.length) throw new UnknotError('UK_CONFIG_INVALID', 'record takes one source event hash');
    const before = sharedStatus(ctx).slices.find((s) => s.campaign === campaign && s.slice === slice);
    const source = sub === 'record' && ctx.store.get("SELECT payload FROM events WHERE hash=? AND type='state.transition' AND campaign_id=? AND slice_id=?", sourceOrChoice, campaign, slice);
    if (sub === 'record' && !source) throw new UnknotError('UK_NOT_FOUND', 'no matching local slice transition');
    output(JSON.stringify({ action: sub, ...(source && { transition: JSON.parse(source.payload) }), campaign, slice, actor, current: before ?? null, [sub === 'record' ? 'source' : 'choice']: sourceOrChoice, heads }, null, 2));
    if (prompt('Type the event hash to confirm: ').trim() !== sourceOrChoice) throw new UnknotError('UK_POLICY_DENIED', 'event confirmation did not match');
    const privateKey = loadApproverKey(actor, prompt('Passphrase for ' + actor + ': ', { secret: true }));
    result = recordShared(ctx, { campaign, slice, actor, privateKey,
      ...(sub === 'record' ? { source: sourceOrChoice, heads: before?.heads.map((h) => h.id) ?? [] } : { choice: sourceOrChoice, heads }) });
  } else throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot audit shared enroll|status|record|sync|resolve');
  output(flags.json ? result : JSON.stringify(result, null, 2), { json: flags.json });
  return 0;
}
