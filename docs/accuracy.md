# Published accuracy

How often Unknot's findings are right, and how many planted defects it finds, measured on a
pinned corpus of public repositories. This is the accuracy part of
[roadmap item 6](roadmap.md#6-published-accuracy-release-channels-and-migrations). Earlier audits
([dogfood rounds 7 and 8](dogfood/README.md)) were done by hand on ad hoc repositories; this page
is the repeatable version.

## Method

`scripts/accuracy.mjs` fetches each repository in `scripts/corpus.json` at its pinned commit
(shallow, into `--work`, never into this checkout), then runs `init`, `map` and `diagnose` with
the current checkout of Unknot.

Each report records the mapper’s per-language file counts and parse quality, including the number of files covered by SCIP. A partly indexed language retains its lexical or syntax-tree counts for the remaining files. The JSON report also carries the mapper’s SCIP coverage reasons when available.

**Precision.** Findings are grouped into strata of (finding kind, language of the first file in
scope). Strata and the members of each stratum are ordered by a hash seeded with `--seed`, and
the sample takes them round-robin until it has `--sample N` findings (default 20 per
repository). The same seed gives the same sample, and any prefix of a sample is itself
stratified. Each sampled finding is compared with the label stored in
`corpus/labels/<name>@<sha>.json`, keyed by the finding's fingerprint:

| Label | Meaning |
|---|---|
| `true` | The claim is correct and a maintainer would want to know |
| `false` | The claim is factually wrong |
| `not-worth` | The claim is correct but not worth acting on |

The report gives, per detector (finding kind), per language and overall: the number labelled,
the count of each label, the unlabelled findings in the sample (so labelling can continue),
**precision** (`true` over labelled) and **factual** accuracy (`true` plus `not-worth` over
labelled).

Because strata are equal-sized rather than proportional, the overall figure over-represents
rare finding kinds. It is not comparable with the simple random sample of round 8 (75% true),
where common kinds dominated. Read the per-detector rows for what a detector does.

**Recall.** A copy of each repository gets known defects in new files under `unknot_seed/`
(`scripts/lib/accuracy-seeds.mjs`), in the repository's dominant language: an import cycle
between two files, a private function nobody calls, a function of 110 lines, and, for C# and
Java, a constructor-injected member that is never used. The copy is re-mapped and diagnosed;
a seed counts as found when a finding of the expected kind has a seeded file in its scope.
Recall is measured only on these planted defects. It says nothing about defects Unknot does
not know how to describe.

## Corpus

Pinned in `scripts/corpus.json`; sizes are files mapped by the 0.1.15 run below.

| Repository | Language | Style | Files |
|---|---|---|---:|
| nopCommerce | C# | layered monolith (ASP.NET Core MVC) | 6,741 |
| OpenMRS core | Java | layered monolith (Spring, Hibernate) | 1,929 |
| Spring PetClinic | Java | small reference application (quick) | 132 |
| Saleor | Python | monolith (Django, GraphQL) | 4,690 |
| Mastodon | Ruby | monolith (Rails) with a React frontend | 10,070 |
| Akaunting | PHP | modular monolith (Laravel) | 4,310 |
| PrestaShop | PHP | layered monolith (Symfony) | 15,860 |
| Gitea | Go | monolith (Go server, web frontend) | 6,331 |
| PocketBase | Go | small server framework (quick) | 923 |
| Twenty | TypeScript | monorepo (NestJS, React), `large: true` | 35,763 |
| Online Boutique microservices demo | Go (five languages) | eleven-service microservice set | 364 |
| Excalidraw | TypeScript | React single-page app | 1,308 |

Shallow checkouts of all twelve total about 4.9 GB with the map state. Twenty is marked
`large` because it has 35,763 files and needs `limits.max_files_read` above its default of
50,000 (the harness raises it); it runs only with `--include-large` or `--only twenty`.

### OrchardCore CMS

OrchardCore is a modular, multi-tenant ASP.NET Core application distributed under BSD-3-Clause. Its CMS web host loads the modules into one application. The corpus pins commit `e7b09c9c1d7c31e6897177a6077699f0f9939f0e` and includes it in large or explicitly selected runs. [Source and license](https://github.com/OrchardCMS/OrchardCore/tree/e7b09c9c1d7c31e6897177a6077699f0f9939f0e)

The scored run with Unknot 0.4.0 mapped 13,380 files in 23.1 seconds and diagnosed 1,420 findings in 2.3 seconds. Mapping recorded zero extraction failures and diagnosis recorded zero detector errors. The mapper reported partial coverage because C# references were resolved lexically.

| Sample seed | Labelled | True | Wrong | Not worth | Precision | Factual accuracy |
|---|---:|---:|---:|---:|---:|---:|
| `unknot-1` | 20 | 6 | 5 | 9 | 30% | 75% |

The C# recall run found the planted dependency cycle, long function and unused injected member. It missed the dead function. Each proposed label includes its source rationale in the [label file](../corpus/labels/orchardcore@e7b09c9c1d7c31e6897177a6077699f0f9939f0e.json). Reproduce the sample and recall with `node scripts/accuracy.mjs --only orchardcore --work ~/uk-corpus --out ~/uk-orchardcore-accuracy`.

## Running it

```sh
# Everything not marked large (about 5 minutes of mapping on an idle 10-core laptop, plus the clones)
node scripts/accuracy.mjs --work ~/uk-corpus --out ~/uk-accuracy
# Add the large repositories, or pick some
node scripts/accuracy.mjs --work ~/uk-corpus --out ~/uk-accuracy --include-large
node scripts/accuracy.mjs --work ~/uk-corpus --out ~/uk-accuracy --only gitea,saleor
# Weekly CI: the two small repositories, about 15 seconds after a cached fetch
node scripts/accuracy.mjs --quick --work "$RUNNER_TEMP/uk-corpus" --out accuracy-report
```

`--out` receives `accuracy.md`, `accuracy.json` and `samples/<name>@<sha>.json`, which lists the
sampled findings with titles, scope, evidence and fingerprints for labelling. Other flags:
`--sample N`, `--seed S`, `--no-recall`, `--labels DIR`, `--corpus FILE`. `--work` and `--out`
must be outside this repository. The exit status is 1 when any repository fails to fetch or
analyse.

### Comparing lexical and semantic tiers

Use `--tier lexical` or `--tier semantic` with a pinned checkout prepared in the harness work directory. Tier runs operate offline. The lexical run disables SCIP and keeps the other language adapters. The semantic run uses a locally produced, untracked `index.scip` or invokes an installed indexer through the network-disabled broker. The mapper checks index freshness. If the requested language has no semantic coverage, the harness exits with the reason. If the semantic sample needs labels, the harness writes its findings for review and withholds the scores.

Seeded recall needs its own index. Prepare the seeded checkout once with `--prepare-seeds`, then index it separately. On nopCommerce the harness places its C# seeds inside the compiled Nop.Core project. It verifies the seeded checkout against the pinned parent and expected seed contents before reuse. A semantic recall score requires index coverage of the planted defects.

The following commands use a dedicated work directory. The first command prepares the base checkout through the ordinary corpus fetch. The second prints the path of the seeded checkout.

```sh
work="$HOME/uk-corpus"
node scripts/accuracy.mjs --only nopcommerce --map-only --work "$work" --out "$HOME/uk-prepare"
node scripts/accuracy.mjs --only nopcommerce --tier lexical --prepare-seeds --work "$work" --out "$HOME/uk-prepare"

# With the pinned SDK, scip-dotnet and packages prepared, index each checkout separately.
# Restore its solution before invoking the offline indexer.
for checkout in "$work/nopcommerce@db2443c22d9c/src" "$work/nopcommerce@db2443c22d9c/seeded-csharp"; do
  (cd "$checkout" && scip-dotnet index src/NopCommerce.sln --working-directory "$PWD" --skip-dotnet-restore --output index.scip)
done

node scripts/accuracy.mjs --only nopcommerce --tier lexical --work "$work" --out "$HOME/uk-lexical"
node scripts/accuracy.mjs --only nopcommerce --tier semantic --work "$work" --out "$HOME/uk-semantic"
node scripts/accuracy-compare.mjs "$HOME/uk-lexical/accuracy.json" "$HOME/uk-semantic/accuracy.json"
```

#### nopCommerce results

Both runs used Unknot 0.4.0, commit `db2443c22d9cd27a5843235ff45db7a4c9adcdce` of nopCommerce, seed `unknot-1`, and the same [source-checked labels](../corpus/labels/nopcommerce@db2443c22d9cd27a5843235ff45db7a4c9adcdce.json). Separate base and seeded indexes were produced with scip-dotnet 0.2.14 and .NET SDK 10.0.404 from restored packages in a network-disabled container.

| Tier | C# files indexed / mapped | Labelled | True | Wrong | Not worth | Precision | Factual accuracy | Unused injected member found / seeded |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Lexical | 0 / 3,499 | 20 | 6 | 1 | 13 | 30% | 95% | 1 / 1 |
| Semantic | 3,498 / 3,499 | 20 | 6 | 1 | 13 | 30% | 95% | 1 / 1 |

The separate ClearPluginAssemblies build tool's `Program.cs` remained lexical. Of 1,125 lexical and 1,212 semantic findings, 6 appeared only in the lexical run and 93 only in the semantic run. Both tiers found the planted cycle and long function and missed the dead function. The identical sampled scores are based on 20 findings per tier.

### Scheduled run

`.github/workflows/quality.yml` runs weekly (Monday 04:23 UTC) and on demand (Actions, Quality,
Run workflow). It runs the `--quick` line above on the corpus clones (cached on
`scripts/corpus.json`), then `node scripts/consistency.mjs --quick --work <the same directory>`, which
runs the cross-command consistency check over every repository of the quick corpus, and fails
naming any it finds unmapped. Without `--quick` it checks every repository not marked `large`,
as the release gate does after `scripts/accuracy.mjs --map-only` (map, score nothing). The job
has `contents: read` and `actions: read` only and a 60 minute limit. It fails when a repository
cannot be analysed or when the commands disagree; it does **not** fail on precision or recall
numbers. The release workflow does: its accuracy gate fails a release on an unexplained
per-detector precision or seeded-recall drop against the previous release's report, with the
thresholds and the explanations file (`corpus/accuracy-explained.json`) described in
`docs/release.md` under "Accuracy regressions".

Results appear in two places. The run's step summary shows overall precision and factual
accuracy, seeded recall, the change since the previous run and the consistency output. The
`quality-results` artifact (kept 90 days) holds `accuracy.md`, `accuracy.json`, `samples/`,
`comparison.md` and `consistency.txt`. The comparison comes from
`node scripts/accuracy-compare.mjs <previous accuracy.json> <current accuracy.json>`, which prints
the change in precision, factual accuracy and seeded recall, overall and per detector; the workflow
downloads the artifact of the last successful run for it, and says so instead of failing when
there is none. Unlabelled samples are not counted, so a change in a small labelled sample is noise
until the labels grow.

For two runs with finding inventories at the same repository commit, the comparison also lists findings present in only one run, with fingerprints, source paths and existing labels. This compares all emitted findings before sampling, so a different sample alone does not introduce a difference. Older reports still support the aggregate comparison.

## Adding a repository

1. Pick a public repository. Resolve the commit: `git ls-remote <url> HEAD`.
2. Add an entry to `scripts/corpus.json`: `name`, `url`, `sha` (full 40 characters),
   `language` (one of csharp, java, python, ruby, php, go, typescript; it is also the language
   seeded), `style`, `size`, `large`, `quick`. Set `seed_languages` to seed several languages.
3. Run `node scripts/accuracy.mjs --only <name> --out DIR`, read `DIR/samples/<name>@<sha>.json`.

## Adding labels

For each sampled finding open the cited source and decide `true`, `false` or `not-worth`; be
strict, and check a claim (a caller, an import, a use) by searching the source rather than by
the title. Write `corpus/labels/<name>@<sha>.json`:

```json
{ "<fingerprint>": { "label": "false", "note": "the member is used in Foo.cs" } }
```

A bare string value (`"false"`) is accepted too. Labels are keyed by fingerprint, so they
carry over while a finding keeps its kind and scope; labels for findings that no longer exist
are ignored. Raise `--sample` to bring more of the stratified order into the labelled set.

## Results after 0.4.0 (2026-10-18)

Same corpus and seed, Twenty excluded, 20 findings sampled per repository. 150 samples new
since 0.2.0 were labelled by reading the cited source: 23 on the quick corpus, 109 on the rest,
which four read-only labelling agents proposed and a reviewer checked (every `false` label
against the source; one was changed to not-worth), and 18 that later runs sampled as fixes
changed the findings. Both rows below are scored with the same labels; the first is the sample
before the fixes those labels led to, the second after.
One Saleor cycle keeps its fingerprint across the fixes but is now shown through real imports
instead of a false `collections` edge, so it is labelled true.

| | Labelled | True | Wrong | Not worth | Precision | Factual |
|---|---:|---:|---:|---:|---:|---:|
| before the label fixes (3cfe221) | 217 | 37 | 23 | 157 | 17% | 89% |
| after (ca2dde3) | 216 | 43 | 10 | 163 | 20% | 95% |

The fixes removed sampled findings labelled wrong for these causes: a Python standard-library
import resolved to a same-named sibling file (a false seven-module cycle on Saleor), a
TypeScript import of interfaces only closing a cycle, constructors, accessors and framework
lifecycle callbacks reported as dead, credential words before `==` or `::` and in translation
files read as secrets, `DELETE FROM {table}` recording a table named `from`, and CI jobs
treated as deploys because of words in comments, echoed text or a cluster the job creates
itself, a Go field read through a type that embeds its owner or through a receiver of unknown
type, a JavaScript import of a `.vue` file without its extension, a method called only from a
module's top-level code or from a Vue template, a script that exports nothing reported as a
module nothing imports, and a dummy key file read as a secret. Earlier in the same round, Go
files of one package stopped forming import cycles and hubs, and imports through Vite and
webpack aliases resolve (18 false dead-code findings on PocketBase). Every sampled finding is
labelled.

| Seeded defect | Found | Seeded |
|---|---:|---:|
| dependency cycle | 11 | 11 |
| long function | 11 | 11 |
| dead function | 2 | 11 |
| unused injected member | 3 | 3 |

Dead functions are still reported only where the code is parsed into a syntax tree, so the
lexical languages miss the seeded ones by design. The ten remaining wrong findings are a form
field and a PEM placeholder read as secrets, a fake credential in a test string, `innerHTML` set
from templates of generated markup, two package entry points read as implementation leakage, a
private method called through a parameter of its class, TypeScript overloads counted as
parameters, a C# string constant named like a type closing a cycle, and a decomposition
measurement that misses same-package Java users.

## Results for Unknot 0.2.0

Same corpus and seed, Twenty excluded (it is `large`), 20 findings sampled per repository; the
whole run took 6.5 minutes. The labels were made against 0.1.15, so findings that are new or
changed in 0.2.0 are unlabelled (124 of the 220 sampled) and the rates below are over the 96
that still carry a label.

| | Labelled | True | Wrong | Not worth | Precision | Factual |
|---|---:|---:|---:|---:|---:|---:|
| 0.1.15 | 117 | 21 | 27 | 69 | 18% | 77% |
| 0.2.0 | 96 | 17 | 14 | 65 | 18% | 85% |

The fixes after the first run removed every finding labelled wrong for these causes:
type-only imports closing cycles, vendored files, imports from `.vue` files, authorization
matched by name, and hubs counted from imports of a whole package (Gitea's hub findings went
from 604 to 0). Python files are no longer cut off at the command output limit, which is why
Saleor's seeded dead function is now found.

| Seeded defect | Found | Seeded |
|---|---:|---:|
| dependency cycle | 11 | 11 |
| long function | 11 | 11 |
| dead function | 2 | 11 |
| unused injected member | 1 | 3 |

Dead code is reported only where the code is parsed into a syntax tree, so the lexical
languages (C#, Java, Go, PHP, Ruby) do not report it by design; the unused injected member is
resolved for C#, Java, Kotlin, TypeScript, Python and Go (and, with an index, for any language). Labelling the new samples is the next step to tighten these numbers.

## First results (Unknot 0.1.15)

Ten sampled findings per repository, all labelled by reading the source, except that three of
Saleor's sample were not in the labelled set because its findings differ slightly between runs
(see below). Seed `unknot-1`. 117 labelled findings: 21 true, 27 false, 69 true but not worth
acting on. **That is 18% precision and 77% factual accuracy** on a sample that deliberately
over-weights rare finding kinds. With samples this small, a rate can move by 20 points or more
with one more label, and one reviewer (a model working under written strict rules, not a team
of maintainers) did the labelling; treat the numbers as a first baseline, not a verdict.

By language (small samples, language is that of the first file in scope):

| Language | Labelled | True | False | Not worth | Precision | Factual |
|---|---:|---:|---:|---:|---:|---:|
| C# | 7 | 1 | 2 | 4 | 14% | 71% |
| Go | 10 | 0 | 3 | 7 | 0% | 70% |
| Java | 6 | 1 | 1 | 4 | 17% | 83% |
| JavaScript | 7 | 1 | 5 | 1 | 14% | 29% |
| PHP | 10 | 3 | 0 | 7 | 30% | 100% |
| Python | 6 | 0 | 3 | 3 | 0% | 50% |
| Ruby | 5 | 1 | 3 | 1 | 20% | 40% |
| TypeScript | 31 | 4 | 8 | 19 | 13% | 74% |
| YAML | 25 | 9 | 1 | 15 | 36% | 96% |
| SQL, Terraform, other | 10 | 1 | 1 | 8 | | |

By detector, where at least five findings were labelled:

| Detector | Labelled | True | False | Not worth |
|---|---:|---:|---:|---:|
| `delivery.broad-ci-permissions` | 6 | 6 | 0 | 0 |
| `module.dependency-cycle` | 8 | 3 | 4 | 1 |
| `code.large-class` | 8 | 2 | 0 | 6 |
| `code.long-parameter-list` | 6 | 1 | 1 | 4 |
| `delivery.missing-health-checks` | 9 | 2 | 0 | 7 |
| `code.complex-function` | 5 | 2 | 0 | 3 |
| `security.duplicated-authorization` | 5 | 0 | 3 | 2 |
| `security.secret-exposure` | 5 | 0 | 2 | 3 |
| `security.injection-risk` | 5 | 0 | 1 | 4 |
| `security.unpinned-build-inputs` | 5 | 1 | 0 | 4 |
| `module.unstable-dependency` | 5 | 0 | 0 | 5 |
| `code.duplicated-code` | 5 | 0 | 0 | 5 |

The rest of the 38 kinds have under five labels each; the full table is in the report the
script writes. What the false findings had in common:

- Type-only imports (`import type`, `TYPE_CHECKING`) counted as import-cycle edges (4 cycle
  findings, TypeScript and Python).
- Vendored or generated code analysed as the project's own (a bundled library flagged as a large
  module, vendored emscripten output, a minified bundle).
- Dead code: callers missed, including `.vue` importers and an instance call to a same-named
  static method (4 of 4 labelled dead-code findings were false).
- `security.duplicated-authorization` matches methods of the same name that are unrelated
  (3 of 5 false), and `security.secret-exposure` flags placeholder strings and input fields
  named `api_key`.
- Hub metrics that count fan-in and fan-out of the package, not of the file.

Most "not worth" findings are demo or development infrastructure (compose files, sample
Kubernetes manifests), declarative data and test code.

### Recall on seeded defects

| Detector | Found | Seeded | Recall |
|---|---:|---:|---:|
| `module.dependency-cycle` | 12 | 12 | 100% |
| `code.long-function` | 12 | 12 | 100% |
| `code.dead-code` | 2 | 12 | 17% |
| `code.unused-injected-member` | 1 | 3 | 33% |

By language: TypeScript 6 of 6, C# 3 of 4, Go 6 of 9, PHP 4 of 6, Python 2 of 3, Ruby 2 of 3,
Java 4 of 8. The misses are explained:

- **Dead code** is not reported for languages read lexically (C#, Java, Go, Ruby, PHP) because
  an absent caller is not evidence there. This is deliberate; it appears here as low recall and
  will rise with the semantic tier of roadmap item 1. It was also missed for the Python seed
  (a private function in a new module of Saleor), which is worth investigating; only TypeScript
  found it.
- **Unused injected member** was implemented for C# only when these samples were taken. It was found in
  nopCommerce and not in the two Java repositories; Java, Kotlin, TypeScript, Python and Go now use the
  same engine, which these numbers do not cover.

### Cost and caveats

Per repository, map plus diagnose took 1 second (PetClinic) to 4.4 minutes (Twenty, 35,763
files) in the final run, which shared a heavily loaded machine; the same repositories mapped
about three times faster in an earlier run on a quieter machine (for example 22 seconds for
Gitea). The `--quick` pair takes about 15 seconds when its checkouts are already fetched.

Findings are not fully reproducible between runs: Saleor produced 557 findings in one run and
575 in another, and Mastodon 510 or 512, on the same commit. Fingerprints of unchanged
findings are stable, so labels persist, but a few sampled findings move in or out. The cause is
not yet understood and should be fixed before accuracy is used to block a release.
