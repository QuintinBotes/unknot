// Risk classification and required approvals (spec §20, §15.9, §14.11). Classification
// only ever raises risk; nothing a slice declares about itself can lower it.

import { matcher, matchAny, scopeReachesAny } from '../core/glob.mjs';
import { contributorAnalysisEnabled, hasKnowledgeRisk } from '../graph/history.mjs';
import { CONTAINER_PATHS, RISKS, riskRank } from './defaults.mjs';
import { weakEvidenceReasons } from './evidence.mjs';

export { CONTAINER_PATHS };

const AUTH_PATHS = ['**/auth/**', '**/authn/**', '**/authz/**', '**/security/**', '**/permissions/**', '**/rbac/**', '**/session*/**', '**/crypto/**', '**/*auth*.*'];
export const DB_PATHS = ['**/migrations/**', '**/migrate/**', '**/*.sql', '**/schema.prisma', '**/db/schema.*', '**/alembic/**', '**/liquibase/**', '**/flyway/**'];
export const INFRA_PATHS = ['**/*.tf', '**/*.tfvars', '**/terraform/**', '**/k8s/**', '**/kubernetes/**', '**/helm/**', '**/charts/**', '**/kustomize/**', '**/cloudformation/**', '**/*.bicep', '**/Pulumi.*', '**/cdk/**'];
const IAM_HINT = /iam|role|policy|permission|rbac|serviceaccount|service_account|identity/i;
const NET_HINT = /firewall|security_group|securitygroup|ingress|egress|route|dns|certificate|gateway|networkpolicy|load_?balancer|vpc|subnet|nat/i;
export const DEP_MANIFESTS = ['**/package.json', '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/requirements*.txt', '**/pyproject.toml', '**/poetry.lock', '**/go.mod', '**/go.sum', '**/Cargo.toml', '**/Cargo.lock', '**/pom.xml', '**/build.gradle*', '**/Gemfile*', '**/composer.*', '**/*.csproj', '**/*.fsproj', '**/*.vbproj', '**/Directory.Packages.props', '**/packages.config'];
const RECOVERY_HINT = /backup|snapshot|retention|vault|replica|failover|restore|pitr/i;

const raise = (state, risk, reason) => {
  if (riskRank(risk) > riskRank(state.risk)) state.risk = risk;
  state.reasons.push(`${risk}: ${reason}`);
};

// Reuse the map's module aggregates across slices in a campaign. Re-mapping invalidates them.
const contributorCache = new WeakMap();

export function touchesKnowledgeRisk(ctx, slice, config) {
  if (!ctx?.store || !contributorAnalysisEnabled(config)) return false;
  const generation = ctx.store.meta('generation');
  let cached = contributorCache.get(ctx.store);
  if (!cached || generation !== cached.generation) {
    const rows = ctx.store.all(`SELECT path, json_extract(attrs, '$.window_commits') AS window_commits,
      json_extract(attrs, '$.effective_contributors') AS effective_contributors,
      json_extract(attrs, '$.inactive_contributors') AS inactive_contributors
      FROM nodes WHERE type = 'module' AND path IS NOT NULL AND coalesce(json_extract(attrs, '$.is_test'), 0) = 0
      AND (effective_contributors IS NOT NULL OR inactive_contributors IS NOT NULL)`);
    cached = { generation, rows };
    contributorCache.set(ctx.store, cached);
  }
  const changes = new Set((slice.changes ?? []).map((c) => c.path));
  const include = slice.scope?.include ?? [];
  const included = matcher(include);
  const excluded = matcher(slice.scope?.exclude);
  const options = config?.detectors?.['module.knowledge-concentration'];
  return cached.rows.some((m) => hasKnowledgeRisk(m, options)
    && (changes.has(m.path) || ((!include.length || included(m.path)) && !excluded(m.path))));
}

/** Whether acting on a finding of this kind moves a module boundary or changes what modules offer each other. */
export const movesBoundary = (kind) => /^(?:module|architecture)\.|^decomposition\.misplaced-module$/.test(kind) && kind !== 'module.knowledge-concentration';

/** The surfaces planning derives from the graph for a code slice, added to the ones it declares (never removed). */
export function derivedSurfaces(ctx, body, config) {
  const surfaces = { ...(body.surfaces ?? {}) };
  if ((body.kind ?? 'code') === 'code' && (body.sources ?? []).some((s) => movesBoundary(ctx.store.get('SELECT kind FROM findings WHERE id = ?', s)?.kind ?? ''))) surfaces.module_boundary = true;
  if (touchesKnowledgeRisk(ctx, body, config)) surfaces.knowledge_concentration = true;
  return surfaces;
}

/**
 * @param {object} slice slice body (spec §17.3 schema)
 * @param {{ctx?: object, config: object, surfaces?: object, proven?: {qualifies: boolean, reasons?: string[]}|null}} opts surfaces are
 *   measured facts about the change (from the graph or the diff): public_api, internal_contract,
 *   module_boundary, tenant_boundary, data_movement, destructive_infra. `proven` is the verdict of
 *   provenDeletion (policy/proven.mjs), computed from Unknot's own stored data and never from
 *   what a slice says about itself: it only skips the medium factors below that a proven
 *   deletion cannot trigger, and nothing high or critical.
 */
export function classifyRisk(slice, { ctx, config, surfaces = {}, proven = null } = {}) {
  const state = { risk: 'low', reasons: [], specialists: new Set() };
  const proof = proven?.qualifies === true;
  if (proof) state.reasons.push(`proven deletion: ${(proven.reasons ?? []).join('; ')}`);
  const paths = [...(slice.changes ?? []).map((c) => c.path), ...(slice.scope?.include ?? [])].filter(Boolean);
  // Scope globs count by each brace alternative too, so `{src/,.github/}**` is not read as one odd path.
  const any = (globs) => paths.some((p) => matchAny(p, globs, { nocase: true })) || scopeReachesAny(slice.scope?.include ?? [], (p) => matchAny(p, globs, { nocase: true }));
  const text = JSON.stringify(slice.changes ?? []) + JSON.stringify(slice.objective ?? '');

  // A planner's 'medium' and the medium surfaces are the only factors a proven deletion lowers;
  // a declared 'high' or 'critical' is still raised.
  if (slice.declared_risk && riskRank(slice.declared_risk) > 0 && !(proof && slice.declared_risk === 'medium')) raise(state, slice.declared_risk, 'declared by the planner');
  if (!proof && ['T1', 'T2', 'T4', 'T5', 'T8'].includes(slice.treatment)) raise(state, 'medium', `treatment ${slice.treatment} changes module boundaries`);
  if (!proof && (surfaces.module_boundary || surfaces.internal_contract)) raise(state, 'medium', 'module boundary or internal contract changes');
  if (surfaces.knowledge_concentration || touchesKnowledgeRisk(ctx, slice, config)) raise(state, 'medium', 'scope includes a module with concentrated or inactive contributors');
  if (any(DEP_MANIFESTS) || surfaces.dependency_change) raise(state, 'medium', 'dependency manifest changes');

  if (surfaces.public_api) raise(state, 'high', 'public API surface changes');
  if (any(AUTH_PATHS)) {
    raise(state, 'high', 'authentication/authorization or crypto code');
    state.specialists.add('security-owner');
  }
  if (slice.kind === 'database' || any(DB_PATHS)) {
    raise(state, 'high', 'database schema or data');
    state.specialists.add('data-owner');
  }
  if (slice.kind === 'infrastructure' || any(INFRA_PATHS) || any(CONTAINER_PATHS)) {
    raise(state, 'medium', 'infrastructure declaration');
    state.specialists.add('platform-owner');
    if (IAM_HINT.test(text)) {
      raise(state, 'high', 'IAM or permission change');
      state.specialists.add('security-owner');
    }
    if (NET_HINT.test(text)) {
      raise(state, 'high', 'network, DNS, certificate or gateway change');
      state.specialists.add('security-owner');
    }
  }
  if (surfaces.destructive_infra) raise(state, 'high', 'plan deletes or replaces resources');
  if (['T3', 'T6', 'T7', 'T9'].includes(slice.treatment)) raise(state, 'high', `treatment ${slice.treatment} changes runtime topology or data ownership`);
  for (const g of slice.guidance ?? []) if (g.protects?.length) raise(state, 'high', `${g.file} says not to edit ${g.protects.join(', ')}`);
  if (config && any(config.protected_paths ?? [])) raise(state, 'high', 'protected paths');

  if (surfaces.data_movement || (slice.kind === 'database' && /backfill|switch_writes|switch_reads|copy|move/i.test(text))) {
    raise(state, 'critical', 'production data movement');
    state.specialists.add('data-owner');
  }
  if (RECOVERY_HINT.test(text) && (slice.kind === 'database' || slice.kind === 'infrastructure')) {
    raise(state, 'critical', 'recovery posture (backup, retention, replication)');
  }
  if (surfaces.tenant_boundary) {
    raise(state, 'critical', 'tenant boundary');
    state.specialists.add('security-owner');
  }
  if (slice.irreversible) raise(state, 'critical', 'irreversible step');
  // Weak evidence raises whatever the other factors decided by one level (#146).
  const weak = weakEvidenceReasons(slice.evidence_strength);
  if (weak.length) raise(state, RISKS[Math.min(riskRank(state.risk) + 1, RISKS.length - 1)], `weak evidence: ${weak.join('; ')}`);
  return { risk: state.risk, reasons: state.reasons, specialists: [...state.specialists].sort(), ...(proof && { proven: true }) };
}

/** Roles that must approve, and how many distinct people. */
export function requiredApprovals(classification, config) {
  const roles = new Set();
  // A proven deletion that is still low risk is approved by whoever `approvals.proven_deletion`
  // names (default: any registered approver); at any higher risk the normal roles apply.
  const proven = classification.proven === true && classification.risk === 'low';
  for (const r of proven ? config.approvals.proven_deletion ?? ['any-approver'] : config.approvals[classification.risk] ?? []) {
    if (r === 'specialist-owner') {
      const s = classification.specialists.length ? classification.specialists : ['security-owner'];
      s.forEach((x) => roles.add(x));
    } else roles.add(r);
  }
  if (riskRank(classification.risk) >= riskRank('high')) classification.specialists.forEach((x) => roles.add(x));
  const minApprovers = classification.risk === 'critical' ? Math.max(2, config.approvals.critical_min_approvers ?? 2) : 1;
  return { roles: [...roles].sort(), min_approvers: minApprovers };
}
