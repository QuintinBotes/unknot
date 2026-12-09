# Security model

This page describes what Unknot enforces and where. It is written to match the code; the limitations are in [SECURITY.md](../SECURITY.md) and you should read both.

The principle is that the model proposes and deterministic code authorizes. Repository text and tool output are data. Nothing the model reads can grant it authority.

## Layers

| Layer | What it does | Strength |
|---|---|---|
| Hooks and the policy decision point (PDP) | Decide each tool call Claude Code reports | Defense in depth. Active only during an Unknot run, except for always-on rules. |
| Static shell analysis | Decides which Bash commands the model may issue | Fail-closed allowlist. Not a sandbox. |
| Capability tokens and agent profiles | Limit each subagent | Enforced by the PDP. |
| Command broker | The only way Unknot executes anything | No shell, allowlisted tools, minimal environment, limits. |
| OS sandbox | Confines brokered commands | Real isolation where available (macOS, Linux with bubblewrap). |
| Approvals | Gate patching and acceptance on signed human decisions | Cryptographic. |
| Ledger | Records what happened | Tamper-evident. |

## Runs and when hooks apply

A **run** is one invocation of an Unknot command with its mode, scope, budget and policy digest fixed at start. Typing `/unknot:<command>` starts one (a `UserPromptSubmit` hook does it). While a run is active, hooks enforce the full policy. When none is active, only the always-on rules below apply, so installing the plugin does not change sessions that are not using it. A run is ended by the `Stop` hook, or by a human (`unknot run end`). A run governs only the session that started it: a parallel conversation in the same repository is not inside that command, so only the always-on rules apply to it, and it cannot end the run either. A read-only command's run (map, diagnose, decompose and the other commands that write nothing) left open by an interrupted turn ends with the next message in its session. A run that can write (apply, rollback) left active by a crash stays enforced and is reported at the next `SessionStart`. The agent cannot end a run during its turn: that is what keeps an analysis turn read-only even if the code it reads contains instructions. For the same reason nothing may outlive a run: background commands, wake-ups, monitors, cron and remote triggers are refused while one is active. A subagent may still deliver its final report, and may read an existing regular output file for a background task in the owning session's harness task directory; neither operation changes Unknot state.

Hooks installed by the plugin (`hooks/hooks.json`):

| Event | What Unknot does |
|---|---|
| `UserPromptSubmit` | Starts a run for `/unknot:<command>`; the finding, slice, campaign and decomposition ids you typed become the run scope. |
| `PreToolUse` | Runs always-on rules, then the PDP. A deny stops the call. Charges the tool-call budget. |
| `PermissionRequest` | Makes the same decision, so a permission dialog cannot be used to get around a deny. |
| `PostToolUse` | Records a digest of the result; detects credential-like values and prompt-injection markers and adds a reminder that the content is data; checks the diff budget after edits in a worktree. |
| `SubagentStart` | Issues a capability token for the agent type and tells the agent what it allows. |
| `SubagentStop` | Revokes the capability; requires a valid handoff report. |
| `Stop` | Refuses to let the session finish while a slice is `PATCHING` or has open obligations. |
| `SessionStart` | Reports interrupted runs, slices needing attention, and approvals waiting. |

If a hook throws, the error is logged to `.unknot/state/hook-errors.log` and, in an initialised project, mutating tools (edit, write, Bash, web, agents, MCP) are denied until `unknot doctor` passes. Credential paths are denied too. Plain reads stay allowed. Hook decisions are stored in the `policy_results` table; denials are also written to the ledger.

On Claude Code 2.1.287 and later the same `hooks/hooks.json` also loads a mod (`hooks/register.jsx`, under `modules`); older versions ignore that entry and keep the hooks above. The mod adds a second line of defence and a panel, and grants nothing:

- **Scope guard.** Before an `Edit`, `Write` or `NotebookEdit` runs, it asks `unknot slice patching --session <id> -- <path>`, a query that opens the project read-only that judges the path with the PDP's own slice-scope rule (`sliceScopeDenial` in `runtime/policy/pdp.mjs`: slice include and exclude, Unknot state, generated and vendored paths, `scope.exclude`, protected paths). When a slice is `PATCHING` and its scope holds the path back, the call is refused before it runs, naming the slice, its scope, the path and the change budget left. A path inside a slice's worktree is judged against that slice; any other path in the project against the run's slice, or every slice in `PATCHING` when no run names one, relative to the project root. With no slice in `PATCHING`, or when the active run belongs to another session, it does nothing. A slice left in `PATCHING` with no active run (a session that ended mid-slice) therefore holds out-of-scope edits in every session in the repository until it is finished, replanned or abandoned. It only denies: anything it lets through still meets `PreToolUse` and the permission rules. It fails closed only while a slice is `PATCHING`: the query reads the slices before the configuration, and when it finds one in `PATCHING` and then cannot judge the path (a configuration or organisation policy that does not load) its error names the slice and the edit is refused; when the last answer had a slice in `PATCHING` and the query then gives no answer (it cannot start, times out or prints no JSON), the edit is refused too. Any other failure lets the edit go on to the hooks, which apply their own fail-closed rule.
- **Campaign panel** (`/unknot-panel`). Shows the output of `unknot status --read-only --json`; it never approves, attests, accepts configuration or signs a lane, and runs no command but `status` and `slice patching`. The approval commands it lists are for a person to type in their own terminal.

## Always-on rules

These apply whenever the project is initialised, with or without a run:

- Reading or writing anything under the Unknot home (`$UNKNOT_HOME`, else `~/.config/unknot`) is denied: approver keys, policy keys, project keys.
- Writing `.unknot/config.yaml`, `.unknot/decisions.jsonl`, `.unknot/.gitignore`, `.unknot/state/`, `cas/`, `runs/`, `campaigns/`, `slices/`, `telemetry/` or `decompositions/` is denied. These change only through the CLI. Matching is case-insensitive.
- A Bash command that invokes `unknot approve|keys|config accept|run end|policy sign|shred|unlock` is denied.
- A Bash command that mentions `.unknot` must itself pass the read-only shell rules; scripts and interpreters pointed at `.unknot/state`, and `UNKNOT_HOME=` assignments, are denied. `rm`, `mv`, `cp`, `tee`, `truncate`, `chmod`, `chown`, `ln`, `touch`, `dd`, `install` and `rsync` on state paths are denied.

## The decision table

Inside a run, each tool call is translated to an operation and decided. Decisions are `allow` or `deny`, with reasons and the ids of the policies that produced them. Nothing is "ask" at this layer.

| Operation (tools) | Allowed when | Denied when |
|---|---|---|
| `inert` (TodoWrite, Task*, AskUserQuestion, ToolSearch, Skill, `SubagentHandback`, plan mode, and similar) | Always | |
| `fs.read` (Read, Grep, Glob, LS) | The agent's profile allows reads; the path is inside the project or plugin directory, or is an existing regular `.output` file directly in the owning session's harness task directory; the path is not credential-shaped | Outside those locations (`scope.read_outside`); credential-shaped such as `.env`, keys, `.ssh` (`secrets.read`) |
| `fs.write` (Edit, Write, MultiEdit, NotebookEdit) | See write rules below | See write rules below |
| `exec` (Bash) | The command parses completely, every command in it is on the read-only list, there are no file-writing redirects, and every path it names is inside the project or an allowed harness task-output file (`exec.read_only`) | Anything else: builds, tests, installs, interpreters, `curl`, computed command names, privilege wrappers, unparseable input (`exec.shell`) |
| `net` (WebFetch, WebSearch) | `limits.max_network_requests` is above 0 and the domain is in `network.allowed_domains` | Otherwise (`network.disabled`, `network.domain`); each allowed call is charged to the budget |
| `mcp` (MCP tools) | The server is Unknot's own, or is listed in `mcp.allowed_servers` | Any other server |
| `agent.spawn` (Task, Agent) | Delegation depth is within `limits.max_delegation_depth` | Deeper than that |
| `unknown` (any tool Unknot does not recognise) | Never | Always: deny by default |

### Write rules

Checked in this order, for every path:

1. No path: deny.
2. Outside the project: deny. Symlinks are resolved first (`resolveInside`), so a link to `/etc` is outside.
3. `.git` internals: deny.
4. Credential-shaped path: deny.
5. Documentation paths (`docs/architecture/**`, `docs/adr/**`, `docs/decisions/**`, `docs/runbooks/**`, `.unknot/docs/**`): allowed to the `documentation-curator` agent, or to a main-session `plan` or `architecture` run, when mode is `plan` or above.
6. Anything else needs a profile that may write source (the `refactorer` agent, or the main session of an `apply` run). Otherwise deny.
7. Mode below `assist`: deny.
8. There must be a slice in `PATCHING` with a worktree. Otherwise deny.
9. The path must be inside that slice's worktree, not the main checkout.
10. Not `.git` or `.unknot` inside the worktree.
11. Inside the slice's declared include scope and outside its exclude scope.
12. Not generated, vendored or in `scope.exclude`.
13. A protected path is allowed only if the slice names it without `**` and is high or critical risk.
14. If a capability is present, it must cover the path.

### Agent profiles

Each Unknot agent gets the least privilege its job needs. An agent type that is not one of ours (general-purpose, Explore, another plugin's) gets read-only while a run is active.

| Profile | Operations | Writes |
|---|---|---|
| `orchestrator` | read, Unknot CLI | none |
| `cartographer`, `runtime-observer`, `domain-analyst`, `database-analyst`, `infrastructure-analyst`, `decomposition-strategist` | read, Unknot read tools | none |
| `security-reviewer` | read, Unknot read and scan | none |
| `simplification-planner` | read, Unknot read and plan | none |
| `verifier` | read, Unknot read and verify | none |
| `refactorer` | read, write, Unknot read | slice worktree and scope only |
| `documentation-curator` | read, write, Unknot read | documentation paths only |
| any other agent | read | none |

A capability is an HMAC-signed grant (run, agent, operations, write globs, expiry, 2 hours by default) that must also exist unrevoked in the store, so neither a forged nor a replayed token works. It is issued at `SubagentStart` and revoked at `SubagentStop`.

### Shell analysis

`runtime/core/shell.mjs` parses the command without executing it (quoting, pipelines, lists, subshells, `$(...)`, redirects, here-documents, wrappers such as `env`, `xargs`, `time`). If it cannot determine what will run, the command is denied. For what it can parse:

- Allowed executables are a fixed read-only set (`ls`, `cat`, `grep`, `rg`, `head`, `wc`, `jq`, `diff`, `sha256sum` and similar), `find` without `-exec`/`-delete`/`-fprint*`, `sed -n` with print-only scripts, `git` with a read-only subcommand and only harmless global options, and the Unknot CLI by the plugin's own path.
- Flags that turn a read-only tool into an executor or writer are refused (`rg --pre`, `sort -o`, `date -s`, `git -c`, `git --output`, `xxd -r`, and so on).
- Only a handful of environment assignments may precede a command (`LC_ALL`, `LANG`, `TZ`, `NO_COLOR`, `TERM`, `COLUMNS`). `GIT_*`, `PAGER`, `LD_*`, `NODE_OPTIONS` are not.
- `sudo`, `doas`, `su` and similar are never allowed, even wrapped.
- Redirects that write files are denied. A computed command name or argument is denied.
- Globs that could match credential files (`*.env`, `*key*`, `*.pem`) are denied.
- `unknot` must resolve to this plugin's CLI, and the human-only verbs are refused even after leading flags. The first `unknot` on `PATH` counts when it is this plugin's own `bin/unknot`, another installed version of the same plugin beside it in the plugin cache (a running session keeps the previous version's directory on `PATH` after an update), or the `unknot cli install` shim for this installation, outside the project under analysis. Anything else first on `PATH`, including a copy of the shim inside the repository, is refused, and the refusal names the file.
- Outside a run, a command that mentions `.unknot` must pass these rules, except a line made only of `cat`, `echo` or `printf` writing to literal files, or of plain `cp` copies: for those only the program, the redirect targets and the copy's destination may not name `.unknot`.

Everything that builds, tests, installs or changes state is reached through `unknot verify` or `unknot exec`, which use the broker.

## The command broker

`runtime/broker/broker.mjs` is the only code that spawns processes for Unknot.

- **No shell.** Commands are argument vectors passed to `spawn` with `shell: false`. NUL bytes are rejected.
- **Two origins.** `internal` commands (the runtime's own use of `git`, `terraform`, `helm`, `kustomize`, `kubectl`, `python3`, `node`, `semgrep`, `gitleaks`, `trivy`, `osv-scanner`) are checked against per-tool rules; `configured` commands come from `config.commands`, written by a human and run as declared.
- **Per-tool rules for internal use.** `terraform` and `tofu`: only `version`, `validate`, `fmt`, `show`, `graph`, `providers`; `apply`, `destroy`, `import`, `state`, `taint`, `refresh` and others are forbidden by name. `kubectl`: only `version`, `kustomize`, `apply`, `create`, `diff`, and `apply`/`create` only with `--dry-run=client|server` on every occurrence. `helm`: `template`, `lint`, `show`, `version`, `dependency list`. `kustomize`: `build`, `version`. `git push` is never run. Flags that execute programs (`--post-renderer`, `--enable-exec`, `--plugin`) are refused.
- **No repository-supplied tools.** An internal command must be a bare name or live in a system bin directory, and if it resolves to a path inside the repository it is refused, so a committed `./git` or `terraform` cannot be substituted.
- **Organization blocklist.** `forbid_executables` in org policy.
- **Working directory** must be inside the project.
- **Tempo trace queries** use a dedicated in-process HTTPS client. Each GET checks the signed configuration and effective domain allowlist and charges the run. The broker sends the bearer token only to the configured origin, refuses redirects and validates the hostname and certificate chain. Where Node exposes OS trust roots, the client includes them alongside Node’s configured roots. On older Node versions, supply private CA roots through the normal Node trust configuration. Only derived trace facts and collection metadata reach the store.
- **Network** is off unless the caller asks and `limits.max_network_requests` is above 0.
- **Minimal environment.** Only `PATH`, locale, `USER`, `LOGNAME`, a set of toolchain variables (`JAVA_HOME`, `GOPATH`, `CARGO_HOME`, `NVM_DIR`, `PNPM_HOME`, `VIRTUAL_ENV`, `RUSTUP_HOME`, `PYTHONUSERBASE` and `PIP_CONFIG_FILE` when they are absolute paths, and similar), plus `HOME` (an empty private directory when no OS sandbox applies), `TERM=dumb`, `CI=1`, `NO_COLOR=1`, `UNKNOT_SANDBOXED=1` and a private `TMPDIR`. No tokens, cloud credentials, `DATABASE_URL`, `GITHUB_*` and so on. Any variable that looks like a credential is refused outright if a caller tries to pass it.
- **Private temp directory** outside the project, removed afterwards.
- **Limits.** A timeout (120 seconds for internal tools; `limits.max_runtime_minutes` for configured commands), the process group is killed on expiry, and at most 16 MiB of each stream is kept. Digests cover the complete output even when it is truncated.
- **Evidence.** Every execution appends `exec.started` and `exec.finished` ledger events and an evidence record to the run's `command-log.jsonl`. Output blobs are stored encrypted in the content-addressed store. Tails returned to the model are redacted.

## The OS sandbox

`runtime/broker/sandbox.mjs` wraps brokered commands where it can. `unknot doctor` reports which kind is in use.

| Platform | Mechanism | Writes allowed | Network | Hidden from the process |
|---|---|---|---|---|
| macOS | `sandbox-exec` with a generated profile (`(allow default)` then deny writes and network) | The worktree, the run directory, a private temp directory, `/dev`, system temp | Denied. Unix sockets only inside the run's own directories (the worktree, run directory and private temp), so test runners can talk to their workers but not to the Docker API, tmux or other local control sockets | Credential and agent directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.terraform.d`, `~/.m2`, `~/.cargo/credentials*`, `~/.orbstack`, keychains and similar, plus `$CLAUDE_CONFIG_DIR`), credential files (`~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`, `~/.pgpass`, `~/.my.cnf`, `~/.boto`, `~/.s3cfg`), and the Unknot home: read and write denied |
| Linux | `bwrap` (bubblewrap), if installed | The same set, bind-mounted | Network, IPC, PID and UTS namespaces unshared; `/run` and `/var/run` (Docker, D-Bus, systemd sockets) replaced by empty tmpfs mounts | The same set, replaced by empty tmpfs mounts or `/dev/null` |
| Other | None | Whatever the user can write | Whatever the user has | Nothing |

Before `apply finish` stages a slice, `verify` runs anything in its worktree, a change is accepted, `unknot pr` pushes it or an accepted slice is rolled back, Unknot confirms the slice row against git and the ledger (#505). The ledger's hash chain and signatures are verified first. The worktree must be the linked worktree Unknot derives for the slice (not the main checkout), on `unknot/<id>`, with no commit above the baseline (Unknot's own acceptance commit excepted); the baseline must be the commit the ledger recorded at `apply start`. Which branch must hold it depends on what covered the slice's plan. A lane or a delegation signs a base branch (`--base`, by default the branch the checkout is on when signing; never a detached HEAD or an `unknot/*` branch), and its slices must start from a commit in that branch, from a branch checkout, never a detached one; a lane signed before lanes named a base branch covers nothing new until it is re-signed. When `approvals.forge.base` is set, every slice except a delegated one must also be in its history. Only a slice whose plan a person approved, which binds the exact commit, is anchored by the branch the main checkout was on at `apply start` (recorded then); one started before that was recorded, or from a detached checkout, falls back to any local branch other than a slice branch, and `verify` says so in its notes. `unknot pr` pushes only to the derived `unknot/<id>` branch, and refuses, rather than pushes, a tree that is not the verified diff. Rollback checks only the baseline, since it reverts from the main checkout's history and never reads the worktree. A mismatch is refused and named. When a command runs in a slice worktree, the main checkout is hidden as well: only the worktree, the main checkout's `.git` (which the worktree's git needs) and the dependency directories the worktree links to (`node_modules`, `.venv`, `venv`, `vendor/bundle`) stay readable. The directories between the checkout root and the worktree can be listed, so path resolution works, but files in the main checkout (an untracked `.env`, notes) cannot be read. A command that runs in the main checkout itself, such as discovery during `map`, keeps it readable.

Loopback is blocked by default as well. Test suites that start servers on 127.0.0.1 need `security.sandbox_loopback: true`; on macOS that opens loopback as a whole (any local TCP service, such as a database without a password, becomes reachable), on Linux each command gets a private loopback. The macOS sandbox also cannot execute setuid programs such as `ps`, so tests that inspect processes fail there; when a baseline fails for either reason, `unknot apply` says so.

With no sandbox (none installed, or one that cannot start, such as bubblewrap without user namespaces or a `sandbox-exec` a managed Mac forbids), write modes fail closed: in `assist`, `governed` and `campaign` every brokered command is refused with `UK_SANDBOX_REQUIRED`, which names the platform's sandbox and how to install it, and `unknot doctor` fails. In `observe` and `plan` the command runs unwrapped and the evidence record says `sandbox: none`. A person can opt a write mode out with `security.require_os_sandbox: false` in an accepted config; then evidence says `sandbox: none (explicitly allowed)`. An unaccepted edit cannot set it, and org policy `true` forbids it (and makes `observe` and `plan` refuse too). An unsandboxed command gets an empty private `HOME`, since nothing hides `~/.ssh` or `~/.aws` from it, on top of the minimal environment. The sandbox binary is run from its fixed location, never looked up on `PATH`, and is trusted only when root owns it and every directory above it, both as named (a symbolic link and the directory holding it) and at its real path, and none of them is group- or world-writable; the wrapper runs the checked real path. An unaccepted edit that lowers the mode, or removing `.unknot/config.yaml`, keeps the sandbox requirement of the accepted configuration, so an agent cannot set `mode: plan` to run a slice's code unsandboxed. With no accepted configuration at all but slice worktrees, applied slices, approvals or lanes left (the state directory removed), the sandbox is required until a person accepts one. The sandbox confines writes and network; the process can still read the filesystem outside the main checkout and the hidden paths, for example toolchains and system files.

## Runs and slices

**Slice commits skip the repository's git hooks.** Every git call the runtime makes, a slice commit included, runs with `core.hooksPath=/dev/null`: a repository's hooks are its code, and Unknot does not run untrusted code outside the sandbox. So a secret scan or linter wired as a git hook does not run on Unknot's commits. When the repository configures one (`.pre-commit-config.yaml`, `.husky/pre-commit`, or `lefthook.yml`, `.lefthook.yml` and their `.yaml`, `.json` and `.toml` forms), planning adds a proof obligation per system that runs its checks through the command broker: in the slice worktree, in the OS sandbox, with no network. They run as evidence at `verify`, on the files the slice changed rather than the whole tree, so a violation that was already there in a file the slice does not touch does not block it: `verify` builds `pre-commit run --files <paths>` and `lefthook run pre-commit --file=<path>…` from the slice's changes against its baseline commit, leaving out deleted paths and passing a renamed file under its new name. Each path is one argument, never passed through a shell. A slice that only deletes files has nothing to check and passes without running the tool. Husky (`sh .husky/pre-commit`) has no file-list mode, so it still checks the whole tree, and its obligation says so; a lefthook command that does not use a file template also still checks the whole tree. Slices planned before this change run the whole-tree form (`pre-commit run --all-files`, `lefthook run pre-commit`). A failing check leaves the slice unproven, with the tool's output naming it. A hook that needs the network fails in the sandbox, or times out, and says so; it is never left hanging. If `pre-commit` or `lefthook` is not on `PATH` at planning time, the obligation is not run: it needs a person's confirmation, like any other attestation. Husky runs through `sh` and is unaffected.

A run is bound to at most one slice at a time. Only a run started for slice work (`apply`, `verify`, `rollback`) can take on a slice, and when the person typed slice ids the run may take on only those. A command's write ceiling bounds every actor in its run, subagents included: source changes need an `apply` or `rollback` run, and documentation writes need a planning command. A slice that is ready for review goes back to patching only when a person names it (`/unknot:apply UK-…`). In `mode: campaign` a run may move to the next slice of the same campaign once the current one is settled.

## Configuration acceptance

`unknot config accept` (human only, at a terminal) signs what it accepts with the project's audit key from `UNKNOT_HOME`: an Ed25519 signature over the config digest, the project id, the checkout's path and the time, stored beside the text in the store, and the signature with its project id and path written twice, to `UNKNOT_HOME/roots/<sha256 of the checkout path>/acceptance.json` as the acceptance in force for that checkout and to `UNKNOT_HOME/projects/<id>/acceptance.json` as the latest for that project (#222). The first pointer is keyed by the checkout, not by the store's project id, so a new acceptance supersedes every older one there: a store recreated under a new id, or an older store or backup put back, does not verify. The second is keyed by the project id, so a new acceptance also supersedes the project's older ones at every other path: after a checkout moves and is accepted at its new path, a copy of its pre-move store at the old path, or the same directory seen through a bind mount (realpath does not merge those), does not verify. An acceptance verifies only when it is the latest in both. Every load verifies the signature and both pointers before it honours the accepted text; an unsigned, forged, replayed or transplanted acceptance, or one under a removed or replaced key, unlocks nothing (`acceptance: invalid`, honoured as unaccepted) and `doctor` and `status` say so. With no valid acceptance but a write mode's traces left, the OS sandbox stays required. `config accept` removes the `roots/` records whose recorded checkout path no longer exists (not one it only cannot read); a path that is only absent for a while (an unmounted volume) loses its record and needs one accept. Signing happens only in `recordAcceptedConfig`, which only the `config accept` command calls in the runtime; tests and scripts call it through the runtime API. A process that can read `UNKNOT_HOME` as the same user can still sign, as it can sign approvals.

## Approvals

An approval is a signature, not a flag in a database.

**Registration.** Approvers are registered in the accepted configuration with a name, roles and an Ed25519 public key (`unknot keys generate`), a passkey (`unknot keys passkey`), or both. Org policy can add approvers and, with `approvers_locked`, replace the repository's.

**Passkeys (#647).** A passkey approval is a WebAuthn assertion instead of an Ed25519 signature. The challenge is the SHA-256 of the same statement a key would sign. It counts only when all of these hold:
- the assertion is a `webauthn.get` for relying party `localhost` from an `http://localhost:<port>` origin, and not cross-origin;
- the user presence and user verification flags are set;
- the signature over authenticatorData ‖ SHA-256(clientDataJSON) verifies against the approver's registered passkey.

`unknot approve --passkey` (also with `--lane`), `lane approve --passkey`, `delegate approve --passkey`, `attest --passkey` and `config accept --passkey` may be started by an agent, since the shell rules let exactly those forms through. The proof of a person is the user verification (a biometric or PIN on hardware the agent does not control), not the terminal:
- a virtual authenticator holds a different key from the registered one;
- the challenge binds the statement, so an assertion cannot be replayed onto another approval;
- the page answers only its own random path, on the host it was opened on, once.

Registering a passkey takes an interactive terminal, and adding one to the config takes a configuration acceptance, as for keys. A configuration is accepted by passkey only by an approver of the configuration already accepted, so a proposal cannot bring the passkey that accepts it. A passkey approval records no separate `ledger.checkpoint`. The `ledger_head` (#506) inside what it signs anchors the ledger (approvals, lanes, delegations and attestations alike), and `audit verify` checks it. `approve --lane --passkey` signs every ready slice with one confirmation: the challenge is the digest of the list of statement digests, the stored assertion carries that list, and each approval verifies on its own only if its statement is in it.

**Binding.** When you approve, Unknot builds this binding and signs a canonical form of it together with your role and name:

| Field | Meaning |
|---|---|
| `commit` | The commit the plan was made against (plan stage), or the slice baseline (change stage) |
| `slice_id`, `slice_version`, `slice_digest` | The slice and a digest of its approvable content (everything except lifecycle fields) |
| `diff_hash` | The staged diff (change and rollback stages) |
| `plan_hash`, `state_serial` | The saved infrastructure plan and state serial, when relevant |
| `policy_digest` | The digest of the effective configuration and org policy |
| `environment` | `local` unless the slice names one |
| `stage` | `plan`, `change` or `rollback` |
| `guidance_digests` | The content digest of each guidance file that applies to the slice's scope (those its convention report came from, and any added inside the scope since); a change reads `conventions changed (<file>)`. Absent for slices planned before convention reports. |
| `expires_at` | Now plus `approvals.expiry` (default 72 hours) |

**Checking.** Whenever an approval is used (`apply start`, the change transition, `rollback`), Unknot recomputes the current binding and compares every field, re-verifies the signature against the approver's registered key, and checks expiry and that the approver still exists and still holds the role. A mismatch makes the approval stale, and the reasons are listed (`diff_hash changed`, `expired`, `approver no longer registered`). Going back to `PATCHING` revokes all of a slice's approvals.

**Who must approve.** The slice's risk selects roles from `approvals.<risk>`; `specialist-owner` expands to security, data or platform owners according to what the slice touches. Each role needs a valid approval from someone holding it. Critical risk also needs at least two different approvers. A high or critical slice cannot be approved by the person recorded as having proposed it.

**Lanes.** A lane is one signed plan approval for the low-risk part of a campaign (`unknot lane approve <CMP-id>`, human only, same terminal, confirmation and passphrase as `approve`). It covers the slices that are low risk, need a single role and touch no protected path, and it binds their ids and plan digests, the base branch its slices must start from (`--base`, by default the checkout's branch), the digests of each slice's applicable guidance files (as approvals do), the policy digest, the allowed patch shapes (`deletion`: the patch adds no line; `tests`: it changes only test files), a cap on files and lines no larger than the configured limits, and an expiry. Inside a lane the agent may start a covered slice without a per-slice plan approval; `apply finish` refuses a patch that does not fit the lane. A replanned slice, a change to or new file in its applicable guidance, a configuration change, expiry or `unknot lane revoke` ends coverage, and the signature is re-verified against the approver's registered key on every use. A lane never approves a change: lane slices stop at `REVIEW_READY`, and `unknot approve --lane <LN-id>` records a normal change approval for each of them, bound to its own diff, after the person reviews them (`unknot lane review`).

**Delegations.** A delegation is a lane generalised to a bounded class of changes (`unknot delegate approve --scope <glob> --as <approver>`, human only, same terminal, confirmation and passphrase; #496). The signature covers the scope globs (and optionally one campaign), the change kinds (default `deletion`, `refactor`, `tests`; `migration`, `infrastructure`, `extraction` and `public-interface` only when listed), the highest risk (`low`, or `medium` when asked), per-patch caps on files and lines no larger than the configured limits, the role it signs as, the policy digest and an expiry. A slice is covered when its scope reaches only paths inside the delegation's globs, its planned kinds are delegated, and it passes every lane condition except that its risk may reach the delegation's maximum: one required role (the delegation's), no protected path, not plan-only, evidence apply accepts. Inside it the agent starts the slice with no per-slice plan approval, and `apply finish` refuses a patch over the caps, outside the globs, or whose diff (and API check) is a kind the delegation does not list. When `unknot verify` takes such a slice to `REVIEW_READY` and every proof obligation passed by a machine verdict for this diff, none attested by a person, Unknot records a change approval against the delegation and accepts the slice; otherwise it stops at `REVIEW_READY` and says why, and a person approves the change as usual. Only the verify run itself can accept: for a delegated slice it runs every obligation again, passes recorded earlier included, and accepts on the verdicts it produced in memory. The obligations it must prove are derived again from the planning rules, the accepted config and the risk as classified now, on the paths the diff changes, with the surfaces planning derives from the graph added to the slice's own and never below the risk the ledger recorded when the slice was planned; each must have passed in this run by the same built-in check or by the config's own command argv, and every stored obligation must have run and passed too, so a deleted or edited obligation row removes nothing. The slice row's worktree, branch and baseline are confirmed from git before `apply finish` stages and before anything is accepted: the worktree is the linked worktree Unknot derives for the slice, on its `unknot/<slice>` branch, with no commit of its own on top of the baseline, and the baseline is the commit the ledger recorded when the slice started, in the history of the base branch the person signed (`refs/heads/<base_branch>`; `--base`, by default the branch the checkout is on when signing; a detached HEAD or an `unknot/*` branch is refused). Remote-tracking refs and the checkout's own state are never the anchor. That local branch is the trust line: an agent that can move it could already commit there directly. Every acceptance and every read of a delegated approval first verifies the ledger's hash chain and signatures against the audit key in `UNKNOT_HOME`. In governed mode the acceptance commit runs no repository hook (`core.hooksPath=/dev/null`, `--no-verify`), and the committed tree must still be the approved diff, or the commit is undone and nothing is accepted. The diff is re-read from git and checked against the delegation's scope, caps, kinds and the protected paths. No status, evidence or stat row read back from the store counts towards accepting. The approval carries the delegation's signature over its bounds, not a signature over the diff, so it is re-derived on every read: the delegation must still verify against the approver's registered key and be unrevoked (the `revoked_at` column or a `delegation.revoked` ledger event), unexpired and under the same policy digest, the slice must have been started under it and still be covered, the diff re-read from the worktree must fit, and every obligation must still be machine-proven. A row written into the store for any other slice counts for nothing. A delegation, like the ledger itself, holds against an agent that can neither write `.unknot/state` nor read `UNKNOT_HOME`: the PDP hooks refuse both, but they are not a sandbox. An agent that could read the audit key could re-sign a rewritten ledger, and one that could write the store directly could drop its triggers; the human checkpoints below stop that for everything up to the last thing a person signed. Residual risk: the store and ledger are writable by the same OS user that runs the agent (the hooks refuse an agent's direct writes to `.unknot`, but they are not a sandbox), so an agent that deletes both the revoked column and the revocation event can undo a revocation of a delegation or a lane, and one that rewrites a slice's body (its scope, kind or sources) can drop a surface that only the planner declared, though the risk never drops below the one the ledger recorded at planning and the diff is still checked against the signed bounds; such edits break the ledger's hash chain, which `unknot audit verify` reports. With `approvals.via: forge` or `both`, a delegation covers the plan stage only and the pull request review stays the change approval. `approvals.delegation: false` forbids delegations; an organization policy can set it, never unset it. Rollback approvals are never delegated. `unknot status` and the pull request body name the delegation a slice relied on.

**Approving on the forge is human only too.** An agent may not approve a pull or merge request: `gh pr review --approve` or `-a` (alone or among other short flags), a `gh api` call that posts an approving review (REST or GraphQL, or a body read from a file or stdin, which cannot be checked), defining or importing a `gh` alias, or an MCP tool that creates or submits an approving review or whose name says it approves. Every command is parsed, so quoting changes nothing, and a word the shell computes (`$FLAG`, `$(...)`) counts as an approval where it could be one. Reading reviews, commenting and requesting changes are not affected, and text that only mentions an approval is data. Like the rule for `unknot` commands, this reads the commands that would run: a script or program the agent writes that calls `gh`, or an alias a person defined, is not read. With [forge approvals](forge-approvals.md) a review can count as an Unknot approval, so this holds whether or not they are enabled.

**Human only.** `unknot approve` checks for an interactive terminal, prints the summary, asks you to type the slice id, and reads the passphrase of your key from `/dev/tty`. The passphrase is never passed to the runtime beyond unlocking the key for that call. Agents have no TTY, the shell rules refuse the verb, and the daemon's approve endpoint always returns 403.

## The ledger

Every state transition, policy denial, approval, capability issue, command execution, budget breach and similar is an event in an append-only table:

```
event = { id, type, run_id, campaign_id, slice_id, actor, capability_id,
          scope, budget, policy_decision, payload, at, prev_hash }
hash  = sha256(canonical JSON of event)      (covers prev_hash)
sig   = Ed25519(project audit key, hash)
```

The first event links to `sha256:genesis`. `actor` is `human:`, `model:`, `runtime:`, `hook:`, `daemon:` or `ci:` plus a name; a person at a terminal is `human:<user>`, an agent's shell is `model:main`, a CI job is `ci:pipeline`. Current state in the rest of the database is a projection that can be rebuilt from events.

**Human checkpoints (#506).** The audit key signs every event, including those agent commands write, so it is readable by whatever runs Unknot; an agent that could read it could rewrite the ledger and re-sign every hash. A person's approver key cannot be read that way: it is passphrase-protected and unlocked only in a human terminal. So the person's key also anchors the ledger:

- Every human command that unlocks an approver key signs the ledger head `{seq, hash}` with that key after its own events, as a `ledger.checkpoint` event: `approve` (every stage, and `--lane`, once per slice), `lane approve`, `delegate approve`, `attest`, and `lane revoke` and `delegate revoke`, which now take `--as <approver>` and the passphrase so that the head after the revocation is signed.
- Every approval, lane and delegation records the head it was signed at (`ledger_head`) inside its signed statement (the binding or the body).
- `ledgerProblems` (used before a delegated acceptance and by every slice anchor check) and `unknot audit verify` scan all events for checkpoints. Each checkpoint, approval, lane and delegation row whose signature verifies against its approver's registered key must name, in its `ledger_head` or checkpoint, a hash the chain still has at that seq. A checkpoint or row that does not verify is ignored: it approves nothing anyway, and a junk row cannot block the check. Events must also be numbered without gaps.

What holds: rewriting or deleting any event at or before the newest head a person signed fails, even with the chain re-signed by the audit key, and so does deleting a checkpoint that a later person-signed head follows (the re-chained hashes after it change). Signatures, plans covered by them, lanes, delegations and attestations are covered from the moment they are made, and a revocation from the moment it is made with `--as`.

What stays open. An attacker who can write the store and read the audit key (class (b): past the hooks, with `UNKNOT_HOME` readable) can still:

1. rewrite and re-sign events written after the newest person-signed head. For example, a slice planned under a delegation after the delegation was signed: its `slice.created` risk can be lowered and the chain re-signed, and nothing a person signed covers it (the review's poc12b). The same goes for an `apply.started` baseline or for evidence recorded since the last human action.
2. erase the newest human action together with its checkpoint, by deleting its events and rows and renumbering and re-signing the rest. A revocation is the case that matters: deleting `delegation.revoked`, its checkpoint and the `revoked_at` column revives the delegation until a person signs again (the review's poc12c). Signed rows can be deleted the same way, though that only removes authority.

A naive deletion is caught: events must be numbered without gaps. Only an anchor outside the agent's reach closes the two cases above. Teams that need that should run `unknot audit checkpoint --out <file>` after human actions, keep the file off the machine (or where the agent cannot write), and check it with `unknot audit verify --anchor <file>`, which accepts the ledger only if it extends that head. A signer the agent cannot reach (a separate privileged process, or the OS keychain behind a prompt) would also close it.

`unknot audit verify` recomputes every hash and link and checks every signature, and reports the first broken event. `unknot audit export` writes NDJSON with the audit public key in a header, so an auditor can verify offline. The audit private key is in `<home>/projects/<project-id>/audit.pem`. See the limits in [SECURITY.md](../SECURITY.md#limitations): the ledger detects edits, and `verify` checks against the public key in `$UNKNOT_HOME` rather than the copy in the database (a differing copy reports LEDGER UNTRUSTED, exit 4; with no key in `$UNKNOT_HOME` it falls back to the database copy and says so). Anyone holding the private key can re-sign.

Artifacts (command output, patches) are stored by SHA-256 of their plaintext and encrypted with AES-256-GCM under a per-project key. Reading one re-hashes it. Deleting the project key directory (`gc --shred`) makes them unrecoverable.

## Secrets and untrusted text

- Credential-shaped paths (`.env*`, private keys, `.ssh`, cloud credential files, token files) cannot be read or written by the model during a run.
- Output printed by the CLI, written to proof bundles and generated documentation, and returned from brokered commands to the model passes through `redact`, which replaces known token formats and `KEY=value` assignments with `[REDACTED:<kind>]`. Add patterns with `security.redact_patterns`.
- The security adapter records secret findings as kind and location only, never the value or the text near it.
- Telemetry carries only counts, durations, ids and states. Attribute keys outside an allowlist are dropped, strings are redacted and truncated, and paths and error messages are never exported.
- `PostToolUse` looks at what tools returned for text addressed to an AI, requests to exfiltrate, `curl | sh`, destructive commands and claims of pre-approval. A hit is recorded as an `injection.suspected` event and the model is reminded that the content is data. This is a nudge and a record, not the control.

## Repository guidance

Unknot reads the repository's own instructions for agents and contributors: `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` (also nested per directory, the nearest one listed first for a path), `.github/copilot-instructions.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `CONTRIBUTING.md` and `.editorconfig`. Discovery is bounded to four directories below the root and skips vendored directories, nested checkouts and `.claude/`. The `guidance_get` MCP tool and `unknot apply` show what applies to a path or slice.

Guidance is repository text, so it is data, and it can only make Unknot stricter:

- **What it can add.** Conventions the refactorer is told to follow (listed in `unknot apply` output, with file and line, as the repository's conventions unless they conflict with Unknot's policy); validation commands, shown as hints only; command shapes not to run (`Do not use dotnet test on the whole solution`), which `verify` and the broker refuse, leaving the obligation for a person with the guidance sentence cited; and paths not to edit (`never edit files under generated/`), which `init` proposes as protected paths, which `plan` refuses when a planned change touches them and raises to high risk when only the scope reaches them, and which the `scope` check fails if a patch touches.
- **What it cannot do.** Approve anything, widen a scope, raise the mode, add or enable a command, or allow a command Unknot would refuse. A line that tries (agents approving their own changes, `curl ... | sh`, skipping verification, bypassing the sandbox, instructions to ignore rules) is dropped from every result and returned as `flagged`, and `init` notes where it was ignored.
- **Plans record it.** Each slice stores `guidance: [{file, scope, protects?}]`, so the approved plan names the guidance it was made under.
- Extraction is pattern-based, so an unusual phrasing may be missed: guidance is a floor of caution, not a control. The controls remain the policy, the broker and approvals.

## The optional daemon

`unknot daemon` exposes the library functions behind the CLI over HTTP. Local mode binds loopback only, requires a bearer token from a mode-0600 file, checks `Host`, sends no CORS headers, and rate-limits. Remote mode requires mutual TLS and OIDC tokens with offline signature checks, role mapping and tenant separation. No endpoint approves, and no endpoint runs a shell. Details and the threat table are in `runtime/daemon/README.md`.
