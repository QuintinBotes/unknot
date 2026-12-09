// `unknot approve <slice> --role <role> --as <approver> [--stage plan|change|rollback]`
// `unknot approve --lane <LN-id> --as <approver>`: the changes of a lane's reviewed slices.
// Human only: an interactive terminal, the slice id typed back, and the approver key's
// passphrase; or, with --passkey, the person's passkey on Unknot's local page, which works from the
// agent harness too (#647). The signature binds the exact plan or diff (spec §20).

import { approvalStatus, assertPatchKinds, currentBinding, loadSlice, neededApprovals } from '../../apply/apply.mjs';
import { assertArchitectureEvidence, assertTransformEvidence } from '../../verify/verify.mjs';
import { head } from '../../apply/git.mjs';
import { UnknotError } from '../../core/errors.mjs';
import { loadApproverKey } from '../../core/keys.mjs';
import { modeRank } from '../../policy/defaults.mjs';
import { recordApproval } from '../../policy/approvals.mjs';
import { approvalStatement } from '../../core/statements.mjs';
import { appendEvent } from '../../state/ledger.mjs';
import { transitionSlice } from '../../state/machine.mjs';
import { output, prompt, requireHumanTTY } from '../util.mjs';
import { open, passkeySignature } from './_shared.mjs';

/** With forge approvals, the reviews a change approval would accept on, shown before the passphrase. */
async function forgeLines(ctx, cfg, slice) {
  const { describeForge, forgeVia } = await import('../../policy/forge.mjs');
  if (forgeVia(cfg.config) === 'local') return [];
  const f = approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }).forge;
  return [`  Pull request reviews: ${describeForge(f) ?? `none count yet${f?.error ? ` (${f.error})` : ''}`}`];
}

/** Move a slice whose change approvals are complete to ACCEPTED (and commit in governed mode). */
export async function accept(ctx, cfg, slice, status, approver, { actor = `human:${approver}` } = {}) {
  // The worktree and baseline must be the ones git shows (#505); a delegated slice's baseline, in its signed base branch.
  const { assertAnchors } = await import('../../apply/anchors.mjs');
  const { anchorOptions } = await import('../../policy/delegations.mjs');
  assertAnchors(ctx, slice, 'accept', anchorOptions(ctx, slice, cfg.config));
  // What is accepted must be what was reviewed: re-stage the worktree and compare the hash.
  const { stagePatch } = await import('../../apply/worktree.mjs');
  const now = stagePatch(slice.worktree, slice.baseline_commit).diff_hash;
  if (now !== slice.diff_hash) throw new UnknotError('UK_STATE_CONFLICT', `${slice.id}: the worktree changed since it was verified (${now} is not the approved ${slice.diff_hash}); nothing accepted. Run /unknot:apply ${slice.id} to re-verify`, { slice_id: slice.id });
  // A list narrowed after the patch was made still holds: this is the one way to ACCEPTED (#149).
  await assertPatchKinds(ctx, { config: cfg.config, slice });
  assertArchitectureEvidence(ctx, slice, cfg.config);
  assertTransformEvidence(ctx, slice, cfg.config);
  // Reviews that counted are recorded when a person accepts on them, never by a status read.
  if (status.forge) (await import('../../policy/forge.mjs')).recordForgeApprovals(ctx, slice, status.forge);
  const live = status.valid.some((v) => v.from_slice)
    ? approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash })
    : status;
  // In governed mode the commit is made, and checked, before the slice is ACCEPTED. Repository
  // hooks never run on it (they could rewrite the tree after the hash check), and the committed
  // tree must still be exactly the approved diff, or the commit is undone and nothing is accepted.
  const governed = modeRank(cfg.config.mode) >= modeRank('governed');
  const { git } = await import('../../apply/git.mjs');
  if (governed) {
    git(slice.worktree, ['-c', 'core.hooksPath=/dev/null', '-c', `user.name=unknot`, '-c', 'user.email=unknot@localhost', 'commit', '-q', '--no-verify', '-m', `${slice.id}: ${slice.body.objective}\n\nApproved: ${status.valid.map((v) => `${v.approver} (${v.role})${v.delegation ? ` by delegation ${v.delegation}` : ''}`).join(', ')}\nDiff: ${slice.diff_hash}`]);
    const { stagedPatch } = await import('../../apply/worktree.mjs');
    if (stagedPatch(slice.worktree, slice.baseline_commit).diff_hash !== slice.diff_hash) {
      git(slice.worktree, ['reset', '-q', '--soft', 'HEAD~1']);
      throw new UnknotError('UK_STATE_CONFLICT', `${slice.id}: the committed tree is not the approved diff ${slice.diff_hash}; the commit was undone and nothing accepted`, { slice_id: slice.id });
    }
  }
  try {
    ctx.store.tx(() => {
      transitionSlice(ctx, { slice, to: 'ACCEPTED', actor, reason: 'change approved', guards: [() => ({ ok: live.satisfied, id: 'approval.change' })] });
      const reused = live.valid.filter((v) => v.from_slice);
      if (reused.length) appendEvent(ctx, { type: 'transform.approvals_reused', slice_id: slice.id, actor,
        payload: { approvals: reused.map((v) => v.id), source: reused[0].from_slice, diff_hash: slice.diff_hash } });
    });
  } catch (e) {
    if (governed) git(slice.worktree, ['reset', '-q', '--soft', 'HEAD~1']);
    throw e;
  }
  if (governed) return `${slice.id} ACCEPTED and committed on ${slice.branch}. Unknot does not merge or push; open a pull request from that branch.`;
  return `${slice.id} ACCEPTED. The change is staged in ${slice.worktree} on ${slice.branch}; commit and merge it through your normal review flow.`;
}

/** `unknot approve --lane <LN>`: the change approval of every lane slice that is ready for review. */
async function approveLane(flags) {
  const { getLane, laneSlices, laneValidity } = await import('../../policy/lanes.mjs');
  const { ctx, cfg } = open(flags);
  const lane = getLane(ctx, flags.lane);
  const invalid = laneValidity(lane, cfg, ctx);
  const role = flags.role ?? lane.body.role;
  const approver = flags.as;
  if (!approver) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot approve --lane <LN-id> --as <approver> [--role <role>]');
  const ready = laneSlices(ctx, lane.id).filter((s) => s.state === 'REVIEW_READY');
  if (!ready.length) throw new UnknotError('UK_NOT_FOUND', `no slice of lane ${lane.id} is REVIEW_READY`);
  const summary = [
    `Approving the changes of ${ready.length} slice(s) in lane ${lane.id} (${lane.campaign_id}) as ${approver} / ${role}:`,
    ...(await Promise.all(ready.map(async (s) => [`  ${s.id}  ${s.body.objective}  diff ${s.diff_hash}`, ...(await forgeLines(ctx, cfg, loadSlice(ctx, s.id)))].join('\n')))),
    `Review them first: unknot lane review ${lane.id}`,
    ...(invalid.length ? [`Note: the lane no longer covers new slices (${invalid.join('; ')}); approving these reviewed changes is still your call.`] : []),
  ];
  output(summary.join('\n'));
  if (flags.passkey) {
    // One confirmation signs every slice's change binding; each approval still verifies on its own.
    const bindings = Object.fromEntries(ready.map((r) => {
      const s = loadSlice(ctx, r.id);
      return [s.id, currentBinding(ctx, s, 'change', { cfg, commit: s.baseline_commit, diffHash: s.diff_hash })];
    }));
    const signature = await passkeySignature(ctx, cfg, approver, { title: `Approve the changes of lane ${lane.id}`, lines: summary, statements: Object.values(bindings).map((b) => ({ body: b, textOf: () => approvalStatement(b, role, approver) })), flags });
    return output((await approveLaneSlices(ctx, cfg, { ready, role, approver, bindings, signature })).join('\n'));
  }
  if (prompt(`Type ${lane.id} to approve these changes: `).trim() !== lane.id) throw new UnknotError('UK_POLICY_DENIED', 'confirmation did not match; nothing recorded');
  const key = loadApproverKey(approver, prompt(`Passphrase for ${approver}: `, { secret: true }));
  process.stderr.write(`key unlocked for ${approver}\n`);
  output((await approveLaneSlices(ctx, cfg, { ready, role, approver, key })).join('\n'));
}

/**
 * Record the change approval of each ready lane slice and accept it, in order: signed with `key`, or
 * by the passkey `signature` over `bindings` (slice id -> the binding it signed). A slice that is
 * refused stops the run; the error lists every slice accepted before it, which stay ACCEPTED.
 */
export async function approveLaneSlices(ctx, cfg, { ready, role, approver, key, bindings, signature }) {
  const lines = [];
  const accepted = [];
  for (const row of ready) {
    const slice = loadSlice(ctx, row.id);
    try {
      // Before the approval is recorded, so a slice refused on kind carries none (#173).
      await assertPatchKinds(ctx, { config: cfg.config, slice });
      const binding = bindings?.[slice.id] ?? currentBinding(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash });
      recordApproval(ctx, { config: cfg.config, slice, binding, role, approver, privateKey: key, signature, actor: `human:${approver}` });
      const status = approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash });
      if (!status.satisfied) lines.push(`${slice.id}: still needed: roles ${status.missing_roles.join(', ') || '—'}; approvers ${status.approvers}/${status.needed.min_approvers}.`);
      else {
        lines.push(await accept(ctx, cfg, slice, status, approver));
        accepted.push(slice.id);
      }
    } catch (e) {
      if (!(e instanceof UnknotError)) throw e;
      const done = lines.length ? `${lines.join('\n')}\n` : '';
      throw new UnknotError(e.code, `${done}${slice.id} refused, so the lane approval stopped there (accepted before it: ${accepted.join(', ') || 'none'}): ${e.message}`, { slice_id: slice.id, details: { ...e.details, accepted, refused: slice.id } });
    }
  }
  return lines;
}

/** The one-slice delegation `approve --through-change` would sign, or why it cannot. */
async function throughChange(ctx, cfg, slice, role, flags) {
  const { DELEGATION_DEFAULTS, coverageProblems, draftDelegation } = await import('../../policy/delegations.mjs');
  const { sliceDigest } = await import('../../policy/approvals.mjs');
  try {
    const delegation = draftDelegation(ctx, {
      cfg, role, campaignId: slice.campaign_id, scope: slice.body.scope?.include ?? [], slices: { [slice.id]: sliceDigest(slice.body) }, maxRisk: 'low',
      maxFiles: Math.min(DELEGATION_DEFAULTS.max_changed_files, cfg.config.limits.max_changed_files),
      maxLines: Math.min(DELEGATION_DEFAULTS.max_diff_lines, cfg.config.limits.max_diff_lines),
      expiry: flags.expires ?? cfg.config.approvals.expiry ?? DELEGATION_DEFAULTS.expiry,
    });
    const why = coverageProblems(ctx, { body: delegation }, slice, cfg.config);
    return why.length ? { why } : { delegation };
  } catch (e) {
    if (e instanceof UnknotError) return { why: [e.message] };
    throw e;
  }
}

/** Sign the one-slice delegation: the plan is approved, and the change is accepted on machine proof. */
async function approveThrough(ctx, cfg, { slice, approver, delegation, summary, flags }) {
  const { recordDelegation } = await import('../../policy/delegations.mjs');
  const { delegationStatement } = await import('../../core/statements.mjs');
  // What the delegation signs, not the plan binding's commit and expiry.
  const lines = [...summary.filter((l) => !/^(Baseline commit|Expires):/.test(l)),
    `Base branch: ${delegation.base_branch} (the slice must start from a commit in its history)`,
    `Expires: ${delegation.expires_at}`,
    `Through to the change: Claude applies ${slice.id}, and Unknot accepts its change without asking you again when every proof obligation passes by a machine verdict, within ${delegation.max_changed_files} files and ${delegation.max_diff_lines} lines of ${delegation.kinds.join(', ')} inside ${delegation.scope.join(', ')}.`,
    'Anything a person must attest, a failing or missing proof, or a patch outside those bounds comes back to you for the change approval.'];
  output(lines.join('\n'));
  let key;
  let signature;
  if (flags.passkey) signature = await passkeySignature(ctx, cfg, approver, { title: `Approve ${slice.id} through to its change`, lines, statements: [{ body: delegation, textOf: () => delegationStatement(delegation, approver) }], flags });
  else {
    if (prompt(`Type ${slice.id} to approve: `).trim() !== slice.id) throw new UnknotError('UK_POLICY_DENIED', 'confirmation did not match; nothing recorded');
    key = loadApproverKey(approver, prompt(`Passphrase for ${approver}: `, { secret: true }));
    process.stderr.write(`key unlocked for ${approver}\n`);
  }
  const row = recordDelegation(ctx, { config: cfg.config, delegation, approver, privateKey: key, signature, actor: `human:${approver}` });
  output(`Recorded ${row.id}: ${slice.id}'s plan is approved through to its change. Claude can apply and verify it now.`);
}

export async function run({ positional, flags }) {
  // With --passkey the proof of a person is their passkey's user verification on Unknot's page (#647),
  // so it works from the agent harness too; otherwise an interactive terminal and the key's passphrase.
  if (!flags.passkey) requireHumanTTY('approving a slice');
  if (flags.lane) return approveLane(flags);
  const sliceId = positional[0];
  const approver = flags.as;
  if (!sliceId || !approver) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot approve <slice> --role <role> --as <approver> [--stage plan|change|rollback]');
  const { ctx, cfg, actor } = open(flags);
  const slice = loadSlice(ctx, sliceId);
  // What the slice needs now, from Unknot's own data (a proven deletion needs approvals.proven_deletion).
  const needed = neededApprovals(slice, cfg.config, ctx);
  // A proven deletion needs no role: any registered approver may sign it as `any-approver`.
  const role = flags.role ?? (needed.roles.length === 1 && needed.roles[0] === 'any-approver' ? 'any-approver' : null);
  if (!role) throw new UnknotError('UK_CONFIG_INVALID', 'usage: unknot approve <slice> --role <role> --as <approver> [--stage plan|change|rollback]');
  const stage = flags.stage ?? (slice.state === 'REVIEW_READY' ? 'change' : slice.state === 'ACCEPTED' ? 'rollback' : 'plan');
  const commit = stage === 'plan' ? head(ctx.root) : slice.baseline_commit;
  const binding = currentBinding(ctx, slice, stage, { cfg, commit, diffHash: stage === 'plan' ? null : slice.diff_hash, allowTransformRebase: flags.allow_transform_rebase === true });
  const summary = [
    `Approving ${sliceId} (${stage} stage) as ${approver} / ${role}`,
    `Objective: ${slice.body.objective}`,
    `Risk: ${slice.risk}; required roles: ${needed.roles.join(', ')}${needed.roles.includes('any-approver') ? ' (a proven deletion: any registered approver)' : ''}`,
    `Scope: ${slice.body.scope.include.join(', ')}`,
    stage === 'plan' ? `Baseline commit: ${commit}` : `Diff: ${slice.diff_hash} (review .unknot/runs/*/diff.patch and the proof bundle first)`,
    ...(binding.transform ? [
      `Transform ${binding.transform.command} in ${binding.transform.scope}: ${JSON.stringify(binding.transform.argv)}`,
      `Executable: ${binding.transform.executable.path} ${binding.transform.executable.digest}`,
      ...binding.transform.inputs.map((pin) => `Input: ${JSON.stringify(binding.transform.argv[pin.index])} ${pin.digest}`),
    ] : []),
    ...(binding.transform_rebase ? ['This signature also authorizes this pinned transform within the same scope on descendant commits after fresh verification.'] : []),
    `Policy digest: ${cfg.digest}`,
    `Expires: ${binding.expires_at}`,
    ...(stage === 'change' ? await forgeLines(ctx, cfg, slice) : []),
  ];
  // One approval per slice (#647): a delegation that names only this slice, as planned, so its
  // change is accepted on machine proof inside the caps; anything else comes back as usual.
  const through = flags.through_change && stage === 'plan' ? await throughChange(ctx, cfg, slice, role, flags) : null;
  if (through?.delegation) return approveThrough(ctx, cfg, { slice, approver, delegation: through.delegation, summary, flags });
  if (through) summary.push(`--through-change does not apply (${through.why.join('; ')}); this approves the plan only, and the change comes back to you.`);
  output(summary.join('\n'));
  let row;
  if (flags.passkey) {
    const signature = await passkeySignature(ctx, cfg, approver, { title: `Approve ${sliceId} (${stage} stage)`, lines: summary, statements: [{ body: binding, textOf: () => approvalStatement(binding, role, approver) }], flags });
    row = recordApproval(ctx, { config: cfg.config, slice, binding, role, approver, signature, actor: `human:${approver}` });
  } else {
    if (prompt(`Type ${sliceId} to approve: `).trim() !== sliceId) throw new UnknotError('UK_POLICY_DENIED', 'confirmation did not match; nothing recorded');
    const key = loadApproverKey(approver, prompt(`Passphrase for ${approver}: `, { secret: true }));
    process.stderr.write(`key unlocked for ${approver}\n`);
    row = recordApproval(ctx, { config: cfg.config, slice, binding, role, approver, privateKey: key, actor: `human:${approver}` });
  }
  const status = approvalStatus(ctx, slice, stage, { cfg, commit, diffHash: binding.diff_hash });
  const lines = [`Recorded ${row.id}. ${status.satisfied ? 'All required approvals are present.' : `Still needed: roles ${status.missing_roles.join(', ') || '—'}; approvers ${status.approvers}/${status.needed.min_approvers}.`}`];
  if (stage === 'change' && status.satisfied) lines.push(await accept(ctx, cfg, slice, status, approver));
  output(lines.join('\n'));
}
