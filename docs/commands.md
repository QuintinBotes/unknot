# Command reference

Every Unknot capability is a subcommand of the `unknot` CLI (`bin/unknot` in the plugin). The `/unknot:*` skills in Claude Code call the same CLI. Run `unknot help` for the list and `unknot --version` for the version.

## Conventions

**Arguments and flags.** `--flag value` and `--flag=value` both work. A flag with no following value, or followed by another `--flag`, is `true`. Because of that, put `--json` after positional arguments: `unknot diagnose src --json`, not `unknot diagnose --json src` (which would read `src` as the value of `--json`). Repeat a flag to collect several values where noted (`--driver`).

**Global flags.**

| Flag | Meaning |
|---|---|
| `--json` | Machine-readable output where the command supports it (marked below). Errors are then printed to stdout as `{"error": {...}}`. |
| `--cwd <dir>` | Open the project containing this directory instead of the current directory. |

Some commands (`slice`, `config show`, `graph stats|node`, `pattern show|fit`) always print JSON.

**Where the project is.** Unknot walks up from the working directory to the nearest `.unknot/` (and treats a path inside a slice worktree as belonging to its project: `<parent>/.<repository>.unknot-worktrees/<id>`, beside the checkout so a build that looks above its root sees what a fresh clone would, or `.unknot/worktrees/<id>` for slices opened before #486). `UNKNOT_HOME` overrides where per-user secrets live (default `~/.config/unknot`).

**Output is redacted.** Credential-shaped values in anything the CLI prints are replaced with `[REDACTED:<kind>]`.

**Errors.** On failure the CLI prints `unknot <command>: <CODE>: <message>` to stderr, or with `--json` an object like:

```json
{"error": {"code": "UK_POLICY_DENIED", "class": "policy-denied", "message": "...", "run_id": null, "slice_id": null, "retryable": false, "details": {}}}
```

Codes: `UK_USAGE`, `UK_CONFIG_INVALID`, `UK_SCHEMA_INVALID`, `UK_NOT_FOUND`, `UK_NOT_INITIALIZED`, `UK_ADAPTER_UNSUPPORTED`, `UK_BASELINE_INVALID`, `UK_SCOPE_VIOLATION`, `UK_POLICY_DENIED`, `UK_APPROVAL_REQUIRED`, `UK_APPROVAL_STALE`, `UK_BUDGET_EXCEEDED`, `UK_TOOL_FAILED`, `UK_EVIDENCE_INCONCLUSIVE`, `UK_INSUFFICIENT_EVIDENCE`, `UK_KIND_NOT_ALLOWED`, `UK_VERIFICATION_FAILED`, `UK_STATE_CONFLICT`, `UK_RECOVERY_REQUIRED`, `UK_INTEGRITY`, `UK_WORKSPACE_UNACCEPTED`, `UK_SANDBOX_REQUIRED`. Set `UNKNOT_DEBUG=1` to print stack traces.

**Exit codes.**

| Code | Meaning |
|---|---|
| 0 | Success. |
| 1 | Error, or a command whose job is to report a verdict found a bad one: `verify` not reaching `REVIEW_READY`, `exec` not passing, `diagnose --fail-on` with a new finding at that severity, `doctor` with a failed check, `policy verify` on an invalid policy. |
| 2 | Usage error (`UK_USAGE`), unknown command or flag, or missing or unknown subcommand for `audit`, `backup`, `graph`, `learn`, `pattern`, `policy`, `workspace`. |
| 3 | `UK_POLICY_DENIED`, `UK_APPROVAL_REQUIRED`, `UK_INSUFFICIENT_EVIDENCE`, `UK_SANDBOX_REQUIRED` or `UK_KIND_NOT_ALLOWED`: policy refused the operation, approvals are missing, the slice rests on lexical-only evidence, a write mode would run a command with no OS sandbox, or `apply.allowed_kinds` does not accept the slice's kind of change. |
| 4 | Integrity failure: `audit verify` found a broken ledger or one that fails its `--anchor`, or `backup verify` found an invalid archive. |
| 5 | `diagnose --baseline`: the base could not be mapped. |

**Human-only commands.** Two mechanisms keep commands out of an agent's hands.

1. *TTY check inside the command.* `approve`, `approvals`, `pr`, `attest`, `keys generate`, `config accept`, `cli install|uninstall`, `run end`, `policy keygen`, `policy sign` and `gc --shred` refuse unless stdin and stdout are a terminal and `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `TERVIN_AGENT` are unset. Claude Code sets the first two; [Tervin](https://github.com/QuintinBotes/tervin) sets the third on every agent it launches, so an agent it gives a real terminal is not taken for you. With one of them set, a terminal is not enough for `accept` and `reject` to count as a person's decision either. Secrets (passphrases, confirmations) are read from `/dev/tty`.
2. *Shell rule.* While Claude Code runs a command through its Bash tool, the command rules refuse the verbs `approve`, `approvals`, `pr`, `attest`, `keys`, `config` (all subcommands, including `show` and `diff`), `run`, `policy`, `gc`, `daemon`, `backup` and `audit`. Run these in your own terminal. `backup`, `audit`, `daemon`, `policy verify|effective|trust`, `gc` without `--shred` and `config show|diff` have no TTY check of their own, so a script or CI job you control can run them.

## Command summary

| Command | Mutability | Human-only | Skill |
|---|---|---|---|
| `init` | Writes `.unknot/` and `config.proposed.yaml` | no | `/unknot:init` |
| `map` | Writes Unknot state | no | `/unknot:map` |
| `import runtime` | Reads one named file, writes Unknot state | no | none |
| `diagnose` | Writes findings to state | no | `/unknot:diagnose` |
| `explain` | Read-only | no | `/unknot:explain` |
| `decompose` | Writes `.unknot/decompositions/*.json` | no | `/unknot:decompose` |
| `plan` | Writes campaign and slice files | no | `/unknot:plan` |
| `next` | Read-only | no | `/unknot:next` |
| `apply` | Creates a worktree and branch; edits happen there | no | `/unknot:apply` |
| `verify` | Runs sandboxed commands; writes run artifacts | no | `/unknot:verify` |
| `architecture` | Writes docs (plan mode and above) | no | `/unknot:architecture` |
| `database` | Read-only | no | `/unknot:database` |
| `infrastructure` | Read-only | no | `/unknot:infrastructure` |
| `security` | Read-only | no | `/unknot:security` |
| `status` | Read-only | no | `/unknot:status` |
| `rollback` | Removes a worktree, or creates a revert branch | no | `/unknot:rollback` |
| `accept`, `reject` | Appends to `.unknot/decisions.jsonl` | only via a person's prompt | `/unknot:accept`, `/unknot:reject` |
| `doctor` | Read-only | no | `/unknot:doctor` |
| `cli` | `install` and `uninstall` write or remove a launcher outside the project | install/uninstall yes (TTY check) | none |
| `learn` | `propose` writes `config.proposed.yaml` | no | `/unknot:learn` |
| `exec` | Runs a configured command in the sandbox | no | none |
| `pattern`, `graph`, `slice` | Read-only | no | none |
| `approve` | Records a signed approval | yes | none |
| `approvals` | Reads approvals and pull request reviews; accepts a slice whose reviews complete its change stage | yes | none |
| `pr` | Pushes the slice branch and opens or updates a draft pull request | yes | none |
| `attest` | Records a signed human attestation | yes | none |
| `keys` | Creates an approver key | yes | none |
| `config` | `accept` replaces the config | `accept` yes; all subcommands blocked from an agent's shell | none |
| `run` | `end` ends a run | `end` yes; all subcommands blocked from an agent's shell | none |
| `audit` | Read-only export or verification | yes (from an agent's shell) | none |
| `policy` | Keys, signing, trust | yes (from an agent's shell) | none |
| `backup` | Writes or restores archives | yes (from an agent's shell) | none |
| `gc` | Deletes old runs and cache; `--shred` destroys keys | yes (from an agent's shell) | none |
| `daemon` | Serves a local API | yes (from an agent's shell) | none |
| `workspace` | Maps linked repositories | no | none |

## Setup and configuration

### `unknot init`

Run `unknot init` in a terminal or `/unknot:init` in Claude Code before the first assessment. Init detects build, test and lint commands from `package.json`, Python, Go, Cargo, Maven, Gradle and Makefile projects by reading files. It creates `.unknot/`, writes `.unknot/config.proposed.yaml` with `mode: plan`, and records a `config.proposed` ledger event. After init, `map`, `diagnose`, `decompose` and `explain` need no approval. Init says what `.unknot/` is for and whether git already ignores it. Flag `--json` returns the proposal, detected commands, and `state_dir: { path, ignored, exclude_line }`.

### `unknot config show | diff | accept [--passkey --as <approver>]`

- `show`: effective configuration, digest, acceptance state, notice, sources, org policy bundles and adjustments. Always JSON.
- `diff`: prints the current file and the proposal (or, with no proposal, the current file) for review.
- `accept` (human): prints the proposal, asks you to type its mode, then moves `config.proposed.yaml` to `config.yaml` and records its digest and text as accepted. `--detected-only` leaves out the lines inferred from repository guidance. `diff` labels every changed line with its source (`detected: <file>:<line>`, `guidance: <file>:<line> "<sentence>"`, `default`). Run it again after any hand edit of `config.yaml`; until then only tightening edits apply. See [configuration.md](configuration.md).
- `accept --passkey --as <approver>` (#647): instead of a terminal and the typed mode, an approver with a passkey in the configuration *already accepted* confirms on Unknot's local page, which shows the diff, the mode and the full text. The agent may start it. A proposal cannot bring the passkey that accepts it, so the first acceptance stays in a terminal. Exactly the text that was signed is written and accepted, and the `config.accepted` event carries the approver, the signature and the ledger head it was signed at.

### `unknot setup [--as <name>] [--key] [--roles r1,r2]` (human)

The one-time setup (#647), in a terminal. If the project has no configuration it runs `unknot init` first. It registers you as an approver: a passkey by default (the same page as `keys passkey`), or an Ed25519 key with `--key` (prompted passphrase, as `keys generate`). It writes you into `config.proposed.yaml` with every role the approval rules name (`--roles` to choose). It keeps roles already under your name but replaces any key or passkey there (anyone could have written one into the proposal), and warns about any other approver the proposal adds. Then it runs `config accept`, where you review the proposal and type its mode. `--as` defaults to your login name. Afterwards, with a passkey, every later approval can be started from the agent harness with `--passkey`.

### `unknot keys generate <name>` (human)

Prompts for a passphrase twice (minimum 8 characters), writes an Ed25519 key pair under `$UNKNOT_HOME/approvers/` (private key encrypted, mode 0600), and prints the `approvers:` block to paste into the config. The name must match `^[A-Za-z0-9._-]{1,64}$`.

### `unknot keys passkey <name>` (human)

Registers a passkey (Touch ID, Windows Hello or a security key) as approver `<name>`'s credential (#647). It opens a one-shot page on `http://localhost:<port>`, where the browser creates an ES256 or Ed25519 credential with user verification required. It then prints the `approvers:` block (`passkey: { credential_id, public_key, alg }`) to add to the config, and keeps a copy under `$UNKNOT_HOME/approvers/<name>.passkey.json`. Registration takes an interactive terminal: a credential an agent registered (a virtual authenticator in a browser it drives) would let it approve. An approver may have a key, a passkey or both.

### `unknot policy keygen <name> | sign <file> --key <name> | trust <dir> --key <name> | verify <dir> | effective`

Organization policy bundles. `keygen` and `sign` are human-only (passphrase at least 12 characters). `verify` exits 1 if the signature or content is invalid. `effective` prints the effective config and what org policy changed; accepts `--json`. See [configuration.md](configuration.md#organization-policy).

### `unknot cli status | install | uninstall [--dir <dir>]`

Reaches the CLI from a normal terminal. `status` prints the CLI path, the launcher location and whether its directory is on `PATH`. `install` (human) writes a small launcher (default `~/.local/bin/unknot`) that runs the newest installed plugin version, or the checkout it was installed from, with the same arguments, stdio and exit code; it refuses to overwrite a file it did not write. `uninstall` (human) removes it only if unknot wrote it. On Windows both print instructions instead.

### `unknot doctor`

Checks the Node version, OS sandbox, git, python3, helm, kustomize, terraform, tofu, semgrep and gitleaks; and, in an initialised project, config acceptance, the effective config, org policy signatures, the ledger chain and signatures, the CLI path, launcher and `PATH`, registered approvers, adapters and the hook error log. With `approvals.via: forge` or `both`: that the remote is on github.com, that the default branch requires pull request reviews and code-owner review (failures), whether `approvals.forge.repository` is set and is the remote, whether `approvals.forge.agent_accounts` is set, and whether any agent account can push to it without a review (all failures), and warns when the `gh` binary or a directory above it is writable by the current user. Each detected language with a SCIP indexer-table row gets an indexer line; one without its project marker says which marker is needed. Prints `ok`, warning, failure or info lines. Exit 1 if any check failed. Missing optional tools are warnings or info, not failures. A missing OS sandbox is a warning in `observe` and `plan` and a failure (`os sandbox required`) in `assist`, `governed` and `campaign`, unless a person set `security.require_os_sandbox: false`. Flag: `--json`.

## Understanding the system

### `unknot map [scope...]`

Builds or refreshes the graph. Scope arguments are path prefixes. Scopes accumulate: the project records the scopes it has mapped, and `unknot map B` after `unknot map A` maps both, so edges between them stay (unchanged files come from the cache, so the kept scopes cost little). `unknot map` with no scope maps the whole repository and records that; a scoped map after it still covers the whole repository. `--replace` maps exactly the given scopes and says which earlier ones it dropped. A recorded scope that no longer exists on disk is dropped with a notice. The output, `--json` (`scope`) and `unknot status` name the scopes the graph covers. Unchanged files are served from a cache keyed by content, adapter version and config digest. When nothing changed since the last complete map, the result is reused: the first line says `Unchanged since the last map: reused generation N from <time>`, and `--json` has `unchanged: true`, `generated_at`, and counts of this run (nothing extracted or re-linked). `--full` skips that shortcut and every cache and builds a cold generation, saying `Full rebuild` (`full: true` in `--json`); `.unknot/` decisions, history and approvals are kept.

| Flag | Meaning |
|---|---|
| `--adapter a,b` | Run only these adapters. An id no adapter has is refused (`UK_CONFIG_INVALID`, listing the ids) and nothing is mapped. |
| `--replace` | Map only the given scopes and forget the earlier ones. |
| `--no-history` | Skip git history (co-change facts); decompose then reports co-change as `unmeasured`. |
| `--json` | Summary as JSON. |

The output reports the current mode as `reused`, `incremental` (refreshing an existing graph), or `full` (the first map or `--full`). It also says whether the run used SQLite staging. The JSON summary exposes both as `mode` and `staged`. See [map configuration](configuration.md#map) for the staging thresholds.

Prints file, node and edge counts, cache use, history size, adapters that were unavailable, and any extraction failures (a partial map says `PARTIAL`). Files whose content does not parse (malformed YAML or JSON) are listed as `Unparsed input` (`unparsed` and `unparsed_count` in `--json`) and do not make the map partial. When the history is shallow, too short for co-change (fewer commits than `decomposition.min_shared_commits`) or absent, it says so on stderr with the fix, and `history.unmeasured` in `--json` holds the reason.

If Git hits missing promisor objects in a partial clone, the history summary reports `commits_listed` and `commits_unreadable`. The latter counts commits for which the offline scan returned no complete diff. Co-change stays unmeasured when the scan fails. Remove the remote's partial clone filter (for example, `git config --unset remote.origin.partialCloneFilter`) and run `git fetch --refetch`, or clone again with full blobs. Run `map` again after the fetch.

### `unknot import dependencies <manifest.json> [--json]`

Add module dependencies from a local analyzer to the mapped graph. Inspect their source locations and producers with `unknot graph edges IMPORTS --evidence --json`. Imported edges appear in cycle, diagnosis and decomposition queries. [Manifest format and example](runtime-evidence.md#external-module-dependencies)

### `unknot import runtime <file> [--source <label>] [--json]`

Loads a table of call volumes, p95 latency and error rates (CSV or JSON, columns `caller, callee, operation, count, p95_ms, error_rate, window`) as runtime evidence for `decompose`. Each caller and callee is matched onto a module, symbol, route or service node; the matched rows become `RUNTIME_CALLS` edges carrying their window, source and import time, and the command re-maps so the graph holds them. It prints the matched and unmatched counts and the first 20 unmatched rows with the reason. The same file imported again is unchanged; a different file with the same `--source` replaces the earlier import. The file must be inside the repository, outside `.unknot/`, and not a credential path. A malformed row refuses the whole file. The format, matching rules and an export recipe are in [runtime-evidence.md](runtime-evidence.md#import-table-call-volumes-latency-and-errors). `--json` prints the summary.

A CSV or JSON export with a `table` field loads table hit counts and endpoint-to-table observations for data coupling and decomposition. [Table usage format and examples](runtime-evidence.md#import-table-usage)

### `unknot import deliveries <file> [--source <label>] [--environment <name>]`

Loads delivery history (a JSON array, JSON Lines or CSV with a header; one row per deployment with the columns `unit, deployed_at, status, environment, commit, committed_at, release, code_root`) as delivery evidence for `decompose`. Only rows of one environment count (`--environment`, default `production`); statuses that are not deployments and rows of other environments are skipped and counted. Each unit becomes a `deployable` node carrying its deployments, deploys per week, change failure rate and lead times with their window and expiry, and units sharing a `release` id get a `RELEASED_WITH` edge; the command re-maps so the graph holds them, and prints which units' code roots hold modules and which do not. The same file imported again is unchanged; a different file with the same `--source` replaces the earlier import. The file must be inside the repository, outside `.unknot/`, and not a credential path. A malformed row refuses the whole file. The format and conversion recipes are in [runtime-evidence.md](runtime-evidence.md#delivery-history-how-often-each-unit-deploys-and-with-what). `--json` prints the summary.

### `unknot import coverage <file>`

`unknot import coverage <file> [--commit <full SHA>] [--source <label>]` reads LCOV, Cobertura or JaCoCo XML after a map. Supply the tested revision for a CI export. An omitted revision uses the local HEAD at import. Use repository-relative paths or Cobertura source roots that identify mapped modules in this checkout. JaCoCo package and source-file names must identify exactly one mapped path across all source roots. A JaCoCo line counts as covered when at least one instruction ran. The summary counts missing and ambiguous paths as unmatched. Repeated entries for one line count once, and any positive hit marks that line covered.

When a refactor targets a file with unexecuted lines in a current coverage import, `plan` proposes a characterization-test slice as a prerequisite. It names the affected files and prefers tests already linked to them in the map. An expired report, a report for another revision, or a file absent from the report adds no prerequisite.

The latest report replaces the previous report. `explain <F-id>` shows the covered share of executable lines in the reported files in scope, how many files supplied data, the source and age. A report for another commit or past its 30-day expiry is marked stale. Reimporting identical data for the same source and revision preserves its age. Imported observations are advisory. Verification of changed lines is tracked in #231.

### `unknot upgrade assess --target <tfm>`

Run `unknot map` on the solution, then `unknot upgrade assess --target net8.0`. Use `--json` for the versioned report. The command reads the stored map offline. It accepts modern .NET targets such as `net8.0` and `net10.0-windows`. Each project lists its manifest, SDK or legacy style, declared framework values and package references. Each declaration carries its source line. A missing declaration has unknown value. Conditional declarations are listed as written.

API entries give a migration hint, evidence tier, and the file and line of each reference. For example, a classic `HttpContext.Current` use and its `using System.Web;` import appear together. Importing that namespace alone warrants review because it also contains portable APIs. The versioned rules cover classic ASP.NET, Windows Workflow Foundation, COM+, .NET Remoting, WCF server hosting and application-domain creation. [Microsoft porting guide](https://learn.microsoft.com/en-us/dotnet/core/porting/net-framework-tech-unavailable), [ASP.NET migration guidance](https://learn.microsoft.com/en-us/aspnet/core/migration/fx-to-core/inc/systemweb-adapters)

The assessment reads declarations from mapped `.csproj` files and the nearest mapped `Directory.Build.props`, `Directory.Build.targets` and `Directory.Packages.props` for each project. Shared declarations carry their original path and line. A versionless package reference uses a central version when central management is explicitly enabled and exactly one unconditional declaration identifies the version. Conditional versions and custom imports leave the version unresolved. C# references come from mapped modules, including explicitly linked source files. Generated C# files named by literal project `Compile` items can contribute lexical API evidence. The report labels these locations as generated. Vendored files, MSBuild import evaluation and cross-file aliases are outside this assessment. Overall project compatibility remains `unknown`. A scoped map yields a scoped inventory. Re-run `map` after editing the solution.

An assessment saves its target, project references and blocker summaries in the local store. After a whole-repository map and assessment, run `unknot plan --from-upgrade` to create one retarget slice per project. The planner uses the most recently assessed target, or an earlier assessment selected with `--target net8.0`.

To check direct package references, supply a repository-relative local JSON export with `--package-metadata metadata.json`. Each row describes one exact NuGet package version and lists the framework monikers of all its managed reference or library assets. For example, an exporter inspecting the managed asset groups of a package can produce this document.

```json
{
  "schema_version": 1,
  "packages": [
    { "id": "Legacy.Widget", "version": "1.2.3", "asset_frameworks": ["net48"] },
    { "id": "Portable.Widget", "version": "2.0.0", "asset_frameworks": ["netstandard2.0"] }
  ]
}
```

For target `net8.0`, the first package produces a blocker with the declaration line and the corresponding JSON pointer. The second has a compatible managed asset. The comparison covers base .NET versions, .NET Standard, .NET Core, and explicit platform versions. An unrecognised framework, an ambiguous platform default, missing metadata, or an unresolved package version leaves the answer unknown unless another listed asset establishes compatibility. The report records the export's SHA-256. NuGet fallback, runtime behavior, native assets and transitive dependencies still require restore, build and test evidence. [NuGet framework compatibility](https://learn.microsoft.com/en-us/dotnet/standard/library-guidance/nuget-package-compatibility-rules), [NuGet fallback warning](https://learn.microsoft.com/en-us/nuget/reference/errors-and-warnings/nu1701)

### `unknot diagnose [scope...]`

Runs the detectors, ranks open findings, and reconciles them with earlier runs (a finding no longer seen is marked resolved).

| Flag | Meaning |
|---|---|
| `--objective "text"` | Boosts findings in categories the objective mentions (for example "database", "deployment coupling", "monolith"). |
| `--format sarif` | Emit SARIF 2.1.0. The SARIF default and maximum are 5,000 ranked results. `runs[0].properties.omittedResults` counts all omitted findings. Its `unlocatedResults` subset counts findings with no matching file in the checkout. Use JSON to inspect these findings. The quality gate evaluates every finding before export. |
| `--only a,b` | Run only these detectors. |
| `--hotspots` | Show scoped modules above the change-frequency knee, by commits × complexity, with their complexity, its trend, their most changed functions and their open finding IDs. Accepts text or JSON. |
| `--limit N` | Rows to show (default 25). |
| `--json` | Stats, detector errors and findings (the document below). |
| `--baseline <ref>` | Report only the findings the tree adds to that base: maps the tree, checks the base commit out in a detached worktree outside the project, maps it into a store of its own for the run, seeded with the project's extraction cache so files the base shares with the tree are not read again, and lists the tree's open findings whose fingerprint (kind and subject) the base does not have. The project's findings and decisions are not touched by the base; a finding suppressed or accepted in the project is never new, and a named `--objective` folds no new finding out of the list. No model and no network: Git LFS files stay pointer files in the base. The base sees the project's imported runtime, database and delivery evidence; a base from before the project's directory existed has no findings. Limit: an uncommitted SCIP index describes the tree only, so the base is read lexically and findings that rest on semantic edges can show as new. |
| `--fail-on new:<severity>` | With `--baseline`: exit 1 when a new finding has this severity or higher (`low` < `medium` < `high`). |

Long-function findings with a supported parser can suggest a helper with an inclusive line range, named inputs and one output. For example, a pair of assignments that compute a subtotal might yield lines 6–7, inputs `price` and `quantity`, and output `subtotal`. Run `unknot explain <F-id>` to see the reasoning. JSON records the proposal or the reason it was withheld in `measurements["function.extraction"]`. Suggestions are advisory. Applying changes and verifying them are separate operations.

Detector problems are listed, not hidden.

Findings rank by priority × √(1 + impact), multiplied by any objective category boost and detector calibration weight. An infrastructure or supply-chain finding (`security.unpinned-build-inputs`, `security.privilege-sprawl`) whose every path lies under `examples/` or `samples/` ranks at half, below the same finding on deployed configuration. One whose every path is test input is not reported: a census test path (`test/`, `tests/`, `e2e/`, `*.test.*` and the rest) or a file under `testdata/` (also `test-data/`, `test_data/`), `fixtures/` or `testing-manifests/`, as code detectors skip test code. The summary line says how many such files were skipped (`stats.test_input_skipped` in JSON). Ties go to larger impact, then finding ID. The per-kind cap limits how many findings of each kind appear in the first group, with overflow following in rank order. A named objective groups findings by relevance while preserving the order within each relevance group.

The analysis report lists metrics that ran for each language and metrics missing across the language. When individual files lack a module fact or an applicable metric, JSON lists them under `analysis.languages[].file_gaps` and includes that language in `analysis.unavailable`. The table shows up to five affected paths per language. Run `unknot map` to refresh coverage from a map made by an older version.

A finding's severity is `diagnose.severity` of its kind, else of its category, else `medium` (see [configuration.md](configuration.md#diagnose)): by default cycles and hubs are `high`, security findings `high`, `local` (code-level) findings `low`. A base that cannot be mapped (not a commit of the repository, or its map fails) exits 5 with `UK_BASELINE_INVALID` and the reason, so a gate tells it from new findings.

With `--hotspots`, Unknot sorts non-test modules in scope by their non-bulk commit counts. The knee is the point farthest below the straight line connecting the busiest and quietest files. It reports files strictly above that count, keeping ties together. Two distinct counts select the busier group. A flat curve or a curve with no knee yields an empty list. Missing history is reported as unmeasured. The selected files are then ordered by commits × complexity (CodeScene-style hotspots), with ties going to more commits. Complexity is indentation complexity: the leading whitespace of each line in indents (four spaces or a tab), summed over the file as it is now; an unreadable file has `null`. In JSON, `hotspots` includes `measured`, the exclusive `cutoff` in commits, `total`, and `files` with their paths, commit counts, `complexity`, `complexity_trend` (the net change of that complexity made by the window's counted commits, positive when it grew, `null` when the hunks could not be read or a commit changed the file without its hunks being read), `top_functions` (up to three functions or methods with the most window commits that changed one of their lines: `name`, `line`, `commits`) and matching finding IDs. `--limit` caps the number of files. Baseline and objective filters apply to the associated findings.

`--json` prints, at `schema_version` `1.0` (a field removed or changed in meaning bumps it): `stats`, `errors` and `analysis` as before; `baseline` with `--baseline` (`ref`, `commit`, `findings` in the base, `new`, and `extraction_failures` `{tree, base}`: files that could not be read, where a finding may be missing or reported as new); `fail_on` and `failed` with `--fail-on`; and `findings`, at most `--limit`, each a finding record ([schemas/finding.schema.json](../schemas/finding.schema.json): `id`, `kind`, `evidence`, ...) plus `severity` and `location` (its first evidence `source_ref`, else the first path in its scope). Without `--baseline` the findings are every open finding of the scope, in rank order.

#### Upload findings on a pull request

In a `pull_request` job with `contents: read` and `security-events: write`, check out the project with `fetch-depth: 0` and install an Unknot CLI containing the exporter. These steps use the PR base commit and emit repository-relative source locations. The upload action computes GitHub’s primary line fingerprints from the checkout. The SARIF also carries Unknot’s stable finding fingerprints and evidence labels.

```yaml
- name: Find new architecture issues
  env:
    BASE_SHA: ${{ github.event.pull_request.base.sha }}
  run: |
    unknot init
    unknot diagnose --baseline "$BASE_SHA" --format sarif > "$RUNNER_TEMP/unknot.sarif"
- uses: github/codeql-action/upload-sarif@1bd86f2fdb4b86187fa4059f16f31a3202acc9ea # v4.39.4
  with:
    sarif_file: ${{ runner.temp }}/unknot.sarif
    category: unknot
```

To run the cycle-and-long-function fixture through Microsoft SARIF Multitool 5.9.0 during `npm test`, set `UNKNOT_SARIF_VALIDATOR` to its executable path. To validate another report, inspect the validator output for errors.

```sh
sarif validate unknot.sarif --rule-kind Ghas --level 'Note;Warning;Error' --output validation.sarif
jq -e 'all(.runs[].results[]?; .level != "error")' validation.sarif
```

### `unknot explain <F-id>`

By default, prints the ten questions as readable headings, with evidence locations as `path:line`, followed by alternatives and the supporting pattern-fit, priority and measurement details. `--json` keeps the full JSON record keyed by `1_what`, `2_evidence` (each item with provenance), `3_why_accidental`, `4_smallest_simplification`, `5_invariants`, `6_what_could_fail`, `7_verification`, `8_recovery`, `9_approvers`, `10_uncertainty`; plus alternatives, pattern fit, priority factors, measurements, thresholds and earlier decisions.

For C#, Java and Kotlin dependency cycles, advice focuses on type and build boundaries. When possible, the example follows real dependency edges across directories or namespaces. Terminal evidence lines cite a shared provenance list, and JSON retains each evidence item's source details. Run `unknot diagnose` to refresh findings recorded by an older version.

### `unknot decompose [scope...]`, `decompose list`, `decompose show <DEC-id>`, `decompose prune`

See [decomposition.md](decomposition.md). Scope entries are paths, globs, `ns:<namespace>` or `seed:<module or type>~N`, as for every command; a scope that matches nothing writes no records and says so. A candidate that comes back unchanged (same target, drivers and members) keeps its DEC id. Text output lists actionable records and counts the retained (T0) ones; `--json` lists all. `list [--treatment <T>]` shows the saved records, or those with one treatment (stale when the graph changed since; superseded, with the reason, when an older version wrote it or a later run replaced it); `prune [--dry-run]` removes the superseded records and says which, keeping any that a campaign or slice references; `show` prints one with its metrics, evidence, rejections and readiness table. Sizes in `list`, `show` and `--summary` count files. The run summary reports top-level recommendation counts and lists drill-down counts separately.

| Flag | Meaning |
|---|---|
| `--target backend\|frontend\|auto` | Default `auto`: backend if there are at least two non-frontend modules, frontend if at least two frontend modules. |
| `--driver <id>` | Record a driver for this run. Repeatable. Drivers in `decomposition.drivers` are always included. Run `unknot decompose --help` for the valid IDs. An unknown ID fails with `UK_USAGE` before analysis. |
| `--driver-source <id>=<url or document>`, `--driver-quote <id>="<sentence>"` | Where the person's driver comes from, recorded as `driver_provenance`. Repeatable, one per driver; without `<id>=` the value applies to every `--driver` on the command line. A rerun carries a source and driver-specific quote forward for the same driver, noted as `carried_from`. A quote repeated across drivers is flagged as unspecific. |
| `--drivers-file <json>` | Drivers with their `source` and `quote` in a small file: `[{"driver": "<id>", "source": "...", "quote": "..."}]` or `{"<id>": {...}}`. Flags override the file. |
| `--summary` | One line per candidate: id, name, size, treatment, confidence, and why the next more invasive treatment was rejected. The text shows actionable candidates and a count of retained ones; `--summary --json` lists all. |
| `--dry-run` | Compute and print; write no records and allocate no ids. |
| `--json`, `--full` | JSON summary, including pairwise co-change when measured. `--full` adds per-recommendation details and candidate IDs. |

### `unknot decompose compare <scenario.json> [--json]`

Preview a move between two saved groups from one decomposition run. Each group gets before, after and delta values for incoming imports, outgoing imports, shared table writers and cohesion. [Scenario format and evidence](decomposition.md#compare-a-proposed-move)

### `unknot decompose compare --context-map <file> [--json]`

Score saved candidates from the latest decomposition against declared contexts by file overlap. The report shows the best matches, unmatched contexts and candidates spanning several contexts. [Context map format and scoring](decomposition.md#compare-with-a-declared-context-map)

### `unknot decompose workflows <manifest.json> [--json]`

Show the observed crossings between saved decomposition groups for each workflow sample. The report includes the source, observation window, graph generation, and the position of each crossing or gap. [Workflow manifest and example](runtime-evidence.md#workflow-samples)

### `unknot architecture [scope...]`

Writes C4-style views, a style classification and (if the graph has one) a Structurizr DSL file to `.unknot/docs/architecture/` as Markdown. In `observe` mode it prints the pages and writes nothing. Flags: `--out <dir>` (inside the repository, not a credential path), `--max-nodes N` (default 60), `--container <id>`, `--json`. Fails with `UK_BASELINE_INVALID` if the graph is empty.

`unknot-components.md` draws the largest container (or `--container`) as components with import-weighted relationships. The components are the first reading that gives 10 to 40 with none holding half the modules on a large container (500 modules or more), or 2 to 40 on a smaller one: declared projects or packages, then directories (deepened until there are enough), then a Leiden partition of the module import graph, the community detection `decompose` uses, at resolution 1, 2 or 4. When none fits, the view shows the directories and says so. A partition component is named by the directory most of its modules share. `unknot-dsm.md` is the dependency structure matrix of those components: the cell in row i, column j counts the imports from i into j, components are ordered by level (level 0 depends on no other component), and counts above the diagonal, in bold, are back edges inside a cyclic block. JSON has it under `dsm`: `components` (name, modules, level, cyclic, members), `matrix`, `total`, `back_edges` and `cyclic_blocks`.

`unknot-events.md` lists the events and their publishing and handling modules. The catalogue includes every event in scope and is available under `events.rows` in JSON. Use `unknot graph nodes event` to list event nodes and `unknot graph node event:OrderPlaced` to read the incoming edges for an event.

`unknot architecture --baseline <ref> [--out <dir>] [--json]` maps the tree, then writes `unknot-delta.md` instead of the views: modules, module-to-module dependencies, edge counts by type, import cycles (as `graph cycles` lists them) and exported API added or removed since `<ref>`. The base is the stored graph when the last map was a clean, whole, error-free map of that commit with the same config; otherwise `<ref>` is mapped in a scratch worktree and store, as for `diagnose --baseline`. JSON: `baseline` (`ref`, `commit`, `graph`: `stored` or `mapped`), `modules`, `dependencies`, `edges`, `cycles` (`introduced`, `removed`), `api`, `sizes`, `written`. It takes no scope. A ref that is not a commit, or a base that cannot be mapped, fails with `UK_BASELINE_INVALID`.

`unknot architecture --metrics [--history N] [--json]` adds structure metrics of the whole graph (it takes no scope) to the run, computed over IMPORTS between source modules (not tests, and only files with a language): `propagation_cost` (MacCormack, Rusnak & Baldwin 2006: the density of the transitive closure, self included, i.e. the mean share of modules one module reaches); `core` (the largest import cycle, size and share) and `classes` (Baldwin et al. 2014, "Hidden Structure": modules in the core, shared, control and periphery quadrants of visibility fan-in and fan-out against the core's; null when there is no cycle); `cycles` (groups, modules and lines in import cycles, and their shares); `main_sequence` (Martin's D = abs(A + I - 1) per package, a package being a directory, A the share of abstract types and I the instability between packages; `mean_distance` and `by_package`, packages without a type or a cross-package import left out); and `modularity.q` (Newman-Girvan Q of the directory partition of the undirected import graph). The closure is exact (bitsets over the condensed graph, built a chunk of modules at a time within 64 MB); above 2e9 word operations it is estimated by BFS from 1,000 evenly spaced modules and `propagation_method` says so. `--history N` adds N commits spread evenly over the first-parent history before `HEAD`, newest first, each read from the stored graph when that is the commit's, else mapped in a scratch worktree as for `--baseline`. JSON: `metrics.head` and `metrics.history[]`, each with `commit`, `date`, `graph` (`stored` or `mapped`) and the metrics; the text output prints them as a table. `timings.metrics` is the time the head's metrics took.

The style report identifies a monolith when one deployable owns a majority of the application's source modules. It reports a modular monolith when import evidence shows low coupling across internal packages or directories. .NET test runners and repository tools are excluded from the deployable count. MVVM requires project evidence of a framework such as WPF, Avalonia or the MVVM Toolkit, alongside views and view models.

Compose services count as deployables when they have a repository-relative build context or a variable build context, or run an image explicitly built by the repository. Image evidence comes from local Compose build tags and literal tags in GitHub Actions `docker/build-push-action` steps that publish. Other Compose services appear as external dependencies in the container view. Batch detection reads application jobs, including literal Celery beat entries in `CELERY_BEAT_SCHEDULE` or `app.conf.beat_schedule`. Linter rules, tooling directories and CI jobs are excluded from batch evidence.

### `unknot architecture rules propose [--json]`

Proposes architecture rules from the mapped graph and writes them under `architecture.rules` in `.unknot/config.proposed.yaml`. If no proposal exists, it starts from the accepted configuration, or the `init` template when nothing is accepted. The components are those of the component view, taken over every application module. They come from declared projects or directories, never the import partition, so each has a path selector. Glob characters and an `ns:` or `seed:` prefix in a directory name are written so they match literally (`app/[[]id[]]/**` for `app/[id]`). Each selector is read back as the rules will read it; a component whose selector does not select exactly its own application modules is left out of the rules and listed under `skipped`. Levels are computed over the same dependencies the rules check (imports, calls, inheritance and the rest, with a test beside the code counting for its directory), so the code as it stands breaks neither rule. `component-levels` is a `layers` rule with one layer per DSM level, top first. `component-cycles` is a `cycles-free` rule over the components, with each cyclic block as one slice. The output lists each component with its level and selector, and the number of current dependencies that break the rules. Those are what `rules freeze` would record. The proposal is recorded in the ledger as a `config.proposed` event. Nothing is accepted; a person runs `unknot config accept`.

### `unknot architecture rules freeze`

Maps the current tree and writes the violations of `architecture.rules` to `.unknot/architecture-baseline.json` in a deterministic order. Run in plan mode or above. Review and commit the file. Subsequent diagnoses mark the recorded dependencies as `baselined`, including after line numbers move. The comparison with `--baseline <ref> --fail-on new:<severity>` excludes them. A slice with architecture rules gets an `architecture-rules` obligation. Verification maps the approved baseline and the staged patch in disposable storage. A dependency passes when its fingerprint is frozen and the edge was present on the approved baseline. The verifier reports the rule id and endpoints of any new violation. With an existing freeze file, `apply finish` stages the removal of resolved entries before hashing the patch. The source change and its baseline reduction are reviewed together. Re-run the freeze command outside a slice to refresh the file after a deliberate change to the intended architecture.

### `unknot database [scope...]`, `unknot infrastructure [scope...]`, `unknot security [scope | slice-id]`

Read-only reports built from the graph. `database`: engines, migrations by framework, tables and writers, shared-writer tables, hazardous migrations (destructive, rewriting a table, or taking an exclusive lock on a table they did not create; destructive first) with lock forecasts, the migrations without a down script, catalog evidence age, and required invariants (listed as declared or missing; Unknot never invents one). `infrastructure`: declared resources, state backends, imported plans, drift, public exposure, IAM wildcards, and which layers of the state hierarchy are present. `security`: the threat checklist from spec §16.1 with evidence or "none in graph", secret findings (kind and location only), privilege paths, trust boundaries; given a slice id, also that slice's security delta. All accept `--json`.

### `unknot graph stats | nodes [type] | node <id> | edges | cycles | hubs | neighbourhood | export | slice`

Queries the graph. Flag `--limit N` (default 50) applies to every listing; a flag that needs a value and has none is an error. `--json` for all but `stats` and `node`, which always print JSON. `node` includes provenance of each fact. Wherever an id is expected a module path works (`src/x.cs` for `module:src/x.cs`).

- `nodes [TYPE] [--type T[,T2]] [--name text] [--path glob]`: nodes of the given types (a positional type and `--type` together), whose id or name contains `--name`, or whose path matches `--path`.
- `edges [TYPE] [--type T[,T2]] [--from <selector>] [--to <selector>]`: edges filtered by type, source and target. A selector is a node id, a path, a glob (`src/Orders/**`), a namespace (`Shop.Orders` or `ns:Shop.Orders`) or a declared type; one that matches no node is an error. At most `--limit` rows print, and the output says when more match.
- `edges CO_CHANGES --json` includes `shared` (shared commits) and `degree` (coupling degree) on each retained file-pair edge.
- `cycles [EDGE] [--no-tests] [scope...]`: strongly connected components over one edge type (default `IMPORTS`), computed on the in-scope subgraph. `--no-tests` removes mapped test code and its edges before finding components. Components are listed largest first, with ties ordered by first member ID. `--limit` caps the number of components. Every member is listed, followed by its elementary cycles (shortest first, capped by `--max-cycles`), and the edges to cut (a small greedy set whose removal leaves no cycle, declared-only edges first). An edge held only by an injected member that is never used is marked `(declared only: <module> member <Name> is never used)`. A member that is not private stays marked only if no other file reaches its name (member access on a receiver of the declaring type, a related type or no declared type, initializer, pattern, quoted name; a bare name when it is no type and the language allows one); the edge records `member_visibility`. `diagnose` reports each such edge as `code.unused-injected-member` (remove the member), ranked higher when the edge closes cycles of a component. `--json` is a list of `{size, members, cycles, cycles_truncated, cut}`. A component that spans build units whose build refuses a cycle between them (.NET projects, Maven and Gradle modules, crates, Go packages: `acyclicUnits` in the language table) cannot be built as it stands, so one of its edges is an analysis artifact or the code does not build. It carries `impossible_by_build: true`, `build_units` and `closing_edges`: the edges between units that go against the declared references, each with its `reason` (`B references A`: the edge would close a cycle the build refuses; `A does not reference B`), or, where the units' references are not read completely (Go packages, Maven and Gradle modules, a .NET project with an unresolved reference), every edge between them, without a reason. Both `map` and `graph cycles` print a warning on stderr naming the units and those edges, and a `module.dependency-cycle` finding on such a component says so in its uncertainty. When the declared references themselves run both ways (a Cargo dev-dependency), the build allows the cycle and it is not marked. A file of a unit whose project file could not be read decides nothing, a linked file counts for the project nearest to it, and a component inside one unit, or in a language whose build allows unit cycles (JavaScript workspaces), is not marked.
- `hubs [EDGE] [--type T1,T2] [--within] [--no-tests] [scope...]`: top fan-in and fan-out over the union of the edge types (default `IMPORTS`). Only in-scope modules are ranked. Counts include neighbours outside scope unless `--within` is set. Files of a partial type share one row, identified by its first member ID, and count distinct neighbouring files outside their own group. `--no-tests` excludes test modules from both rankings and counts. Pure JavaScript, TypeScript and Python re-export barrels are left out of the rankings and diagnose hub findings. Imports through them count toward the modules supplying the imported names, or toward all reachable re-export targets when names cannot be traced. A chain with no terminal target retains the dependency on the original barrel in coupling analysis. JSON reports `barrels_collapsed` for the scope. The original imports are available through `graph edges`, and barrel module nodes have `barrel: true`. `decomposition.shared_kernel` excludes configured modules from both rankings and counts. The exclusion total is scoped to the ranked modules, and selectors that match no mapped module produce notices. With an empty shared kernel, whole-repository import rankings are cached for the mapped generation.
- `neighbourhood <id|path|TypeName> [--depth N] [--type T,...]`: the subgraph around a node, depth 1 to 3 (default 1).
- `export [--format graphml|dot|csv] [--level module|component] [--type T,...] [--out file] [scope...]`: the graph for tools built to explore large graphs (Gephi, yEd, Graphviz, pandas), written to stdout or `--out`, streamed row by row. `--format` defaults to `graphml`. `--level module` (the default) writes every stored node and edge, so its counts equal `graph stats`; nodes carry `type`, `label` (the display name), `path` and `evidence` (the evidence label), edges `type`, `evidence` and `weight` (call or import count, else 1). `--level component` folds modules into directories within their container, at most four levels below its root (fewer when four would make more than 500 components), as the architecture component view groups them. Code nodes count for their module; edges between two components become one edge whose `type` lists the edge types it stands for, `weight` sums theirs and `evidence` tallies their labels (`corroborated:12 inferred:3`); edges inside a component are dropped, and nodes in no module (tables, dependencies, path-less constants) are left out, with a count on stderr. Components carry `container`, `modules` and an evidence tally. `--type` keeps the listed edge types; a scope keeps the nodes it selects and the edges between them. CSV is one table, `kind` saying `node` (with `id`) or `edge` (with `source` and `target`); a cell that would start a spreadsheet formula starts with `'`. stderr ends with the counts written.
- `slice [<route|job|handler>] [--depth N]`: the modules and tables one entry point reaches. The entry is an endpoint (`GET /api/items`; a method falls back to an `ANY` route on the same path), a route, a job, an event or queue, or a handler's id or path. The walk starts at its handlers (the functions that expose an endpoint, the URL table only when nothing finer does; a job's function; a channel's consumers; never test code) and follows `CALLS`, `REFERENCES` and `IMPORTS` out to `--depth` hops (default 3, at most 6). A node used by more than 50 distinct callers or importers is listed as a hub and not walked through. Tables come from the `QUERIES`/`MUTATES` (and `READS`/`WRITES`) edges of the modules reached, so they are module-level. Each module carries its hop count, the edge type that reached it and the weakest label on the path. With no entry, the use-case × table matrix over every entry point with code behind it; `--json` gives each row's cells as `R`, `W` or `RW`. Decompose reports, per candidate, `boundary.use_cases` (entry points reaching it) and `boundary.use_case_affinity` (the mean share of those entry points' reached modules inside it); neither is used in scoring yet.

Python AST analysis recognizes re-export-only files such as a package `__init__.py` containing `from .module import *` or `from .module import Name as Name`. A module docstring and a literal `__all__` list or tuple can accompany the re-exports. Files with their own definitions stay in the rankings.

Scope entries are the same everywhere: a path prefix, a glob, `ns:Namespace` or `seed:Name~N`. A scope that matches nothing prints a warning. Table cells cap at 60 characters, ids are never cut.

The MCP tools support these filters: `graph_query` lists nodes by `type`, edges by `edge_type`, or one node's edges with `id` plus `edge_type`/`direction`; results are compact unless `full: true`, default limit 50 (at most 200), and a result over about 40 KB is cut with `truncated: true` and a hint. `graph_hubs` takes `edge_types`, `scope` and `within`; `graph_neighbourhood` takes the same byte cap.

### `unknot search <text> [--regex] [--scan] [--limit N] [scope...]`

Where a string occurs in the files the map covers. Generated, vendored and credential files are excluded. Strings a dependency graph does not index (metric names, setting keys, role names, feature flags, durations) are what runbooks and alerts are made of.
- **Definitions:** exact type declarations such as `class Foo`, interfaces and records rank ahead of constants and config keys. Markdown and comments count as uses.
- **Through its constant:** a constant that holds it is followed once, to where its name is used.
- **Context:** each hit carries its kind (source, test, config, doc), module and owners.
- **Which path answered:** an exact indexed type name or an exact or prefix match on an indexed constant (see the `literals` adapter) is answered from the graph. Constants include their inferred sub-kind and available definition and use sites. Searches with no indexed match, `--regex`, or `--scan` scan the files. The output says `Answered by: graph` or `scan` and why. `unknot graph nodes constant --name <text>` lists the constants.

The MCP tool `search_text` returns the same, capped like the other graph tools.

### `unknot pattern list [--category c] [--treatment T] | show <id> | fit <id> --signals '<json>'`

Lists, shows or evaluates pattern cards against signals you supply. `fit` returns `fits`, `contraindicated`, `not_applicable` or `insufficient_evidence`, with reasons.

### `unknot status`

`unknot status <campaign> --estimate [--json]` reports a reviewer-hour range using the planned files, diff budget and risk of every slice. With five usable settled slices outside the campaign, the range also reflects local apply-to-accept elapsed time. The [estimate documentation](learning.md#campaign-effort-estimates) gives a worked example.

Mode, config acceptance, the active run, whether the graph is stale relative to `HEAD`, finding counts, campaigns, slices, blockers (blocked, `NEEDS_REPLAN`, `VERIFICATION_FAILED`), slices awaiting approval (not those `apply` would refuse on `apply.allowed_kinds` or weak evidence: they are listed with the reason under "Not offered for approval", and in `for_you.held`), open obligations and stale evidence (expired runtime facts, expired approvals). Flags: `--json`; `--read-only` opens the store read-only and writes nothing to the project (no migration, keys or `.gitignore`), as the campaign panel does.

### `unknot workspace list | map [--no-history] | graph | add <name> <path> | remove <name>`

For explicitly linked repositories in `workspace.repositories`. `add` and `remove` change only the configuration proposal, which a person accepts; `list` and `map` fail with `UK_WORKSPACE_UNACCEPTED` while the repositories are only in an unaccepted proposal. See [operations.md](operations.md). `--json` supported.

## Deciding and planning

### `unknot accept <F-id> --rationale "..."` and `unknot reject <F-id> --rationale "..." [--reason wrong|not-worth|other] [--days N]`

Record a human decision. `reject --reason` says why: `wrong` (the finding is factually not a problem, a false positive), `not-worth` (true, but not worth doing) or `other`, the default. `reject` suppresses the finding for `--days` (default `suppression.default_reject_days`, 90). Decisions are appended to `.unknot/decisions.jsonl` and feed the [learning loop](learning.md). From a terminal they are attributed to you. From Claude Code they are accepted only inside a run started by you typing `/unknot:accept F-0001 ...` (or reject) with that finding id; an agent cannot record one on its own. `--json` supported.

### `unknot plan "<objective>" [--from DEC-xxxx | --findings F-1,F-2 | --proposal file.json] [--scope a,b]`

With `--from-upgrade`, referenced projects come first. Each retarget slice depends on the slices for its direct project references. Independent projects can proceed separately. A cycle or an unresolved project reference prevents campaign creation. Each retarget declares its project file as a dependency change and carries proof obligations for the target, API compatibility, build and tests. Missing build or test commands require human evidence.

`unknot next` names the API blockers holding a retarget slice, including when it also has pending project prerequisites. After a remediation slice lands, map the committed checkout and repeat the assessment for the same target. The retarget becomes eligible once the assessment clears its blockers and the normal prerequisites and approvals are satisfied. Changed project references require a new plan.

Creates a campaign and its slices. Needs mode `plan` or higher. The runtime, not the planner, assigns each slice's risk, required approvers and proof obligations; a proposal can add obligations but not remove them. Every slice starts `AWAITING_APPROVAL`. `unknot plan show <CMP-id>` prints a campaign and its slices. `--json` supported.

A proposal slice can name a configured rewrite tool and the paths it may change. For example,
with `commands.rename_api` set to `["node", "tools/rename-api.mjs"]`, add this field to the slice:

```json
{ "transform": { "command": "rename_api", "args": ["oldName", "newName"], "scope": "src/**" } }
```

The approval prompt shows the full argument vector, the executable's SHA-256 digest, and the
digests of regular files named as individual arguments, including the script. Use repository-relative
paths for scripts in the project. The slice's usual scope and budgets also apply.
`apply start` runs the command in a fresh worktree at the approved commit, with an OS sandbox,
network disabled, and a private temporary directory inside that worktree. It copies the resulting
patch into the slice worktree after checking the changed paths. Review that patch and run
`apply finish`. A changed tool needs a new plan. `verify` reruns the command in a fresh worktree from the same commit.
If the staged patch differs, verification names the affected files. On success, the proof bundle
records both hashes and the replay verdict in `transform.json`. Earlier transform plans need a new
plan approval to include this check. Set `limits.transform_max_changed_files` in the accepted
configuration to allow larger rewrites. The line budget and all other proof obligations still apply.

For a transform that should run again when the base advances, a person can add
`--allow-transform-rebase` to a local plan approval. After a new commit, run
`unknot apply <slice> rebase`. It creates a successor slice in the same campaign and prints
its ID. The original branch, proof, and existing campaign prerequisites keep their original
slice IDs. Retrying on the same commit resumes
the same successor. The successor runs the baseline tests, pinned command, replay, and all
other obligations on the new commit.

A person can also add the flag when approving the original change. The successor can reuse
that signed change approval after verification if every changed path fits the approved scope
and the signer, role, expiry, policy, guidance, plan, and recipe still match. A change
signature issued without this flag covers its original diff. Forge reviews remain bound to
their reviewed head. A changed recipe or new verification requirement needs a fresh plan.

### `unknot next [campaign]`

Selects the smallest unblocked, highest-value slice and says why; lists other ready slices and blocked ones. A slice `unknot apply` would refuse is never selected: one whose kinds `apply.allowed_kinds` refuses is listed as `Plan-only` (`plan_only`), and one whose scope was mostly read lexically without `evidence.allow_weak` for its campaign as `Waits on evidence` (`waits_on_evidence`, with `ways_forward`). A blocked slice whose dependency is held that way gets a line `<slice> waits on <dependency> (<reason>)` (`blocked[].held_by`). `--json` supported.

### `unknot slice <id>`

A slice with its obligations, approvals, worktree, baseline and diff hash. JSON. `unknot slice show <id>` is the same. `conventions` is the slice's convention report grouped by status (`enforced`, `conflict`, `documented`, `flagged`, `default`), nearest scope first, with `note` when no repository guidance applies and `needs_reapproval` when an applicable guidance file changed since an approval ([concepts.md](concepts.md#campaigns-slices-and-the-state-machine)); a slice planned before reports existed reads `not recorded`.

`unknot slice patching [--session <id>] [--] [path...]` lists the slices in `PATCHING` with their scope and change budget (`max_changed_files`, `max_diff_lines`, `files_left`, `lines_left`), and under `held` each given path the scope holds back, with the slice, the PDP rule and the reason. `applies` is false with no slice in `PATCHING`, or when the active run belongs to a session other than `--session`; then nothing else is read, the configuration included. When a slice is `PATCHING` and the configuration or policy does not load, the error's `details.patching` lists the slices. Paths after `--` are never read as flags. It opens the project read-only; the scope guard of the mod asks it before every edit ([security-model.md](security-model.md#runs-and-when-hooks-apply)). JSON.

### `/unknot-panel` (Claude Code 2.1.287 and later)

A pane beside the chat with the mode, each campaign's slices by state, blockers, stale evidence, and the steps waiting for a person with the exact commands to type in their own terminal. It reads `unknot status --read-only --json` when opened, within seconds after an Unknot MCP tool call or `unknot` command, and every 30 seconds while open; when a read fails it shows the error beside the last good state, marked stale. It runs mid-turn and costs no turn. Display only: it never approves, attests, accepts configuration or signs a lane. In a repository without `.unknot` it says so and suggests `/unknot:init`.

## Approving, applying, verifying

### `unknot approve <slice> --role <role> --as <approver> [--stage plan|change|rollback] [--through-change] [--passkey [--timeout <minutes>]]` (human)

With `--through-change` (#647), at the plan stage, one approval covers the whole slice: it signs a delegation that names only this slice, as planned (its digest), inside its own scope, for low risk, deletion, refactor or test changes within the delegation caps. Claude applies it, and `unknot verify` accepts the change against that signature when every proof obligation passes by machine verdict. Anything a person must attest, a failing or missing proof, or a patch outside those bounds stops at `REVIEW_READY` for a normal change approval. A replanned slice is no longer covered. When the slice does not qualify (higher risk, more than one role, protected paths, delegations disabled), it approves the plan only and says why. `unknot status` suggests it for low-risk plans.

With `--passkey` (#647) the person proves themselves with their registered passkey instead of a terminal and passphrase, so the command also runs from the agent harness. An agent may start it, and the person confirms. It prints the same summary, opens a one-shot page on `http://localhost:<port>` that shows the summary and the exact signed statement, and waits (default 10 minutes, `--timeout` up to 60) for the person to confirm with Touch ID, Windows Hello or a security key. The assertion is verified before anything is recorded: it must come from the registered credential, with user presence and user verification, over this statement's digest, on Unknot's page. Declining on the page, a timeout or an answer that does not verify records nothing. `--passkey` works the same way for `approve --lane`, `lane approve` and `delegate approve`.

Shows the objective, risk, required roles, scope, commit or diff hash, policy digest and expiry. You type the slice id to confirm, then the approver key's passphrase. Records an Ed25519 signature over that binding. Stage defaults from the slice state: `plan` while awaiting approval, `change` when `REVIEW_READY`, `rollback` when `ACCEPTED`. With forge approvals it also shows, before the passphrase, the pull request reviews the change approval would accept on. When the `change` stage is fully approved the slice becomes `ACCEPTED`; in `governed` or `campaign` mode Unknot also commits in the slice worktree. It never pushes or merges. A high or critical slice cannot be approved by the person who proposed it.

### `unknot approve --lane <LN-id> --as <approver> [--role <role>] [--passkey]` (human)

Approves the changes of every slice of a lane that is `REVIEW_READY`, one change approval per slice bound to its own diff, with one confirmation and one passphrase. With `--passkey`, one passkey confirmation signs all of them: the page lists every statement, and each stored approval carries the list of statement digests the assertion signed, so each verifies on its own. Read `unknot lane review <LN-id>` first.

### `unknot lane approve <CMP-id> --as <approver> [--base <branch>] [--kinds deletion,tests] [--max-files N] [--max-lines N] [--expires 72h] [--passkey]` (human), `lane status [LN-id | CMP-id]`, `lane review <LN-id>`, `lane revoke <LN-id> --as <approver> [--reason "..."]` (human)

A lane is one signed plan approval for the low-risk slices of a campaign, from a signed base branch (`--base`, by default the branch the checkout is on; each slice must start, on a branch, from a commit in its history): low risk, one required role, no protected paths (judged by every brace alternative and the module paths a scope glob matches), and evidence apply accepts (not mostly read lexically, unless `evidence.allow_weak` lists the campaign). `approve` lists what it covers and what it leaves out, then signs it; inside it the agent applies and verifies covered slices without asking per slice (`/unknot:lane`), and `apply finish` refuses a patch that is not deletion-only or test-only within the caps (defaults: both kinds, 5 files, 60 lines, never above the configured limits). `status` shows each lane, whether it is still valid and the state of its slices; `review` prints the diffs of its slices that are ready for review. A replanned slice, a configuration change, expiry or `revoke` ends coverage. See [security-model.md](security-model.md#approvals).

### `unknot delegate approve --scope <glob> --as <approver> [--role <role>] [--base <branch>] [--campaign <CMP-id>] [--kinds deletion,refactor,tests] [--max-risk low|medium] [--max-files N] [--max-lines N] [--expires 72h] [--passkey]` (human), `delegate status [DG-id]`, `delegate revoke <DG-id> --as <approver> [--reason "..."]` (human)

A delegation is one signed approval of bounds rather than of slices (#496). `approve` shows the bounds and the open slices they cover now, then signs them; the signed bounds include the base branch (`--base`, default the branch the checkout is on; refused on a detached HEAD or an `unknot/*` branch without it), and every slice's baseline must be in that branch's history; later slices inside the bounds are covered too. Inside it the agent applies a covered slice without asking per slice, `apply finish` refuses a patch outside the scope, over the caps (defaults: 5 files, 100 lines, never above the configured limits) or of a kind not listed, and `unknot verify` accepts the change against the delegation when every proof obligation passed by a machine verdict. Anything a person must attest stops at `REVIEW_READY` for a normal `unknot approve`. `status` shows each delegation, whether it is still valid and the slices started under it. Revocation, expiry or a configuration change ends coverage, including for changes not yet accepted. See [security-model.md](security-model.md#approvals).

### `unknot apply <slice> [start | finish | rebase | replan | abandon] [--reason "..."]`

- `start` (default): needs mode `assist` or higher, no uncommitted changes to tracked files in the main checkout (untracked files and `.unknot/` are ignored), satisfied preconditions, and a fully approved plan. A plan approval is bound to the commit at `HEAD` when you approved, so a new commit between `approve` and `apply` makes it stale and you approve again. Creates the worktree and branch from the approved commit, runs `commands.test_unit` there as a baseline (it must pass; with none configured, behaviour preservation will need human attestation), and moves the slice to `PATCHING`. Edits are then confined to that worktree and the slice scope by the hooks.
- `finish`: stages the patch, enforces the diff budget, binds the diff hash, moves to `VERIFYING`. Commits made for a slice skip the repository's git hooks; its pre-commit, husky and lefthook checks are proof obligations instead ([security-model.md](security-model.md#runs-and-slices)).
- `replan --reason`: an assumption was wrong; back to planning, approvals invalidated.
- `abandon`: discards the worktree and branch.

Exit 3 with `UK_APPROVAL_REQUIRED` lists missing roles and stale approvals.

### `unknot verify <slice>`

Executes the slice's proof obligations: built-in checks (scope, diff budget, parse, secrets, cycles, API, complexity) and configured commands through the broker. Obligations that need a person are listed as waiting. If all pass the slice becomes `REVIEW_READY` and a proof bundle is written under `.unknot/runs/<run-id>/`. Every run also writes its summary (the `--json` output) to `.unknot/runs/<run-id>/verify-summary.json`, outside the bundle's manifest. Exit 0 only for `REVIEW_READY`. `--json` supported.

`unknot verify --from-ci <pull request url or number>` records the attested CI evidence of the slice whose pull request that is ([forge-approvals.md](forge-approvals.md#as-built-phase-3)). It needs `approvals.forge.ci_workflow`, a `REVIEW_READY` slice and the binding `unknot pr` posted. It downloads the evidence of the latest push run on the bound head, verifies its attestation with `gh attestation verify` and checks every certificate field itself; anything that does not hold refuses with `UK_INSUFFICIENT_EVIDENCE` (exit 3) and records nothing. A command obligation that passed in CI with the command this clone would run is recorded as passed, with actor `ci:<workflow>`; human obligations and built-in checks are never recorded from CI. Exit 1 when CI reports a failed obligation. `unknot verify --in-ci <file>` is the CI side the reusable workflow runs: it reads the plan from the head commit, runs it in the current directory and writes the evidence file. It opens no Unknot state and needs no key. Because it runs those commands without the broker's sandbox, it refuses to run outside GitHub Actions (`GITHUB_ACTIONS=true`) or in an agent session, and the shell rule refuses it from an agent.

### `unknot verify parity <manifest.json> [--json]`

Compare a harness's baseline and candidate observations against its expected case inventory. Exit 0 means the advisory report was produced, including when it contains mismatches or incomplete cases. The command works offline in a directory without initialized Unknot state. [Parity manifest and example](runtime-evidence.md#behavior-parity)

### `unknot pr <slice>` (human)

Opens a draft pull request for a verified slice (`REVIEW_READY` or `ACCEPTED`), so it is reviewed like any other change. It commits the worktree's staged change on the approved baseline and pushes it to `unknot/<slice>` on the `origin` remote (or the only remote), as your own `git push` would but with the repository's hooks off, never with force; then it runs `gh pr create --draft`. The body comes only from the latest proof bundle: the objective and the finding with its evidence, the slice's convention report (#155), what ran and passed, what failed, what was not run and why, the evidence gaps and uncertainties, the security delta and how to revert. Bundle text is quoted in code blocks as data, long sections are collapsed and secrets are redacted. The body is also written to `.unknot/runs/<run-id>/pr.md`.

Run it again after the slice is patched again: it pushes a new commit on top of the last one, updates the body with `gh pr edit`, and the body says the verification is stale until `unknot verify` runs again. Without `gh` on `PATH` or without a remote it pushes nothing and prints the `git push` and `gh pr create --draft` commands to run by hand. `gh` is only called with `pr create --draft` or `pr edit`: Unknot never merges, marks a pull request ready, approves or force-pushes. The ledger records `pr.opened` and `pr.updated`. With `approvals.via: forge` or `both` it pushes only to the pinned `approvals.forge.repository`, runs the configured `gh` (never one on `PATH`) with `--repo`, refuses a pull request URL outside that repository, and also posts the binding comment (the change binding signed with the project audit key) through `gh api --hostname github.com`, and records `forge.binding_posted`. With `approvals.forge.ci_workflow` set, the pushed commit's message ends with an `Unknot-CI:` line: the plan the evidence workflow runs (each obligation's command, or why CI does not run it).

### `unknot approvals <slice> [--stage plan|change|rollback]` (human)

Shows where a slice's approvals stand: the roles and number of approvers needed, the local approvals that count or are stale and why, and with `approvals.via: forge` or `both` (change stage) the pull request, its head and each reviewer's latest review with whether it counts or why not. It reads reviews and never writes them. A review counts when it is `APPROVED` on the current head, the head's diff against the baseline hashes to the bound diff, the posted binding still matches, the reviewer is not the author and holds the role; a review from the account `gh` acts as needs that person's local signature too ([forge-approvals.md](forge-approvals.md)). When the reviews complete the change stage of a `REVIEW_READY` slice, it shows the pull request, its base and head and each counted reviewer and role, and asks you to type the slice id; only then is it accepted as `approve` would, and each counted review is then recorded once as `approval.recorded` with `via: forge`, the review id, reviewer, reviewer id, head and binding. Human only, like `approve`. Stage defaults from the slice state, like `approve`. `--json` supported.

### `unknot attest <PO-id> --result pass|fail --note "..." --as <approver> [--passkey]` (human)

Signs a human-review obligation (for example "data owner confirms a tested restore exists"). Then run `unknot verify <slice>` again. With `--passkey` (#647) the person confirms on Unknot's local page instead of a terminal, so the agent may start it. Either way the attestation binds the ledger head it was signed at, and `audit verify` checks it.

### `unknot exec <name> [args...] [--slice <id>] [-- --flag...]`

Runs `commands.<name>` through the broker as recorded evidence: no shell, minimal environment, sandbox, output digests. Extra arguments must match `[A-Za-z0-9_./:@,+=-]+` and may not start with `--require`, `--loader` or `--import`. With `--slice`, runs in that slice's worktree. Exit 0 only on a pass. `--json` supported. Arguments that start with `--` are read as Unknot flags; put the command's own flags after `--`, for example `unknot exec build -- --no-restore`.

### `unknot rollback <slice>`

For a slice in `PATCHING`, `VERIFICATION_FAILED` or `REVIEW_READY`: marks it `ROLLED_BACK` and removes the worktree and branch. For an `ACCEPTED` slice: needs a rollback-stage approval, recovery type `revert`, and a commit whose message starts with `<slice-id>:` reachable from `HEAD`; creates `unknot/<slice>-rollback` in a new worktree with `git revert`. Nothing is pushed.

### `unknot run start <command> | end [id] | show [id]`

Hooks enforce policy only while a run is active and only in the session that started it. `/unknot:` commands normally manage this lifecycle for you. A read-only `/unknot:` run left open by an interrupted turn ends with the next message in that session. `unknot run start` keeps a run open across commands and shares its budget across them. Ending or superseding a live run from the CLI requires a human in an interactive terminal. Flags include `--slice <id>`, `--supersede`, `--outcome <text>`, and `--json`.

A standalone `unknot map` has its own budget. If another standalone command is still running, a second map reports the active run and can be retried after it finishes. If the owner process exits without closing its run, the next CLI command that opens the project for writing ends it as `abandoned` and records `run.ended` in the audit ledger. `status` and `doctor` report this recovery. `status --read-only` reports a stale active run and gives the command to end it. For interrupted runs whose owner could not be verified, including runs created before ownership was recorded, run `unknot run end <id>` in a project terminal.

## Learning

### `unknot learn report | propose`

`report` (default): product metrics, complexity outcomes and per-detector calibration. `propose`: writes threshold proposals to `config.proposed.yaml`. See [learning.md](learning.md). `report` accepts `--json`.

## State, audit and operations

### `unknot audit verify [--anchor file] | checkpoint [--out file] | export [--out file] [--after seq] [--limit N]`

`verify` (default) walks the ledger checking the hash chain, the signatures, that events are numbered without gaps, and that the chain still matches every ledger head a person signed with their approver key (checkpoints and the heads recorded in approvals, lanes and delegations, #506); exit 4 and the first broken event (or the mismatched head) if it fails. With `--anchor <checkpoint>` the checkpoint is the only trust root: it passes only if the ledger is signed under the checkpoint's key and holds the checkpoint's head at the checkpoint's position, and otherwise exits 4 naming `key`, `truncated` or `rewritten`. `checkpoint` writes the verified head hash, event count, audit public key and time as JSON (never overwriting a file), and refuses when `$UNKNOT_HOME` holds no key for the project; keep it where the agent's OS user cannot write. An empty `--anchor` is refused. It verifies against the audit public key in `$UNKNOT_HOME`; if the database copy differs it reports LEDGER UNTRUSTED and exits 4, and if there is no key in `$UNKNOT_HOME` it falls back to the database copy and names the `anchor` in the output. `unknot doctor` flags a mismatch and warns when the key is missing. `export` writes NDJSON, with a header line holding the audit public key, so an auditor can verify offline. Human-only from an agent's shell.

### `unknot backup create <file> | verify <file> | restore <file> --to <empty-dir>` `[--anchor <checkpoint>] [--passphrase-file <file>]`

Encrypted, authenticated backup of Unknot state. The project key directory is not included. The passphrase comes from the terminal or from a mode-0600 file of at least 12 characters, never from argv or the environment. `verify` exits 4 if invalid. Without `--anchor` the ledger is checked only against the backup's own manifest, and the output says so; with `--anchor`, verify and restore refuse a ledger that does not extend the checkpoint's head under its key. See [operations.md](operations.md).

### `unknot gc [--dry-run] | gc --shred`

`gc` applies `retention.runs` and `retention.cache`, keeping anything referenced by an unfinished slice. `--shred` (human) destroys the project's key directory after you type the project id; every cached artifact becomes unreadable. It cannot be undone.

### `unknot daemon [--port N]`

Starts the optional local API on `daemon.listen` (default `127.0.0.1:7433`). Prints the URL and the bearer token file path, never the token. No endpoint approves. See `runtime/daemon/README.md`.

## Slice states

```
AWAITING_APPROVAL -> PATCHING -> VERIFYING -> REVIEW_READY -> ACCEPTED
```

with `NEEDS_REPLAN`, `BLOCKED_POLICY`, `BLOCKED_UNCERTAINTY`, `VERIFICATION_FAILED`, `ROLLED_BACK` and `ABANDONED` as exceptional states. Transitions and guards are in [concepts.md](concepts.md#campaigns-slices-and-the-state-machine).
