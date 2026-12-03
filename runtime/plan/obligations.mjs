// Proof-obligation generation (spec §19.1, §19.2, §14.11). The runtime decides what must
// be proven for a slice from what it touches; a planner cannot remove an obligation, only
// add to it. Executed obligations name a configured command or a built-in runtime check;
// the rest require a human attestation and say so.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractFormat, declaringIn } from '../../adapters/contracts/breaking.mjs';
import { git } from '../apply/git.mjs';
import { matchAny } from '../core/glob.mjs';
import { plannedDocsOnly } from '../policy/kinds.mjs';
import { DEP_MANIFESTS } from '../policy/risk.mjs';
import { detectHookSystems, onPath } from './hooks.mjs';

export const touchesDependencies = (slice) => [...(slice.changes ?? []).map((c) => c.path), ...(slice.scope?.include ?? [])].some((p) => matchAny(p, DEP_MANIFESTS));

/** A planned path (or literal scope entry) is an OpenAPI, AsyncAPI, protobuf or GraphQL contract; documents are told by their content in `root`. */
const touchesContracts = (slice, root) => [...(slice.changes ?? []).map((c) => c.path), ...(slice.scope?.include ?? [])].some((p) => contractFormat(p, (f) => {
  try {
    return root ? readFileSync(join(root, f), 'utf8') : null;
  } catch {
    return null;
  }
}, (dir) => (root ? git(root, declaringIn(dir), { check: false }).stdout.split('\0').filter(Boolean) : [])));

/** The finding ids a slice was planned from (decomposition and other sources are not findings). */
export const findingSources = (body) => (body.sources ?? []).filter((s) => /^F-\d+$/.test(s));

export const TOUCHED_COVERAGE_DESCRIPTION = 'Baseline tests execute the touched lines and the tests pass after the change';
export const MUTATION_DESCRIPTION = 'Baseline tests kill at least verify.mutation_floor of the mutants on the touched lines';

// `command_name` names the configured command, so verify runs the accepted config's current form of it (#499).
const ob = (kind, description, { command = null, command_name = null, builtin = null, requires_human = false } = {}) => ({ kind, description, command, ...(command_name && command && { command_name }), builtin, requires_human });

/**
 * @param {object} slice slice body
 * @param {{config: object, risk: {risk: string, specialists: string[]}}} ctx
 * @returns {object[]} obligations without ids (the store assigns PO ids)
 */
export function generateObligations(slice, { config, risk, root = null }) {
  const c = config.commands ?? {};
  const out = [];
  const high = ['high', 'critical'].includes(risk.risk);
  out.push(ob('scope-check', 'Every changed path is inside the slice scope and outside protected, generated and vendored paths', { builtin: 'scope' }));
  out.push(ob('diff-budget', `Changed files and lines are within budget (${slice.budgets.max_changed_files} files, ${slice.budgets.max_diff_lines} lines)`, { builtin: 'diff-budget' }));
  out.push(ob('parse', 'Every changed source file still parses (re-mapped by the language adapters without extraction failures)', { builtin: 'parse' }));
  if (slice.transform) out.push(ob('transform-reproducible', 'Replaying the approved transform on its base produces the staged patch', { builtin: 'transform-reproducible' }));
  if (Object.keys(config.architecture?.rules ?? {}).length) {
    out.push(ob('architecture-rules', 'Declared architecture rules hold and the frozen baseline only shrinks when dependencies disappear', { builtin: 'architecture-rules' }));
  }
  if (config.security.secrets_scan !== 'off') out.push(ob('secrets-scan', 'The diff introduces no credential-like values', { builtin: 'secrets' }));
  // Slice commits skip git hooks, so the repository's hook checks run here, sandboxed and without network.
  // A missing tool makes the obligation a person's to confirm; a command that cannot start could never pass.
  // `hook` lets verify scope the check to the slice's changed files (#137); `command` is the whole-tree form.
  if (root) for (const h of detectHookSystems(root)) {
    const where = h.scoped ? "on the slice's changed files" : `on the whole tree (${h.system} has no file-list mode)`;
    const description = `Repository hook checks (${h.system}) pass ${where}; slice commits skip git hooks, so they run here without network access`;
    out.push({ ...(h.argv[0] === 'sh' || onPath(h.argv[0]) ? ob('lint', description, { command: h.argv }) : ob('lint', `${description} (not run: ${h.argv[0]} is not installed; a person confirms)`, { requires_human: true })), hook: h.system });
  }
  // Judged by the files the plan reaches, not the label: a documentation slice that reaches code gets the code checks (#149).
  if (!plannedDocsOnly(slice)) {
    if (config.quality.forbid_new_cycles) out.push(ob('no-new-cycles', 'No dependency cycle exists after the change that did not exist before', { builtin: 'cycles' }));
    if (slice.upgrade || config.quality.public_api_compatibility === 'required') out.push(ob('api-compatibility', 'Exported symbols and endpoints of touched modules are unchanged or only added to', { builtin: 'api' }));
    out.push(ob('architecture-fitness', 'Complexity of touched functions does not increase beyond quality.max_complexity_increase', { builtin: 'complexity' }));
    const found = findingSources(slice);
    if (found.length) out.push(ob('finding-resolved', `The detector of ${found.join(', ')}, re-run on the patched graph, no longer reports it`, { builtin: 'finding-resolved' }));
    if (slice.upgrade) out.push(ob('parse', 'The retargeted manifest declares ' + slice.upgrade.target, { builtin: 'upgrade-target' }));
    if (c.lint) out.push(ob('lint', 'Project linter passes', { command: c.lint, command_name: 'lint' }));
    if (c.typecheck) out.push(ob('typecheck', 'Type check passes', { command: c.typecheck, command_name: 'typecheck' }));
    if (c.build) out.push(ob('parse', 'Project builds', { command: c.build, command_name: 'build' }));
    else if (slice.upgrade) out.push(ob('parse', 'Confirm the project builds for ' + slice.upgrade.target + ' (no build command configured)', { requires_human: true }));
    if (c.test_unit) out.push(ob('unit', 'Unit tests pass on the changed worktree (and passed on the baseline)', { command: c.test_unit, command_name: 'test_unit' }));
    else out.push(ob('unit', 'No unit test command is configured: a human confirms behaviour is preserved', { requires_human: true }));
    if (c.test_integration && risk.risk !== 'low') out.push(ob('integration', 'Integration tests pass', { command: c.test_integration, command_name: 'test_integration' }));
    const changesContract = ['T3', 'T5', 'T7', 'T9'].includes(slice.treatment) || slice.patterns?.includes('migration.expose-events');
    if (changesContract && c.contract) out.push(ob('contract', 'Consumer contracts verify against the changed provider', { command: c.contract, command_name: 'contract' }));
    else if (changesContract) out.push(ob('contract', 'No contract test command is configured: a human confirms consumer compatibility', { requires_human: true }));
  }
  // Whatever the treatment, a touched API or event contract must stay compatible (#535); a break
  // the plan declares under a new version is for a person to confirm, never a machine pass.
  if (slice.contract_break) out.push(ob('contract', `The slice declares a versioned contract break (${slice.contract_break}): a person confirms consumers move to it and the old version stays served until they have`, { requires_human: true }));
  else if (touchesContracts(slice, root)) out.push(ob('contract', 'Touched API and event contracts stay backward compatible: no operation, field or enum value removed, no type changed, nothing optional made required', { builtin: 'contract-breaking' }));
  if (((slice.sources ?? []).length || (c.test_coverage && slice.kind === 'code' && !plannedDocsOnly(slice))) && (slice.treatment === undefined || ['T1', 'T2', 'T4', 'T5', 'T8'].includes(slice.treatment))) {
    if (c.test_coverage) out.push(ob('characterization', TOUCHED_COVERAGE_DESCRIPTION,
      { command: c.test_coverage, command_name: 'test_coverage', builtin: 'touched-coverage' }));
    else out.push(ob('characterization', 'Behaviour of the touched code is pinned by tests that pass before and after the change', { command: c.test_unit ?? null, command_name: 'test_unit', requires_human: !c.test_unit }));
  }
  // Only a configured mutation command adds this obligation; it never replaces another (#528).
  if (c.test_mutation && slice.kind === 'code' && !plannedDocsOnly(slice) && (slice.treatment === undefined || ['T1', 'T2', 'T4', 'T5', 'T8'].includes(slice.treatment))) {
    out.push(ob('mutation', MUTATION_DESCRIPTION, { command: c.test_mutation, command_name: 'test_mutation', builtin: 'touched-mutation' }));
  }
  if (c.sast && (config.security.sast === 'required' || (config.security.sast === 'required_for_high_risk' && high))) {
    out.push(ob('security-scan', 'Static analysis reports no new issues', { command: c.sast, command_name: 'sast' }));
  } else if (config.security.sast === 'required' || (config.security.sast === 'required_for_high_risk' && high)) {
    out.push(ob('security-scan', 'SAST is required but no `sast` command is configured: a security owner reviews the delta', { requires_human: true }));
  }
  if (slice.kind === 'database') {
    out.push(ob('migration-rehearsal', 'The migration runs on an empty and a representative database; lock forecast matches observation', { command: c.migration_rehearsal ?? null, command_name: 'migration_rehearsal', requires_human: !c.migration_rehearsal }));
    out.push(ob('reconciliation', 'Counts, checksums and domain invariants reconcile between old and new representations', { requires_human: true }));
    out.push(ob('rollback-rehearsal', 'The recovery path (revert, roll forward or restore) was exercised on a non-production copy', { requires_human: true }));
    if (high) out.push(ob('human-review', 'Data owner confirms a tested restore exists for the affected data (spec §14.11)', { requires_human: true }));
  }
  if (slice.kind === 'infrastructure') {
    out.push(ob('infra-plan', 'The saved plan contains no unapproved delete or replacement and matches the approved plan hash and state serial', { builtin: 'infra-plan' }));
    if (c.iac_validate) out.push(ob('lint', 'IaC validation passes', { command: c.iac_validate, command_name: 'iac_validate' }));
    if (high) out.push(ob('human-review', 'Platform owner reviews blast radius, privilege and recovery deltas (spec §15.9)', { requires_human: true }));
  }
  if (['T3', 'T6', 'T7'].includes(slice.treatment)) {
    out.push(ob('rollback-rehearsal', 'Flipping the route/flag back was rehearsed outside production', { requires_human: true }));
    out.push(ob('performance', 'Latency and error budgets are unchanged within the agreed window', { command: c.performance ?? null, command_name: 'performance', requires_human: !c.performance }));
  }
  if (touchesDependencies(slice) && config.security.dependency_changes === 'approval_required') {
    out.push(ob('human-review', 'Dependency change reviewed: new or changed packages, versions, licences and their provenance (security.dependency_changes)', { requires_human: true }));
  }
  if (risk.specialists.includes('security-owner')) out.push(ob('human-review', 'Security owner reviews the authorization and secrets delta', { requires_human: true }));
  if (slice.irreversible) out.push(ob('human-review', 'Irreversible step: two people confirm the restore plan and the observation window has passed', { requires_human: true }));
  // De-duplicate identical kinds with identical commands.
  const seen = new Set();
  return out.filter((o) => {
    const k = `${o.kind}|${JSON.stringify(o.command)}|${o.builtin}|${o.description}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
