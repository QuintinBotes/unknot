# Configuration

Repository configuration lives in `.unknot/config.yaml` and is validated against `schemas/config.schema.json`. Unknown top-level keys are rejected. `.unknot/config.yaml` is meant to be committed. `unknot init` writes a proposal to `.unknot/config.proposed.yaml` (git-ignored), and a human turns it into the real thing with `unknot config accept`.

`unknot config show` prints the effective configuration (defaults, then your file, then organization policy), the config digest, whether the file is accepted, and what organization policy changed. `unknot policy effective` prints the same as YAML.

## Acceptance

A configuration can raise Unknot's authority: a higher mode, registered approvers, commands that run in the sandbox. So a config file is not trusted just because it is on disk.

| State | When | What is honoured |
|---|---|---|
| `none` | No `config.yaml` | Built-in defaults. |
| `accepted` | The file's digest equals the digest a human recorded with `unknot config accept` | The whole file. |
| `unaccepted` | A `config.yaml` exists but nobody has ever accepted one | The file, with `approvers` emptied, any mode above `plan` forced to `plan`, and `adapters.scip.run: true` forced to `false`. |
| `changed` | The file differs from the accepted snapshot | The accepted snapshot, plus only the parts of the new file that tighten policy. |
| `invalid` | The store holds an acceptance whose signature is missing or does not verify | As `unaccepted`: the recorded acceptance unlocks nothing. |

For `changed`, Unknot keeps the accepted text in force. It applies the new file as if it were organization policy (see "Tighten-only merge" below), after removing `approvers`, `commands`, `adapters`, `detectors` and `evidence`. So an edit that lowers the mode, shrinks a limit, adds a protected path or requires a stricter scan takes effect at once. An edit that raises the mode, loosens a limit, adds an approver or changes a command waits. Keys with no tighten rule for a changed repository file (for example `daemon`, `workspace`, `database.engines`, `infrastructure.plans`, `suppression`, `decomposition`) are ignored until accepted. Commands print a notice on stderr when the file is `unaccepted` or `changed`, and `unknot doctor` and `unknot status` show it.

`unknot config accept` requires a human at an interactive terminal (a separate window, not Claude Code's `!` prefix). It shows the proposal (or the current file if there is no proposal), and you must type the mode back. It then records the digest and text of what you accepted, signed with the project's audit key in `UNKNOT_HOME` (over the digest, the project id, the checkout's path and the time), and writes a `config.accepted` ledger event. Only that signature, and only the latest one, verifies. "Latest" means both of these: the acceptance `config accept` wrote last for this checkout path (whatever the project), and the one it wrote last for this project id (whatever the path); the project id is the one in `.unknot/state`, so it moves and is copied with the store. An acceptance written into `.unknot/state` by hand, copied from another project, or an older one put back counts as `invalid`, and so does every acceptance after the project's audit key is removed or replaced, or after the checkout moves to another path. Once the moved checkout is accepted at its new path, a copy of its older store at the old path is `invalid` too, and so is any other copy of the checkout that shares the store: accepting in one copy supersedes the others. Two different projects that use one path in turn supersede each other there, and each needs one accept when it comes back. In each of these cases `unknot doctor` and `unknot status` say why and ask for one `unknot config accept`. `config accept` also removes the records under `UNKNOT_HOME/roots/` whose recorded checkout path no longer exists; a path it cannot read (permissions, or a folder macOS privacy hides from the terminal) is kept, and records written before #222 name no path and are never removed. `unknot config diff` shows current versus proposed and is safe for anyone to run. When an unaccepted file's `adapters.scip.run: true` is forced off, `map` and `config show` name the setting and the accept step.

The effective configuration digest is part of every approval's binding. Any change to the effective configuration, including a tightening, invalidates existing approvals, and they have to be given again.

## Organization policy

An organization can ship policy that repositories may only tighten.

Location: an `org-policy.yaml` in a managed directory (`/Library/Application Support/Unknot` on macOS, `/etc/unknot` on Linux, `%ProgramData%\Unknot` on Windows) and/or in the user's Unknot home (`$UNKNOT_HOME`, else `$XDG_CONFIG_HOME/unknot`, else `~/.config/unknot`). The managed directory is applied first. Neither location can be redirected by an environment variable except the user home.

Signing: if the directory has a `trusted-keys/` folder of PEM public keys, `org-policy.yaml.sig` must hold a base64 Ed25519 signature over the exact file bytes from one of them. A bad or missing signature is an integrity error and stops every command, not a warning. A directory with no `trusted-keys/` is loaded unsigned (`unknot doctor` warns).

```sh
unknot policy keygen release-2026                        # human, passphrase >= 12 chars
unknot policy sign org-policy.yaml --key release-2026    # human; validates the policy first
unknot policy trust <dir> --key release-2026             # copies the public key into <dir>/trusted-keys/
unknot policy verify <dir>                               # same check as startup
unknot policy effective                                  # what applies here, and what policy overrode
```

An org policy may use any repository key plus three organization-only keys:

| Key | Type | Meaning |
|---|---|---|
| `max_mode` | one of the five modes | Ceiling on `mode`. |
| `approvers_locked` | boolean | When true, only the approvers defined by org policy exist; repository `approvers` are discarded. |
| `forbid_executables` | list of bare executable names | The broker refuses to run these (`/` and `\` not allowed in names). |

Unknown top-level keys in an org policy are rejected at signing time so a typo cannot silently weaken it.

### Tighten-only merge

The effective config is defaults, then the accepted repository config, then each org bundle in turn. Each key has one rule. A repository value that policy overrides is reported by `unknot config show` under `adjustments`.

| Key | Rule |
|---|---|
| `mode` and `max_mode` | The lower mode wins. |
| `scope.include` | Intersection by exact string. An empty repository list takes the org list. A disjoint result becomes a pattern that matches nothing. |
| `scope.exclude`, `protected_paths`, `generated_paths`, `security.redact_patterns` | Union. |
| `limits.<name>` | Numeric limits only; the smaller value wins (a repository `null` means unlimited, so the org value applies). |
| `quality.forbid_new_cycles` | Org `true` forces `true`. |
| `quality.max_complexity_increase` | Smaller value wins. |
| `repository.publishes_api` | Org `true` forces `true`. |
| `security.require_os_sandbox`, `infrastructure.require_saved_plan` | Org `true` forces `true`. |
| `apply.allowed_kinds` | Intersection: a kind must be in both lists. A repository without the key takes the org list; disjoint lists accept nothing; an org value that is not a list accepts nothing. An unaccepted repository edit can narrow it at once, never widen or remove it. |
| `evidence.allow_weak` | Org `false` forces `false`; org `true` is ignored. Other `evidence` lists from the org replace the repository's, list by list. |
| `security.sandbox_loopback` | Org `false` forces `false`. |
| `quality.public_api_compatibility` | Stricter wins: `advisory` < `required`. |
| `security.secrets_scan` | `off` < `optional` < `required`. |
| `security.sast` | `off` < `optional` < `required_for_high_risk` < `required`. |
| `security.dependency_changes` | `allowed` < `approval_required` < `forbidden`. |
| `database.live_access` | `read_only_metadata` < `disabled`. |
| `approvals.low`, `.medium`, `.high`, `.critical` | Union of roles. |
| `approvals.critical_min_approvers` | Larger wins. |
| `approvals.expiry` | Shorter wins. |
| `approvals.delegation` | Org `false` forces `false`. |
| `approvers` | Org entries are laid over the repository's (org wins on a name clash). With `approvers_locked`, only org entries remain. |
| `mcp.allowed_servers`, `network.allowed_domains` | Intersection: a server or domain must appear in both lists. |
| `telemetry.enabled` | Org `false` forces `false`. |
| `retention.runs`, `retention.cache` | Shorter wins. |
| `forbid_executables` | Union. |
| Any other top-level key | In organization policy: organization-controlled, the org value replaces the repository value, because no rule says which direction is tighter. In an unaccepted repository edit: ignored until accepted. |

Keys that have no rule in this table are not constrained by organization policy in this version: a value set for them in an org bundle (for example `commands`, `decomposition`, `daemon`) has no effect. `database.destructive_execution`, `infrastructure.apply` and `infrastructure.destroy` accept only `forbidden` in the schema, so no config can loosen them.

## Reference

Durations are a number and a unit: `ms`, `s`, `m`, `h`, `d`, `w` (`72h`, `30d`). "Default" is the built-in value from `runtime/policy/defaults.mjs`.

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `version` | `1` | required | Schema version. |
| `mode` | `observe`, `plan`, `assist`, `governed`, `campaign` | `plan` | Authority level. See below. |
| `scope.include` | list of globs | `[]` | Repository paths in scope. Empty means everything. |
| `scope.exclude` | list of globs | `vendor/**`, `node_modules/**`, `dist/**`, `build/**`, `generated/**`, `**/node_modules/**`, `.git/**`, `.unknot/**` | Paths never mapped or edited. |
| `protected_paths` | list of globs | `.github/workflows/**` and the other CI definitions, git hooks, `**/auth/**`, `**/crypto/**`, `**/migrations/**`, and container and deployment files: `**/Dockerfile`, `**/Dockerfile.*`, `**/*.dockerfile`, `**/docker-compose*.yml`, `**/docker-compose*.yaml`, `**/compose*.yaml`, `**/compose*.yml`, `**/Chart.yaml`, `**/helm/**`, `**/charts/*/templates/**`, `**/charts/*/values*.yaml` | A slice may change these only if it names them explicitly (without `**`) and is high or critical risk. Any slice touching them is classified high. `unknot init` also proposes Azure DevOps pipeline directories (found up to depth 4, with the templates they reference) and, for .NET repositories, `Directory.Build.*`, `Directory.Packages.props`, `global.json` and `NuGet.config`. |
| `generated_paths` | list of globs | `[]` | Treated as generated: never edited as source. `**/vendor/**`, `**/node_modules/**` and `**/dist/**` are always treated this way inside a worktree. |
| `commands` | map of name to argument list | `{}` | Project commands run through the broker. See below. |
| `limits` | map | see below | Budgets. |
| `quality` | map | see below | Quality gates. |
| `security` | map | see below | Scans and redaction. |
| `database` | map | see below | Database analysis settings. |
| `infrastructure` | map | see below | Infrastructure analysis settings. |
| `approvals` | map | see below | Who must approve at each risk level. |
| `apply.allowed_kinds` | list of `tests`, `deletion`, `documentation`, `refactor`, `extraction`, `migration`, `infrastructure`, `public-interface` | absent (every kind) | The only kinds of change `unknot apply` accepts. See below. |
| `approvers` | map | `{}` | Registered approvers and their public keys. |
| `evidence` | map | all empty | Files of imported runtime, data and infrastructure evidence, and `allow_weak` (applying on lexical-only evidence). |
| `adapters` | map of id to options | `scip.run: false`; otherwise `{}` | Per-adapter options. `enabled: false` disables an adapter. `scip.run: true` takes effect only from a configuration a person accepted (`unknot config accept`), and an indexer that runs the repository's build (scip-dotnet, scip-java) never starts without an OS sandbox. |
| `detectors` | map of id to options | `{}` | Per-detector options. `enabled: false` disables a detector. |
| `decomposition` | map | see below | Monolith decomposition tuning and drivers. |
| `mcp.allowed_servers` | list of strings | `[]` | Other MCP servers the model may call during a run. Unknot's own server is always allowed. |
| `connectors` | map | empty | Read-only evidence connectors enabled by accepted configuration. |
| `network.allowed_domains` | list of strings | `[]` | Domains `WebFetch` and configured Tempo queries may reach (`*.example.com` allowed). Also needs `limits.max_network_requests` above 0. |
| `telemetry` | map | see below | Opt-in telemetry. |
| `retention` | map | see below | How long runs and cache are kept. |
| `suppression.default_reject_days` | integer >= 1 | `90` | Days a rejected finding stays suppressed. |
| `workspace.repositories` | list of `{name, path, remote?}` | `[]` | Explicitly linked repositories. Each path must be a git root, distinct from the others. |
| `daemon` | map | see below | Optional local API daemon. |

### Modes

| Mode | Effect |
|---|---|
| `observe` | Read and inventory only. `plan` and `architecture` writes are refused (`architecture` prints instead). |
| `plan` | Plans, campaigns and architecture documents. No source changes. |
| `assist` | A patch of one approved slice inside its worktree. Minimum mode for `apply`, `verify` and `rollback` runs. |
| `governed` | As `assist`, and approving the change commits it on the slice branch. Never merges or pushes. |
| `campaign` | Ranked above `governed`. Outside this mode a run handles one slice. In `campaign` mode a run may move to the next slice of the same campaign once the current slice is `REVIEW_READY`, `ACCEPTED`, `ABANDONED` or `ROLLED_BACK`. Each slice needs its own approved plan. Moving to a slice of a different campaign is denied. |

The first run defaults to `plan`. Mode never rises because of what you say to Claude.

### `commands`

A map from a lowercase name (`^[a-z][a-z0-9_]*$`) to an argument vector (list of strings, at least one). No shell is involved, so `["npm", "test"]`, not `"npm test && foo"`. The runtime uses these names:

| Name | Used for |
|---|---|
| `test_unit` | Baseline check before a patch; the `unit` and `characterization` obligations. |
| `test_integration` | `integration` obligation on medium and higher risk slices. |
| `lint`, `typecheck`, `build` | Matching obligations. |
| `sast` | `security-scan` obligation, when `security.sast` requires it. |
| `contract`, `performance` | Obligations for treatments T3, T5, T7, T9 (contract) and T3, T6, T7 (performance). |
| `contract_breaking_openapi`, `_asyncapi`, `_proto`, `_graphql` | The breaking-change `contract` obligation of a slice that touches a contract of that format, instead of the built-in structural diff. `{base}` becomes a copy of the file at the baseline, `{head}` its path in the slice worktree (the working directory) as `./<path>`. The tool must exit non-zero when it finds a breaking change: a zero exit passes the obligation, a non-zero one fails it. oasdiff exits 0 on breaking changes unless told otherwise, so pass `--fail-on ERR`: `["oasdiff", "breaking", "--fail-on", "ERR", "{base}", "{head}"]`. `["buf", "breaking", "{head}", "--against", "{base}"]` and `["graphql-inspector", "diff", "{base}", "{head}"]` exit non-zero on a break by default. |
| `migration_rehearsal` | `migration-rehearsal` obligation on database slices. |
| `iac_validate` | IaC validation on infrastructure slices. |
| `test_mutation` | `mutation` obligation on code slices: mutation testing of the touched lines on the baseline (see [`verify`](#verify)). |

Any other name can be run by hand with `unknot exec <name> [args]`. If an obligation needs a command you have not configured, it becomes a human-attestation obligation and says so. `unknot init` detects `build`, `test_unit`, `test_integration`, `lint`, `typecheck` and `format_check` from `package.json`, Python, Go, Cargo, Maven, Gradle and Makefile projects. It reads files and runs nothing.

### `map`

| Key | Default | Meaning |
|---|---|---|
| `staged` | Automatic | Use SQLite staging for cold, full and schema 23 rebind maps with at least 1,000 census files. Other incremental maps use staging at 100,000 census files. Set `true` to also stage smaller cold or full maps, or `false` to disable staging at any size. Reused maps skip staging. |

### `limits`

`null` means no limit.

| Key | Default | Meaning |
|---|---|---|
| `max_changed_files` | 12 | Files a slice may change. |
| `transform_max_changed_files` | inherits `max_changed_files` | File count for a pinned transform. Accept this setting to give a transform a different budget. The line limit still applies. |
| `max_diff_lines` | 500 | Added plus removed lines a slice may change. |
| `max_runtime_minutes` | 30 | Timeout for each brokered command. |
| `max_network_requests` | 0 | 0 disables network for the model and for brokered commands. |
| `max_files_read` | 250000 | Files read in a run: the map's own reads (each file once, however many adapters read it) and the model's. A map of a repository with more files to analyse stops before reading, naming this setting. |
| `max_map_rss_mb` | `null` | Sampled resident memory limit in MiB for `unknot map`, including its extraction subprocesses. |
| `max_bytes_read` | 4294967296 | Bytes read in a run, counted the same way. |
| `max_file_bytes` | 2097152 | Largest file read when mapping. |
| `max_commands` | 200 | Brokered commands per run. |
| `max_tool_calls` | 3000 | Tool calls per run. |
| `max_delegation_depth` | 2 | Subagent nesting. |
| `max_turns`, `max_tokens`, `max_cost_usd` | `null` | Charged from the session transcript; see "Usage budgets" below. |
| `pricing` | `null` | Optional `{input_per_mtok, output_per_mtok, cache_write_per_mtok, cache_read_per_mtok}`, USD per million tokens. Needed to measure `max_cost_usd`. Org policy's `limits.pricing`, when set, replaces the repository's. |
| `workers` | `null` | Worker threads for mapping; `null` picks a default. |

A breach is recorded in the ledger and blocks the operation and the run. There is no "ask for more".

**Map memory.** `unknot map` runs in a supervised process. The supervisor samples the
mapper and its subprocesses every 100 ms and counts extraction threads in the mapper's
RSS. The mapper also reports its RSS at phase boundaries. With
`limits.max_map_rss_mb` set, an over-budget sample or a V8 heap exhaustion reports
`UK_BUDGET_EXCEEDED` with the phase and the limit. The setting also defaults the
mapper's V8 old-space ceiling to half the RSS limit, with a 512 MiB floor so the
worker can start and report small RSS limits. Without an RSS limit, the worker
uses the machine-sized heap. An explicit Node heap setting takes precedence.
The map stops, the preceding graph and its derived records stay readable, and completed
cache work can be reused. The supervisor checks RSS again before the generation
commits. Checkpointing and compaction run after that commit. Sampling can miss peaks
between observations. In environments that block process listing, the supervisor can still
measure the mapper and stops a budgeted map before starting any extraction subprocess it
cannot measure. See the `memory` field of `unknot map --json`.

**Usage budgets.** On every PreToolUse hook during an active run, the runtime reads the session transcript named by the hook event (`transcript_path`) incrementally, at most 8 MB per call and complete lines only. It counts assistant API requests made after the run started: one turn per request, with entries sharing a message id counted once. Tokens are input plus output plus cache writes plus cache reads. Cost is tokens times `limits.pricing`. A breach denies the tool call (`UK_BUDGET_EXCEEDED`) and records a `budget.breach` ledger event. If the transcript cannot be read, or `max_cost_usd` is set without `pricing`, a `budget.unmeasured` event is recorded once per run and that budget is not enforced. Only usage in the transcript passed to the hook is counted; subagent sidecar transcripts may not be.

### `repository`

| Key | Type, default | Meaning |
|---|---|---|
| `publishes_api` | boolean, `true` | Whether the repository publishes a library API that outside consumers use. Unknot cannot tell, so a person decides when accepting the configuration; `init` proposes `true`. With `true`, a public member or a file that exports symbols in the derived public surface is never a proven deletion. With `false` ("public members are internal"), they do not disqualify; every other criterion still applies. An organization `true` overrides a repository `false`. |

### `events`

These settings add C# conventions to the built-in event detection. Both lists default to empty.

| Key | Type | Meaning |
|---|---|---|
| `handler_interfaces` | list of strings | Generic handler interfaces. The first type argument names the event. Matching uses the simple interface name. |
| `publisher_methods` | list of strings | Method names or `Interface.Method` pairs. A plain name matches on any receiver. A pair requires a receiver declared with that interface. |

```yaml
events:
  handler_interfaces: [IAcmeEventHandler]
  publisher_methods: [IAcmeEventBus.Broadcast]
```

Run `unknot map` after changing these settings, then `unknot architecture` to refresh the catalogue.

### `architecture.rules`

Give each rule an id. A `forbid` rule disallows dependencies from its `from` selector to its `to` selector. A `layers` rule lists selectors from top to bottom. Dependencies may stay in one layer or point to a lower layer. The first matching selector assigns the layer. Endpoints outside the listed layers are unrestricted by that rule.

```yaml
architecture:
  rules:
    application-storage:
      forbid:
        from: src/App
        to: src/Infra
    dependency-direction:
      layers:
        - src/Web
        - src/App
        - src/Infra
```

Selectors accept repository paths, globs, namespace prefixes such as `ns:Shop.Orders`, and build-unit ids such as `package:src/Orders/Orders.csproj`. A build unit includes its member modules. Calls and inheritance between symbols count against their owning modules.

Use `allow-only` to limit outgoing dependencies from a component. Its own modules can still use each other. Use `component` and `accessible` to declare which parts of a component other components may depend on. An empty list makes the whole component private.

```yaml
architecture:
  rules:
    web-dependencies:
      allow-only:
        from: src/Web
        to: src/App
    orders-interface:
      component: ns:Orders
      accessible:
        - ns:Orders.Api
```

A `cycles-free` rule lists slices. A dependency between two slices violates it when the target slice also reaches the source, directly or through other listed slices. Both directions of a cycle are reported. Cycles inside one slice are allowed. An `expected` rule lists intended dependencies as `from` and `to` pairs. A pair with no dependency in the graph is reported as an absence, with `edge_type: ABSENT` and the two selectors as endpoints. Any entry of `layers` or `cycles-free` can be a list of selectors that together form one layer or slice.

```yaml
architecture:
  rules:
    no-cycles:
      cycles-free:
        - src/Orders
        - src/Billing
        - [src/Shipping, src/Tracking]
    reflexion:
      expected:
        - from: src/Web
          to: src/App
```

`unknot architecture rules propose` infers a rule set and writes it to `.unknot/config.proposed.yaml`, leaving any other proposed settings in place. `component-levels` lists the component levels of the DSM top first. `component-cycles` lists the components, each cyclic block as one slice, so existing cycles stay allowed and new ones are caught. A person accepts the proposal with `unknot config accept`, then runs `unknot architecture rules freeze`.

Run `unknot map` and `unknot diagnose`. Each `architecture.rule-violation` identifies the rule and graph edge, including its source location when recorded. Inferred edges carry low confidence. New rule ids take effect immediately. An edit can also shorten the same component’s `accessible` list or append lower layers. Removing a rule, loosening it, or otherwise replacing its definition requires `unknot config accept`.

### `quality`

| Key | Type, default | Meaning |
|---|---|---|
| `forbid_new_cycles` | boolean, `true` | The `no-new-cycles` obligation. |
| `public_api_compatibility` | `required` or `advisory`, `required` | The `api-compatibility` obligation: exported symbols and endpoints of touched modules must be unchanged or only added to. A removed public member that the graph marks declared-only (held only by an injected declaration and referenced by no other file) passes with a note: public but unused in this repository; consumers outside it are not visible. |
| `max_complexity_increase` | number, `0` | Permitted rise in complexity of touched functions (`architecture-fitness`). |
| `min_touched_coverage` | fraction from 0 to 1, `1` | Minimum share of changed baseline lines the tests must execute in each file. Higher values tighten policy. |
| `coverage_report` | relative path, `coverage/lcov.info` | Fresh output from `commands.test_coverage` in each measurement worktree. |


### Touched-line characterization coverage

Set `commands.test_coverage` to a test command that writes a fresh LCOV, Cobertura or JaCoCo report. Set `quality.coverage_report` to the output path relative to the worktree (default `coverage/lcov.info`). For example, Node's built-in test runner can write LCOV directly.

```yaml
commands:
  test_coverage: ["node", "--experimental-test-coverage", "--test", "--test-reporter=lcov", "--test-reporter-destination=hits.info"]
quality:
  coverage_report: hits.info
  min_touched_coverage: 1
```

During verification the runtime runs that command inside an OS sandbox on two disposable worktrees, the baseline and the staged patch. Both commands must pass and produce readable reports. For each changed file, verification divides the number of executed changed baseline lines by the total baseline lines removed or replaced. The default requires every line. A file with no touched baseline line, no covered line, or a share below the configured minimum needs human attestation. The proof bundle records both executions and each file's covered share and missing lines in `verification.json`. With no coverage command it records that coverage was unmeasured.

A person can set the minimum between 0 and 1 in accepted configuration. An unaccepted configuration change can only raise it. An imported report can inform planning and explanations. Only coverage measured by the verification run can pass this check.

### `verify`

| Key | Type, default | Meaning |
|---|---|---|
| `mutation_floor` | fraction from 0 to 1, `0.8` | Minimum share of mutants on touched lines that the baseline tests must kill (the `mutation` obligation). An unaccepted configuration change can only raise it. |
| `mutation_report` | relative path, `reports/mutation/mutation.json` | Fresh mutation-testing-elements JSON report written by `commands.test_mutation` in the measurement worktree. |

### Mutation testing on touched lines

Coverage shows that tests ran the changed lines. It does not show that they check them: a test with no assertion executes every line. Set `commands.test_mutation` to add a `mutation` obligation to code slices. Nothing changes until it is set.

During verification the runtime creates a disposable worktree at the baseline commit and runs the command there, inside an OS sandbox, with the baseline's own tests. The slice's patch is not applied, so it cannot weaken the tests being measured. This is deliberate: tests the slice adds in the same patch are not part of the measurement. The command must pass and write a fresh report at `verify.mutation_report`. A report already present before the command runs fails the check. The runtime counts only mutants that start on a baseline line the slice changes, whatever the tool mutated. Lines the slice only inserts have no baseline line, so for each pure insertion the baseline lines just before and just after it count as touched: that is the code whose behaviour the insertion changes. `Killed` and `Timeout` count as killed, `Survived` as not killed, and other statuses (`CompileError`, `RuntimeError`, `Ignored`, `Pending`) are left out. A `NoCoverage` mutant has no test at all, so like an uncovered line under touched-line coverage it goes to a person instead of failing the check. The score is killed / covered (killed plus survived). The obligation passes when the score is at least `verify.mutation_floor` and every counted mutant is covered. Below the floor it fails and names each surviving mutant as `path:line:column mutator (status)`; when the patch only deletes code, a person decides instead. A slice that touches no baseline line (only new files), whose touched lines have no counted mutant, whose counted mutants are all `NoCoverage` (deleted dead code, for example), or that reaches the floor with some `NoCoverage` mutants, needs a person to attest. The evidence record and the proof bundle's `verification.json` (`touched_mutation`) keep the execution, report digest, per-file counts and the surviving mutants. Changing the command, report path or floor voids an earlier pass.

The report format is [mutation-testing-elements](https://github.com/stryker-mutator/mutation-testing-elements) JSON: a `files` object of `{ mutants: [{ status, mutatorName, location: { start: { line, column } } }] }` keyed by path. Paths can be relative to the worktree, or absolute (resolved against `projectRoot` when the report has one). Paths outside the worktree are ignored. In any argument of the command, `{touched}` is replaced by the touched baseline lines as comma-separated `path:start-end` ranges. That is Stryker's `--mutate` syntax, so Stryker mutates only those lines.

```yaml
commands:
  test_mutation: ["node", "node_modules/@stryker-mutator/core/bin/stryker.js", "run", "--reporters", "json", "--mutate", "{touched}"]
verify:
  mutation_floor: 0.8
  mutation_report: reports/mutation/mutation.json
```

- **Stryker (JavaScript, TypeScript)**: the `json` reporter writes `reports/mutation/mutation.json`, the default `mutation_report`. Configure the test runner in `stryker.config.json` as usual. Stryker's `.stryker-tmp` folder is created inside the worktree, which the sandbox allows. Stryker's parent process listens on a local TCP port for its workers' logs, so it needs `security.sandbox_loopback: true`; without it the run fails with `listen EPERM`.
- **Stryker.NET**: add the `json` reporter (`--reporter json`). By default it writes under a dated folder (`StrykerOutput/<date>/reports/mutation-report.json`), so pass a fixed `--output` folder (for example `--output StrykerOutput`) and point `mutation_report` at `StrykerOutput/reports/mutation-report.json`. Leave `{touched}` out: Stryker.NET's own mutate filter has another syntax. It mutates the whole project and the runtime scores only the touched lines.
- **PIT (Java)**: PIT has no mutation-testing-elements output of its own. The third-party `io.github.wmaarts:pitest-mutation-testing-elements-plugin` adds a `JSON` output format. Point `mutation_report` at the file it writes under PIT's report directory. PIT runs over its configured target classes, and the runtime scores the touched lines.
- **mutmut (Python)**: mutmut does not write mutation-testing-elements JSON, so it cannot be used directly. A wrapper command that runs mutmut and converts its results into this format works.

On a large project a run without a touched-line filter can take a long time. `limits.max_runtime_minutes` bounds it, and a timeout makes the obligation inconclusive.

### `security`

| Key | Type, default | Meaning |
|---|---|---|
| `secrets_scan` | `required`, `optional`, `off`; `required` | Adds the `secrets-scan` obligation (no credential-like values in the diff) unless `off`. |
| `sast` | `required`, `required_for_high_risk`, `optional`, `off`; `required_for_high_risk` | Adds a `security-scan` obligation. With a `sast` command it runs; without one it becomes a human review. |
| `dependency_changes` | `allowed`, `approval_required`, `forbidden`; `approval_required` | Dependency manifest changes are always classified medium risk or higher. `forbidden`: creating a slice whose declared changes touch a manifest fails with `UK_POLICY_DENIED`, and the scope check fails any changed manifest. `approval_required`: such slices get a human-review proof obligation, and the scope check fails a manifest change that the approved plan did not declare. `allowed`: no extra gate. |
| `require_os_sandbox` | boolean or unset; unset | Whether brokered commands (tests, builds, hook checks, internal tools) run only inside an OS sandbox. Unset: required in `assist`, `governed` and `campaign`, which refuse with `UK_SANDBOX_REQUIRED` and run nothing; not required in `observe` and `plan`. `true`: required in every mode. `false`: commands run unsandboxed when there is none, with an empty private `HOME`, and each evidence record says `sandbox: none (explicitly allowed)`. Only an accepted config can set `false`; org `true` forces `true`. An unaccepted edit that lowers the mode keeps the requirement of the accepted config. |
| `sandbox_loopback` | boolean, `false` | Let sandboxed commands use loopback (127.0.0.1), for test suites that start local servers. `dotnet test` needs it: its test host reports to the runner over loopback. On macOS this also reaches any other local TCP service (databases, dev servers) because loopback cannot be isolated per process; on Linux each command has a private loopback. The internet stays blocked either way. Org `false` forces `false`. |
| `redact_patterns` | list of regex sources, `[]` | Extra patterns redacted from output, logs and bundles. |

### `database`

| Key | Type, default | Meaning |
|---|---|---|
| `live_access` | `disabled` or `read_only_metadata`, `disabled` | Reserved. Unknot has no database connection in this version; catalog data comes from `evidence.db_metadata`. |
| `destructive_execution` | `forbidden` only | Cannot be loosened. |
| `engines` | list of `{id, engine, version?, metadata_export?, dsn_env?, owner?, classification?}` | Declare databases. `engine` is one of `postgresql`, `mysql`, `mariadb`, `sqlserver`, `oracle`, `sqlite`, `mongodb`, `redis`, `dynamodb`, `cassandra`, `other`. `dsn_env` must be an upper-case environment variable name. |

### `infrastructure`

| Key | Type, default | Meaning |
|---|---|---|
| `apply`, `destroy` | `forbidden` only | Cannot be loosened. |
| `require_saved_plan` | boolean, `true` | Infrastructure slices are judged against a saved plan, not a live one. |
| `plans` | list of `{workspace, environment?, plan_json?, state_json?, tool?}` | Saved plans and state exports. `tool` is `terraform`, `opentofu`, `cloudformation`, `pulumi`, `bicep`, `kubernetes`, `helm` or `kustomize`. |

### `apply`

`allowed_kinds` limits which kinds of change a repository can receive, whatever the mode and whoever approves. Without it every kind is accepted, as before. A slice's kinds are judged from what it reaches, never only from its label:

- `infrastructure`: an infrastructure slice, or one reaching Terraform, Kubernetes, Helm, Kustomize, CloudFormation, Bicep, Pulumi or CDK files, a Dockerfile or a compose file.
- `migration`: a database slice, or one reaching migrations, SQL or schema files.
- `extraction`: a decomposition slice, or one with a decomposition treatment.
- `public-interface`: a slice that declares a public API surface, or whose staged patch removes an export, public member or endpoint by the same API check `verify` runs. Exports count as a public interface unless `repository.publishes_api` is `false`.
- Every slice is also one of `tests` (only test code), `deletion` (only removes: planned as deletes or from dead-code findings, and the patch adds no line), `documentation` (only Markdown, reStructuredText or AsciiDoc files, whatever the slice's `kind` says; MDX is not documentation, because it can import and run code at build time) or `refactor` (anything else). A slice labelled `documentation` whose scope reaches code also gets the code proof obligations (unit tests, complexity, API compatibility).

Each of the first four a slice has must be listed, and at least one of the others. A slice that fails is plan-only: `unknot plan` says so (`plan-only: apply.allowed_kinds [...] excludes ...`) and no lane covers it. `unknot apply` refuses it with `UK_KIND_NOT_ALLOWED` (exit 3), naming the setting: at `start` from the plan, and at `finish` from the staged diff, so a patch that turns out to add code, touch a Dockerfile or remove an export is refused even when the plan was allowed. The slice stays `PATCHING` and can be shrunk to fit. The change approval (`unknot approve --stage change`, and `approve --lane`) checks again against the list in force then, so a slice patched before the list was narrowed is not accepted.

The list is tighten-only: an organization policy intersects it, and an edit nobody accepted can only narrow it.

A pilot recipe: start with `mode: plan` to see the plans and their kinds; then move to `mode: assist` with

```yaml
mode: assist
apply:
  allowed_kinds: [tests, deletion]
```

and widen the list, through `unknot config accept`, only once the first slices have been reviewed.

Container and deployment files (Dockerfiles, compose files, Helm charts) are infrastructure for risk too: a slice reaching one is at least medium risk, and they are in the default `protected_paths`, so in practice high.

`worktree_files` lists globs of files **git ignores** in the main checkout that are copied into each new slice worktree before its baseline runs (#488): build inputs a fresh worktree cannot make with the network off, such as .NET restore output or sources a networked generator writes. Ignored files never enter a slice's diff. A symlink, a secret-shaped path, a protected path or a path inside a linked dependency directory is skipped and named in `apply`'s output; at most 20,000 files and 1 GiB are copied. Tighten-only, like `allowed_kinds`.

```yaml
apply:
  worktree_files:
    - "**/obj/project.assets.json"
    - "**/obj/*.nuget.g.props"
    - "**/obj/*.nuget.g.targets"
    - "**/obj/project.nuget.cache"
```

### `approvals` and `approvers`

| Key | Default | Meaning |
|---|---|---|
| `approvals.low` | `[code-owner]` | Roles that must approve a low-risk slice. |
| `approvals.medium` | `[code-owner, affected-owner]` | |
| `approvals.high` | `[code-owner, specialist-owner]` | `specialist-owner` expands to the slice's specialist roles (`security-owner`, `data-owner`, `platform-owner`); with none identified, `security-owner`. |
| `approvals.critical` | `[code-owner, specialist-owner]` | Also needs at least `critical_min_approvers` different people. |
| `approvals.proven_deletion` | `[any-approver]` | Roles that must approve a proven deletion: a one-file removal whose source findings are observed, live and not public (see below). `any-approver` is satisfied by any registered approver; a repository can tighten it, for example to `[code-owner]`. |
| `approvals.critical_min_approvers` | `2` (minimum 2) | |
| `approvals.expiry` | `72h` | How long an approval stays valid. |
| `approvals.delegation` | `true` | Whether a person may sign a delegation (`unknot delegate approve`) that approves the plans and machine-proven changes of slices inside its bounds. `false` forbids it. |
| `approvals.via` | `local` | Where change approvals come from: `local` signatures, GitHub pull request reviews (`forge`), or either (`both`). See [forge-approvals.md](forge-approvals.md). |
| `approvals.forge.repository` | none | The `owner/repo` whose reviews count. Required: while unset no review counts. |
| `approvals.forge.base` | the repository's default branch | The base branch a pull request must target. |
| `approvals.forge.agent_accounts` | none | Numeric GitHub user ids agents act as (`[]` for none). Required: while unset no review counts. |
| `approvals.forge.gh` | first of `/opt/homebrew/bin/gh`, `/usr/local/bin/gh`, `/usr/bin/gh`, … | Absolute path of the `gh` binary; `PATH` is never searched. |
| `approvals.forge.ci_workflow` | none | The reusable evidence workflow whose attested CI evidence counts, pinned by commit: `owner/repo/.github/workflows/<file>@<40-hex sha>`. While unset no CI evidence counts and `unknot pr` adds no CI plan. See [forge-approvals.md](forge-approvals.md#as-built-phase-3). |
| `approvals.forge.roles` | none | With `via: forge` or `both`, who holds each role on GitHub: `users` (numeric user ids), `teams` (`org/team`), or `codeowners: true` for a code owner of every changed path in the baseline's CODEOWNERS. |

Role names are lowercase words with hyphens. A role in `approvals` is satisfied only by an approver who holds it; the one exception is `any-approver`, which any registered approver satisfies.

A slice is a *proven deletion* only when Unknot's own stored data says so: its scope is one literal file; it plans no change besides removing code in that file; every source finding exists, is open (not resolved or stale), is an unused injected member, dead code or unreachable code at medium or high confidence with only observed evidence, proposes `code.remove-dead-code`, and (while `repository.publishes_api` is true) is not about a public member; the file (while that is true) exports nothing in the derived public surface; and no high or critical factor applies. Nothing the planner or an agent writes (objective, rationale, declared values) can make a slice qualify. For such a slice the planner's `medium` risk, module-boundary and internal-contract surfaces are not counted, so it is low risk and needs the roles in `approvals.proven_deletion`. A planner-declared `high`, public API, authentication, database, infrastructure, protected paths, guidance-protected paths, data movement, tenant boundary and irreversible steps still raise risk as before. The approval is still a person's signed approval at a terminal (`unknot approve <slice>`; `--role` may be left out for `any-approver`), and the change approval at REVIEW_READY is still a person's. When the patch is staged, a diff that adds a line or touches any other file ends the status: the reason is recorded, the slice is reclassified, approvals given to the proven plan are revoked, and the normal roles are needed again. `unknot status` and `unknot slice show` list each open slice with `proven deletion: yes (reasons)` or `proven deletion: no (what stands in the way)`.

```yaml
approvers:
  alice:
    roles: [code-owner, affected-owner]
    teams: [checkout]               # optional
    paths: ["services/checkout/**"] # optional
    public_key: |
      -----BEGIN PUBLIC KEY-----
      ...
      -----END PUBLIC KEY-----
```

`unknot keys generate <name>` prints this block. `roles` is required, with `public_key`, `passkey` or both. `passkey` (`credential_id`, `public_key` as base64url SPKI, `alg` -7 or -8) is what `unknot keys passkey <name>` prints: the approver then approves with Touch ID, Windows Hello or a security key, also from the agent harness (`unknot approve ... --passkey`, #647); names match `^[A-Za-z0-9._-]{1,64}$`. `teams` and `paths` are recorded but not used in approval checks in this version. `github_id: <numeric id>` links an approver to a GitHub account: a review by a listed agent account counts only together with the local signature of the approver linked to it, and only for the roles that signature holds.

```yaml
approvals:
  via: forge                       # local (default) | forge | both
  forge:
    roles:
      code-owner: { codeowners: true }
      affected-owner: { users: [5044], teams: [acme/checkout] }  # user ids: gh api users/<login> --jq .id
    repository: acme/checkout        # reviews count only here
    agent_accounts: [5011]           # the accounts agents act as; [] for none
    ci_workflow: QuintinBotes/unknot/.github/workflows/unknot-verify.yml@<commit sha>  # optional: attested CI evidence
```

`unknot init` proposes only `approvals: { expiry: '72h' }` and leaves approval roles to the built-in defaults above, so a proposal never starts looser. Read the proposal before accepting.

### `connectors.tempo`

`unknot import tempo` queries one accepted HTTPS origin. Each search and trace fetch consumes
one network request. The hostname must appear in `network.allowed_domains`, and the effective
`limits.max_network_requests` must be positive.

| Key | Value |
| --- | --- |
| `connectors.tempo.origin` | HTTPS origin of the Tempo query frontend, including an optional port. |
| `connectors.tempo.token_env` | Name of the environment variable holding a read-only bearer token. |
| `connectors.tempo.window` | ISO start/end interval or duration such as `PT1H`, ending at collection time for a duration. |
| `connectors.tempo.max_traces` | Search result limit from 1 to 1,000. Defaults to 20. Reaching it marks coverage partial. |

### `evidence`

Lists of file paths inside the repository, imported when mapping. Unknot never fetches these itself; you export them. Paths are checked for escape and credential names.

| Key | Content |
|---|---|
| `traces` | Exported distributed traces. |
| `metrics`, `profiles` | Exported metrics and profiles. |
| `catalogs` | Service catalog exports. |
| `db_metadata` | PostgreSQL catalog JSON, `pg_stat_statements`, `EXPLAIN (FORMAT JSON)` plans. See `adapters/database/README.md`. |
| `slow_query_logs` | Slow query logs. |
| `infra_plans`, `infra_state`, `infra_inventory` | Terraform plan JSON, state, actual-resource inventory. |

Runtime-derived facts carry an expiry; `unknot status` reports expired ones as stale evidence.

`allow_weak` is not a file list. `unknot apply` refuses, with `UK_INSUFFICIENT_EVIDENCE`, a slice whose scope was mostly read lexically (no dedicated adapter: imports and calls matched by name), unless the slice only reaches test code. The refusal names the gap and the two ways forward: add semantic evidence (a SCIP index, see `adapters`) and map again, or a person opts the campaign in with `allow_weak: [CMP-1]` (or `true` for every campaign) and runs `unknot config accept` in a terminal. An agent's edit to it stays inert until accepted. An organization policy can forbid it with `allow_weak: false`; its `true` is ignored.

Every slice records `gaps`: its source findings' uncertainties and evidence that is not observed, plus the analysis-coverage holes and lexical reads in its scope. A source finding with `low` confidence, or with more than half of its evidence inferred, raises the slice's risk one level, and the risk reason says which. Every finding records its confidence, from one rule over the evidence it rests on: `low` when every module it rests on was read lexically, none of its evidence is observed, or its detector states low confidence; `medium` when a module was read only partly (lexically, a syntax error, a degraded parse) or some evidence is inferred; `high` otherwise (`findingConfidence` in `runtime/diagnose/engine.mjs` also reads the detector's evidence factor). A detector that judges its own confidence (dead code, unused members) keeps it.

### `adapters` and `detectors`

Each is a map from an id to an options object. `adapters.<id>.enabled: false` stops that adapter. Adapter ids: `scip`, `javascript`, `python`, `generic`, `literals`, `quality`, `database`, `iac`, `k8s`, `delivery`, `contracts`, `ownership`, `runtime`, `security`. `detectors.<id>.enabled: false` stops a detector. Other options are the detector's thresholds. The local-code detectors read these:

`adapters.scip` can import a supplied `index.scip` (`index`, one relative path or a list; `max_index_bytes`, default 2 GiB), or run a maintained SCIP indexer through the broker. `run` defaults to `false`. `languages` is an optional list that narrows rows selected by their project markers. Each selected run is bounded by `timeout_ms` (default 300000, clamped to 1000–1800000) and `memory_mb` (default 2048, clamped to 128–16384). Network remains disabled, and a failed or missing indexer leaves that language lexical with the reason in the map's `scip.coverage`. See [adapters.md](adapters.md#opt-in-brokered-indexers) for cache and repository-build safety rules.

`adapters.generic.ownership_attributes` is an optional list of C# attribute rules. It defaults to an empty list. A rule has a `name` (simple or namespace-qualified, with an optional `Attribute` suffix), an `argument` (zero-based positional index, default `0`, or a named argument), and an optional `teams` map. Without `teams`, a string literal is the team, and an enum member such as `PlatformTeam.Billing` names the team by its member (`Billing`). A qualified `name` also matches the short attribute written under a `using`.

```yaml
adapters:
  generic:
    ownership_attributes:
      - name: Team
        teams:
          Teams.Orders: "@acme/orders"
          billing: "@acme/billing"
      - name: Acme.OwnedByAttribute
        argument: team
```

In this example, `[Team(Teams.Orders)]` and `[Team("billing")]` use the configured team IDs. When `teams` is set, only listed arguments produce ownership. Without a map, a simple string literal supplies the team slug, such as `[Acme.OwnedBy(team: "support")]`. Slugs can be bare (`support`), namespaced (`default/support`), or CODEOWNERS-style (`@acme/support`). Arguments are read lexically from the source. A map can match the spelling of a constant or enum member.

The rules apply to C# classes, recognized HTTP actions, and attribute objects constructed directly in a Minimal API route's chained `WithMetadata(new TeamAttribute(...))` call. Action ownership takes precedence over the controller for that route. A file with one declared team gets module ownership for decomposition alignment. If the file declares several teams, each endpoint keeps its own team evidence and the module uses any existing path-based ownership. When both module sources apply, candidate alignment uses the C# declaration.

| Detector | Option (default) |
|---|---|
| `local.long-function` | `lines` (80), `component_lines` (150), `component_min_cyclomatic` (0) |
| `local.complex-function` | `cyclomatic` (15), `cognitive` (20) |
| `local.deep-nesting` | `max_nesting` (4) |
| `local.long-parameter-list` | `params` (6) |
| `local.constructor-over-injection` | `dependencies` (6) |
| `local.large-class` | `methods` (20), `lines` (500) |
| `local.feature-envy` | `foreign` (4), `own` (1) |
| `local.data-clump` | `params` (3), `functions` (4), `hook_files` (3) |
| `local.data-class` | `fields` (5), `users` (3), `methods` (1) |
| `local.repeated-switch` | `labels` (3), `places` (3) |
| `local.large-module` | `sloc` (1000) |
| `local.duplicated-code` | `min_lines` (20), `min_similarity` (0.4) |
| `decomposition.misplaced-module` | `min_edges` (4), `min_ratio` (2), `min_consumers` (3), `consumed_names` ([]) |

`decomposition.misplaced-module` skips a package whose role is to be consumed: its last name segment is `Contracts`, `Shared`, `Common`, `Abstractions`, `Interfaces`, `Models`, `Entities`, `Dto`, `Core`, `Kernel`, `Messages` or `Events` (or a name in `consumed_names`), or the production code of `min_consumers` other packages imports the module (tests do not count). `local.long-parameter-list` skips the constructor of a data carrier: a record or struct (also `record struct`), or a class named like one (`Dto`, `Request`, `Response`, `Command`, `Query`, `Event`, `Message`, `Options`, `Settings`). It also skips the constructor of a class a DI container registers: the container is its only caller, so `local.constructor-over-injection` reports it instead (as `code.constructor-over-injection`, above `dependencies` constructor parameters that are not values: strings, numbers, identifiers, times and cancellation tokens do not count), advising to split the class or put services used together behind a facade rather than a parameter object. When the interface has no node for the member (lexical C#), it folds methods of two or more classes that implement one interface directly into one finding on the interface by name and parameter count, but only public instance methods: a private, protected or static helper keeps its own finding under its class. `local.one-implementation-interface` counts a test double as a second implementation when a test that names the interface's module imports a mocking library, matched on the import as written (Moq, NSubstitute, FakeItEasy, Rhino Mocks, JustMock, Mockito, MockK, gomock, testify's `mock`, sinon and the like; testify's `assert` is not one).

`local.feature-envy` reports a method that reads or writes at least `foreign` distinct fields of one other class through a parameter typed with it, and uses at most `own` members of its own class. The class must be defined in the method's module or a module it imports, and must not be a data carrier (a name ending in `Dto`, `Input`, `Request`, `Payload`, `Data`, `Info`, `Model`, `Parameters` and the like); constructors, methods named like mappers (`to…`, `from…`, `map…`, `serialize…`, `resolve…`, `build…`, `validate…`) and classes named like mappers, serializers, GraphQL types, forms, admins or views are skipped. `local.data-clump` reports `params` parameter names that `functions` differently named functions all take; names a framework or convention supplies (`self`, `req`, `res`, `next`, `info`, `root`, `ctx`, `props`, `cancellationToken`, `signal`, `*args`, names starting with `_` and the like) are ignored, framework entry points (exposed handlers, route, task and command decorators), GraphQL resolvers (`root, info, …`) and hook implementations (a function name defined in `hook_files` or more files, such as `async_setup_entry` in every integration, whose parameters the framework fixes) are skipped, and a set that shares all but one name with a more widely taken reported set is folded into it.

`local.data-class` reports a class with at most `methods` methods of its own (constructors and dunders not counted) whose fields, at least `fields` of them, are read or written through a parameter typed with it by at least `users` methods of two or more other classes (the same uses, mappers and mapper classes skipped, that `local.feature-envy` reads). Records, structs, enums, abstract classes, dataclasses, Pydantic models, typed dicts, named tuples, settings and options types and data-carrier names are data by design and skipped. `local.repeated-switch` reports `places` functions (outside tests) that each switch on the same type code with at least `labels` cases: `switch` statements (C#, Java, JS/TS and the other C-like languages) and C# switch expressions whose labels name one enum (`case AttributeControlType.DropdownList:`), or whose literal labels are the same set. Type patterns (`case Foo f:`) and guards are not type codes.

`component_min_cyclomatic` skips long components whose cyclomatic complexity is below it (0 keeps every long component). Lines of pure data (literal tables, seed data, mock builders) are discounted from a function's or class's `lines` and a module's `sloc` before comparing with the threshold; the title and measurements report both. `local.long-function`, `local.complex-function` and `local.deep-nesting` skip a JavaScript or TypeScript function the adapter marks `generated`: a decision tree emitted as code, over 1,000 lines, every `if` comparing an indexed input with a number (`if (input[13] > 1e-35)`), and more than 90% of its statements `if`, `else`, or a return or assignment of a literal (a number, string, `true`/`false`/`null`/`undefined`, or an array of them). `diagnose` says how many functions it skipped this way. Other languages are not checked.

These are heuristics and each finding says so in its `thresholds`. `unknot learn propose` writes changes to them (see [learning.md](learning.md)).

`detectors.<id>.exclude` is a list of scoped exclusions: the detector reports nothing on a subject that has every trait a rule names. A rule names one or more of `member_kind` (`constructor`), `di_registered` (`true`: a DI container registers the subject's class, by the test `local.constructor-over-injection` uses) and `decorators` (each must be on the subject or its class). `diagnose --json` counts what they dropped in `stats.excluded`, and closes open findings a newly accepted rule matches. `unknot learn propose` suggests rules from repeated `wrong` rejections ([learning.md](learning.md#scoped-exclusions)).

```yaml
detectors:
  local.long-parameter-list:
    exclude:
      - di_registered: true
```

### `diagnose`

| Key | Default | Meaning |
|---|---|---|
| `max_per_kind` | `10` | Findings of one kind listed before the other kinds get their turn; the rest follow in rank order. `0` turns the cap off. |
| `severity` | `local: low`, `security: high`, `module.dependency-cycle`, `module.package-cycle`, `module.hub-module: high` | Severity of a finding for `diagnose --fail-on new:<severity>`, keyed by finding kind or by category (kind wins); any other finding is `medium`. Values `low`, `medium`, `high`. |

### `decomposition`

| Key | Default | Meaning |
|---|---|---|
| `weights.structural` | 0.35 | Weight of imports and calls in the affinity graph. |
| `weights.data` | 0.30 | Shared tables, writes over reads. |
| `weights.evolutionary` | 0.25 | Git co-change. |
| `weights.semantic` | 0.10 | Shared domain terms in paths and identifiers. |
| `weights.runtime` | 0.25 | Weight of the runtime component R: call counts between services from imported traces. Used only when traces exist. |
| `min_shared_commits` | 10 | Minimum commits a pair must share to count as co-changing. Applied to each file pair in the graph and after counting shared commits for each build-unit or candidate pair in decomposition. |
| `max_changeset` | 50 | Commits touching more files than this are ignored for co-change. |
| `history_days` | 365 | Git history window, counted back from midnight UTC of the day of the map. |
| `history_min_commits` | 1000 | Read at least this many recent commits when `history_days` holds fewer, so a quiet repository still has co-change evidence. |
| `shared_kernel` | `[]` | Exclude modules and their incident edges from decomposition affinity and graph hub rankings. Select by module ID (`module:src/Platform/Guard.cs`), repository-relative path or glob (`src/Platform/**`), namespace prefix (`ns:Shop.Platform`), or build-unit ID (`package:src/Platform/Platform.csproj`). |
| `drill_down_files` | 1000 | Minimum source files for a type-level drill-down in a whole-repository run when the unit is in a non-robust candidate or the remainder. See [decomposition](decomposition.md#the-affinity-graph). |
| `min_candidate_files` | 5 | Candidates with fewer files rank after the larger ones in `decompose`, `--summary` and `list`. Signals measured on their members are low-support (`low_support` on a favouring signal): alone they do not select a treatment over retain. |
| `context_map` | unset | Path inside the repository to a [declared context map](decomposition.md#compare-with-a-declared-context-map). Annotates recommendations with the name and file share of a declared majority context. |
| `size_band` | derived | Modules per candidate considered neither nano nor mega. Unset, it scales with the number of modules (5 to 20 at 100 modules; see [decomposition](decomposition.md#candidates)); a value set here is used unchanged. |
| `thresholds.ownership_alignment` | 0.8 | Share of a candidate owned by one team. Overrides the value the pattern cards compare against (cards default to 0.8). |
| `thresholds.co_change_leak` | 0.2 | Maximum share of retained co-change weight crossing the boundary. Used by the `decomposition.co-change-leak` detector and overrides the pattern-card value (default 0.2). |
| `thresholds.chatty_calls_p95` | 5 | Maximum cross-boundary calls per request. Overrides the pattern-card value (default 5). |
| `thresholds.robustness` | 0.9 | Share of a candidate's modules that must keep their membership under perturbation. Used. |
| `relative_thresholds` | `false` | Opt into lower-quartile thresholds for the T2 interface count and T3 outbound dependency count. Each target and drill-down uses its own candidate cohort. See [decomposition](decomposition.md#extraction-readiness). |
| `value_tiers` | `[]` | Declare areas as `core`, `supporting` or `generic` using `{tier, match}`. `match` lists repository path globs or `ns:` prefixes. Optional source and quote fields name the decision or document and record the person's words. |
| `drivers` | `[]` | Recorded decomposition drivers: list of `{id, scope?, evidence?, owner?, source?, quote?}`, where `source` is where the driver was stated (a URL or document) and `quote` the sentence that states it. `id` is one of `independent_deploy`, `independent_scale`, `availability_isolation`, `security_isolation`, `team_autonomy`, `technology_divergence`, `build_time`. |

All of these are heuristics, not measured facts, and the output lists the ones it used. See [decomposition.md](decomposition.md).

### `telemetry`, `retention`, `daemon`

| Key | Default | Meaning |
|---|---|---|
| `telemetry.enabled` | `false` | OpenTelemetry-compatible export. |
| `telemetry.exporter` | `file` | `file` writes OTLP/JSON lines to `.unknot/telemetry/`; `otlp` posts to `endpoint`. |
| `telemetry.endpoint` | `null` | Used by `otlp` only, and only if its host is in `network.allowed_domains`. |
| `retention.runs` | `30d` | Run directories older than this are removed by `unknot gc`. |
| `retention.cache` | `30d` | Cached artifacts older than this are removed by `unknot gc`. |
| `daemon.listen` | `127.0.0.1:7433` | Local mode accepts loopback addresses only. |
| `daemon.mode` | `local` | `remote` needs `tls {cert, key, client_ca}`, `oidc {issuer, audience, jwks_file, role_claim, role_map}` and `tenants`. |

Telemetry never contains source, diffs, secrets, SQL values or paths; see [release.md](release.md).

## Examples

These are starting points. Replace the placeholder keys with output from `unknot keys generate`.

### TypeScript monorepo (pnpm)

```yaml
version: 1
mode: plan
scope:
  include: ["apps/**", "packages/**"]
  exclude: ["**/dist/**", "**/.next/**", "**/node_modules/**", "**/*.generated.ts"]
protected_paths:
  - ".github/workflows/**"
  - "packages/auth/**"
  - "**/migrations/**"
generated_paths: ["packages/api-client/src/generated/**"]
commands:
  build: ["pnpm", "build"]
  typecheck: ["pnpm", "typecheck"]
  lint: ["pnpm", "lint"]
  test_unit: ["pnpm", "test:unit"]
  test_integration: ["pnpm", "test:integration"]
limits:
  max_changed_files: 10
  max_diff_lines: 400
quality:
  forbid_new_cycles: true
  public_api_compatibility: required
approvals:
  medium: [code-owner]
  high: [code-owner, security-owner]
approvers:
  alice:
    roles: [code-owner]
    public_key: |
      -----BEGIN PUBLIC KEY-----
      (from unknot keys generate alice)
      -----END PUBLIC KEY-----
decomposition:
  drivers:
    - { id: team_autonomy, evidence: "checkout and search teams share apps/web", owner: alice }
detectors:
  local.long-function: { component_lines: 200 }
```

### Python service

```yaml
version: 1
mode: plan
scope:
  exclude: ["**/.venv/**", "**/__pycache__/**", "build/**", "dist/**"]
protected_paths: ["**/migrations/**", "alembic/**", "**/auth/**"]
commands:
  lint: ["ruff", "check", "."]
  typecheck: ["mypy", "."]
  test_unit: ["python3", "-m", "pytest", "-q", "tests/unit"]
  test_integration: ["python3", "-m", "pytest", "-q", "tests/integration"]
security:
  sast: required_for_high_risk
database:
  engines:
    - { id: main, engine: postgresql, version: "16", owner: payments-team }
evidence:
  db_metadata: ["ops/exports/pg_catalog.json", "ops/exports/pg_stat_statements.csv"]
approvers:
  bob:
    roles: [code-owner, data-owner]
    public_key: |
      -----BEGIN PUBLIC KEY-----
      (from unknot keys generate bob)
      -----END PUBLIC KEY-----
```

### Terraform repository

```yaml
version: 1
mode: plan
scope:
  include: ["infra/**", "modules/**"]
protected_paths:
  - "**/*.tfstate*"
  - "infra/iam/**"
  - "infra/network/**"
commands:
  iac_validate: ["terraform", "-chdir=infra/envs/staging", "validate"]
infrastructure:
  require_saved_plan: true
  plans:
    - workspace: staging
      environment: staging
      tool: terraform
      plan_json: ops/plans/staging.plan.json
      state_json: ops/plans/staging.state.json
security:
  require_os_sandbox: true
approvals:
  high: [code-owner, platform-owner]
  critical: [code-owner, platform-owner, security-owner]
  critical_min_approvers: 2
  expiry: 24h
approvers:
  carol:
    roles: [code-owner, platform-owner]
    public_key: |
      -----BEGIN PUBLIC KEY-----
      (from unknot keys generate carol)
      -----END PUBLIC KEY-----
```

Unknot never runs `terraform plan`, `apply` or `destroy`. Produce the saved plan JSON yourself (for example `terraform show -json plan.out > ops/plans/staging.plan.json`) and list it under `infrastructure.plans`. The broker allows only `version`, `validate`, `fmt`, `show`, `graph` and `providers` for `terraform` when Unknot drives it.

## Campaign estimates

`estimates` supplies the default heuristic for `status <campaign> --estimate`. All factors are printed with the result. The calculation uses `base_hours` (0.25), `hours_per_file` (0.1), `lines_per_hour` (200), `risk_step` (0.5 per risk level above low), `low_factor` (0.5) and `high_factor` (1.5). See [the formula and interpretation](learning.md#campaign-effort-estimates).

Set `detectors.module.knowledge-concentration.enabled` to false to disable contributor aggregation and findings on the next map and diagnose. The detector options `min_commits` (10) and `max_effective` (1.25) select how much history is needed and the highest effective contributor count reported. These thresholds apply to concentration. The inactivity finding uses the same window and requires complete history. Slices touching a module with either signal have at least medium risk. Commit counts use `decomposition.history_days` and exclude changesets above `decomposition.max_changeset`.
