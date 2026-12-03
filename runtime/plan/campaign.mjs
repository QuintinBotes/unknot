// Campaigns and slices (spec §17). A campaign is an objective with alternatives
// (retain is always one), a selected alternative, and a DAG of slices. Slices come from
// decomposition recommendations, from findings, or from a planner agent's proposal; in
// every case the runtime — not the proposer — assigns ids, classifies risk (raise only),
// derives required approvals, generates proof obligations and checks budgets.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nowISO } from '../core/clock.mjs';
import { UnknotError } from '../core/errors.mjs';
import { assertArtifact, validateArtifact } from '../core/schema.mjs';
import { stringifyYAML } from '../core/yaml.mjs';
import { getFinding } from '../diagnose/engine.mjs';
import { topoOrder } from '../graph/algorithms.mjs';
import { sliceDiffLimits } from '../policy/budget.mjs';
import { sliceDigest } from '../policy/approvals.mjs';
import { riskRank } from '../policy/defaults.mjs';
import { sliceEvidence } from '../policy/evidence.mjs';
import { planOnlyReason } from '../policy/kinds.mjs';
import { provenDeletion } from '../policy/proven.mjs';
import { classifyRisk, DEP_MANIFESTS, derivedSurfaces, requiredApprovals } from '../policy/risk.mjs';
import { matchAny } from '../core/glob.mjs';
import { appendEvent } from '../state/ledger.mjs';
import { transitionSlice } from '../state/machine.mjs';
import { gitHead } from '../state/runs.mjs';
import { conventionReport, forbiddenCommand, guidanceDigests, guidanceForScope, loadGuidance, protectedByGuidance, scopeHits } from '../core/guidance.mjs';
import { digest } from '../core/canonical.mjs';
import { planTransform } from '../apply/transform.mjs';
import { upgradeDrafts } from './upgrade.mjs';
import { coveragePrerequisite } from './coverage.mjs';
import { findingSources, generateObligations } from './obligations.mjs';

const RECOVERY_BY_TREATMENT = { T3: 'roll_forward', T6: 'roll_forward', T7: 'revert' };

function persistSliceFile(ctx, body) {
  mkdirSync(ctx.paths.slices, { recursive: true });
  writeFileSync(join(ctx.paths.slices, `${body.id}.yaml`), stringifyYAML(body));
}

function persistCampaignFile(ctx, body) {
  mkdirSync(ctx.paths.campaigns, { recursive: true });
  writeFileSync(join(ctx.paths.campaigns, `${body.id}.yaml`), stringifyYAML(body));
}

// A rebase creates another worktree and proof history in the same campaign. Persist the
// two YAML projections after the caller's state transaction has committed, as createCampaign does.
export function persistRevision(ctx, slice, campaign) {
  persistSliceFile(ctx, slice);
  persistCampaignFile(ctx, campaign);
}

/** Kind, fingerprint and scope of each source finding that has a row (a missing one leaves verify to a person). */
function sourceFindings(ctx, ids) {
  return ids.flatMap((id) => {
    const row = ctx.store.get('SELECT kind, fingerprint, body FROM findings WHERE id = ?', id);
    if (!row) return [];
    return [{ id, kind: row.kind, fingerprint: row.fingerprint, scope: JSON.parse(row.body).scope ?? [] }];
  });
}

/** Turn a draft (from any source) into a validated, stored slice in AWAITING_APPROVAL. */
export function createSlice(ctx, { config, campaignId, draft, actor }, { persistFile = true, proposedBy = actor } = {}) {
  const kind = draft.kind ?? 'code';
  const prefix = kind === 'database' ? 'UK-DB' : kind === 'infrastructure' ? 'UK-INFRA' : 'UK';
  const id = ctx.store.nextId(prefix, 4);
  const budgets = sliceDiffLimits(config.limits, draft);
  const changes = draft.transform ? draft.changes ?? [] : (draft.changes ?? []).slice(0, 200);
  if (budgets.max_changed_files != null && changes.length > budgets.max_changed_files) {
    throw new UnknotError('UK_BUDGET_EXCEEDED', `slice "${draft.objective}" plans ${changes.length} file changes, over max_changed_files ${budgets.max_changed_files}; split it`, { details: { changes: changes.length } });
  }
  const body = {
    schema_version: '1.0',
    id,
    campaign: campaignId,
    version: 1,
    kind,
    objective: draft.objective,
    scope: { include: draft.scope?.include ?? [], exclude: [...new Set([...(draft.scope?.exclude ?? []), '**/*.lock'])] },
    preconditions: draft.preconditions ?? [],
    changes,
    invariants: draft.invariants?.length ? draft.invariants : ['Observable behaviour of the scope is unchanged'],
    proof_obligations: [],
    risk: 'low',
    blast_radius: draft.blast_radius ?? 'bounded',
    recovery: draft.recovery ?? { type: RECOVERY_BY_TREATMENT[draft.treatment] ?? 'revert' },
    irreversible: Boolean(draft.irreversible),
    budgets,
    status: 'PLANNED',
    owners: draft.owners ?? [],
    approvals: [],
    proposed_by: proposedBy,
    sources: draft.sources ?? [],
    // What each source finding measured, bound into the approved plan: verify reads these, not the mutable findings row (#525).
    ...(findingSources(draft).length && { source_findings: sourceFindings(ctx, findingSources(draft)) }),
    patterns: draft.patterns ?? [],
    ...(draft.treatment ? { treatment: draft.treatment } : {}),
    ...(draft.transform !== undefined && { transform: planTransform(ctx.root, config, draft.transform) }),
    ...(draft.upgrade && { upgrade: draft.upgrade }),
    ...(draft.surfaces ? { surfaces: draft.surfaces } : {}),
    ...(draft.infra ? { infra: draft.infra } : {}),
    ...(draft.declared_risk ? { declared_risk: draft.declared_risk } : {}),
    ...(draft.rationale ? { rationale: draft.rationale } : {}),
    ...(draft.contract_break ? { contract_break: String(draft.contract_break) } : {}),
  };
  if (body.scope.include.length === 0) throw new UnknotError('UK_SCHEMA_INVALID', `slice "${draft.objective}" has no included scope; every slice declares what it may touch`);
  if (config.security.dependency_changes === 'forbidden' && body.changes.some((c) => matchAny(c.path, DEP_MANIFESTS))) {
    throw new UnknotError('UK_POLICY_DENIED', `slice "${draft.objective}" changes dependency manifests, which security.dependency_changes forbids`, { details: { policy: 'security.dependency_changes' } });
  }
  // The repository's own guidance can only tighten: a planned change to a path it says not to
  // edit is refused; a scope that merely reaches such a path is raised to high risk with its reason.
  const loaded = loadGuidance(ctx.root);
  const guide = guidanceForScope(ctx.root, body.scope.include, loaded);
  const blocked = protectedByGuidance(guide, changes.map((c) => c.path));
  if (blocked.length) {
    throw new UnknotError('UK_POLICY_DENIED', `slice "${draft.objective}" changes ${blocked.map((b) => b.path).join(', ')}, which ${blocked[0].file}:${blocked[0].line} says not to edit ("${blocked[0].sentence}")`, { details: { policy: 'guidance.protected_path', paths: blocked } });
  }
  const reached = scopeHits(guide, body.scope.include);
  body.guidance = guide.files.map((f) => ({ file: f.file, scope: f.scope, ...(reached.some((r) => r.file === f.file) && { protects: [...new Set(reached.filter((r) => r.file === f.file).map((r) => r.glob))] }) }));
  const evidence = sliceEvidence(ctx, body);
  body.gaps = evidence.gaps;
  body.evidence_strength = evidence.strength;
  const surfaces = derivedSurfaces(ctx, { ...body, kind }, config);
  if (Object.keys(surfaces).length) body.surfaces = surfaces;
  const risk = classifyRisk(body, { config, surfaces: body.surfaces ?? {}, proven: provenDeletion(ctx, body, { config }) });
  body.risk = risk.risk;
  if (body.irreversible && riskRank(body.risk) < riskRank('critical')) body.risk = 'critical';
  const needed = requiredApprovals(risk, config);
  body.approvals = needed.roles;
  // A command the guidance forbids is not run: its obligation is for a person, citing the sentence.
  const obligations = generateObligations(body, { config, risk, root: ctx.root }).map((o) => {
    const rule = o.command && forbiddenCommand(guide, o.command);
    return rule ? { ...o, command: null, requires_human: true, description: `${o.description} (not run: ${rule.file}:${rule.line} says "${rule.sentence}"; a person confirms)` } : o;
  });
  return ctx.store.tx(() => {
    const ids = [];
    for (const o of obligations) {
      const poId = ctx.store.nextId('PO', 1);
      ids.push(poId);
      o.id = poId;
      ctx.store.insert('proof_obligations', { id: poId, slice_id: id, kind: o.kind, body: { ...o, id: poId, slice_id: id, status: 'open', evidence_id: null }, requires_human: o.requires_human ? 1 : 0, status: 'open' });
    }
    body.proof_obligations = ids;
    body.conventions = conventionReport(guide, obligations);
    body.conventions_digest = digest(guidanceDigests(ctx.root, body));
    assertArtifact('slice', body);
    const at = nowISO();
    ctx.store.insert('slices', { id, campaign_id: campaignId, schema_version: '1.0', state: 'PLANNED', risk: body.risk, body, slice_digest: sliceDigest(body), created_at: at, updated_at: at });
    appendEvent(ctx, { type: 'slice.created', campaign_id: campaignId, slice_id: id, actor, payload: { risk: body.risk, risk_reasons: risk.reasons, approvals: needed, obligations: ids.length } });
    const row = ctx.store.get('SELECT * FROM slices WHERE id = ?', id);
    transitionSlice(ctx, { slice: row, to: 'AWAITING_APPROVAL', actor: 'runtime:planner', reason: 'planned; human approval of the exact plan is required before patching' });
    if (persistFile) persistSliceFile(ctx, { ...body, status: 'AWAITING_APPROVAL' });
    return { ...body, status: 'AWAITING_APPROVAL', needed };
  });
}

/** Drafts from a decomposition recommendation: one slice per step of its sequence. */
function draftsFromDecomposition(ctx, decId) {
  let rec;
  try {
    rec = JSON.parse(readFileSync(join(ctx.paths.base, 'decompositions', `${decId}.json`), 'utf8'));
  } catch {
    throw new UnknotError('UK_NOT_FOUND', `no decomposition recommendation ${decId}`);
  }
  const include = rec.first_slice.scope.include.length ? rec.first_slice.scope.include : rec.candidate.modules.map((m) => m.slice(7));
  const steps = rec.first_slice.sequence ?? [rec.treatment];
  const drafts = [];
  const name = rec.candidate.name;
  const dirs = [...new Set(include.map((p) => p.replace(/[^/]+$/, '')).filter(Boolean))];
  const PREPARE = {
    contracts: { objective: `Add consumer-driven contract tests for the interfaces of ${name}`, include: [...dirs.map((d) => `${d}**`), '**/contracts/**', '**/pacts/**', '**/test*/**', '**/*.test.*', '**/*_test.*'] },
    observability: { objective: `Add correlation IDs and boundary tracing to ${name} so its runtime coupling can be measured`, include: dirs.map((d) => `${d}**`) },
    ownership: { objective: `Record the owners of ${name} (CODEOWNERS or service catalog) so ownership alignment can be measured`, include: ['CODEOWNERS', '.github/CODEOWNERS', '**/catalog-info.yaml'] },
  };
  const sequencing = rec.sequencing;
  const wave = sequencing ? `Wave ${rec.wave}, pain ${sequencing.pain}${sequencing.depends_on.length ? `, depends on ${sequencing.depends_on.join(', ')}` : ''}${sequencing.cycle ? ', coordinate cycle members' : ''}.` : '';
  const advice = [wave, rec.value_tier?.treatment_note].filter(Boolean).join(' ');
  const enable = {
    data: `Agree and document ownership and write contracts for the shared tables of ${name}`,
    contracts: `Pin cross-boundary calls of ${name} with contract tests and document any event prerequisites`,
  };
  if (steps.some((step) => ['T2', 'T3', 'T7'].includes(step))) {
    for (const prerequisite of sequencing?.enable ?? []) drafts.push({
      objective: enable[prerequisite],
      kind: 'code',
      scope: { include: [...include, ...PREPARE.contracts.include], exclude: ['**/migrations/**'] },
      invariants: ['Observable behaviour is unchanged', 'No data is moved and no schema changes'],
      sources: [decId],
      rationale: `From ${decId}: enable ${prerequisite} before extraction. ${advice}`,
    });
  }
  for (const step of steps) {
    if (step === 'T0') continue;
    if (step === 'expose-events') {
      drafts.push({
        objective: rec.first_slice.objective,
        kind: 'database',
        scope: { include: [...new Set([...include, ...dirs.map((d) => `${d}**`), '**/migrations/**', '**/Migrations/**'])], exclude: [] },
        invariants: ['The owning transaction commits the business change and outbox record together', 'Existing consumers keep their current behavior'],
        sources: [decId],
        patterns: ['migration.expose-events', 'distributed.transactional-outbox'],
        rationale: `From ${decId}: expose a domain event before decoupling shared data`,
      });
      continue;
    }
    if (PREPARE[step]) {
      drafts.push({
        objective: PREPARE[step].objective,
        kind: step === 'ownership' ? 'documentation' : 'code',
        scope: { include: PREPARE[step].include, exclude: ['**/migrations/**'] },
        invariants: ['Observable behaviour is unchanged', 'No data is moved and no schema changes'],
        sources: [decId],
        patterns: step === 'observability' ? ['resilience.health-endpoint-monitoring'] : [],
        rationale: `From ${decId}: driver(s) ${rec.driver.join(', ')} recorded, but ${step} evidence is missing`,
      });
      continue;
    }
    const isChar = step === 'characterization';
    drafts.push({
      objective: isChar ? `Add characterization tests pinning current behaviour of ${rec.candidate.name}` : step === rec.treatment && !steps.includes('expose-events') ? rec.first_slice.objective : `First safe slice of ${step} for ${rec.candidate.name}`,
      kind: step === 'T6' ? 'database' : isChar ? 'code' : 'decomposition',
      treatment: isChar ? undefined : step,
      scope: { include: isChar ? [...include.map((p) => p.replace(/[^/]+$/, '')).filter(Boolean).map((d) => `${d}**`), '**/test*/**', '**/*.test.*', '**/*_test.*', '**/test_*.*'] : include, exclude: [] },
      invariants: ['Observable behaviour of the candidate is unchanged', 'No consumer outside the candidate needs to change in this slice'],
      sources: [decId],
      patterns: isChar ? ['code.extract-function'] : [],
      rationale: `From ${decId}: ${rec.favoring_signals.map((f) => `${f.signal}=${f.value}`).join(', ') || 'no favouring signals (retain)'}`,
    });
  }
  return { drafts, characterizationPlanned: steps.includes('characterization'), alternatives: ['retain_and_document', ...rec.rejected_treatments.map((r) => r.treatment), rec.treatment].filter((v, i, a) => a.indexOf(v) === i), selected: rec.treatment, drivers: rec.driver, advice };
}

// Kinds whose remedy edits the code that names the subject: callers migrate to the new signature,
// references retarget to the concrete type, a registration goes with its member (#526).
const REFERENCE_KINDS = new Set(['code.long-parameter-list', 'code.one-implementation-interface', 'code.unused-injected-member']);
const NAMING_EDGES = ['CALLS', 'REFERENCES', 'INSTANTIATES', 'EXTENDS', 'IMPLEMENTS'];

/** Files outside the finding's scope that its remedy edits, from the graph (sorted). */
function referencingFiles(ctx, f) {
  const files = new Set();
  if (f.kind === 'code.unused-injected-member') {
    // The evidence cites the member's file and any container registration that injects it.
    for (const e of f.evidence ?? []) if (e.source_ref) files.add(e.source_ref.replace(/:\d+$/, ''));
  } else {
    const subjects = [...new Set((f.evidence ?? []).map((e) => e.ref).filter((r) => typeof r === 'string' && r.includes('#')))];
    // `new C(...)` and `C(...)` point at the class, not its constructor: a constructor's callers name the class.
    const classes = subjects.filter((s) => {
      const [cls, m] = s.slice(s.indexOf('#') + 1).split('.').slice(-2);
      return m === 'constructor' || m === '__init__' || m === cls;
    }).flatMap((s) => ctx.store.all(`SELECT src FROM edges WHERE type = 'CONTAINS' AND dst = ?`, s).map((r) => r.src));
    const rows = ctx.store.all(`SELECT DISTINCT n.path FROM edges e JOIN nodes n ON n.id = e.src
      WHERE e.type IN (${NAMING_EDGES.map(() => '?').join(', ')}) AND (e.dst IN (SELECT value FROM json_each(?))
        OR e.dst IN (SELECT c.dst FROM edges c WHERE c.type = 'CONTAINS' AND c.src IN (SELECT value FROM json_each(?))))`,
    ...NAMING_EDGES, JSON.stringify([...subjects, ...classes]), JSON.stringify(subjects));
    for (const r of rows) files.add(r.path);
    // A file that imports the subject by name names it too (type references are not edges in every language).
    // An import without names (Java, Go, C# by namespace or package) depends on the module as a whole, so it counts.
    for (const s of subjects) {
      const name = s.slice(s.indexOf('#') + 1).split('.')[0];
      const mod = `module:${s.slice(s.indexOf(':') + 1, s.indexOf('#'))}`;
      for (const r of ctx.store.all(`SELECT n.path, e.attrs FROM edges e JOIN nodes n ON n.id = e.src WHERE e.type = 'IMPORTS' AND e.dst = ?`, mod)) {
        const a = JSON.parse(r.attrs ?? '{}');
        if (a.via === 'type' || !a.names?.length || a.names.includes(name)) files.add(r.path);
      }
    }
  }
  return [...files].filter((p) => p && !f.scope.includes(p)).sort();
}

function draftsFromFindings(ctx, ids, config) {
  const warnings = [];
  const drafts = ids.flatMap((id) => {
    const f = getFinding(ctx, id);
    const draft = {
      objective: f.smallest_simplification || `Address ${f.id}: ${f.title}`,
      kind: f.category === 'database' ? 'database' : f.category === 'infrastructure' ? 'infrastructure' : 'code',
      scope: { include: f.scope, exclude: [] },
      invariants: f.invariants,
      blast_radius: f.blast_radius,
      recovery: f.recovery,
      sources: [f.id],
      patterns: f.patterns.filter((p) => p.fit === 'fits').map((p) => p.id),
      rationale: f.why_accidental,
    };
    const refs = REFERENCE_KINDS.has(f.kind) ? referencingFiles(ctx, f) : [];
    if (!refs.length) return [draft];
    // Over the file limit, one slice could not pass: ordered parts, each with the subject's own files
    // and its share of the references. Earlier parts keep the old form working for the rest.
    const limit = sliceDiffLimits(config.limits, draft).max_changed_files;
    if (limit != null && f.scope.length >= limit) {
      // No part could hold the subject's files and a reference under the limit: one slice on the finding's scope, as before.
      const note = `${f.id}: ${refs.length} file(s) outside its scope name the subject, but its own ${f.scope.length} file(s) already reach max_changed_files ${limit}, so they are not in scope; raise the limit or plan the callers separately.`;
      warnings.push(note);
      return [{ ...draft, rationale: `${draft.rationale ?? ''}${draft.rationale ? ' ' : ''}${note}` }];
    }
    const room = limit == null ? refs.length : limit - f.scope.length;
    const parts = [];
    for (let i = 0; i < refs.length; i += room) parts.push(refs.slice(i, i + room));
    const why = `${refs.length} file(s) outside ${f.scope.join(', ')} name the subject in the graph (calls, references, implementations, named imports or registrations), so the scope includes them`;
    return parts.map((chunk, i) => ({
      ...draft,
      ...(parts.length > 1 && { objective: `${draft.objective} (part ${i + 1} of ${parts.length}: ${chunk.length} referencing file(s))` }),
      scope: { include: [...f.scope, ...chunk], exclude: [] },
      ...(i < parts.length - 1 && { invariants: [...(draft.invariants ?? []), 'Code outside this part still compiles and behaves as before: keep the old form until the last part removes it.'] }),
      rationale: `${draft.rationale ?? ''}${draft.rationale ? ' ' : ''}${why}${parts.length > 1 ? `; over max_changed_files ${limit}, split into ${parts.length} ordered parts` : ''}.`,
    }));
  });
  return { drafts, alternatives: ['retain_and_document', 'address_findings'], selected: 'address_findings', drivers: [], ...(warnings.length && { advice: warnings.join(' ') }) };
}

/**
 * Create a campaign.
 * @param {{objective: string, scope?: string[], constraints?: string[], decomposition?: string, findings?: string[], proposal?: object}} req
 */
export function createCampaign(ctx, request) {
  const result = ctx.store.tx(() => storeCampaign(ctx, request));
  for (const { needed, ...body } of result.slices) persistSliceFile(ctx, body);
  persistCampaignFile(ctx, result.campaign);
  return result;
}

function storeCampaign(ctx, { config, actor, objective, scope = [], constraints = [], decomposition, findings, proposal, fromUpgrade }) {
  if ((objective || !fromUpgrade) && (objective?.length ?? 0) < 5) throw new UnknotError('UK_SCHEMA_INVALID', 'a campaign needs an objective of at least 5 characters');
  let plan;
  if (fromUpgrade) {
    const upgrade = upgradeDrafts(ctx, typeof fromUpgrade === 'string' ? fromUpgrade : undefined);
    objective ||= 'Upgrade assessed projects to ' + upgrade.target;
    plan = { drafts: upgrade.drafts, alternatives: ['retain_and_document', 'retarget_projects'], selected: 'retarget_projects' };
  } else if (decomposition) plan = draftsFromDecomposition(ctx, decomposition);
  else if (findings?.length) plan = draftsFromFindings(ctx, findings, config);
  else if (proposal) {
    if (!Array.isArray(proposal.slices) || !proposal.slices.length) throw new UnknotError('UK_SCHEMA_INVALID', 'proposal.slices must be a non-empty array');
    plan = { drafts: proposal.slices, alternatives: ['retain_and_document', ...(proposal.alternatives ?? [])], selected: proposal.selected ?? null, drivers: proposal.drivers ?? [] };
  } else throw new UnknotError('UK_SCHEMA_INVALID', 'give a source: --from DEC-xxxx, --findings F-xxxx,..., --proposal file.json or --from-upgrade');
  if (!plan.drafts.length) {
    throw new UnknotError('UK_POLICY_DENIED', 'the selected treatment is retain: there is nothing to change; record the decision with /unknot:accept instead', { details: { selected: plan.selected } });
  }
  if (!plan.alternatives.includes('retain_and_document')) plan.alternatives.unshift('retain_and_document');
  const id = ctx.store.nextId('CMP', 1);
  const at = nowISO();
  const baseline = gitHead(ctx.root) ?? 'working-tree';
  const report = JSON.parse(ctx.store.meta('coverage_report') ?? 'null');
  const coverage = !plan.characterizationPlanned && report?.commit === baseline && report.expires_at > at ? report : null;
  const preparations = new Map();
  const projectSlices = new Map();
  const slices = [];
  // Drafts are sequential unless they say otherwise: each depends on the one before. Under
  // apply.allowed_kinds an applicable slice skips plan-only ones, which can never be accepted (#217).
  let previous = null;
  let previousApplicable = null;
  for (const draft of plan.drafts) {
    const applicable = !planOnlyReason(ctx, { kind: 'code', ...draft }, config);
    const implicit = applicable ? previousApplicable : previous;
    const preconditions = fromUpgrade
      ? draft.upgrade.references.map((ref) => projectSlices.get(ref)).filter(Boolean)
      : draft.preconditions ?? (implicit ? [implicit] : []);
    const preparation = coveragePrerequisite(ctx, coverage, draft);
    let dependency;
    if (preparation) {
      const key = JSON.stringify(preparation.targets);
      dependency = preparations.get(key);
      if (!dependency) {
        dependency = createSlice(ctx, { config, campaignId: id, draft: { ...preparation.draft, preconditions }, actor }, { persistFile: false });
        preparations.set(key, dependency);
        slices.push(dependency);
        if (!planOnlyReason(ctx, dependency, config)) previousApplicable = dependency.id;
      }
    }
    const s = createSlice(ctx, { config, campaignId: id, draft: { ...draft, preconditions: dependency ? [...new Set([...preconditions, dependency.id])] : preconditions }, actor }, { persistFile: false });
    slices.push(s);
    if (fromUpgrade) projectSlices.set(draft.upgrade.manifest, s.id);
    previous = s.id;
    if (applicable) previousApplicable = s.id;
  }
  topoOrder(slices.map((s) => s.id), slices.flatMap((s) => s.preconditions.filter((p) => slices.some((x) => x.id === p)).map((p) => [p, s.id])));
  const body = {
    schema_version: '1.0',
    id,
    objective,
    scope: scope.length ? scope : [...new Set(slices.flatMap((s) => s.scope.include))].slice(0, 50),
    constraints: constraints.length ? constraints : ['preserve_observable_behavior', ...(config.quality.public_api_compatibility === 'required' ? ['preserve_public_api'] : [])],
    baseline,
    alternatives: plan.alternatives,
    selected: plan.selected,
    rationale: proposal?.rationale ?? `Selected ${plan.selected} from ${decomposition ?? findings?.join(', ') ?? 'proposal'}; alternatives were evaluated by the runtime${plan.advice ? `. ${plan.advice}` : ''}`,
    risks: [...new Set(slices.filter((s) => s.risk !== 'low').map((s) => `${s.id} is ${s.risk} risk`))],
    slices: slices.map((s) => s.id),
    approvals: [...new Set(slices.flatMap((s) => s.approvals))],
    status: 'active',
    ...(plan.drivers?.length ? { drivers: plan.drivers } : {}),
    created_at: at,
  };
  const v = validateArtifact('campaign', body);
  if (!v.valid) throw new UnknotError('UK_SCHEMA_INVALID', `campaign invalid: ${v.errors[0].path} ${v.errors[0].message}`);
  ctx.store.insert('campaigns', { id, schema_version: '1.0', status: 'active', body, created_at: at, updated_at: at });
  appendEvent(ctx, { type: 'campaign.created', campaign_id: id, actor, payload: { objective, slices: body.slices, selected: plan.selected } });
  return { campaign: body, slices };
}
