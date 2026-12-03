# The learning loop

Unknot's detectors use thresholds that are conventions, not facts: 80 lines for a long function, 15 for cyclomatic complexity. Your repository will disagree with some of them. The learning loop uses the decisions you already make on findings to find out which ones, and to measure whether Unknot is helping.

It is deliberately small. It can do two things on its own and one thing only with your permission:

| Action | Who decides |
|---|---|
| Report metrics from Unknot's own records | Automatic, read-only |
| Re-rank findings by how often each detector's findings have been accepted | Automatic, bounded; the priority score itself does not change |
| Change a detector threshold | Proposed only. A human reviews and accepts it like any configuration change. |

It never disables a detector, never edits accepted configuration, and sends nothing anywhere. Metrics are counts, rates and durations computed from local records; there are no per-developer metrics.

## What feeds it

Every `accept` and `reject` of a finding is recorded in `.unknot/decisions.jsonl` and in the state database. For each finding fingerprint only the latest decision counts. Slice transitions, evidence records and policy decisions in the ledger supply the delivery and governance numbers. Nothing is learned from code content.

A rejection says why, with the same labels as the [accuracy corpus](accuracy.md): `unknot reject F-0001 --reason wrong --rationale "..."` for a finding that is factually not a problem, `--reason not-worth` for one that is true but not worth doing, and `--reason other` for anything else. Without `--reason` the rejection is `other`, and so is every rejection recorded before reasons existed. Only `wrong` counts as a false positive. `--rationale` is still required and says the rest in your words.

## `unknot learn report`

```
$ unknot learn report
Findings decided: 6 (accepted 0.167, rejected 0.833: wrong 0.667, not worth doing 0.167)
Slices: 4; proof success 0.9; replan 0.25; rollback 0; escaped regressions 0
Median hours from finding to review-ready: 26.5; policy block rate 0.04
Outcomes (generation 12): cycles 3, duplicate groups 5, shared-writer tables 2 (was 4/5/2)

Detector calibration from human decisions:
detector             accepted  wrong  not_worth  other  precision  actionability  rank_multiplier
local.long-function  1         4      1          0      0.333      0.5            0.667

1 threshold proposal(s); write them with: unknot learn propose
```

(The numbers are illustrative. On a repository with no decisions yet, every figure shows a dash and the detector table is empty.) `--json` gives the full structure.

### Product metrics

| Metric | How it is computed |
|---|---|
| Acceptance rate, rejection rate | Share of decided findings (latest decision per finding) |
| False positive rate, not-worth rate | Share of decisions that rejected a finding as `wrong`, and as `not-worth` |
| Median hours from finding to review-ready | For slices that name a finding as their source: time from the finding's creation to the slice first reaching `REVIEW_READY` |
| Proof success rate | Share of executed (non-human) evidence records with verdict `pass` |
| Replan rate | Slices that reached `NEEDS_REPLAN`, over all slices |
| Rollback rate | Slices that reached `ROLLED_BACK`, over all slices |
| Review change requests | Times a slice went from `REVIEW_READY` back to `PATCHING` |
| Escaped regression rate | Slices rolled back after having been `ACCEPTED`, over all accepted slices |
| Policy block rate | Denied policy decisions over all policy decisions |

### Complexity outcomes

A snapshot is taken for each graph generation (the last 200 are kept) and `report` shows the current one next to the previous one:

dependency cycles (and modules in cycles), public endpoints, privileged roles (wildcard or cluster-admin), open findings, open duplicate-code findings, and open shared-writer findings (`decomposition.shared-table-writers`, `service.shared-database`, `database.multiple-writers`). Lines deleted and service counts are not outcomes; they are not tracked.

## Calibration

For each detector, with `a` findings accepted, `w` rejected as `wrong` and `n` rejected as `not-worth`,

```
precision     = (a + 2) / (a + w + 4)
actionability = (a + 2) / (a + n + 4)
multiplier    = clamp(precision / 0.5, 0.3, 1.5)
```

Precision says how often the detector is right; actionability how often what it finds is worth doing. They are reported side by side, and only precision moves the ranking. Rejections with reason `other` count in neither.

The `+2` and `+4` are a neutral Beta(2,2) prior, so a detector with no decisions has precision 0.5 and multiplier 1.0, and a handful of decisions cannot swing it far. The multiplier is applied when `diagnose` orders its list. The findings' own priority score (the formula in [concepts.md](concepts.md#priority)) is untouched, so scores stay comparable between runs. A detector whose findings you reject keeps appearing, lower down; it is never silenced. To silence something on purpose, set `detectors.<id>.enabled: false` yourself.

## Threshold proposals

Only the local-code detectors with a numeric threshold take part:

| Detector | Option |
|---|---|
| `local.long-function` | `lines` |
| `local.complex-function` | `cyclomatic` |
| `local.deep-nesting` | `max_nesting` |
| `local.long-parameter-list` | `params` |
| `local.constructor-over-injection` | `dependencies` |
| `local.large-class` | `methods` |
| `local.feature-envy` | `foreign` |
| `local.data-clump` | `functions` |
| `local.data-class` | `users` |
| `local.repeated-switch` | `places` |
| `local.large-module` | `sloc` |
| `local.duplicated-code` | `min_similarity` |

A proposal is made for a detector when all of these hold:

- at least 4 decisions that were acceptances or `wrong` rejections;
- calibrated precision at or below 0.45;
- at least 3 findings rejected as `wrong` that carried a measurement for that option (a `not-worth` or `other` rejection says nothing about the threshold);
- the proposed value (just above the largest measurement rejected as wrong: rounded up to the next integer, or +0.05 capped at 0.95 for similarity) is below the smallest measurement you accepted, so it would not hide findings you said were real;
- and it is higher than the current setting.

For the example above, the findings rejected as wrong had 85, 90, 95 and 100 lines and the one accepted had 180, so the proposal is `lines: 100`.

### Scoped exclusions

When the findings rejected as `wrong` share a structural reason, a threshold is the wrong tool: raising it would also hide the findings nobody rejected. So when at least 5 findings of one detector rejected as `wrong` share a trait, `unknot learn propose` offers a scoped exclusion instead: `detectors.<id>.exclude` gains one rule naming every trait those findings share, and that detector's threshold proposal is dropped. The traits are read from the graph:

| Trait | Holds when |
|---|---|
| `member_kind: constructor` | the subject is a constructor (`constructor`, `__init__`, or a method named after its class) |
| `di_registered: true` | a DI container registers the subject's class, from its interface or as itself (`AddScoped<Foo>()`): the same test `local.constructor-over-injection` uses |
| `decorators: [...]` | the subject or its class carries every listed decorator |

No rule is proposed that a finding you accepted from that detector matches, or that the configuration already has. The proposal says how many open findings the rule would hide. A trait every open and accepted finding of the detector has is left out of the rule, because it scopes nothing; when no trait is left (every constructor-over-injection finding is a constructor on a registered class), no exclusion is proposed and the threshold proposal stands. For example, five long-parameter-list findings on methods of registered services rejected as wrong give `local.long-parameter-list.exclude: + {"di_registered":true}`. Once a person accepts a rule, the next `diagnose` closes the open findings it matches. Path globs are not proposed (use `scope.exclude`), and generated code is kept out of the map already (`generated_paths`).

`unknot learn propose` writes the proposals into `.unknot/config.proposed.yaml` (a copy of your current `config.yaml` with `detectors.<id>.<option>` set, or a rule added to `detectors.<id>.exclude`), records a `config.proposed` ledger event, and prints each change with its reason. It replaces an existing proposal file, so accept or discard a pending proposal first.

## Human acceptance

```sh
unknot learn propose        # writes .unknot/config.proposed.yaml
unknot config diff          # review
unknot config accept        # human, in a terminal; type the mode back
```

Until `config accept`, the new thresholds do nothing. This is the same path as every other configuration change, so approvals bound to the old configuration digest are invalidated by it, as with any config change.

## Limits

- Few decisions means a weak signal; the prior dominates until you have made a dozen or so decisions per detector.
- Decisions made on different parts of a repository by people with different standards are averaged together.
- The loop knows nothing about findings you never looked at.
- Thresholds only move up (fewer findings). Unknot does not propose lowering one.
- Detectors outside the seven above are re-ranked but get no threshold proposals.

## Pattern success in plans

`unknot plan` lists, for each new slice's pattern card, how past slices that applied the same card turned out, once at least 3 have settled: `UK-0006 code.introduce-parameter-object: 2 of 3 (0.667)`. A past slice counts once it was accepted, rolled back or sent to replan, and succeeds when it was accepted without a replan or rollback. `--json` gives the same as `pattern_outcomes`. The rate is shown for the reviewer; it does not change the slice's risk.

## Campaign effort estimates

Run `unknot status CMP-0001 --estimate` for a reviewer-hour range for each planned slice and the sum over the campaign. Add `--json` to consume the values, factors and formula. The basis identifies the **default heuristic** or gives the number of settled slices used for calibration. The size input is the approved line budget, which can considerably exceed the eventual diff. The range describes the original planned scope, including any slices already settled.

The midpoint is `(base_hours + distinct_planned_paths × hours_per_file + max_diff_lines / lines_per_hour) × (1 + risk_steps × risk_step)`. Risk steps run from zero for low to three for critical. Multiply by `low_factor` and `high_factor` to get the range. With the defaults, a low-risk slice with five paths and a 250-line budget yields 1–3 reviewer-hours. See [configuration](configuration.md#campaign-estimates) for defaults. With five or more usable settled slices outside the campaign, the midpoint is scaled by the median ratio of elapsed hours to the formula above evaluated on actual changed files, diff lines and recorded risk. Each sample must have a local apply start, staged diff, review-ready transition and acceptance in order. Rolled-back and incomplete samples are excluded. Holding out the campaign prevents a slice from predicting itself. Apply-to-accept time includes waiting. Treat the range as a planning heuristic.

### Yearly review effort

`unknot explain <F-id>` includes a yearly-interest heuristic for the files in the finding. It assumes each eligible change prompts a review of the affected module's lines. Sum each file's measured lines times its non-bulk commits, annualize by multiplying by 365 divided by the mapped history window in days, then divide by the configured lines per hour and apply the low and high factors. Missing module sizes or history coverage leave the range unmeasured. A measured quiet file contributes zero.
