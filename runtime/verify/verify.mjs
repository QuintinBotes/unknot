// The verification engine (spec §19). Every obligation ends with an evidence record:
// executed (a brokered command or a built-in check, bound to the diff hash) or attested
// (a human signature). An agent cannot mark anything passed; verdicts come from exit codes
// and checks, and a slice reaches REVIEW_READY only when every obligation has passing
// evidence for the exact diff under review.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJSON, digest, randomId } from '../core/canonical.mjs';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { forbiddenCommand, guidanceForScope, loadGuidance } from '../core/guidance.mjs';
import { brokerExec } from '../broker/broker.mjs';
import { approvalStatus, currentBinding, loadSlice } from '../apply/apply.mjs';
import { assertAnchors } from '../apply/anchors.mjs';
import { stagePatch, stagedStat } from '../apply/worktree.mjs';
import { provenDeletion, settleProven } from '../policy/proven.mjs';
import { classifyRisk, derivedSurfaces } from '../policy/risk.mjs';
import { riskRank } from '../policy/defaults.mjs';
import { plannedRisk } from '../policy/delegations.mjs';
import { generateObligations } from '../plan/obligations.mjs';
import { casPut } from '../state/cas.mjs';
import { appendEvent, signCheckpoint } from '../state/ledger.mjs';
import { approverSignature } from '../policy/approvals.mjs';
import { transitionSlice } from '../state/machine.mjs';
import { CHECKS, changedPaths, contractFormatAt, graphPair } from './checks.mjs';
import { scopedHookArgv } from '../plan/hooks.mjs';
import { emitProofBundle } from './bundle.mjs';
import { evidenceValid } from './evidence-valid.mjs';

export function obligationsOf(ctx, sliceId) {
  return ctx.store.all('SELECT * FROM proof_obligations WHERE slice_id = ? ORDER BY CAST(substr(id, 4) AS INTEGER)', sliceId).map((o) => ({ ...o, body: JSON.parse(o.body) }));
}

export function recordEvidence(ctx, { run, slice, obligation, record, verdict, humanDetail = null, actor = 'runtime:verifier' }) {
  ctx.store.tx(() => {
    ctx.store.insert('evidence', { id: record.id, obligation_id: obligation.id, slice_id: slice.id, run_id: run.id, record, verdict, diff_hash: slice.diff_hash, at: nowISO() });
    const status = verdict === 'pass' ? 'pass' : verdict === 'fail' ? 'fail' : 'inconclusive';
    if (humanDetail) {
      ctx.store.run("UPDATE proof_obligations SET status = 'open', requires_human = 1, body = ?, evidence_id = ?, version = version + 1 WHERE id = ?",
        JSON.stringify({ ...obligation.body, builtin: obligation.body.builtin ?? 'touched-coverage', requires_human: true, description: humanDetail }), record.id, obligation.id);
    } else ctx.store.run('UPDATE proof_obligations SET status = ?, evidence_id = ?, version = version + 1 WHERE id = ?', status, record.id, obligation.id);
    // The record's digest goes into the signed, chained ledger; evidence counts only if it
    // still matches, so a row written straight into the database proves nothing.
    appendEvent(ctx, { type: 'evidence.recorded', run_id: run.id, slice_id: slice.id, actor, payload: { obligation: obligation.id, kind: obligation.kind, verdict, evidence: record.id, record_digest: digest(record), diff_hash: slice.diff_hash } });
  });
}

function replayObligation(slice, planned) {
  if (!slice.body.transform) return null;
  const o = planned.find((o) => o.kind === 'transform-reproducible' && o.body.builtin === o.kind &&
    !o.requires_human && slice.body.proof_obligations?.includes(o.id));
  if (!o) throw new UnknotError('UK_STATE_CONFLICT', 'Replan this transform slice so its signed plan includes the reproducibility obligation.');
  return o;
}

export function assertTransformEvidence(ctx, slice, config) {
  if (!slice.body.transform) return;
  const o = replayObligation(slice, obligationsOf(ctx, slice.id));
  if (!evidenceValid(ctx, slice, o, config)) throw new UnknotError('UK_STATE_CONFLICT', 'Verify the transform on its approved base before accepting the change.');
}

function assertArchitecturePlan(planned, config) {
  if (Object.keys(config.architecture?.rules ?? {}).length && !planned.some((o) => o.body.builtin === 'architecture-rules')) {
    throw new UnknotError('UK_STATE_CONFLICT', 'Replan this slice for the current architecture rules so its approved plan includes the architecture-rules obligation.');
  }
}

/** A patch that changes a contract its plan did not name must still prove compatibility (#535). */
function assertContractPlan(slice, planned, changes) {
  if (slice.body.contract_break || planned.some((o) => o.body.builtin === 'contract-breaking')) return;
  const hit = changes.find((c) => c.status !== 'A' && contractFormatAt(slice.worktree, slice.baseline_commit, c.path));
  if (hit) throw new UnknotError('UK_STATE_CONFLICT', `The patch changes the contract ${hit.path}, which the approved plan did not name; replan the slice so its plan includes the contract compatibility obligation.`, { slice_id: slice.id });
}

/** A policy change between verification and approval must be covered by the evidence used for acceptance. */
export function assertArchitectureEvidence(ctx, slice, config) {
  if (!Object.keys(config.architecture?.rules ?? {}).length) return;
  const planned = obligationsOf(ctx, slice.id);
  assertArchitecturePlan(planned, config);
  const obligation = planned.find((o) => o.body.builtin === 'architecture-rules');
  if (!evidenceValid(ctx, slice, obligation, config)) {
    throw new UnknotError('UK_STATE_CONFLICT', 'Verify the slice against the current architecture rules before accepting its change.');
  }
}

/** Run every executable obligation of a slice in VERIFYING and decide the next state. */
async function verifySliceInner(ctx, { cfg, run, sliceId, actor, runAll = false }) {
  const config = cfg.config;
  let slice = loadSlice(ctx, sliceId);
  if (slice.state !== 'VERIFYING') {
    const next = {
      PATCHING: `run \`unknot apply ${sliceId} finish\` first`,
      AWAITING_APPROVAL: `a person approves it first (\`unknot approve ${sliceId} --role <role> --as <approver>\`), then \`unknot apply ${sliceId}\` and \`unknot apply ${sliceId} finish\``,
    }[slice.state] ?? 'only a VERIFYING slice can be verified';
    throw new UnknotError('UK_STATE_CONFLICT', `slice ${sliceId} is ${slice.state}; ${next}`, { slice_id: sliceId });
  }
  // Nothing runs in the worktree, and nothing is measured against the baseline, until git confirms both (#505).
  const { anchorOptions } = await import('../policy/delegations.mjs');
  const anchorNotes = assertAnchors(ctx, slice, 'verify', anchorOptions(ctx, slice, config));
  const staged = stagePatch(slice.worktree, slice.baseline_commit);
  if (staged.diff_hash !== slice.diff_hash) {
    throw new UnknotError('UK_STATE_CONFLICT', `the worktree changed after apply finish (diff ${staged.diff_hash.slice(0, 19)}… ≠ ${slice.diff_hash.slice(0, 19)}…); re-run \`unknot apply ${sliceId} finish\``, { slice_id: sliceId });
  }
  // Belt and braces: the staged patch is what was approved, so a proven deletion is checked against it again.
  if (settleProven(ctx, { config, slice, stat: stagedStat(slice.worktree, slice.baseline_commit), actor }).lost) slice = loadSlice(ctx, sliceId);
  const changes = changedPaths(slice.worktree, slice.baseline_commit);
  const planned = obligationsOf(ctx, sliceId);
  assertArchitecturePlan(planned, config);
  assertContractPlan(slice, planned, changes);
  replayObligation(slice, planned);
  // A slice a delegation may accept runs every obligation now: a pass recorded earlier is a stored row, which never counts for it.
  const obligations = planned.filter((o) => !o.requires_human && (runAll || o.status !== 'pass' ||
    ((o.kind === 'architecture-rules' || o.kind === 'transform-reproducible' || o.kind === 'mutation' || (o.kind === 'characterization' && config.commands?.test_coverage)) && !evidenceValid(ctx, slice, o, config))));
  const needsGraph = obligations.some((o) => ['cycles', 'api', 'complexity', 'parse', 'upgrade-target', 'finding-resolved'].includes(o.body.builtin));
  const pair = needsGraph ? await graphPair(ctx, { config, worktree: slice.worktree, base: slice.baseline_commit, changes }) : null;
  const results = [];
  const checkNotes = [...anchorNotes];
  const guide = guidanceForScope(ctx.root, slice.body.scope.include, loadGuidance(ctx.root));
  // Hook checks run on what the slice changed, so a violation elsewhere does not block it (#137).
  // Deleted paths are left out; changedPaths has no renames, so a renamed file is under its new name.
  const hookPaths = changes.filter((c) => c.status !== 'D').map((c) => c.path);
  for (const o of obligations) {
    const coverageCommand = o.kind === 'characterization' && config.commands?.test_coverage;
    const mutationCommand = o.body.builtin === 'touched-mutation' && config.commands?.test_mutation;
    const command = coverageCommand || mutationCommand || currentCommand(config, o) || o.body.command;
    const rule = command && forbiddenCommand(guide, command);
    const scoped = command && o.body.hook ? scopedHookArgv(o.body.hook, hookPaths) : null;
    const builtin = coverageCommand ? 'touched-coverage' : o.body.builtin;
    if ((builtin || (scoped && !hookPaths.length)) && !rule) {
      const check = builtin ?? o.body.hook;
      const t0 = Date.now();
      let res;
      try {
        res = builtin ? await CHECKS[builtin]({ ctx, slice, config, changes, patch: staged.patch, pair, run, obligation: o.id }) : { verdict: 'pass', detail: `no changed files for ${o.body.hook} to check`, data: {} };
      } catch (err) {
        res = { verdict: 'inconclusive', detail: `check failed to run: ${err.message}`, data: {} };
      }
      if (res.data?.note) checkNotes.push(`${o.id}: ${res.data.note}`);
      const body = canonicalJSON({ detail: res.detail, data: res.data });
      const record = {
        id: `ex-${randomId(6)}`,
        obligation: o.id,
        command: ['unknot', 'check', check],
        working_directory: slice.worktree,
        environment_digest: digest({ builtin: check, runtime: process.versions.node }),
        started_at: new Date(t0).toISOString(),
        duration_ms: Date.now() - t0,
        exit_code: res.verdict === 'pass' ? 0 : res.verdict === 'fail' ? 1 : null,
        stdout_digest: digest(body),
        stderr_digest: digest(''),
        artifact_refs: [casPut(ctx, body, { mediaType: 'application/json', runId: run.id, label: `${o.id}.${check}` })],
        verdict: res.verdict,
        kind: 'builtin',
        ...(check === 'transform-reproducible' && { transform_reproducible: res.data }),
        ...(check === 'architecture-rules' && { architecture_rules: res.data }),
        ...(check === 'touched-coverage' && { touched_coverage: res.data }),
        ...(check === 'touched-mutation' && { touched_mutation: res.data }),
        detail: res.detail,
        diff_hash: slice.diff_hash,
      };
      recordEvidence(ctx, { run, slice, obligation: o, record, verdict: res.verdict, humanDetail: res.needsHuman ? res.detail : null });
      results.push({ id: o.id, kind: o.kind, verdict: res.verdict, detail: res.detail, check, ...(o.body.hook && { hook: o.body.hook }) });
    } else if (rule) {
      // Guidance can forbid a command, never permit one: the obligation is left for a person.
      const note = `not run: ${rule.file}:${rule.line} says "${rule.sentence}"; a person confirms`;
      const body = { ...o.body, command: null, requires_human: true, description: `${String(o.body.description).replace(/ \(not run: .*$/, '')} (${note})` };
      ctx.store.run('UPDATE proof_obligations SET requires_human = 1, body = ?, version = version + 1 WHERE id = ?', JSON.stringify(body), o.id);
      results.push({ id: o.id, kind: o.kind, verdict: 'needs_human', detail: `${command.join(' ')} ${note}` });
    } else if (command) {
      const r = await brokerExec(ctx, { argv: scoped ?? command, cwd: slice.worktree, origin: 'configured', run, config, writable: [slice.worktree], timeoutMs: (config.limits.max_runtime_minutes ?? 30) * 60_000, obligation: o.id, sliceId, diffHash: slice.diff_hash });
      recordEvidence(ctx, { run, slice, obligation: o, record: { ...r.record, kind: 'command' }, verdict: r.record.verdict });
      results.push({ id: o.id, kind: o.kind, verdict: r.record.verdict, argv: scoped ?? command, ...(o.body.hook && { hook: o.body.hook }), detail: `${(scoped ?? command).join(' ')} → exit ${r.record.exit_code}${r.record.timed_out ? ' (timed out)' : ''}`, stderr: r.record.verdict === 'pass' ? undefined : r.stderrTail.slice(-1200) });
    } else {
      results.push({ id: o.id, kind: o.kind, verdict: 'inconclusive', detail: 'no command configured and not a built-in check' });
    }
  }
  return decide(ctx, { cfg, run, slice: loadSlice(ctx, sliceId), actor, results, notes: [...(pair?.notes ?? []), ...checkNotes], pair });
}

/** Evidence for an obligation is valid only if it is for this exact diff. */
// Which configured command an obligation planned before #499 (no command_name) runs, by kind.
const LEGACY_COMMAND = { unit: 'test_unit', characterization: 'test_unit', parse: 'build', typecheck: 'typecheck', integration: 'test_integration', contract: 'contract', 'security-scan': 'sast', 'migration-rehearsal': 'migration_rehearsal', performance: 'performance' };

/**
 * The accepted config's current argv for an obligation's configured command (#499): a slice planned
 * before the commands changed runs what the person approved under, not a copy from plan time.
 * Hook checks and built-ins keep their own command; an obligation without a command stays without one.
 */
export function currentCommand(config, o) {
  if (!o.body.command || o.body.hook || o.body.builtin) return null;
  const name = o.body.command_name ?? LEGACY_COMMAND[o.kind];
  const argv = name ? config.commands?.[name] : null;
  return Array.isArray(argv) && argv.length ? argv : null;
}

export async function decide(ctx, { cfg, run, slice, actor, results = [], notes = [], pair = null }) {
  const all = obligationsOf(ctx, slice.id);
  assertArchitecturePlan(all, cfg.config);
  replayObligation(slice, all);
  const failed = all.filter((o) => o.status === 'fail');
  const inconclusive = all.filter((o) => o.status === 'inconclusive');
  const waitingHuman = all.filter((o) => o.requires_human && !evidenceValid(ctx, slice, o, cfg.config));
  const unproven = all.filter((o) => !evidenceValid(ctx, slice, o, cfg.config));
  let to = null;
  let reason;
  if (failed.length) {
    to = 'VERIFICATION_FAILED';
    reason = `failed: ${failed.map((o) => `${o.id} ${o.kind}`).join(', ')}`;
  } else if (inconclusive.length) {
    to = 'BLOCKED_UNCERTAINTY';
    reason = `inconclusive: ${inconclusive.map((o) => `${o.id} ${o.kind}`).join(', ')}`;
  } else if (!unproven.length) {
    to = 'REVIEW_READY';
    reason = 'every obligation has passing evidence for this diff';
  }
  const highDb = slice.body.kind === 'database' && ['high', 'critical'].includes(slice.risk);
  const guards = to === 'REVIEW_READY'
    ? [
        () => ({ ok: !unproven.length, id: 'evidence.complete', detail: `unproven: ${unproven.map((o) => o.id).join(', ')}` }),
        () => {
          if (!highDb) return { ok: true, id: 'database.recovery' };
          const plan = approvalStatus(ctx, slice, 'plan', { cfg, commit: slice.baseline_commit });
          const dataOwner = plan.valid.some((v) => v.role === 'data-owner');
          const rehearsed = all.some((o) => o.kind === 'rollback-rehearsal' && evidenceValid(ctx, slice, o, cfg.config));
          return { ok: dataOwner && rehearsed, id: 'database.recovery', detail: 'a high-risk database slice needs data-owner approval and a passed recovery rehearsal (spec §14.11)' };
        },
      ]
    : [];
  let bundle = null;
  if (to) {
    transitionSlice(ctx, { slice, to, actor, reason, run_id: run.id, guards });
    if (to === 'REVIEW_READY') bundle = await emitProofBundle(ctx, { cfg, run, slice: loadSlice(ctx, slice.id), all: obligationsOf(ctx, slice.id), pair, notes });
  }
  const summary = {
    slice: slice.id,
    state: to ?? slice.state,
    diff_hash: slice.diff_hash,
    results,
    waiting_for_human: waitingHuman.map((o) => ({ id: o.id, kind: o.kind, description: o.body.description })),
    notes,
    bundle,
  };
  const dir = join(ctx.paths.runs, run.id);
  mkdirSync(dir, { recursive: true });
  // Not verification.json: that is the proof bundle's own file, digested in its manifest (#183).
  writeFileSync(join(dir, 'verify-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

/** A human attests a human-review obligation, signed with their approver key. */
/** The attested obligation, its slice and the statement an attestation by `approver` signs. */
export function attestationBody(ctx, { cfg, obligationId, result, note, approver }) {
  const o = ctx.store.get('SELECT * FROM proof_obligations WHERE id = ?', obligationId);
  if (!o) throw new UnknotError('UK_NOT_FOUND', `no obligation ${obligationId}`);
  if (!o.requires_human) throw new UnknotError('UK_POLICY_DENIED', `${obligationId} is an executed obligation; only its command can pass it`);
  if (!cfg.config.approvers?.[approver]) throw new UnknotError('UK_POLICY_DENIED', `${approver} is not a registered approver in .unknot/config.yaml`);
  const slice = loadSlice(ctx, o.slice_id);
  if (!slice.diff_hash) throw new UnknotError('UK_STATE_CONFLICT', `slice ${slice.id} has no staged diff to attest against`);
  return { o, slice, body: { obligation: o.id, slice: slice.id, diff_hash: slice.diff_hash, result, note, approver, purpose: 'unknot-attestation-v1' } };
}

/**
 * Record a person's attestation: signed with `privateKey`, or the passkey `signature` they made over
 * attestationBody at ledger head `signedAt` (#647). Either way the statement binds the ledger head.
 */
export function attest(ctx, { cfg, run, obligationId, result, note, approver, privateKey, signature, signedAt }) {
  const { o, slice, body } = attestationBody(ctx, { cfg, obligationId, result, note, approver });
  if (!privateKey) body.ledger_head = signedAt;
  const signed = approverSignature(ctx, { reg: cfg.config.approvers[approver], approver, body, textOf: () => canonicalJSON(body), privateKey, signature, details: { slice_id: slice.id } });
  const statement = canonicalJSON(body);
  const record = {
    id: `at-${randomId(6)}`,
    obligation: o.id,
    command: ['human-attestation'],
    working_directory: slice.worktree ?? ctx.root,
    environment_digest: digest('human'),
    started_at: nowISO(),
    duration_ms: 0,
    exit_code: result === 'pass' ? 0 : 1,
    stdout_digest: digest(statement),
    stderr_digest: digest(''),
    artifact_refs: [],
    verdict: result,
    kind: 'human',
    approver,
    note,
    signature: signed.signature,
    key_fingerprint: signed.fingerprint,
    ledger_head: body.ledger_head,
    diff_hash: slice.diff_hash,
  };
  recordEvidence(ctx, { run, slice, obligation: { id: o.id, kind: o.kind }, record, verdict: result });
  if (privateKey) signCheckpoint(ctx, { approver, privateKey, actor: `human:${approver}` }); // #506
  return record;
}

/** Instrumented entry point (spec §27); a no-op span when telemetry is disabled. */
export async function verifySlice(ctx, opts) {
  const { withSpan } = await import('../telemetry/otel.mjs');
  const { delegationOfSlice } = await import('../policy/delegations.mjs');
  const delegated = Boolean(delegationOfSlice(ctx, opts.sliceId));
  const summary = await withSpan('verify', {}, () => verifySliceInner(ctx, { ...opts, runAll: delegated }));
  return delegated && summary.state === 'REVIEW_READY' ? { ...summary, ...(await acceptDelegated(ctx, opts, summary)) } : summary;
}

/**
 * Why the verdicts this verify run produced itself, in memory, do not prove the slice (empty when
 * they do). The obligations it must prove are derived again from the planning rules, the accepted
 * config and the risk as classified today, on the paths the diff in git changes, with the surfaces
 * planning derives from the graph and never below the risk the ledger recorded at planning: each must have
 * passed in this run by the same check, or by the config's own command argv. Every stored
 * obligation must have run and passed too. Stored rows can add checks, never remove one.
 */
function ranHere(ctx, slice, config, results, diffPaths) {
  const problems = [];
  const byId = new Map(results.map((r) => [r.id, r]));
  for (const o of obligationsOf(ctx, slice.id)) {
    const r = byId.get(o.id);
    if (o.requires_human) problems.push(`${o.id} ${o.kind} needs a person`);
    else if (!r) problems.push(`${o.id} ${o.kind} did not run in this verification`);
  }
  for (const r of results) if (r.verdict !== 'pass') problems.push(`${r.id} ${r.kind} ${r.verdict}`);
  const passed = results.filter((r) => r.verdict === 'pass');
  let derived;
  try {
    const scope = { ...slice.body.scope, include: [...new Set([...(slice.body.scope?.include ?? []), ...diffPaths])] };
    const body = { ...slice.body, scope, changes: diffPaths.map((path) => ({ path, operation: 'modify' })) };
    body.surfaces = derivedSurfaces(ctx, body, config);
    const risk = classifyRisk(body, { ctx, config, surfaces: body.surfaces, proven: provenDeletion(ctx, { ...slice, body }, { config }) });
    const planned = plannedRisk(ctx, slice);
    if (riskRank(planned) > riskRank(risk.risk)) risk.risk = planned;
    derived = generateObligations(body, { config, risk, root: ctx.root });
  } catch (e) {
    return [...problems, `the obligations this slice needs cannot be derived (${e.message})`];
  }
  const guide = guidanceForScope(ctx.root, slice.body.scope?.include ?? [], loadGuidance(ctx.root));
  const same = (a, b) => canonicalJSON(a ?? null) === canonicalJSON(b ?? null);
  for (const o of derived) {
    const what = `${o.kind}${o.command_name ? ` (${o.command_name})` : o.builtin ? ` (${o.builtin})` : ''}`;
    if (o.requires_human || (o.command && !o.builtin && forbiddenCommand(guide, o.command))) {
      problems.push(`${what} needs a person`);
      continue;
    }
    const ok = passed.some((r) => r.kind === o.kind && (o.hook ? r.hook === o.hook : o.builtin ? r.check === o.builtin : same(r.argv, o.command)));
    if (!ok) problems.push(`${what} did not pass in this verification${o.command && !o.builtin ? ` with the configured ${JSON.stringify(o.command)}` : ''}`);
  }
  return problems;
}

/**
 * A slice started under a signed delegation (#496) whose every obligation passed by machine
 * verdict is accepted against that signature. Anything short of that leaves it REVIEW_READY for a
 * person, with the reasons. With forge approvals the pull request review stays the change approval.
 */
async function acceptDelegated(ctx, { cfg, sliceId }, summary) {
  const { delegatedApprovalProblems, delegationOfSlice, recordDelegatedApproval } = await import('../policy/delegations.mjs');
  const d = delegationOfSlice(ctx, sliceId);
  if (!d) return {};
  const slice = loadSlice(ctx, sliceId);
  const binding = { ...currentBinding(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash }), delegation_id: d.id };
  let paths = null;
  try {
    paths = stagedStat(slice.worktree, slice.baseline_commit).paths;
  } catch {
    // an unreadable worktree: delegatedApprovalProblems names it, and nothing is accepted
  }
  const problems = [...(paths ? ranHere(ctx, slice, cfg.config, summary.results, paths) : ['the patch cannot be re-read from the slice worktree']), ...delegatedApprovalProblems(ctx, { cfg, slice, row: { approver: d.approver, role: d.body.role, signature: d.signature }, binding })];
  if (problems.length) {
    appendEvent(ctx, { type: 'delegation.declined', slice_id: slice.id, actor: 'runtime:verifier', payload: { delegation_id: d.id, diff_hash: slice.diff_hash, problems } });
    return { delegation: { id: d.id, accepted: false, problems } };
  }
  recordDelegatedApproval(ctx, { d, slice, binding });
  const status = approvalStatus(ctx, slice, 'change', { cfg, commit: slice.baseline_commit, diffHash: slice.diff_hash });
  if (!status.satisfied) return { delegation: { id: d.id, accepted: false, problems: [`still needed: roles ${status.missing_roles.join(', ') || '—'}`] } };
  const { accept } = await import('../cli/commands/approve.mjs');
  const message = await accept(ctx, cfg, slice, status, d.approver, { actor: `runtime:delegation/${d.id}` });
  return { state: 'ACCEPTED', delegation: { id: d.id, accepted: true, message } };
}
