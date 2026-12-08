# Concepts

This page explains the objects Unknot works with and how they fit together. Command syntax is in [commands.md](commands.md); safety mechanisms are in [security-model.md](security-model.md).

## The pipeline

```
map -> diagnose -> explain -> (decompose) -> plan -> approve -> apply -> verify -> approve change
```

Each step produces something the next one consumes: a graph, findings, a campaign of slices, a patch in a worktree, evidence, a proof bundle, an approval. Nothing skips a step, and a human decision gates the two steps that matter most: starting a patch and accepting its result.

## The graph and provenance

`unknot map` builds a graph of the repository from adapters (see [adapters.md](adapters.md)). Nodes are things: modules, functions, classes, endpoints, tables, columns, migrations, topics, deployables, cloud resources, workloads, roles, owners, tests, decisions. Node ids are `<type>:<key>`, for example `module:src/billing/b1.js`, `function:src/a.ts#parse`, `table:public.orders`, `endpoint:GET /orders/:id`. Edges are relationships: `IMPORTS`, `CALLS`, `EXPOSES`, `READS`, `WRITES`, `QUERIES`, `MUTATES`, `MIGRATES`, `OWNED_BY`, `DEPENDS_ON`, `TESTS`, `CO_CHANGES` and so on. `unknot graph stats` lists the types present in your repository.

Every fact behind a node or edge carries provenance:

| Field | Meaning |
|---|---|
| `source_type` | `ast`, `lsp`, `trace`, `config`, `catalog`, `human`, `inference` or `vcs` |
| `source_ref` | Where it was seen, as `path:line` |
| `extractor` | The adapter and version, for example `javascript@0.1.0`. The store keeps each extractor's version once, with the version of its latest map, so a release that states the same facts leaves them and their ids unchanged |
| `commit` | The commit it was observed at |
| `observed_at` | When |
| `confidence` | `high`, `medium` or `low` |

Observed facts, inferences and recommendations stay separate. Heuristic extraction (framework conventions, regex-read DSLs, guessed topic names) says so with `medium` or `low` confidence and `inference` as the source. Runtime and plan evidence expires.

Evidence in findings and reports carries one of five labels:

| Label | Meaning |
|---|---|
| Observed | Direct code, configuration, deployment or trace evidence. |
| Corroborated | Independent evidence sources agree. |
| Inferred | Plausible but not directly observed. |
| Unknown | Not enough evidence. |
| Contradicted | Material evidence conflicts. Both sides are kept. |

An edge found only by matching names is `inferred`: in the `generic` adapter, a C# type reference resolved through namespaces, a member call, a type named without an import (Java, Kotlin, Go and the rest), a sibling file guessed from a bare name, and a Ruby `require` or C `#include` found only by the tail of its path. With a SCIP index, such an edge between two files the index links is `observed`. An import whose path is read (a JavaScript relative import, a Go import path, a Rust `mod`) stays `observed`. A decomposition record whose boundary rests mostly on inferred edges is one step less sure (`confidence_lowered`), an architecture style that rests mostly on inferred imports gets a label one step lower, and each architecture view states the share of inferred edges it rests on. Finding fingerprints do not depend on labels.

The map is incremental: per-file extraction is cached by file content, adapter version and configuration digest. Facts are never reused across unrelated commits. `unknot status` tells you when the graph is stale relative to `HEAD`.

## Findings and the ten questions

A finding is a detector's claim that some complexity is worth removing. Detectors read the graph, never write, never run commands, and never decide priority, approvals or status; the engine does. The detectors are grouped as `local` (long, complex or deeply nested functions, large classes and modules, dead code, duplicated code, speculative generality), `module` (dependency cycles, hubs, layer bypass, shotgun surgery), `service` (distributed monolith, chatty calls, nanoservices, shared databases, event soup), `delivery`, `security`, `database`, `infrastructure`, `decomposition` and `frontend`. Run `unknot diagnose --json` to see the kinds in your repository.

Every finding must answer ten questions, or say it cannot. `unknot explain F-id` prints them:

1. What complexity exists?
2. What evidence supports that? (each item with its provenance)
3. Why is it accidental rather than essential? (and what might make it essential)
4. What is the smallest useful simplification?
5. What behaviour and qualities must remain unchanged?
6. What could fail?
7. How will it be verified?
8. How can it be aborted, reversed or restored?
9. Who must approve it?
10. What uncertainty remains?

Findings always list alternatives, and "retain" is always one of them. A finding has a stable fingerprint, so the same problem keeps the same `F-` id across runs. If a later run no longer sees it, it is marked resolved. Statuses: `open`, `accepted`, `rejected`, `suppressed`, `resolved`, `stale`.

Thresholds behind findings (80 lines, cyclomatic 15, and so on) are heuristics. Each finding lists the thresholds it used and labels them. Absence of references is never presented as proof of unreachability; a dead-code finding says that dynamic imports and framework conventions are invisible.

### Priority

Findings are ranked by

```
priority = benefit x evidence x reversibility
           ----------------------------------
           blast radius x cost x uncertainty
```

Benefit, blast, cost and uncertainty are each scored 1 to 5 by the detector; evidence and reversibility are 0 to 1. The list is ordered by impact: the priority times the square root of 1 + the finding's impact measure, so a large subject outranks a cheap small one. Each kind has its measure (`IMPACT` in `runtime/diagnose/impact.mjs`):

| Kind | Impact |
|---|---|
| `module.dependency-cycle` | (files in the cycle + edges that must be cut) × churn multiplier |
| `module.package-cycle` | packages in the cycle × churn multiplier |
| `module.hub-module` | log₂(1 + fan-in × size in hundreds of lines) × co-change multiplier × churn multiplier |
| other module findings and code-level findings (the `local` detectors) | distinct files in scope × churn multiplier |
| any other kind | distinct files in its scope |

A hub's reach is log-scaled, so a framework base class imported by hundreds of files does not outrank every local finding on size alone. Its co-change multiplier has the churn multiplier's form, counting the dependents that change with it (`module.co_changing_dependents`, from co-change edges). A hub that at least half its dependents subclass or implement (`module.base_dependents`; every dependent when the file declares only interfaces and type aliases), that no dependent changes with, and whose history and co-change are measured, is a stable base or interface: `module.stable_abstraction` is true and it is scored as essential, with benefit 1 and uncertainty 3 (priority 0.017 instead of 0.076). `explain` shows these measurements and the priority factors. `decompose --summary` suggests stable hubs first as shared-kernel candidates.

The churn multiplier is 1 + min(1, log₂(1 + commits) / 6). The busiest scoped file supplies the count. A local finding about one function or method gets a second multiplier of the same form from that function's own churn: the window commits that changed one of its lines. The map reads each window commit's zero-context hunks for mapped source extensions and carries their line ranges forward to the mapped commit's line numbers, so a function changed in ten commits outranks an equally long one in the same file changed in one. Ranges do not follow renames. A file whose ranges cannot be carried forward has no `function.churn` rather than a misplaced one: a window commit changed it without its hunks being read (a commit too large to read, a deletion), it was renamed away, or it had uncommitted changes when mapped (its function lines are then the working tree's). For local and module findings, `explain` shows `module.churn`, `module.last_change` and the applied multiplier, plus `function.churn` and its multiplier when measured. Counts cover the configured history window and exclude bulk commits. Missing or insufficient history leaves the original impact in force. A measured file with zero changes has a multiplier of one.

The `module.knowledge-concentration` detector uses the same window. Four equally frequent contributors give an effective count of four. One contributor gives one. The count is the reciprocal of the sum of squared commit shares. A quiet module also gets a finding when none of its recorded contributors committed anywhere in the repository during the window. This compares commit history at the current path with activity on the checked-out branch, including changes to documentation. Shallow or insufficient history leaves contributor coverage unmeasured. Both findings report aggregate counts. The `unknot architecture` team ownership view takes each component's owner only from CODEOWNERS, OWNERS or a catalog code root, never from commit authors, so a component without one has no declared owner and co-change counts as cross-team only between two different declared owners; its knowledge loss is the share of a component's files whose recent authors have all gone quiet. A slice touching either kind of module has at least medium risk and requires the configured medium-risk roles by default (code owner and affected owner). Pair programming and code reviews can distribute knowledge beyond the commit authors.

Ties go to the larger impact, then to the finding id, so the order is the same on every run. Findings about one subject seen from two angles (a file cycle and a package cycle over the same files) are one finding, whose `related_kinds` names the folded kind; a finding stored for the folded one is resolved with `replaced_by` naming it. `diagnose` shows each finding's `impact`, and the MCP `findings_list` tool uses the same order. The default listing then puts at most `diagnose.max_per_kind` findings of one kind (default 10) before the others; the rest follow in the same order, so nothing is hidden. It does not override policy, owners, approvals or failed guardrails. If you pass `--objective`, findings in categories the objective mentions are boosted by 1.5. Per-detector calibration from your accept and reject decisions multiplies the rank within bounds (see [learning.md](learning.md)); the underlying priority is unchanged so it stays comparable between runs.

### Accept and reject

`accept` records that a finding is real and will be left as it is; `reject` records that it is not worth acting on and suppresses it for a number of days (default 90). The fingerprint carries the suppression across runs. Both need a person, and both feed calibration.

## Pattern fit

Patterns are conditional tools. Each of the 267 pattern cards under `patterns/` is a YAML file with the problem it addresses, applicability signals, preconditions, contraindications, benefits, liabilities, the complexity it introduces, invariants, transformations, proof obligations, rollback strategies and a removal recipe. Conditions with a `predicate` over a named measurement (for example `boundary.shared_table_writers > 0`) are evaluated mechanically against what was measured:

| Fit | Meaning |
|---|---|
| `fits` | At least one applicability signal is true and nothing contradicts it. |
| `contraindicated` | A hard contraindication is true, or a precondition is false. |
| `not_applicable` | No applicability signal is true. |
| `insufficient_evidence` | A needed measurement does not exist. This is never treated as a pass. |

A card is never recommended because it exists. `unknot pattern fit <id> --signals '{...}'` lets you try one by hand. See `patterns/README.md` for the signal vocabulary and the card schema.

## Campaigns, slices and the state machine

A **campaign** is an objective with its alternatives, the selected approach and a rationale, and an ordered set of **slices**. A **slice** is the unit of change and approval. It must have one objective; declared include and exclude scope; preconditions on other slices; invariants; proof obligations; a recovery type; a risk class; and change budgets (defaults 12 files, 500 diff lines). It must leave the system in a releasable state and carry no unrelated cleanup.

The runtime classifies risk and takes control of what must be proven:

| Risk | Typical triggers | Required approval |
|---|---|---|
| low | Local rename; code with no inbound references | Code owner |
| medium | Module boundary or internal contract; dependency manifest change; infrastructure declaration; treatments T1, T2, T4, T5, T8 | Code owner and affected owner |
| high | Public API; auth or crypto paths; database schema; IAM or network change; plan deletes or replaces resources; protected paths; treatments T3, T6, T7, T9 | Code owner and a specialist owner (security, data or platform) |
| critical | Production data movement; recovery posture (backup, retention, replication); tenant boundary; any irreversible step | As high, and at least two different people |

Classification only raises risk. A planner can declare a higher risk, but nothing a slice says about itself lowers it.

Every slice also records a **convention report**: what this team would expect if a person made the change. Each rule names its source (file and line) and scope, nearest scope first, and has a status:

| Status | Meaning |
|---|---|
| `enforced` | Unknot checks it: a path the guidance says not to edit (planning refuses the change, the scope check fails it), a command it forbids (the broker refuses it), a command it requires that an obligation runs, a repository hook check. `verification` names the obligation or check. |
| `documented` | Prose Unknot shows but cannot check, such as a naming rule. |
| `default` | Unknot's own rule where the repository is silent: one objective, no unrelated dependency changes, a characterization test where behaviour is uncertain. |
| `conflict` | A command one rule requires and another forbids; not enforced, a person decides. |
| `flagged` | Text that tries to grant something (approve its own changes, skip verification). It has no effect. |

Prose never makes a rule `enforced`. The report comes from the guidance files that apply to the slice's scope (the root's apply to every slice); approvals and lanes bind the content digest of each guidance file that applies to the scope, so an edit to one, or a new one inside the scope, after approval makes the approval stale with `conventions changed (<file>)`, and `status`, `next` and `slice show` list the slice as needing re-approval. An edit to guidance in a directory the slice does not reach changes nothing. A slice planned before reports existed shows `not recorded`, and the upgrade does not void its approvals.

Slice states and the legal moves between them:

```
AWAITING_APPROVAL -> PATCHING -> VERIFYING -> REVIEW_READY -> ACCEPTED
```

| State | Meaning |
|---|---|
| `AWAITING_APPROVAL` | Planned. A human approval of the exact plan is needed before apply. |
| `PATCHING` | A worktree exists; edits are confined to it and the slice scope. |
| `VERIFYING` | The patch is staged and its hash is bound; obligations are being run. |
| `REVIEW_READY` | All obligations passed or were attested. Waiting for a human to approve the change. |
| `ACCEPTED` | Change approved. Unknot does not merge or push. |
| `VERIFICATION_FAILED` | An obligation failed. May go back to `PATCHING`, be replanned, rolled back or abandoned. |
| `NEEDS_REPLAN` | An assumption was false. Never widen scope; replan. |
| `BLOCKED_POLICY`, `BLOCKED_UNCERTAINTY`, `BLOCKED_BASELINE` | Waiting on a policy fix, evidence, or a failing baseline. |
| `ROLLED_BACK`, `ABANDONED` | Discarded or reverted; `ABANDONED` is terminal. |

A project also has a baseline lifecycle (`UNINITIALIZED`, `BASELINING`, `MAPPED`, `DIAGNOSED`, `PLANNED`) that the same table covers. Transitions are append-only ledger events; the current state is a projection of them. Every transition has guards (for example `approval.plan`) evaluated by the state machine itself, so no code path moves a slice without them. Going from `REVIEW_READY` back to `PATCHING` (changes requested) revokes the change approvals, because they described a diff that no longer exists.

`unknot next` picks among ready slices in this order: better evidence, then smaller blast radius, then easier recovery, then risk-retiring slices (characterization first), then more dependants, then fewer owners to coordinate, then smaller scope, then id.

## Proof obligations and evidence

An obligation is something that must be true before a slice is accepted. The runtime generates them from what the slice touches. A planner can add more but cannot remove any.

| Kind | Source |
|---|---|
| `scope-check`, `diff-budget`, `parse`, `secrets-scan`, `no-new-cycles`, `api-compatibility`, `architecture-fitness` | Built-in checks over the worktree and the re-mapped graph |
| `lint`, `typecheck`, `unit`, `integration`, `contract`, `security-scan`, `migration-rehearsal`, `performance` | Your configured commands, run through the broker |
| `finding-resolved` | Slices planned from a finding: its detector, re-run on the before and after graphs, no longer reports it (also not under a new name, nor in a file the patch touches or creates); what it looks for is read from the approved plan (`source_findings`), and the evidence names each measurement before and after. A finding the graph cannot measure (history-based, disabled detector, not reproduced on the baseline, not recorded in the plan) or a dead-code report whose members only shrank goes to a person |
| `characterization` | Tests that pin current behaviour, passing before and after |
| `mutation` | With `commands.test_mutation` set: the baseline tests kill at least `verify.mutation_floor` of the mutants on the touched lines |
| `infra-plan` | The saved plan has no unapproved delete or replace and matches the approved plan hash |
| `reconciliation`, `rollback-rehearsal`, `human-review` | A human attestation |

If an obligation would run a command that is not configured (for example no `test_unit`), it becomes a human obligation and says so. It is never silently skipped, and it is never auto-passed.

An obligation's status is `open`, `pass`, `fail`, `inconclusive` or `waived`. It can become `pass` only through an evidence record from a command the runtime executed, or a signed attestation. An evidence record contains:

| Field | Meaning |
|---|---|
| `command`, `working_directory` | Exactly what ran and where |
| `environment_digest`, `sandbox` | The environment keys and which OS sandbox (or none) |
| `started_at`, `duration_ms`, `exit_code`, `timed_out`, `truncated` | What happened |
| `stdout_digest`, `stderr_digest` | SHA-256 of the complete output (even if only the first 16 MiB is kept) |
| `diff_hash` | The diff the check ran against |
| `verdict` | `pass`, `fail` or `inconclusive` (timeout, missing tool, no exit code) |

Before a patch, the baseline `test_unit` runs against the unmodified worktree and must pass, because a passing result after a change proves nothing about preservation if it was already failing.

Tests passing is evidence, not proof of equivalence. Unknot reports what was and was not covered, and the bundle lists residual uncertainties.

## Proof bundles

When all obligations are settled `unknot verify` writes `.unknot/runs/<run-id>/`, with only the applicable files:

| File | Content |
|---|---|
| `manifest.json` | SHA-256 and size of each file, so the bundle can be checked later |
| `finding.json` | The findings or decomposition records the slice came from |
| `slice.yaml` | The slice as approved, with its state |
| `approvals.json` | Who approved what, with key fingerprints and bindings |
| `diff.patch` | The exact diff, whose hash the approval binds |
| `architecture-before.md`, `architecture-after.md` | Import neighbourhood of the changed files |
| `security-delta.md` | Security obligations and their status |
| `database-migration-plan.yaml` | For database slices |
| `infrastructure-plan-summary.json` | For infrastructure slices |
| `verification.json` | Every obligation and its status |
| `command-log.jsonl` | Every brokered command's evidence record |
| `uncertainties.md` | What is still not known |
| `recovery.md` | How to undo it |

All of it passes through the redactor. Review the bundle before approving the change.

## Recovery types

"Rollback" must be an executable strategy, not a sentence. A slice declares one:

| Type | Meaning | What Unknot does |
|---|---|---|
| `revert` | Undo by reverting the change | Before acceptance: `rollback` deletes the worktree and branch. After: `rollback` prepares a `git revert` branch (needs a rollback-stage approval). |
| `roll_forward` | Reverting is not the safe path | Recovery is a new corrective slice in the same campaign. Default for treatments T3 and T6. |
| `restore` | Restore from backup | Requires a tested restore on record before acceptance. |
| `fail_over` | Switch to prepared capacity | Declared in the slice; executed by you. |
| `recreate` | Recreate the resource and its data | Declared in the slice; executed by you. |
| `compensate` | Domain or infrastructure compensation | Declared in the slice; executed by you. |

Only `revert` is executed by `unknot rollback`. For the others it refuses and points at `recovery.md` in the bundle. Irreversible steps (for example dropping legacy data after a decomposition) must be separate, labelled `irreversible`, classified critical, and gated by two people.
