// Tighten-only merging (spec §8: "Repository policy may tighten but never weaken
// organization-managed policy"). Each key has one rule; a key without a rule cannot be
// set by a repository at all once the organization sets it.

import { UnknotError } from '../core/errors.mjs';
import { validateArtifact } from '../core/schema.mjs';
import { parseDuration } from '../core/clock.mjs';
import { LADDERS, MODES, modeRank } from './defaults.mjs';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// Top-level keys with an explicit tighten-only rule below (or org-only metadata).
const HANDLED = new Set(['architecture', 'max_mode', 'mode', 'scope', 'protected_paths', 'generated_paths', 'limits', 'repository', 'quality', 'security', 'database', 'infrastructure', 'approvals', 'approvers', 'approvers_locked', 'mcp', 'network', 'telemetry', 'retention', 'forbid_executables', 'version', 'require_signed', 'evidence', 'apply', 'verify']);

/** Deep-merge `over` onto `base` (plain override). Used for repo-over-defaults. */
export function overlay(base, over) {
  if (!isObj(over)) return over === undefined ? base : over;
  const out = { ...(isObj(base) ? base : {}) };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? overlay(out[k], v) : v;
  return out;
}

const union = (a = [], b = []) => [...new Set([...a, ...b])];
const intersect = (a, b) => (a == null ? b : b == null ? a : a.filter((x) => b.includes(x)));
const minNum = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
const minDuration = (a, b) => (a == null ? b : b == null ? a : parseDuration(a) <= parseDuration(b) ? a : b);
const stricter = (ladder) => (a, b) => {
  if (a == null) return b;
  if (b == null) return a;
  return ladder.indexOf(a) >= ladder.indexOf(b) ? a : b;
};

/**
 * Apply organization policy `org` to an already-defaulted repository config `repo`.
 * Returns `{ config, adjustments }`, where each adjustment records a repo value that
 * org policy overrode, so `doctor` can show why the effective config differs.
 */
export function applyOrgPolicy(repo, org, { unruledKeys = 'replace' } = {}) {
  if (!org) return { config: repo, adjustments: [] };
  const c = structuredClone(repo);
  const adjustments = [];
  const note = (path, from, to) => {
    if (JSON.stringify(from) !== JSON.stringify(to)) adjustments.push({ path, from, to });
  };
  const set = (path, value) => {
    const keys = path.split('.');
    let cur = c;
    for (const k of keys.slice(0, -1)) cur = cur[k] ??= {};
    note(path, cur[keys.at(-1)], value);
    cur[keys.at(-1)] = value;
  };
  const get = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

  if (org.max_mode && MODES.includes(org.max_mode) && modeRank(c.mode) > modeRank(org.max_mode)) set('mode', org.max_mode);
  if (org.mode && modeRank(c.mode) > modeRank(org.mode)) set('mode', org.mode);

  if (org.scope?.include?.length) {
    // An empty include means "everything", so a disjoint intersection must become a
    // pattern that matches nothing, never the empty list.
    const both = c.scope.include.length ? intersect(c.scope.include, org.scope.include) : org.scope.include;
    set('scope.include', both.length ? both : ['.unknot-no-scope/__nothing__']);
  }
  for (const key of ['scope.exclude', 'protected_paths', 'generated_paths', 'security.redact_patterns']) {
    const o = get(org, key);
    if (o) set(key, union(get(c, key), o));
  }
  // The transform cap inherits the ordinary one on either side when unspecified. In
  // particular an unaccepted proposal cannot raise an inherited cap by setting a new key.
  if (c.limits?.transform_max_changed_files != null || org.limits?.transform_max_changed_files != null) {
    const orgCap = org.limits?.transform_max_changed_files ?? org.limits?.max_changed_files;
    if (typeof orgCap === 'number') set('limits.transform_max_changed_files', minNum(c.limits.transform_max_changed_files ?? c.limits.max_changed_files, orgCap));
  }
  for (const [k, v] of Object.entries(org.limits ?? {})) if (k !== 'transform_max_changed_files' && typeof v === 'number') set(`limits.${k}`, minNum(c.limits[k], v));
  // Prices are facts the organization pays, not a tightness choice: its table wins. An
  // unaccepted repository edit may only raise prices (charging more is tighter).
  if (org.limits?.pricing && unruledKeys === 'replace') set('limits.pricing', structuredClone(org.limits.pricing));
  else if (org.limits?.pricing && c.limits.pricing) {
    const keys = new Set([...Object.keys(c.limits.pricing), ...Object.keys(org.limits.pricing)]);
    set('limits.pricing', Object.fromEntries([...keys].map((k) => [k, Math.max(c.limits.pricing[k] ?? 0, org.limits.pricing[k] ?? 0)])));
  }
  if (org.architecture !== undefined) {
    const validation = validateArtifact('config', { version: 1, architecture: org.architecture });
    if (!validation.valid) throw new UnknotError('UK_CONFIG_INVALID', 'Invalid architecture rules: ' + validation.errors[0].message);
  }
  if (org.architecture?.rules) {
    const current = c.architecture?.rules ?? {};
    const incoming = org.architecture.rules;
    const rules = unruledKeys === 'ignore' ? { ...incoming, ...current } : { ...current, ...incoming };
    for (const [id, rule] of Object.entries(incoming)) {
      const prior = current[id];
      if (rule.component && prior?.component === rule.component) {
        // The component exposes only selectors that both policies explicitly permit.
        // Incomparable glob expressions might overlap, so only intersect literal selector lists
        // when one is contained in the other. Otherwise keep the controlling definition.
        if (rule.accessible.every((s) => prior.accessible.includes(s))) rules[id] = rule;
        else if (prior.accessible.every((s) => rule.accessible.includes(s))) rules[id] = prior;
      }
      if (prior?.layers && rule.layers && prior.layers.every((s, i) => JSON.stringify(rule.layers[i]) === JSON.stringify(s))) {
        // Appending lower layers leaves the first-match assignment of existing layers intact.
        rules[id] = rule;
      }
    }
    set('architecture.rules', rules);
  }
  if (org.repository?.publishes_api === true) set('repository.publishes_api', true);
  if (org.quality?.forbid_new_cycles) set('quality.forbid_new_cycles', true);
  if (org.security?.require_os_sandbox) set('security.require_os_sandbox', true);
  if (org.security?.sandbox_loopback === false) set('security.sandbox_loopback', false);
  if (org.infrastructure?.require_saved_plan) set('infrastructure.require_saved_plan', true);
  // An organization can forbid applying on weak evidence, never allow it (#146); its evidence files replace the repository's, key by key.
  if (org.evidence?.allow_weak === false) set('evidence.allow_weak', false);
  if (unruledKeys === 'replace') for (const [k, v] of Object.entries(org.evidence ?? {})) if (k !== 'allow_weak') set(`evidence.${k}`, structuredClone(v));
  // Which kinds of change may be applied (#149): only ever narrowed. A value that is not a list
  // (organization policy is not schema-checked) accepts nothing rather than everything.
  if (org.apply?.worktree_files !== undefined) set('apply.worktree_files', intersect(c.apply?.worktree_files ?? [], Array.isArray(org.apply.worktree_files) ? org.apply.worktree_files : []));
  if (org.apply?.allowed_kinds !== undefined) {
    const o = Array.isArray(org.apply.allowed_kinds) ? org.apply.allowed_kinds : [];
    set('apply.allowed_kinds', intersect(c.apply?.allowed_kinds, o));
  }
  if (org.quality?.min_touched_coverage != null) {
    set('quality.min_touched_coverage', Math.max(c.quality.min_touched_coverage ?? 1, org.quality.min_touched_coverage));
  }
  if (unruledKeys === 'replace' && org.quality?.coverage_report) set('quality.coverage_report', org.quality.coverage_report);
  if (org.verify?.mutation_floor != null) set('verify.mutation_floor', Math.max(c.verify?.mutation_floor ?? 0.8, org.verify.mutation_floor));
  if (unruledKeys === 'replace' && org.verify?.mutation_report) set('verify.mutation_report', org.verify.mutation_report);
  if (org.quality?.max_complexity_increase != null) {
    set('quality.max_complexity_increase', minNum(c.quality.max_complexity_increase, org.quality.max_complexity_increase));
  }
  for (const [path, ladder] of Object.entries(LADDERS)) {
    const o = get(org, path);
    if (o != null) set(path, stricter(ladder)(get(c, path), o));
  }
  for (const risk of ['low', 'medium', 'high', 'critical']) {
    if (org.approvals?.[risk]) set(`approvals.${risk}`, union(c.approvals[risk], org.approvals[risk]));
  }
  if (org.approvals?.proven_deletion) {
    // 'any-approver' is the loosest value: a role list beats it, and two role lists add up.
    const a = get(c, 'approvals.proven_deletion') ?? ['any-approver'];
    const b = org.approvals.proven_deletion;
    const loose = (l) => l.includes('any-approver');
    set('approvals.proven_deletion', loose(a) && !loose(b) ? b : loose(b) && !loose(a) ? a : union(a, b));
  }
  if (org.approvals?.critical_min_approvers) {
    set('approvals.critical_min_approvers', Math.max(c.approvals.critical_min_approvers ?? 2, org.approvals.critical_min_approvers));
  }
  if (org.approvals?.expiry) set('approvals.expiry', minDuration(c.approvals.expiry, org.approvals.expiry));
  if (org.approvals?.delegation === false) set('approvals.delegation', false);
  if (org.approvers) {
    set('approvers', org.approvers_locked ? { ...org.approvers } : { ...c.approvers, ...org.approvers });
  }
  if (org.mcp?.allowed_servers) set('mcp.allowed_servers', intersect(c.mcp.allowed_servers ?? [], org.mcp.allowed_servers));
  if (org.network?.allowed_domains) set('network.allowed_domains', intersect(c.network.allowed_domains, org.network.allowed_domains));
  if (org.telemetry?.enabled === false) set('telemetry.enabled', false);
  for (const k of ['runs', 'cache']) if (org.retention?.[k]) set(`retention.${k}`, minDuration(c.retention[k], org.retention[k]));
  if (org.forbid_executables) set('forbid_executables', union(c.forbid_executables, org.forbid_executables));
  // Any other key the organization sets is organization-controlled: the repository value
  // is replaced, never merged, because there is no rule saying which direction is tighter.
  // An unaccepted repository edit is applied through these same rules with
  // unruledKeys 'ignore': only what provably tightens takes effect before acceptance.
  for (const [k, v] of Object.entries(unruledKeys === 'replace' ? org : {})) {
    if (HANDLED.has(k) || v === undefined) continue;
    set(k, structuredClone(v));
  }
  return { config: c, adjustments };
}
