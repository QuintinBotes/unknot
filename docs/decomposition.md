# Monolith decomposition

`unknot decompose` answers one question for a backend or frontend monolith: given what the code, the data, the history and the ownership map show, is there a boundary worth drawing, and what is the least invasive way to draw it? "Leave it alone" is a valid answer and often the right one.

It is read-only for source. It builds a graph of how modules relate, proposes candidate boundaries, measures them, evaluates ten treatments against the measurements, and saves one recommendation per candidate under `.unknot/decompositions/DEC-xxxx.json`. A recommendation can then be turned into a campaign with `unknot plan --from DEC-xxxx`.

The research basis, with sources and the line between what is sourced and what is a Unknot heuristic, is in [docs/research/decomposition.md](research/decomposition.md). The design is spec §15A.

## The ladder

```
retain -> modularize in place -> extract module/package -> extract service or micro-frontend
```

This follows Fowler's MonolithFirst and Shopify's account of their modular monolith (research brief §2.1, §0): make the boundary real inside one process first, where it is cheap to move, and only add a network boundary when something concrete requires it. Each rung needs measured evidence; skipping one needs a recorded reason.

Static boundary evidence has limits. Shopify reported that a package with zero Packwerk violations could still fail when run in isolation (brief §0, item 9). So evidence gaps lower confidence, and unstable candidates are reported as uncertainty rather than silently chosen.

## Drivers

Splitting something has a cost, so it needs a reason. Unknot calls the reason a **driver**, from a closed list:

| Driver | Evidence that would substantiate it |
|---|---|
| `independent_deploy` | Deployables that release together; waits on a release train; co-change across team boundaries |
| `independent_scale` | Capabilities with different resource profiles in runtime metrics |
| `availability_isolation` | Incidents that propagate between capabilities; different SLOs |
| `security_isolation` | Different data classification or privilege per capability |
| `team_autonomy` | Two or more teams in one deployable, with merge contention |
| `technology_divergence` | A capability that needs a different runtime or framework |
| `build_time` | Build or test time dominated by unaffected areas |

Record drivers with `--driver <id>` (repeatable) or in `decomposition.drivers` in the config, with optional `scope`, `evidence`, `owner`, `source` and `quote`. To say where and in whose words a driver was stated, add `--driver-source <id>=<url or document>` and `--driver-quote <id>="<the sentence>"` (both repeatable, one per driver), or list them in a small JSON file, `--drivers-file drivers.json`, holding `[{"driver": "<id>", "source": "...", "quote": "..."}]` or `{"<id>": {"source": "...", "quote": "..."}}`; the file's drivers are recorded like `--driver`, and flags override the file. A value without `<id>=` still applies to every `--driver` given on that command line. Each record keeps `driver_provenance: [{ driver, source, quote }]`. When a record replaces an earlier one (a rerun after the members changed) or rewrites its own, a driver with neither a source nor a quote takes both from the nearest record in its `supersedes` chain (newest first; a loop or a chain deeper than 50 ends the walk) that has them for that driver, even when records in between were written without, and the entry says so with `carried_from: "DEC-xxxx"`; words given now win. When the same quote appears under several drivers, including in an older record, it is shared context. JSON flags it with `quote_unspecific: true`, and `show` prints it once without driver-specific attribution. When a driver has no source or quote and none can be carried, the output starts with a notice that says so (`driver_provenance_missing` in `--json`, listing every driver whose saved provenance has neither a source nor a driver-specific quote). A source without a quote is stored as such (`quote: null`): a driver still needs the person's words. Unknot never infers a driver from the code and never picks one to make a treatment available. The `/unknot:decompose` skill tells Claude the same: a driver comes only from what you say.

With no driver (none on the command line, none in the configuration) the first lines of the output, and `notices` in `--json`, say that only treatments needing no driver can be recommended (T0, T1 and the frontend modular monolith), that service extraction (T3) and micro-frontends (T7) need one, and show `--driver <id>`. With `--summary --json` the notice goes to stderr and stdout is the candidate array.

With no driver, service extraction (T3) and micro-frontends (T7) are not offered. Retain, modularize in place (T1), extract module (T2) and the frontend modular monolith (T8) need no driver.

## The affinity graph

Boundary discovery works on a weighted graph over source modules (test files and placeholders excluded). CI configuration and its helper scripts under `.github/`, `.gitlab/`, `.circleci/`, `.buildkite/`, `.azure-pipelines/`, `.azuredevops/` and `.teamcity/` stay in that graph, so the grouping of the rest does not move, but they are members of no candidate. The edge weight between modules a and b is

```
w(a,b) = structural x S(a,b) + data x D(a,b) + evolutionary x E(a,b) + semantic x M(a,b)
```

Each component is first scaled to the range 0 to 1 (divided by its largest value), so the weights mean what they say.

**Build units are the modules of compiled languages.** For a language whose row in the language table declares `buildUnit` (C#, Java, Kotlin and Rust), a file belongs to the build unit the language adapter assigns it to: the .NET project, Maven or Gradle module or crate whose manifest directory is its nearest ancestor. That unit is one module of the affinity graph, and structural, data, semantic and runtime weights roll up from files. The evolutionary weight uses commits shared by the units. A file in no build unit, and every file of another language, stays a module of its own. A repository with fewer than three build units keeps one module per file, since one or two projects leave no groups of projects to choose between. A build unit's `package` node is keyed by its manifest's repository-relative path (`package:src/Shop.Orders/Shop.Orders.csproj`), so two projects with the same name stay two modules; a `ProjectReference` resolves to the manifest at the referenced path. A linked file compiled by several projects belongs to the nearest one. `analyses.<target>` gives `modules` (the units), `units` (their ids) and `files`; each candidate lists its `units`, each with its `kind` (`build_unit` or `file`), its `manifest` (a build unit) and `files`, and takes its name from the unit with the most member files (`name_basis: build_unit`). Ties include up to three names. The record gives their combined share as `candidate.name_share`, which `show` displays as a percentage. A unit's name is its project, module or crate name; when two units share one, each gets the fewest trailing folders of its directory that tell them apart (`billing/Api` and `shipping/Api`), and the architecture views name their package units the same way. A record written before units were keyed by path is listed as replaced once a run writes path-keyed records for its target. `modules` in a record still lists every member file, so a unit's files are one step away (and `unknot graph node package:<manifest path>` lists them as `CONTAINS` edges). A test project's files stay out of the candidates, as all test files do, and still count as tests of the files they test.

**Shared kernel.** Set `decomposition.shared_kernel` to select platform code by path, glob, namespace prefix, module ID or build-unit ID. Matching modules and their incident affinity edges are excluded from clustering. `unknot graph hubs` also excludes those modules from the rankings and neighbour counts. Its exclusion count reflects the ranking's scope. Decomposition JSON and the `decomposition.recommended` event report `shared_kernel` with the selectors, scope count and first 50 module IDs. Decompose, graph hubs and doctor flag selectors that match no mapped module. After `unknot diagnose` has recorded hub-module findings, `unknot decompose --summary` suggests up to five in-scope modules from the highest-priority open findings.

**An oversized build unit is drilled into.** In a whole-repository run, a build unit with at least `decomposition.drill_down_files` source files (default 1000) in a non-robust candidate or the remainder can yield type-level sub-candidates. This also applies when the repository has too few projects to partition by build unit. Type clustering uses mapped classes, interfaces and records, with weighted evidence from calls, references (including navigation properties), imports, foreign keys between ORM-mapped tables and file co-change. Types in the same file and the files of a partial type stay together. The same community detection and robustness checks apply.

A type that more than 40 other types in the unit use, such as an entity base class, carries no structural affinity, so it cannot link unrelated types. In a unit where 500 or more types have users, the bar is 1.25 times the unit's 99th-percentile fan-in when that is higher than 40. Compiler-resolved references, from a SCIP index, find more users of every type, and a fixed 40 would cut a unit's central entities out of their contexts.

Each sub-candidate records `drill_down_of` and `shared_layer_share`, the fraction of the unit's source files it covers. The denominator includes source files without clustering types and configured shared-kernel files in the unit. Files without a clustering type join the candidate of their strongest connected type when one is available. The drill-down entry includes `level: "type"` and `unassigned_files`, the count of such files left in the unit's remainder.

When type clustering yields no sub-candidates, the file-level drill-down can still partition a non-root unit above the threshold if the top-level partition uses build units. It uses the same partition and fingerprints as `unknot decompose '<unit directory>/**'` when no other project is nested there. Its notice and JSON include that scoped command. Both drill-downs omit groups that repeat the whole unit. `list` and `prune` recognize drill-down records as current partitions.

| Component | What it measures | Source |
|---|---|---|
| S, structural | Imports (weighted by number of imported names) and calls, rolled up to modules. Imports through pure JavaScript, TypeScript and Python re-export barrels are attributed to the modules supplying those names. Each untraceable name or namespace import divides its weight among all reachable re-export targets. Cycle checks read the original imports. | Language adapters |
| D, data | Modules touching the same table, with a weight of 1.0 for a write and 0.5 for a read. Each unordered EF Core entity pair adds one relationship between its modules. Tables with more than 40 users and EF entities with more than 40 module neighbours are skipped as hubs | Database adapter, ORM and SQL facts |
| E, evolutionary | Git co-change degree between modules. Each eligible commit counts once per pair of modules it touches, including build units with many changed files. Commits touching more than `max_changeset` files (default 50) are ignored. The minimum `min_shared_commits` (default 10) applies to each pair after counting the commits. Degree is the shared count divided by the mean of the two modules’ revision counts. The window is `history_days` (default 365), extended as configured by `history_min_commits` | `git log` |
| M, semantic | Overlap of domain words in paths and exported names, for modules already related or in the same directory | Paths and symbols |

Defaults are 0.35, 0.30, 0.25, 0.10. They are heuristics, they are configurable (`decomposition.weights`), and every recommendation lists the weights used. A fifth component, R (`weights.runtime`, default 0.25), couples services from imported traces: `RUNTIME_CALLS` between services link the services' entry modules (modules exposing endpoints under the service's `code_root`, else up to 20 modules), weighted log(1+calls). It is used only when traces exist.

The `decomposition.shared-table-writers` and `database.multiple-writers` findings and the T2/T3 shared-writer checks exclude writers the census classifies as test code, including test projects.
When co-change is unmeasured, `map` reports the reason, such as a shallow boundary inside the window, too few commits touching mapped source files, missing promisor objects in a partial clone, or no Git history. The shallow-clone notice gives a date for `git fetch --shallow-since=<date>` and also lists `git fetch --unshallow`. In decomposition, `analyses.<target>.components.evolutionary` is `unmeasured`. Records carry `unmeasured: ["evolutionary"]` and explain the gap.

## Candidates

The summary reports the number of top-level candidates written and how many met the configured robustness threshold. In JSON, `analyses.<target>.candidates` and `robust_candidates` give those counts, while `robustness` describes all clustering communities. Drill-down counts are reported separately. `list`, `show` and `--summary` give candidate sizes in files. `show` also gives build-unit counts when applicable and reports the scope counts in files.

Pure re-export barrels remain in the affinity graph and keep their forwarding links for candidate membership and first-slice scope. If production code in another package imports a barrel, clustering respects the boundary of the package that owns it. Coupling metrics still include the full affinity across that boundary.

Decomposition excludes private JavaScript workspace packages whose mapped files are entirely tooling, such as configuration, lint rules, test setup and build scripts. Workspace membership comes from npm workspaces, pnpm or Lerna declarations. A runtime dependency declaration or an import from another package’s production source keeps a package eligible, including imports through a path alias or relative path. Development dependencies and imports from tests or tooling files do not prevent exclusion. The summary names excluded packages by path. JSON includes those paths under `excluded_tooling` when exclusions apply.

Schema migration files stay in the mapped graph and are excluded from candidate formation. This applies to files identified as migrations by the database adapter and to files under conventional directories such as Django `migrations/`, Alembic `alembic/versions/`, EF Core `Migrations/`, Rails `db/migrate/`, Flyway `db/migration/` and Liquibase `db/changelog/`.

An unstable candidate with at least 1,000 files and at least 20% of the analysed files is checked again on its own. If the check yields fewer than two stable groups of at least two files each, the record names it **tangled core / remainder** and recommends retaining it (T0).

Candidates are communities found by the Leiden algorithm on the affinity graph. They are then stress-tested:

- Leiden at five resolutions (0.5, 0.75, 1, 1.25, 1.5);
- label propagation as an independent algorithm;
- five trials with every edge weight randomly perturbed by up to 50%.

A candidate is **robust** only if at least `thresholds.robustness` (default 0.9) of its modules stay together across all of those runs. A non-robust candidate is still reported, its confidence is set to `low`, and the treatment selection treats an unstable boundary as a contraindication for extraction. Algorithms propose; they never authorize. Results are deterministic (a seeded random generator), so the same graph gives the same candidates.

The summary line shows the modularity Q of the partition and how many candidates were robust.

When mapped changesets are available, `analyses.<target>.co_change` in `decompose --json` reports pairs as `{ a, b, shared, degree }`. `modules` lists build-unit pairs when build units are the modules. `candidates` lists pairs touching a candidate, using `candidate:<id>` from the full JSON details and package or directory IDs for files outside the candidates. A commit counts once per pair before applying the threshold. Distinct changed files are required for an overlapping pair. Each drill-down has its own `co_change` pair list. The text summary shows up to ten pairs per level. Run `map` to refresh a graph saved by an earlier release.

### Scope

`unknot decompose [scope...]` takes the same scope entries as every other command: a path, a glob anchored at the repository root (`src/**/*Billing*/**`), `ns:<namespace>` (modules whose declared namespace or package is that or below it) and `seed:<module or type>~N` (a module, a file name or a type it declares, plus everything within N import hops). Candidates are found among the modules in scope only. When the scope selects no module, or a seed is not found, nothing is written and the command warns (`scope "<entries>" matched 0 of <total> modules`, on stderr and in the text output). `--json` carries `scope: { entries, matched, total, unresolved }`.

### Stable ids

A record's fingerprint is the sha256 of the target, the sorted drivers and the sorted candidate module ids. A rerun that finds a record with the same fingerprint reuses its id and overwrites it, so running `decompose` again does not add records. A changed boundary or driver set is a new recommendation with a new id, except a candidate retained (T0) again with the same target and members: a rerun with only different drivers rewrites its retained record (and its fingerprint) instead of writing a second one; when at least half of its members match an earlier record of the same target that no current boundary rewrites, it names that record in `supersedes` (with `supersedes_overlap`), and `list` shows the earlier one as replaced by it. Each record stores its `fingerprint`, the `graph_generation` it was computed on and its `scope`; `list` marks a record stale when the graph has been rebuilt since. It marks it superseded when it has no fingerprint (an older version wrote it, so no rerun overwrites it) or when its graph generation is older and a run since the rebuild has produced records again without it. `unknot decompose prune [--dry-run]` removes superseded records and lists them; a record named by a campaign or a slice (for example from `plan --from DEC-...`) is kept and reported as referenced.

`--dry-run` computes and prints but writes nothing and allocates no ids: it shows the existing id a real run would overwrite, or `new`.

### Names

A candidate is named after what most of it is: the deepest namespace (module attribute `namespace` or `package`) that a strict majority of its members share, with the members elsewhere noted, as in `Shop.Orders.Checkout (+1 from Shop.Notifications)`. Without a namespace majority, the deepest directory a strict majority share is used the same way. When nothing holds a majority (an even split), the name is the members' common prefix: the namespace, or the common directory prefix with its dominant child. Adding one outlier module to a rerun changes only the note, never the base name. `candidate.name_basis` says which. A majority namespace or directory never ends in plumbing segments (`Dto`, `Dtos`, `Contract(s)`, `Model(s)`, `Request(s)`, `Response(s)`, `ViewModel(s)`): `Commander.V1.Dto` is named `Commander.V1`. When two candidates in one run would share a name, the hub file is appended: `Shop.Catalog (hub ProductService.cs)`, with its folder when the hub files share a file name (`hub a/Customer.cs`). The name is display only; the fingerprint does not use it. `candidate.top_files` lists up to five members by fan-in.

### Reading the output

- The text output of `unknot decompose` and `--summary` lists the actionable records only; retained (T0) ones are one line, `N candidates retained (no change recommended): unknot decompose list --treatment T0` (on a dry run, which saves nothing: listed in `--json`). `--json` lists every record.
- `unknot decompose --summary` prints one line per actionable candidate with id, name, size, treatment, confidence, extraction readiness and the top reason the next more invasive treatment was rejected. The text adds a `Sequence:` section (enablement and actionable treatments) and JSON includes the sequencing fields on each top-level candidate row.
- `unknot decompose list [--treatment <T>]` shows the saved records (id, name, target, treatment, confidence, readiness, size, stale, superseded and why), only those with treatment `<T>` when given.
- `unknot decompose prune [--dry-run]` removes the superseded records and says which; records that a campaign or slice references stay.
- `unknot decompose show <DEC-id> [--json]` prints one record with its extraction-readiness score, metrics, a Contracts section (`contracts.present`, `clients.count`, then each route with its client interfaces and, when a workspace map supplied it, the repository that serves it; `unmeasured` when none was looked for or found), favouring signals with their evidence, rejections, a readiness table and the gaps. `list` and `show` are subcommands only as the first positional.

### Extraction readiness

`decompose`, `decompose list` and `decompose --summary` put actionable treatments before retain (T0). Within each group, candidates of at least `decomposition.min_candidate_files` files (default 5) precede smaller ones, so a 40-file feature is read before a 2-file folder whose readiness is higher; then top-level records precede drill-downs. Records then sort by descending `readiness`, with ties broken by larger file count, lower boundary coupling and DEC id, in that order. Unmeasured coupling sorts as 1, the maximum. The score is the mean of six terms, rounded to three decimal places. Each term lies between 0 and 1.

| Signal | Term |
|---|---|
| Cohesion | `boundary.cohesion` |
| Cycle edges | `1 / (1 + cycle.boundary_edges)` |
| Outbound dependencies per file | `1 / (1 + boundary.outbound_dependencies / file count)` |
| Co-change leak | `1 - module.co_change_leak` |
| Robustness | `boundary.stability`, or 1 for a robust candidate and 0 for an unstable candidate when stability is unavailable |
| Shared writers | `1 / (1 + boundary.shared_table_writers)` |

Each unmeasured term contributes 0.5. Older records get a score from their saved metrics when read, and their treatment predicate table is exposed as `readiness_checks`. A higher score helps prioritize review. Treatment selection uses its own measured predicates.

Set `decomposition.relative_thresholds: true` to relax the T2 interface count applicability threshold and T3 outbound dependency contraindication when the absolute counts would be too restrictive. For each metric with at least four measured candidates, sort the counts and take the value at position `ceil(n / 4)` (one-based). Use the larger of that value and the absolute limit (5 interfaces or 3 outbound dependencies). Top-level candidates are compared within their target, and each drill-down uses its own cohort. The record's `heuristics_used` and `readiness_checks` show the limits applied. All other predicates and driver requirements still apply.

### Extraction sequence

The sequence covers the current run's top-level candidates. Imports and calls between candidate modules point from caller to callee. Each candidate's treatment goes in a later wave than its dependencies, with cyclic candidates sharing a wave and requiring coordination. Among eligible candidates, the sequence puts core, supporting and undeclared tiers before generic, then defers a shared dependency (consumed by two or more candidates) when possible. Within those priorities it puts higher pain first and breaks ties by id. Pain is `boundary.coupling × module.co_change_leak`, rounded to six decimal places, with a missing factor contributing zero.

Wave 0 lists enablement for candidates with shared-table writers (agree ownership and write contracts) or cross-boundary calls (pin call contracts and document event prerequisites). Later waves carry the selected treatments, including retain decisions. The JSON summary stays an array in readiness order. Top-level rows carry `wave` and `sequencing` with `order`, `pain`, `depends_on`, `enable` and any `cycle` members. Read the nonempty `enable` entries first, then the treatments in `order`. The regular JSON report also includes the flattened `sequence` in execution order. Preview references such as `new-1` identify unsaved candidates within a dry run.

`plan --from DEC-xxxx` reads the saved wave, pain, dependencies and tier advice into the campaign rationale. For extraction treatments (T2, T3 and T7), it adds the indicated enablement as prerequisite slices before the extraction. Dependencies between DEC records describe the order to use when planning separate campaigns.

### Declared value tiers

Declare value tiers in `decomposition.value_tiers` using a list of entries such as `{tier: core, match: ["src/orders/**", "ns:Shop.Orders"], source: "Architecture decision 12", quote: "Order orchestration differentiates us."}`. All matching paths and namespaces for a tier are combined, and each module counts once per tier. A tier is assigned only when exactly one tier covers more than half of the candidate's modules. The record's `value_tier` gives the matched count, contributing declarations and their provenance, and a treatment note. For core, the note suggests rethinking or redesigning the capability. For generic, it favours buy-and-wrap or lift-and-shift. This advice accompanies the selected treatment and its evidence gates.

### Compare with a declared context map

After running `unknot map` and `unknot decompose`, run `unknot decompose compare --context-map contexts.json` for text tables, or add `--json` for a report with `top_level` and `drill_down` results. The command uses the latest saved decomposition results on the current graph. The existing `unknot decompose compare <scenario.json>` form still predicts the effect of moving a member.

Put the JSON file inside the repository. Use either a `contexts` object or an array of `{ "name": "...", "globs": [...] }` entries with unique names.

```json
{
  "contexts": {
    "Billing": ["src/Billing/**", "src/Shared/Invoice.cs"],
    "Shipping": ["src/Shipping/**/*.cs"]
  }
}
```

Paths and globs are anchored at the repository root and matched against mapped module files. Files outside the saved run's scope still count toward the declared context if they are mapped. A file counts once per matching context, and can belong to several contexts.

Each level reports the saved record with the highest Jaccard score for each context. Jaccard divides shared files by all distinct files in the candidate or context. Purity divides shared files by the candidate's file count, and coverage divides them by the context's file count. Ties go to the first record by ID. With no shared files, the best match is empty and all three scores are zero. A context with a best Jaccard score below 0.2 is unmatched. A candidate is flagged as spanning contexts when at least three each contain more than 10% of its files.

Set `decomposition.context_map: contexts.json` to annotate saved recommendations and `decompose show` with `declared_context: { name, share }` when a context contains more than half of the candidate's files. The largest share wins, with ties resolved by context name. The annotation leaves candidate formation and treatment selection unchanged.

### Metrics

Computed for each candidate. They are relative to your repository, not absolute grades, and each missing one is listed in `evidence_gaps` instead of being guessed.

| Metric (signal name) | Meaning | Needs |
|---|---|---|
| Size (`boundary.size`) | Files in the candidate. The candidate is flagged nano or mega when its count of modules (build units where they apply, else files) is outside `size_band`. Without `decomposition.size_band` in the configuration the band is derived from the number of modules n, `[max(2, round(√n / 2)), max(3, round(2√n))]` (5 to 20 at 100 modules), and the record's `heuristics_used` says `size_band=<lo>-<hi> (derived from n modules)`; a configured band is used as it is | graph |
| Interface count (`boundary.interface_count`) | Candidate modules used from outside | imports |
| Cohesion, coupling, stability (`boundary.cohesion`, `boundary.coupling`, `boundary.stability`) | Share of the affinity weight touching the candidate that stays inside, the share that leaves it, and how steadily its modules stay together under perturbation | affinity graph |
| Test code | Test code is never a candidate member. The census marks files in test projects as tests: directories named `*.Tests`, `*.UnitTests`, `*.IntegrationTests`, `*.FunctionalTests`, `*.Specs`, `*Tests`, a project file named like a test project (`*Tests.csproj`, `*Specs.csproj`), and anything under a project whose file references `Microsoft.NET.Test.Sdk`, xunit, NUnit or MSTest or sets `<IsTestProject>true` (each project file is read once). A re-map extracts a file again when its classification changes, even if its bytes did not | census |
| Folded siblings | A module outside the clustered members that only candidate members import, in a directory a member occupies or below one where the candidate has at least two members (never below the root or a top-level directory), is part of the candidate (repeated until none is left) so it does not count as a reverse dependency of its own owner. A whole small cluster that only the candidate uses joins it the same way and is no longer a candidate of its own. `candidate.folded_siblings` lists each with the reason | imports |
| Outbound dependencies (`boundary.outbound_dependencies`; called `boundary.reverse_deps` before 0.3.0) | Imports from the candidate into the rest of the system, that is what the candidate depends on, without low-confidence edges (resolved only by namespace) and without imports into test modules. Those are reported as `boundary.outbound_dependencies_low_confidence` and `boundary.outbound_dependencies_test`; the record lists the ten most-imported targets in `candidate.outbound_dependency_targets` (`reverse_dependency_targets` until 0.3.0) so a reader can check. The value counts import edges, and it is the one treatment selection quotes in a rejection; the same imports counted by the distinct modules they reach are a separate metric, `boundary.outbound_dependency_modules`. A metric name has one value per record: every metric a treatment evaluation names equals the value in the candidate's `metrics` | imports |
| Internal imports, cycle signal (`boundary.internal_imports`, `cycle.boundary_edges`) | The candidate's own part in a dependency cycle (it blocks extraction): with the candidate collapsed to one node, the number of its boundary import edges that lie on a cycle through it. An edge out counts when its target leads back into the candidate, an edge in when the candidate leads to its source, through files outside it; this includes a path that leaves through one member and returns through another. The evidence lists exactly those edges (a record's signal cites the first 20, as for every signal), so candidates that join one strongly connected component through different edges cite different evidence, and growing the far side of that component changes nothing for a candidate it does not touch. Treatment selection reads this signal. `cycle.size` (and `cycle.crossing_size`, the same number under a clearer name) is the size of the largest component crossing the boundary, kept as context only: every candidate touching a large component shares it, so no treatment depends on it. A cycle wholly inside the candidate is `boundary.internal_cycle_size`, and its members, elementary cycles, edges to cut and declared-only edges are in `candidate.cycle_detail` | imports |
| Shared-table writers (`boundary.shared_table_writers`) | Tables written by production code both inside and outside the candidate | Table access facts and census test classification |
| Cross-boundary joins (`boundary.cross_joins`) | Joins between tables on opposite sides, including one per FK-backed EF Core entity pair with tables owned on opposite sides. A SQL join for a table pair already covered by an EF foreign key adds evidence to the same count | Table access and EF Core model facts |
| Cross-boundary ORM relationships (`boundary.orm_relationships`) | Unordered EF Core entity pairs with navigation or FK evidence on opposite sides, subject to the 40-user hub cap | EF Core relationship edges |
| Cross-boundary ORM foreign keys (`boundary.orm_foreign_keys`) | Cross-boundary ORM relationships backed by at least one identified foreign key | EF Core relationship edges |
| Event evidence (`boundary.events_present`) | 1 when the candidate declares an event or publishes to or consumes from a mapped event or messaging channel, otherwise 0 | Event nodes and `PUBLISHES`/`CONSUMES` edges |
| Cross-boundary transactions (`boundary.cross_transactions`) | Transactions spanning tables of different candidates | transaction facts |
| Co-change leak (`module.co_change_leak`) | Sum of retained shared-commit counts with external groups, divided by that sum plus the retained count of commits touching at least two files inside the candidate. A commit can contribute to multiple group pairs. The shared-commit threshold applies to each pair and to the internal count | git history |
| Ownership alignment (`ownership.alignment`, `owners.count`) | Largest single-owner share of the candidate | CODEOWNERS or a catalog |
| Interceptable (`requests.interceptable`) | The candidate exposes routable entry points, or a traced service or endpoint whose `code_root` maps into it shows requests arriving | endpoint facts, imported traces |
| Tests (`tests.present`) | Tests that cover the candidate's modules | test facts |
| Cross-boundary calls per request (`boundary.calls_per_request_p95`) | Chattiness | imported traces |

Shared writers are unmeasured without table writer facts. Cross-boundary joins are unmeasured without table writer facts or crossing EF relationships. Without traces, chattiness is unmeasured.

An interceptable value of 0 means "no routable seam (HTTP route or queue entry) visible in this repository", not that none exists. A caller in another repository or a gateway would show an existing seam; the evidence gap says to import its traces (`evidence.traces`) or a catalog that names the endpoints (`evidence.catalogs`).

## Treatments

Ten treatments, each a pattern card in `patterns/decomposition/` with applicability signals, contraindications, a first safe slice, proof obligations and a recovery.

| ID | Treatment | Rejected when (examples) | First slice |
|---|---|---|---|
| T0 | Retain | Never; always valid | Document why, and what evidence would change the decision |
| T1 | Modularize in place | Nothing structural; missing tests only add a characterization step first | Boundary rules in warn mode, with a baseline of existing violations |
| T2 | Extract module or package | Cycle with the rest of the code; shared-table writers; no tests | A facade in front of the module; old paths delegate to it |
| T3 | Extract service (strangler fig) | No driver; requests cannot be intercepted; no traces; cross-boundary transactions without a saga design; shared-table writers; ownership alignment below 0.8; chatty boundary; many reverse dependencies; unstable boundary | An identity routing facade at 0% traffic, then shadow, then canary |
| T4 | Branch by abstraction | No stable interface can be defined | An interface plus an adapter that delegates to the current code |
| T5 | Parallel change | Consumers unknown; old and new cannot coexist | Expand only (additive) |
| T6 | Database decomposition | Strict atomicity with no saga; no reconciliation; no proven restore | Ownership annotation and a read-only view or wrapper; no data moves |
| T7 | Micro-frontend by route | No driver; one owner; heavy shared state; frequent cross-zone navigation; no per-app CI/CD | An identity reverse-proxy route, then one low-coupling route |
| T8 | Frontend modular monolith | A strong independent-deploy driver across teams (consider T7) | Layer or slice import rules in warn mode with a baseline |
| T9 | Backend for frontend | One client; identical requests; latency budget cannot absorb a hop | One read-only BFF endpoint for one screen |

For the first T1 slice, declare the allowed direction of dependencies under `architecture.rules` and run `unknot map` and `unknot diagnose` to review the violations. Run `unknot architecture rules freeze` and commit the resulting baseline alongside the rules. Subsequent slices verify new dependencies against those boundaries.

The thresholds inside the cards (0.8 ownership, 0.2 co-change leak, 5 calls per request) are heuristics. The output labels them as such. The cards keep 0.8, 0.2 and 5 as defaults. `decomposition.thresholds.ownership_alignment`, `co_change_leak` and `chatty_calls_p95` override them (see [configuration.md](configuration.md#decomposition)).

### Measured runtime traffic

Runtime call edges, whether from imported traces or from a table loaded with `unknot import runtime` (see [runtime-evidence.md](runtime-evidence.md#import-table-call-volumes-latency-and-errors)), give each candidate these measured signals. A runtime edge counts when one side belongs to the candidate and the other lies wholly outside it. A caller or callee belongs to the candidate through its module (a symbol through its file, a route through the code that exposes it, a service through the modules under its `code_root`); rows that resolve to a service count for every module under its root, so prefer module, symbol or route rows when you can.

| Signal | Meaning |
|---|---|
| `runtime.cross_boundary_calls` | Calls crossing the boundary in either direction, summed over the window. |
| `runtime.cross_boundary_p95_ms` | The largest p95 among the crossing rows. |
| `runtime.cross_boundary_error_rate` | Error rate across the crossing rows, weighted by calls. |
| `runtime.boundary_coverage` | Coverage, defined below. |

The record's `runtime_evidence` labels these `observed`, with the window the rows cover (earliest start, latest end), the sources, the coverage and whether the cap lifted. Each runtime signal also carries the age of the edges it was measured on (see "Evidence age" below). Evidence past its expiry (window end plus `ttl_days`, default 14) is still used and reported, marked stale.

[Imported table usage](runtime-evidence.md#import-table-usage) contributes to data affinity through the modules that expose the observed endpoints. Positive write counts contribute to shared-writer checks for T3 and T6. Positive reads and operations of unknown kind contribute access evidence. The recommendation's `table_access_evidence` cites up to 50 endpoint-to-table edges and 50 associated tables with their hit totals. It records the sources and observation window. The `runtime.table_accesses` metric counts all endpoint-attributed hits for the candidate. Call coverage and its confidence cap still use cross-module call observations.

**Coverage** is the share of the candidate's boundary edges that runtime rows connect. A boundary edge is a static import between a module in the candidate and a module outside it, in either direction; it is covered when some runtime edge joins the two modules (or things that belong to them). The cap lifts when coverage is at least `COVERAGE_THRESHOLD` (0.5) and at least one runtime edge crosses the boundary. Both the definition and the threshold live in `runtime/decompose/runtime-evidence.mjs` and nowhere else. A candidate with no static boundary edge has no coverage to measure and keeps the cap.

### How a treatment is chosen

For each candidate:

1. Evaluate all treatments that apply to the target (backend: T0 to T6 and T9; frontend: T0, T2, T7, T8, T9) against the candidate's measured signals. A condition whose measurement does not exist yields `insufficient_evidence`, never a pass.
2. Discard contraindicated treatments, recording why. If tests are missing, behaviour-preserving treatments (T1, T2, T4, T5, T8) are not discarded; they get a `characterization` step in front.
3. Discard treatments that do not serve a recorded driver. T0, T1, T2 and T8 need none. T6 serves no driver by itself: it is the data prerequisite for T3.
4. Discard treatments with insufficient evidence.
5. Of what is left, prefer treatments that serve a recorded driver, and among those pick the least invasive: `T0 < T1 < T2 = T4 = T5 < T6 < T8 = T9 < T7 < T3`.
6. If T3 wins with fresh evidence of shared-table writers, cross joins or a cross-boundary EF foreign key, T6 precedes T3. The record recommends T6 and cites the supporting edges. If T6 is contraindicated, selection falls back to another treatment. T2 remains independent of EF relationship evidence.
7. If nothing fits and serves, the answer is T0 with a `retain_reason`. When a driver is recorded and evidence is missing, the recommendation also carries a preparation sequence (contracts, observability, ownership, whichever is missing). `unknot plan --from DEC-xxxx` then creates evidence-gathering slices (contract tests, correlation IDs and tracing, CODEOWNERS) instead of failing.

A selected backend treatment other than retain gets an `expose-events` step when fresh EF navigation, foreign-key or shared-writer evidence crosses the boundary and the candidate has no mapped event evidence. Event declarations and publish or consume edges, including edges to topics and queues, qualify as event evidence. The step follows any required characterization tests and precedes the selected treatment. It commits one versioned domain event to an outbox in the owning transaction. The recommendation cites the shared-data evidence, and `unknot plan --from DEC-xxxx` includes the outbox slice in sequence. [Expose Domain Events First card](../patterns/migration/expose-events.yaml)

Every recommendation cites the favouring signals with measured values, lists every contraindication it checked, lists the rejected treatments with reasons, and lists the evidence gaps. Confidence is `high` only with at least two favouring signals and at most two evidence gaps, `medium` with one favouring signal or none needed (retain), and `low` for an unstable candidate. Static evidence alone caps an extraction (T3, T6, T7) at `medium`: a recommendation that would be `high` is lowered to `medium`, with `confidence_cap` saying why and the reason listed among the evidence gaps. Enough runtime evidence lifts the cap (see "Measured runtime traffic" below). The cap never raises a lower confidence. A boundary resting mostly on name-matched edges is one step less sure: `candidate.metrics['boundary.inferred_share']` is the share of the module-to-module import and call edges touching its members that are labelled `inferred`, and at 0.5 or more (a heuristic) a `high` or `medium` confidence drops one step, with `confidence_lowered` saying why and the reason listed among the evidence gaps. A candidate nothing crosses (no module outside it uses it, `module.consumers` 0, and no affinity leaves it, `boundary.coupling` 0) is `low`: perturbing edges cannot move a boundary no edge touches, so its stability says nothing, and `confidence_lowered` says so. On a candidate under `decomposition.min_candidate_files` files, `module.co_change_leak` is low-support: a share of commits over so few files is noise. A treatment favoured only by low-support (or expired) signals is rejected with that reason, so such a leak alone never selects T1 over retain; beside another favouring signal it still counts, marked `low_support: true`. Counted facts (cycle edges, layer violations, foreign keys) are not samples and keep their weight.

**Evidence age.** Imported runtime, transaction and delivery facts carry an observed window and an expiry (window end plus `ttl_days`, default 14). Each runtime or data signal a record uses (`traces.available`, the `runtime.*` signals, `boundary.cross_transactions` from imported database statistics, `service.deploy_coupling`) gets `{ age_days, expires_at, stale }` in the record's `evidence_age` and on its `readiness_checks` rows: `age_days` is whole days from the earliest window end among the facts used to the run's time, `expires_at` the earliest expiry among them. A fact with no window has `age_days: null` and a gap says its age is unknown. Expiry is not a cliff: expired evidence is still reported with its value, marked `stale: true`, and the record's confidence drops one step (one step per record, however many signals are stale), with `confidence_lowered` naming the stale signals and how long ago they expired, and a gap per kind of evidence. A stale signal never favours a treatment on its own: a treatment whose only favouring signals are stale is rejected for insufficient evidence, and a stale signal beside a fresh one is marked `stale` among the favouring signals. Up to 0.4.0 expired facts were dropped, so a recommendation could change the day after expiry without saying the evidence had aged.

What this means in practice:

- **Retain is common.** Candidates measure `module.consumers` (external modules importing the candidate), `contracts.present` (1 when an endpoint it serves is described by an OpenAPI or Pact file or declared by a typed HTTP client interface in the graph, or when one of its modules declares, consumes or imports such a client; 0 when it exposes endpoints and none qualifies; the routes and the number of clients per route are in the record (`candidate.contracts`), and `clients.count` is the number of distinct client interfaces; both are in `candidate.metrics` (absent, shown as `unmeasured`, when the candidate exposes no endpoint and declares no client) and in the readiness rows of the treatments that use them, and a candidate's client routes add an evidence gap naming them as a seam seen from the client side, served elsewhere until a workspace map confirms where; in a repository that a `workspace map` has covered, clients in other repositories of a route the candidate serves, and other repositories that serve a route the candidate calls, count too, labelled with the time of the workspace map, and a repository mapped after that map gets a stale-evidence gap), `ci.per_unit_pipeline` (when workflows exist: whether a workflow's path filters all lie inside the candidate's common directory) and `boundary.calls_per_request_p95` (from runtime call edges). Some inputs are still not measured: how the API clients differ (`clients.response_shape_variance`), clients outside the mapped repository and outside a mapped workspace, and navigation between frontend routes. A treatment that needs one of those comes back as `insufficient_evidence` and is not selected. Table facts (from the database adapter or SQL and ORM recognition) are needed before T2 can be considered at all, because shared-table writers is a hard contraindication that must be measured.
- Of the backend treatments, T0 and T1 are the ones you will most often see. T1 appears when there are dependency cycles or co-change across the boundary. For the frontend, T8 appears when there are cross-feature imports, layer violations or cycles.
- T3 needs imported traces, interceptable requests and a per-unit pipeline signal in addition to a driver. Without them it is contraindicated. This is deliberate: the card is conservative, not a bug in your repository.

## Execution rules a recommendation commits to

These are properties of the first slice and the slices after it, not options:

- Backend data follows a ladder: annotate ownership, then a read-only view or wrapper, then move cross-boundary joins into code behind a flag, then an owner-side store with change-data-capture or an outbox, then reconcile, then flip reads (shadow compare), then flip writes, then soak. Dropping legacy objects is its own irreversible slice, human-gated and critical risk.
- A strangler facade starts as identity routing with no behaviour change, proven by parity tests, before any traffic moves.
- Parallel-run experiments must be side-effect free or stubbed. Unknot generates scaffolding only.
- Frontend strangling goes route by route behind a reverse proxy or framework rewrite. The rollback is the route flip. Retiring the old route is a separate contraction slice.
- Every slice is additive and reversible, or marked `irreversible` with a human gate and a restore plan.

## Frontend

A module is treated as frontend if it is a `.jsx`, `.tsx`, `.vue` or `.svelte` file, renders a component, or is JavaScript or TypeScript in a conventional UI directory (`components`, `pages`, `views`, `features`, `widgets`, `routes`, `ui`, `frontend`, `web`, `client`) and not under `server`, `api` or `backend`.

What is recognised from source:

- Routes: Next.js app and pages routers, SvelteKit file routes, and route tables in React Router, Vue Router and Angular style.
- Feature-Sliced Design layers (`app`, `processes`, `pages`, `widgets`, `features`, `entities`, `shared`), and otherwise `features/`, `modules/` or `domains/` folders as feature units. A folder is a layer only inside an FSD root: a directory with at least three of the seven layer folders as direct children, judged from the mapped file paths. A `pages/` or `app/` folder elsewhere is just a folder.
- Cross-feature imports; same-layer cross-slice imports and upward layer imports (violations). A layer violation counts only when both files are under the same FSD root, so a repository with no FSD root gets no `frontend.layer-violation` finding.
- State stores (Redux, and similar by name) and how many route groups use each.

From routes Unknot builds each route's closure (modules reachable by imports, up to depth 6), treats modules used by at least half the routes as shared, and groups routes by their first path segment. Those groups become the vertical split candidates (`R-1`, `R-2`, ...). If no routes are recognised, affinity clustering supplies candidates and the gap is reported. Only vertical (route or domain) splits are proposed; a horizontal fragment split would need an owner per fragment, which Unknot reports as missing and does not invent.

Missing inputs are reported: team count when there are no ownership facts, and navigation between routes, which Unknot cannot know without analytics. Module Federation (`ModuleFederationPlugin`, `@module-federation` packages, `withModuleFederation`, `federation({...})`), single-spa `registerApplication` names and Next.js multi-zone rewrites to external hosts are recognised by text patterns at medium confidence, and the frontend detectors count Module Federation remotes and single-spa apps as frontend applications. Integration options (build-time packages, runtime federation, iframes, multi-zone, server-side composition, web components, edge composition) exist as pattern cards (`unknot pattern list --category frontend`) that you can consult, but `decompose` does not choose among them yet.

## Reading a DEC artifact

`.unknot/decompositions/DEC-xxxx.json` holds one recommendation. The schema is `schemas/decomposition-recommendation.schema.json`. The saved file also carries a few extra fields from the run (`evaluations`, `sequence`, `serves`).

| Field | How to read it |
|---|---|
| `target` | `backend` or `frontend` |
| `driver` | The drivers recorded for this run. Empty means no service extraction or micro-frontend was on offer. |
| `fingerprint`, `graph_generation`, `scope` | What the record was computed from; a rerun with the same fingerprint reuses the id. A record is stale when the graph generation has moved on. |
| `drill_down_of` | Only on a candidate found inside an oversized build unit: that unit's package id (see "An oversized build unit is drilled into") |
| `shared_layer_share` | Fraction of the build unit's source files covered by a type-level drill-down candidate |
| `driver_provenance` | Per driver: `source` and `quote` as given (`null` when missing) |
| `candidate` | `id`, `name`, `name_basis`, `top_files`, `modules`, `robust`, the `metrics` that were measured (including cohesion, coupling and stability) and `reverse_dependency_targets`, `folded_siblings`, `owners` (owner, modules, share; with `unowned_modules`) and, for a candidate below the robustness threshold, `robustness_detail` (the runs that moved members: resolution, label propagation or a weight-perturbation trial with its seed, and the members that moved) |
| `treatment` | The recommendation (T0 to T9). With a data prerequisite, the first step of `sequence`. |
| `sequence` | Steps in order, for example `["characterization", "T1"]` or `["T6", "T3"]` |
| `favoring_signals` | Measured values that support the treatment. Each has `evidence` (up to 20 module or edge ids it was measured on, such as the members and closing edges of a cycle) and a `source` naming the metric and the graph generation |
| `selection_reason` | Non-retain records: why this treatment was chosen and why retaining was not |
| `retain_reason` | Retain (T0) records only: why the boundary is left alone |
| `readiness` | Extraction-readiness score from 0 to 1 |
| `wave`, `sequencing` | Treatment wave and ordered plan input for top-level records |
| `value_tier` | Declared value tier with matching evidence, provenance and treatment advice, when assigned |
| `readiness_checks` | Per rejected treatment (at least T3, and T2 when present): each applicability signal, precondition and contraindication as `{ treatment, signal, value, op, threshold, met, missing_evidence }`, and for a measured runtime or data signal `age_days`, `expires_at` and `stale`. An unmeasured signal has `value: null` and says what evidence would measure it. `show` prints T2 and T3 as a table, with the age column |
| `evidence_age` | Per runtime or data signal: `{ age_days, expires_at, stale }` of the imported evidence it was measured on (see "Evidence age") |
| `contraindications_checked` | Each check, its result (`pass`, `fail`, `unknown`) and the value |
| `rejected_treatments` | Every other treatment and the reason it was discarded. The reason leads with the predicates that failed (`signal=value (need op threshold)`), then the evidence that is missing; `failed_predicates` and `evidence_needed` hold the same as data |
| `drivers_not_served` | `{ driver, would_be_served_by, reason }` for a recorded driver the chosen treatment does not serve although a more invasive treatment would (modularizing in place does not give independent deployment), with why that treatment was rejected |
| `evidence_gaps` | What was not measured. Read these before trusting a recommendation. |
| `confidence` | `low`, `medium` or `high`. Low for unstable candidates. |
| `first_slice` | Exactly one: objective, the shape of the change, the pattern step, scope (every member module, with `include_total` and `truncated`), prerequisite |
| `proof_obligations` | Obligation kinds the slice will need |
| `recovery` | How the first slice is undone |
| `irreversible` | `false` for first slices |
| `retain_score` | 1 for retain; otherwise reduced by each favouring signal. A rough indication of how much the case for acting outweighs the case for waiting. |
| `heuristics_used` | The weights and thresholds in effect, labelled as heuristics |

One detail to be aware of: `contraindications_checked` for a treatment that needs tests is evaluated as if characterization tests existed (the sequence puts them first), so a "no tests" check can show `pass` while `candidate.metrics["tests.present"]` is 0. Trust the metric and the `sequence`.

## Worked example

A small repository with three modules (`orders`, `billing`, `catalog`) under `src/`, six files each, a `CODEOWNERS` file giving each directory to a different team, and git history. In `orders` and `billing`, files imported each other in a loop (`orders/f6 -> orders/h -> billing/g -> orders/f6`), and commits often touched both modules together.

```
$ unknot map
Mapped 22 files at 495d7e4ee1f6 -> 46 nodes, 108 edges (generation 4, 122 ms).
History: 69 commits, 10 co-change pairs (0 oversized commits ignored).

$ unknot decompose --driver team_autonomy
Targets: backend · drivers: team_autonomy
backend: 20 modules, modularity Q=0.5966, 1/3 candidates robust (weights are heuristics)

id        target   candidate    size  treatment  sequence             confidence
DEC-0013  backend  src/billing  7     T1         characterization→T1  low
DEC-0014  backend  src/catalog  6     T0         T0                   medium
DEC-0015  backend  src/orders   7     T1         characterization→T1  low
```

`catalog` has no cycles, no co-change across its boundary and one owner: nothing justifies acting, so Unknot retains it. `orders` and `billing` are tangled together, so modularizing in place is recommended, with tests first. Opening `DEC-0015.json`:

- `favoring_signals`: `cycle.boundary_edges`, measured, from the `cycles` applicability signal of the modularize-in-place card, with the candidate's import edges on the loop with `billing` as its evidence.
- `candidate.robust: false` and `confidence: "low"`: the boundary between `orders` and `billing` moves when weights are perturbed, which is what you would expect when two modules are this entangled. Unknot reports that rather than picking.
- `rejected_treatments`: T2 (extract module) is contraindicated because the candidate is in a dependency cycle with the rest of the code and has no covering tests; T3 (extract service) is contraindicated because the boundary is unstable, there is no interceptable seam and no traces; T4, T5 and T6 "do not serve the recorded driver" `team_autonomy`; T9 has insufficient evidence.
- `evidence_gaps`: no table access facts, no transaction facts, no runtime traces, and the signals the command does not measure yet.
- `first_slice`: "Introduce boundary rules for src/orders in warn mode with a baseline of existing violations." No source moves. Prerequisite: characterization tests that pin current behaviour.
- `proof_obligations`: `characterization`, `architecture-fitness`, `no-new-cycles`, `diff-budget`. `recovery: revert`.

Without `--driver team_autonomy`, the same repository gets T1 for the same two candidates, because T1 needs no driver. With no cycle and no co-change (before the loop was added), all three candidates came back as retain with "insufficient evidence" for T1 and T2 and the reason in `rejected_treatments`.

The next step is yours: `unknot plan "Put module boundaries around orders and billing" --from DEC-0015`. That creates a campaign whose slices wait for approval.

## What to do with a retain

A retain recommendation with `evidence_gaps` is information, not a refusal. The gaps tell you what would change the answer: import traces (`evidence.traces`) and database catalog data (`evidence.db_metadata`), add CODEOWNERS or a service catalog, record a driver if one is real, or add characterization tests. Re-run `map` and `decompose` after.

## Compare a proposed move

Use `unknot decompose show <DEC-id> --json` to get the saved run ID, graph generation, and member IDs. Choose two groups saved by the same run for the same target and current graph generation. Save a local JSON file such as `move.json` with the following shape, substituting the IDs from your records.

```json
{
  "version": 1,
  "graph_generation": 7,
  "run_id": "run-20261128-fadc4321",
  "from": "DEC-0001",
  "to": "DEC-0002",
  "member": "module:orders/invoice.js"
}
```

Run `unknot decompose compare move.json`, optionally with `--json`. For groups built from projects or packages, use the ID from `candidate.units`. Moving a build unit moves all its member files together.

Each group is compared with the rest of the graph. Incoming and outgoing counts use directed module imports, excluding tests and low-confidence or namespace-only links. A shared table has observed writers both inside and outside the group. Without any write evidence the metric is unmeasured. The report gives the contributing edges and table writers for each side of the move.

Cohesion is the share of the group's touching affinity weight that stays inside. Both sides use the same target, scope and current configured weights, which appear in JSON. The calculation uses the saved member files, including folded siblings. A group with no touching weight has unmeasured cohesion. The comparison runs locally and reads the saved graph and groups. Rerun decomposition after a graph rebuild before comparing again.
