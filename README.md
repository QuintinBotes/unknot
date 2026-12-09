# Unknot

[![CI](https://github.com/QuintinBotes/unknot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/QuintinBotes/unknot/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/QuintinBotes/unknot)](https://github.com/QuintinBotes/unknot/releases) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

> Untangle complexity. Preserve behavior.

Unknot is a Claude Code plugin for simplifying existing codebases under governance. It maps a repository (code, data, infrastructure, delivery, ownership), finds accidental complexity, proposes the smallest change that would remove it, applies one approved change at a time in its own git worktree (which isolates changes, not trust: see [SECURITY.md](SECURITY.md)), and proves the result with commands it ran itself. A person approves each step.

It is not a formatter, a "clean code" prompt, or an autonomous rewrite engine. The model proposes. A deterministic runtime decides what is allowed, runs the checks, and records what happened.

## Why

Asking a coding agent to "refactor this" gives you a large diff and a claim that tests pass. You then have to work out whether the claim is true, whether anything outside the intended area changed, and how to undo it. Unknot is built around the questions a reviewer would ask:

- What is the complexity, and what evidence says so?
- Why is it accidental and not essential?
- What is the smallest useful change, and what must stay the same?
- How is it verified, how is it reversed, and who has to sign off?
- What is still uncertain?

Every finding answers those ten questions or says it cannot. See [docs/concepts.md](docs/concepts.md).

## Install

**Stable** (recommended), from the author's catalog. It installs the latest release:

```sh
claude plugin marketplace add QuintinBotes/claude-plugins
claude plugin install unknot@quintinbotes
```

**Beta**, directly from this repository. It follows `main`, so you get changes before they are released:

```sh
claude plugin marketplace add QuintinBotes/unknot
claude plugin install unknot@unknot
```

The plugin ships a `bin/unknot` CLI. While the plugin is enabled, Claude Code puts it on `PATH` for the Bash tool only. Your own terminal needs it for approvals, and the installed path carries the plugin version, so it changes on upgrade. Install a small launcher once (it always runs the newest installed version):

```sh
node <plugin directory>/bin/unknot cli install     # writes ~/.local/bin/unknot; --dir to choose another
```

`/unknot:doctor` prints the full path to use for `<plugin directory>`. `unknot cli status` shows where the CLI and the launcher are and whether the directory is on your `PATH`.

### Requirements

| Requirement | Notes |
|---|---|
| Node.js 22.13 or later | Required. No npm dependencies. `unknot doctor` checks the version (it needs `node:sqlite`). |
| git | Required. Slice worktrees, the file census and change history depend on it. |
| python3 | Optional. Used for Python AST extraction; without it Python files use a lexical fallback. |
| helm, kustomize | Optional. Render charts and overlays when present; a missing renderer is recorded as a gap. |
| terraform (or tofu) | Optional. Used only for read-only commands such as `validate`, `show`, `graph`. |
| gitleaks, semgrep | Optional. Extra evidence when installed and switched on in the config (`adapters.security`); see [docs/adapters.md](docs/adapters.md). Built-in secret redaction does not depend on them. |
| OS sandbox | macOS: `sandbox-exec` (ships with the OS). Linux: `bwrap` (bubblewrap). Other platforms: none; see [SECURITY.md](SECURITY.md). |

Linux and macOS are supported and tested in CI. Windows is not tested; use WSL2. Details in [COMPATIBILITY.md](COMPATIBILITY.md).

## Upgrade and uninstall

Checked with Claude Code 2.1.330.

### Upgrade

```sh
claude plugin marketplace update                  # refresh the catalogs
claude plugin update unknot@quintinbotes          # stable
claude plugin update unknot@unknot                # beta (installed from this repository)
```

Then restart your Claude Code session: the update applies on restart, and a session started before it keeps the older hooks until then. Your state is kept. The first command that writes to a project's store after the upgrade migrates it (`.unknot/state/unknot.db`) in place, and saved records upgrade as they are read; a store written by a newer release than the one running is refused, not changed. The first `unknot map` after an upgrade may re-extract every file once. The launcher needs no reinstall: it runs the version your session loaded, else the newest installed. `unknot doctor` reports a session whose hooks and CLI differ.

### Uninstall

Back up first if you want to keep an audit ledger (`unknot backup create <file>`; the backup does not contain the keys, see [docs/operations.md](docs/operations.md#key-escrow-caveat)). Then, in a terminal:

```sh
unknot cli uninstall                              # removes the launcher ~/.local/bin/unknot (only if Unknot wrote it)
claude plugin uninstall unknot@quintinbotes       # or unknot@unknot
claude plugin marketplace remove quintinbotes     # optional: the catalog (unknot for the beta catalog)
```

That leaves what Unknot wrote outside the plugin. Delete it to remove everything:

| Where | What it holds |
|---|---|
| `~/.config/unknot/` (or `$UNKNOT_HOME`, or `$XDG_CONFIG_HOME/unknot`) | All user-level state. Deleting it deletes the keys below, and with them the ability to verify or open any earlier ledger and cache. |
| `~/.config/unknot/approvers/` | Your approver keys (passphrase-protected private keys and the public keys). |
| `~/.config/unknot/projects/` | One directory per project with its audit signing key, cache key and capability key. |
| `~/.config/unknot/policy-keys/` | Trusted organization-policy keys. |
| `~/.config/unknot/daemon/` | Local API daemon state. |
| `<repository>/.unknot/` | Per repository: `config.yaml`, saved decompositions, campaigns and slices (meant to be committed); `.unknot/state/` (the store with its ledger), `.unknot/cas/` (the encrypted artifact cache), `.unknot/runs/`, `.unknot/telemetry/` and, for slices opened before #486, `.unknot/worktrees/` (local state, ignored by git). |
| `<parent>/.<repository>.unknot-worktrees/` | Slice worktrees, beside the checkout so builds that look above the repository root see what a fresh clone would (#486). Removed with each slice. |

Remove each repository's `.unknot/` (delete the committed files with a normal commit if you want them out of history going forward), remove any `.<repository>.unknot-worktrees/` folder beside it, and run `git worktree prune` in repositories that had slices applied. Nothing else is written outside the repository and `~/.config/unknot/`.

## Quickstart

### Read-only assessment

Nothing here changes code, and none of it needs `accept`, keys or approvers.

1. `/unknot:init`. Detects your build, test and lint commands and writes only `.unknot/config.proposed.yaml` (plan mode, nothing activated). Claude can run it when you ask to use Unknot on a repository.
2. `/unknot:map`. Builds the graph.
3. `/unknot:diagnose`. Ranked findings. Add `--objective "reduce deployment coupling"` to bias the ranking.
4. `/unknot:decompose` if the question is whether to split a monolith ([docs/decomposition.md](docs/decomposition.md)), and `/unknot:explain F-0001` for the evidence, uncertainty, alternatives and pattern fit behind a finding.

`.unknot/` keeps config, decisions and records meant to be committed; local state is already ignored. To keep Unknot out of a shared repository, add `.unknot/` to `.git/info/exclude` (local only) or `.gitignore`.

### Changing code

The (human) steps need a separate terminal window: Claude Code's `!` prefix has no interactive terminal, and the runtime refuses them from an agent.

1. (human) Review the proposal: `unknot config diff`.
2. (human) Create an approver key: `unknot keys generate <name>`. It prompts for a passphrase and prints an `approvers:` block with your public key. Add that block to the proposed config, with the roles you hold (for example `code-owner`).
3. (human) Set `mode: assist` in the proposal if you intend to apply patches (the default, `plan`, cannot). Then `unknot config accept`, and type the mode back to confirm. Do this before approving anything: approvals bind the configuration digest, so a later config change makes them stale.
4. `/unknot:plan "<objective>" --findings F-0001,F-0002` (or `--from DEC-0003`). Creates a campaign of slices, each waiting for approval.
5. (human) Approve the exact plan: `unknot approve UK-0001 --role code-owner --as <name>`. The approval is bound to the current `HEAD`, so do not commit before `apply`.
6. `/unknot:apply UK-0001`. Edits happen only in the slice's worktree.
7. `/unknot:verify UK-0001`. Runs the proof obligations and writes a proof bundle.
8. (human) Read the bundle and the diff, then approve the change: `unknot approve UK-0001 --role code-owner --as <name>`. The slice becomes `ACCEPTED`. Unknot does not merge or push. You open the pull request from the slice branch.

**Approve without leaving Claude Code.** Steps 1 to 3 in one go, once, in a terminal: `unknot setup` (set `mode: assist` in the proposal first if you will apply patches). It proposes a config if there is none, registers a passkey (Touch ID, Windows Hello or a security key; `--key` for a passphrase key instead), adds you as an approver for every role the approval rules name, and accepts the config after you type the mode back. From then on Claude can start the approvals itself (`unknot approve UK-0001 --role code-owner --as <name> --passkey`, and the same `--passkey` for lanes, delegations, attestations and later config changes). It opens a page that shows exactly what you are approving, and you confirm with your passkey. Claude cannot complete that step for you (#647). To add a passkey to an existing approver instead: `unknot keys passkey <name>`, then add the printed block and accept.

**Fewer steps for low-risk work.** For a campaign of deletions or new tests (dead code, missing tests), approve a lane once instead of each plan: (human) `unknot lane approve CMP-1 --as <name>`. Claude then applies and verifies every slice that fits (`/unknot:lane`): low risk, no protected paths, and a patch that only deletes code or only changes tests, within a size cap. You still accept the changes, all at once after reading them: (human) `unknot lane review LN-…`, then `unknot approve --lane LN-… --as <name>`.

**Fewer steps for low-risk refactors too.** Sign a delegation once for a bounded class of changes: (human) `unknot delegate approve --scope 'src/**' --as <name>` (refactors, deletions and tests by default, low risk, 5 files and 100 lines per patch, 72 hours). Inside those bounds Claude applies a slice without a per-slice plan approval, and Unknot accepts its change against your signature when every proof obligation passed by a machine verdict. Anything a person must attest, or anything outside the bounds, still comes to you; `unknot delegate revoke DG-… --as <name>` ends it.

If an assumption in the plan turns out wrong, `/unknot:apply UK-0001 replan` returns the slice to planning. `/unknot:rollback UK-0001` discards an unaccepted slice, or prepares a revert branch for an accepted one.

## Commands

| Command | Purpose | Writes |
|---|---|---|
| `/unknot:init` | Detect tools, propose configuration | `.unknot/config.proposed.yaml` |
| `/unknot:map [scope]` | Build or refresh the system graph | Unknot state only |
| `/unknot:diagnose [scope]` | Find and rank simplification opportunities | Findings in state |
| `/unknot:explain <F-id>` | Evidence, uncertainty, alternatives, pattern fit | None |
| `/unknot:decompose [scope]` | Find decomposition boundaries, pick the least invasive treatment | `.unknot/decompositions/` |
| `/unknot:plan "<objective>"` | Create a campaign of slices | Campaign and slice files |
| `/unknot:next [campaign]` | Select the smallest unblocked slice | None |
| `/unknot:apply <slice>` | Patch one approved slice in its worktree | Worktree only |
| `/unknot:verify <slice>` | Run proof obligations, emit a proof bundle | Run artifacts |
| `/unknot:lane [LN-id]` | Apply and verify the slices a signed lane covers | Worktrees only |
| `/unknot:architecture [scope]` | C4 and topology views, style classification | `.unknot/docs/architecture/` (plan mode or above) |
| `/unknot:database [scope]` | Ownership, schema, migration hazards, recovery | None |
| `/unknot:infrastructure [scope]` | IaC, plans, drift, IAM, network exposure | None |
| `/unknot:security [scope or slice]` | Threat checklist; security delta of a slice | None |
| `/unknot:status` | Mode, campaigns, slices, approvals, blockers, stale evidence | None |
| `/unknot:rollback <slice>` | Discard a patch, or prepare a revert branch | Worktree and branch |
| `/unknot:accept <F-id>` | Record that a finding is accepted as is | `.unknot/decisions.jsonl` |
| `/unknot:reject <F-id>` | Record rejection and suppress for N days | `.unknot/decisions.jsonl` |
| `/unknot:learn [report\|propose]` | Metrics, detector calibration, threshold proposals | `config.proposed.yaml` (propose) |
| `/unknot:doctor` | Validate sandbox, ledger, config, adapters, tools | None |

Commands meant for a person at a terminal (`approve`, `pr`, `attest`, `keys`, `config accept`, `run end`, `policy keygen|sign`, `gc --shred`) check for a TTY, and an agent's shell is also barred from `backup`, `audit`, `daemon`, `policy`, `gc`, `config` and `run`. None of them has a skill. Full reference: [docs/commands.md](docs/commands.md).

## Modes

| Mode | What it permits |
|---|---|
| `observe` | Read and inventory. No documentation or plan writes. |
| `plan` (default) | Observe, plus plans, campaigns and architecture documents. |
| `assist` | Plan, plus scoped patches in an isolated worktree for approved slices. |
| `governed` | Assist, plus a commit on the slice branch once the change is approved. |
| `campaign` | Ranked above `governed`. Like `governed`, but a run may move on to the next slice of the same campaign once the current slice is settled. Each slice still needs its own approved plan. In every other mode a run handles one slice. |

Unknot also reads the repository's own agent guidance (`AGENTS.md`, `CLAUDE.md`, Copilot and Cursor rules, `CONTRIBUTING.md`) and follows it as conventions, but only to be stricter: guidance can forbid commands and paths, never grant approvals, scope or commands ([details](docs/security-model.md#repository-guidance)).

A mode higher than `plan` takes effect only after a human accepts the configuration. A config change made by anyone else (an agent, a merge, a script) can lower the mode but cannot raise it. Mode and every other key: [docs/configuration.md](docs/configuration.md).

## What Unknot never does

From the product spec (§2.2) and the code:

- Rewrite a system in one operation. A slice has a file and diff budget (defaults: 12 files, 500 lines).
- Assume microservices, a monolith, event sourcing, Kubernetes or any pattern is better by default. "Retain" is always an option and often wins.
- Modify production databases or infrastructure. There is no database connection and no `terraform apply`, `destroy`, or `kubectl` without a dry run. Database and cloud facts come from exports you supply.
- Merge, push, publish, deploy or destroy anything. It stops at a reviewable branch.
- Claim behaviour is preserved because tests passed. It records what ran and what did not, and asks a human to attest what cannot be executed.
- Create abstractions to fit a pattern, or remove resilience, observability, security or recovery controls as "boilerplate".
- Settle ambiguous domain behaviour without a person.
- Edit generated, vendored or third-party code as ordinary source.
- Approve its own work. Approvals require a person at a terminal with a passphrase-protected key.
- Send source, diffs or secrets anywhere. Telemetry is off by default and carries only counts and ids when on.

## Evidence

Every fact in the graph carries provenance: where it was seen (`path:line`), which extractor produced it and at what version, which commit, and a confidence. Facts are labelled observed, corroborated, inferred, unknown or contradicted, and contradictions are kept. A finding cites these facts. A proof obligation is satisfied only by an evidence record from a command the runtime ran (argument vector, working directory, exit code, output digests, sandbox used), or by a signed human attestation. The model cannot mark an obligation passed. At the end of verification the runtime writes a proof bundle: the diff, the approvals, every command and its result, the residual uncertainties and the recovery procedure. See [docs/concepts.md](docs/concepts.md).

## Approvals

Approval is an Ed25519 signature by a registered approver over a binding of the exact thing approved: commit, slice content digest, diff hash, policy digest, environment and expiry (default 72 hours). Change anything material and the old signature no longer matches. Risk sets who must sign: low needs a code owner; medium adds an affected owner; high adds a specialist owner (security, data or platform); critical needs two different people. Approval commands refuse to run without an interactive terminal, and an agent's shell has none. See [docs/security-model.md](docs/security-model.md).

## The learning loop

Your accept and reject decisions on findings are the feedback. `unknot learn report` computes, per detector, how often its findings are accepted and re-ranks that detector up or down within bounds. When you keep rejecting findings just above a size threshold, `unknot learn propose` writes a higher threshold to `.unknot/config.proposed.yaml`. It never edits accepted configuration, never disables a detector, and a human has to accept the proposal like any other config change. See [docs/learning.md](docs/learning.md).

## Documentation

- [docs/README.md](docs/README.md): index
- [docs/concepts.md](docs/concepts.md): graph, findings, campaigns, proof
- [docs/commands.md](docs/commands.md): every CLI command
- [docs/configuration.md](docs/configuration.md): every config key, acceptance rules, org policy
- [docs/security-model.md](docs/security-model.md): policy decisions, broker, sandbox, approvals, ledger
- [docs/decomposition.md](docs/decomposition.md): monolith decomposition
- [docs/learning.md](docs/learning.md): metrics and calibration
- [docs/adapters.md](docs/adapters.md): what is understood, at what confidence
- [docs/runtime-evidence.md](docs/runtime-evidence.md): export traces and metrics from a hosted observability vendor
- [docs/roadmap.md](docs/roadmap.md): the road to production grade, for any language and framework
- [docs/faq.md](docs/faq.md)
- [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [COMPATIBILITY.md](COMPATIBILITY.md), [CHANGELOG.md](CHANGELOG.md)
- Design: [docs/spec.md](docs/spec.md), [docs/research/decomposition.md](docs/research/decomposition.md), [docs/operations.md](docs/operations.md), [docs/release.md](docs/release.md), [docs/benchmarks.md](docs/benchmarks.md)

Unknot is pre-1.0 (0.x). Minor releases before 1.0 may break compatibility; breaking changes are listed in the changelog.

License: Apache-2.0.
