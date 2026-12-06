# Benchmarks

Spec §28 requires performance targets to be validated with published benchmark fixtures. This
document describes the fixtures and the method, and records one measured run. The numbers below are
what one machine produced; they are not a guarantee, and your repository's shape (languages,
adapters, history length) will move them.

## Method

`node scripts/bench.mjs [--quick] [--large] [--sizes 1k,50k,250k,1m] [--csharp-scip|--dense] [--touch-files <n>] [--repeat <n>] [--full] [--staged|--ordinary] [--heap-mb <MiB>] [--verify] [--verify-incremental] [--vacuum] [--max-map-rss-mb <MiB>] [--out <dir>] [--work <dir>] [--keep]`

- **Fixtures** are generated deterministically from a seed (`tests/fixtures/bench/shape.json`,
  PRNG mulberry32), so every machine builds the same repository. Files are grouped into modules of
  50, each module a single language chosen by the seed (30% TypeScript, 20% Python, 20% C#, 15%
  Java, 15% Go). Each file has 2 to 4 imports (about 15% cross-module, same language) with the
  language's own namespaces or packages, a few branches and functions; every tenth file is a test
  importing code under test; three files per module import each other in a cycle (not Go). A
  `go.mod` and `package.json` sit at the root. The tree is written under `--work` (default: the
  system temp directory), committed to a throwaway git repository, and
  removed afterwards unless `--keep` is given.
- **Cold map** runs through the same supervisor as `unknot map`, with a temporary
  `UNKNOT_HOME` and an empty index.
- **Re-map, no change** starts a fresh mapper against the unchanged commit and warm store.
- **Re-map, 10 files changed** appends a function to 10 files spread across the repository,
  commits the change, and starts a fresh mapper against the warm store. Unchanged files are
  served from the file-level cache. The SCIP tier defaults to one edit and leaves edited
  files in the working tree. `--touch-files 10` gives both tiers the same edit count.
- **Full map** with `--full` times a rebuild on the unchanged checkout after the cold
  map. The full map uses the same cache bypass as `unknot map --full`.
- **Phase timings** in `phases` cover census, extraction and cache writes, preparation of the
  facts for linking, cross-file linking, discovery, history, coverage, projection and derived
  facts. The quality adapter runs during linking and gets a separate RSS phase.
- **Store size** is the size of the project's `.unknot` directory after the last map.
  In `results.json`, `sqlite_bytes` gives the allocated bytes for each SQLite table and index.
  The SCIP index file is generated tooling input and is excluded from `tree_bytes`.
- **Compaction** is measured with `--vacuum`. After recording the store size and map times, the
  harness frees pages by writing and dropping a scratch table. It reports the time for SQLite
  to compact and checkpoint the database, and the file size and freelist before and after.
- **Peak RSS** is reported in MiB. `memory.phases.<phase>.peak_rss_mb` combines samples from
  the supervisor and mapper phase boundaries. The supervisor samples every 100 ms independently
  of the mapper's event loop. Process-tree samples sum the mapper and its subprocesses, with all
  extraction threads already included in the mapper's RSS. When the OS blocks process listing,
  `process_tree_samples` is zero and RSS covers the mapper process. The optional
  `--max-map-rss-mb` sets the fixture's `limits.max_map_rss_mb` for every map.
- **OS high-water mark** is `process.resourceUsage().maxRSS` for that map process. The size
  column uses the highest high-water mark across the run. Use `--heap-mb` to override
  the mapper's heap ceiling. The report also gives OS peak minus the highest
  sampled RSS for each map. A short-lived peak can appear only in the OS figure. A subprocess can
  bring the sampled total above the mapper's OS figure.
- Wall time excludes fixture generation and `git` setup. `--large` adds the 100,000-file fixture
  (slow, and not run in CI); `--quick` is a 300-file smoke used by CI. The 1,000,000-file tier
  (`--sizes 1m`) runs only when named.
- The cache counts in `results.json` are per adapter-file pair (more than one adapter
  reads each file), so they exceed the file count.
- `link_inputs.checked` counts paths whose linker predicates were evaluated again.
  `link_inputs.loaded` counts copied inputs read from their retained rows.
  `projection.metadata_chunks` counts the previous projection's metadata chunks opened
  for comparison. `projection.pages` counts fact pages read and changed separately.
- **Gate** (`--gate`, #88, #467): every result carries its ratios with their bounds
  (`SYNTHETIC_GATES` in `scripts/bench.mjs`): a no-change re-map at most 0.1 of the cold map, a
  re-map after the small change at most 2 times the no-change one, and the store at most 8 KiB
  per mapped file. Below 50k files (`SMALL_TIER_GATES`) the changed re-map is bounded at 0.5 of the
  cold map instead, as a release is: there a no-change re-map is mostly process start and census,
  so fixed per-change costs and machine load decided the 2x ratio (1.92–2.06 at 10k), which is
  still reported (#483). The synthetic files are a few hundred bytes, so the store is about 14 times
  the source tree at every tier; that ratio (`store_vs_tree`, against `tree_bytes`, the fixture
  without `.git` and `.unknot`) is reported, not gated. With `--gate` the script exits 1 and names
  each ratio over its bound. A gated run (`--gate`, `--release-gate`) times three no-change and three
  changed re-maps, each changed one after its own commit, and reports the median of each (`--repeat <n>`
  sets the count; the samples are in `samples_ms`): a 10k re-map takes a few hundred ms, so one sample
  is at the mercy of the machine (#483). `scripts/bench-map.mjs --gate` checks the #88 ratios (`GATES`),
  including the store at most 3 times the tree, on a pinned public repository, with one edited
  file as the change. Ratios rather than
  times keep the bounds the same on every machine, but a machine whose file opens are slow
  (an endpoint scanner, a cold disk) inflates the census, which every map pays, and so moves them.
- **Release gate** (`--release-gate`, #154): `release.yml` runs `--sizes 10k --release-gate` and
  publishes only when the ratios of `RELEASE_GATES` hold: a no-change re-map at most 0.1 of the
  cold map and a re-map after the small change at most 0.5 of it. Those are the bounds `main`
  meets on a shared runner; the changed / no-change ratio and the store are printed but not gated. On an
  Apple M5 Max the 10k tier gave 0.017 and 0.159 (cold 15.5 s, no change 0.3 s, 10 changed 2.5 s).

Results are written as `results.json` and `results.md` in the output directory (default: the system
temp directory).

### Ten-file re-map (#145)

The 50k fixture commits ten edits between the unchanged and changed re-maps.
The baseline and round 2 are the measurements supplied in #145. The current
run used `node scripts/bench.mjs --sizes 50k --gate` on an Apple M5 Max with
Node v26.13.1. Host load varied between runs, and the final cold map ran
alongside the test suite.

| 50k run | Cold (s) | No change (s) | Ten files changed (s) | Changed / unchanged |
| --- | ---: | ---: | ---: | ---: |
| Main baseline | 337.7 | 0.940 | 3.320 | 3.52× |
| Round 2 | — | 0.581 | 1.476 | 2.540× |
| Current | 534.446 | 0.632 | 1.128 | 1.785× |

| Ten-file phase (ms) | Main baseline | Round 2 | Current |
| --- | ---: | ---: | ---: |
| Census | 434 | 387 | 353 |
| Extraction | 943 | 224 | 153 |
| All facts | 83 | 68 | 1 |
| Link | 598 | 356 | 302 |
| ↳ Inputs | 122 | 54 | 38.9 |
| ↳ SCIP | 23 | 19 | 23.5 |
| ↳ JavaScript | 98 | 61 | 65.3 |
| ↳ Python | 98 | 68 | 23.5 |
| ↳ Generic | 230 | 136 | 124.8 |
| ↳ Quality | 18 | 13 | 19.7 |
| Discovery | 61 | 46 | 18 |
| History | 159 | 106 | 57 |
| Coverage | 47 | 13 | 10 |
| Projection | 791 | 179 | 149 |
| Derived | 24 | 4 | 3 |

The current run walked and read one commit, checked ten linker inputs and loaded
zero copied inputs. JavaScript relinked 22 files and Python relinked four. The map
decoded 27 extraction pages and opened 33 projection metadata chunks. Projection
read 55 pages and changed 20. The extraction and projection counters have
deterministic bounds in `tests/unit/graph/remap-cost.test.mjs`, which also compares
a fast-forward map with a cold map of the same HEAD.

The unchanged census took 388 ms in the current run and
351 ms in round 2. The changed re-map met its 2× bound. The store was 13.863× the
tree, which the gate now reports rather than bounds; it bounds the store per
mapped file instead (#467).

### Opt-in SCIP indexer benchmark

`npm run bench:scip` creates a temporary TypeScript repository with 3,000 files and maps it twice, once with `adapters.scip.run` off and once on. Each map is in its own child process, so the JSON report gives wall time and peak RSS for each. It never installs an indexer or enables network. When `scip-typescript` is unavailable on `PATH`, it returns a JSON skip with that exact reason instead of inventing a measurement.

### Dense C# tier (#622)

`--dense` replaces `--csharp-scip`'s fixture with a denser one: each file calls 12 to 18 other
classes (`DENSE_SHAPE` in `scripts/bench.mjs`), and the synthetic SCIP index resolves every call
to its class and method. That gives about 44 edges per file (43,950 edges at 1k), close to a C#
monolith with a SCIP index (about 40 per file), where the standard tiers have about 9. It is
opt-in, for example `node scripts/bench.mjs --dense --sizes 10k`, and not among the default tiers.

What made #622 slow was a re-map after an adapter version bump: every SCIP fact changes, all linkers
link again, and extraction is served from the cache. The bench cannot bump an adapter's version, so
this was measured with a script that maps the same kind of dense fixture (80% C#, 20% TypeScript,
24 to 34 calls per file, 538k edges at 8,000 files), changes the SCIP adapter's version in the
runtime under test, and maps again. On an Apple M5 Max with Node 26.13.1, two alternating rounds of
`main` and the change, with other work running on the machine:

| 8,000 files, after a SCIP version bump | `main` | This change |
| --- | ---: | ---: |
| Projection | 30.0–30.8 s | 22.3–25.1 s |
| System CPU time of the map | 15.3–15.9 s | 8.0–10.9 s |
| Peak RSS in projection | 1,633–1,863 MiB | 1,606–1,623 MiB |
| Peak RSS in linking | 1,035–1,208 MiB | 1,189–1,230 MiB |

The projection writes one statement per changed fact, node and edge, all over the fact and graph
tables. In SQLite's default 2 MiB page cache those statements kept spilling and reading back the
pages the next one needed: with SQLite's minimum page cache the same 4,000-file re-map took 937 s,
with 64 MiB 10 s. Projection now runs with a 64 MiB page cache, which took deleting the stale facts
from 10.3 s to 1.1 s at 8,000 files; 256 MiB did no better. Working out which facts changed held
every affected fact's stored row in a second map, and every prefix in a set; those are gone, which
took the heap peak of that step at 4,000 files from 717 to 631 MiB. On this fixture projection still
peaks about 400 MiB above linking: what a change replaces (each changed fact with its key, an entry
per affected id, and the merged nodes and edges) is held in memory at once, and the per-row SQLite
writes remain about 40 µs per changed fact.

On this machine some runs stalled for minutes in SQLite file writes while other processes used the
disk (one projection took 937 s at the default cache, against 16 s for the same map minutes before);
the figures above are from runs without such a stall.

A change to more than a quarter of the facts (and more than 20,000) is now projected again whole
(`projectBulk` in `runtime/graph/builder.mjs`), as a cold map projects: every fact goes into a
temporary table on disk, SQLite sorts it, and each node and edge is merged from its run of facts.
The merged edges and the facts' lookup rows go into temporary tables too, and two or three
statements each compare them with the stored rows and write what differs. A page whose content did
not change keeps its payload block, runs and anchors. The temporary tables live in a file, and the
sort and the page caches are bounded (8, 16 and 32 MiB). The derived rows are recomputed, as after a
cold map. The same fixture and bump, both builds alternating on one store, `NODE_OPTIONS` unset or
`--max-old-space-size=4096`:

| 8,000 files, after a SCIP version bump | before | bulk projection |
| --- | ---: | ---: |
| Projection, default heap | 21.1, 29.2 s | 12.7, 13.9, 15.9 s |
| Projection, 4 GiB heap | 24.5, 24.7 s | 14.0, 14.4 s |
| Peak RSS in projection, default heap | 1,606, 1,682 MiB | 1,230, 1,294, 1,295 MiB |
| Peak RSS in projection, 4 GiB heap | 1,588, 1,592 MiB | 1,257, 1,286 MiB |
| Peak RSS in linking (default; 4 GiB) | 1,174, 1,187; 1,185, 1,185 MiB | 1,192–1,197; 1,190, 1,216 MiB |
| Derived rows | 0.3 s (updated) | 1.2–1.3 s (recomputed) |

Projection is about 1.8 times faster, and peaks 40 to 100 MiB above linking rather than about
400 MiB. What remains is SQLite's own work on rows that really change: a version bump changes every
SCIP fact's id, so 312,000 fact rows are deleted and as many inserted (about 3 s with their indexes
and reference counts), and every edge's `fact_ids` changes (0.7 s); hashing the 593,000 facts,
sorting them and merging take most of the rest. After the bulk projection, `verifyIncremental`
reported the store identical to a cold map of the same tree and versions.

## Measured run

The first table is the earlier, three-language fixture (45% TypeScript, 30% Python, 25% Go,
5 files changed); it is kept for history and is not reproducible with the current generator.

Machine: Apple M1 Max, 10 cores, 32 GB RAM, darwin arm64, Node v22.18.0.

| Fixture | Files | Cold map | Peak RSS (cold) | Incremental map (5 files changed) | Peak RSS (after incremental) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1k | 1,000 | 1.8 s | 228 MB | 0.9 s | 228 MB |
| 10k | 10,000 | 12.8 s | 566 MB | 6.0 s | 569 MB |
| 100k | 100,000 | 329 s | 3,259 MB | 79 s | 3,808 MB |

Graph sizes: 1k 3,753 nodes and 13,253 edges; 10k 37,903 and 126,671; 100k 375,103 and
1,309,413. The incremental runs re-extracted 15 adapter-file pairs (5 files) and reused the rest.

### Scale tiers (five languages)

`node scripts/bench.mjs --sizes 50k,250k`, same machine. Other work was running on the machine
during the 250k run (it was swapping, 2.8 GB of swap in use afterwards), so the 250k re-map
times are an upper bound and noisier than the cold time.

| Fixture | Files | Cold map | Re-map, no change | Re-map, 10 files changed | Peak RSS | Store size |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 50k | 50,000 | 77.1 s | 43.5 s | 39.8 s | 3,829 MB | 2,044 MB |
| 250k | 250,000 | 654.2 s | 842.2 s | 1,347.5 s | 6,705 MB | 10,401 MB |

Graph sizes: 50k 194,793 nodes and 556,383 edges; 250k 971,318 and 2,820,082. Status was
`complete` with no failures in every run. The changed-file runs re-extracted 30 adapter-file
pairs (10 files).

Time per phase:

| Run | Census | Extraction | Link | Discovery | History | Coverage | Projection |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50k cold | 3.9 s | 37.5 s | 2.5 s | 0.4 s | 0.8 s | 0.1 s | 31.9 s |
| 50k no change | 7.2 s | 3.5 s | 2.5 s | 0.4 s | 0.1 s | 0.0 s | 29.7 s |
| 50k 10 changed | 5.9 s | 4.5 s | 2.2 s | 0.4 s | 0.8 s | 0.2 s | 25.9 s |
| 250k cold | 49.4 s | 219.0 s | 16.1 s | 2.4 s | 6.3 s | 1.0 s | 360.1 s |
| 250k no change | 80.8 s | 41.1 s | 24.7 s | 6.0 s | 5.7 s | 2.0 s | 681.8 s |
| 250k 10 changed | 108.5 s | 133.3 s | 118.8 s | 20.9 s | 31.0 s | 9.1 s | 925.8 s |

Reading the phases: projection (rewriting the whole graph to the store) is the largest cost of
every map, cold or not, and at 250k it is 70 to 80% of a re-map that changed nothing. Cold
extraction is the second largest (219 s at 250k, in parallel workers). Link is small (16 to 25 s
unchanged). The 1,000,000-file tier was not attempted: the 250k run took about 54 minutes in
total, well over the 20 minute limit set for this package, and projection at that size would
also need a much larger store and heap.

### Delta projection

A map now writes only the facts, nodes and edges that changed (facts matched by id and a content
signature; nodes and edges recomputed only where a changed fact touches them), and an unchanged
graph is not rewritten, keeps its generation and its derived facts. Cached per-file facts are
still read back on every map: linking, discovery and coverage all read every file's facts, so
that cost (the `extraction` phase, 3.5 s at 50k) remains.

Same machine, 50k fixture, derived facts switched off for the measurement (see below), load
average 38 at the start (not idle, so treat times as upper bounds):

| Run | Projection before | Projection after | Whole map before | Whole map after |
| --- | ---: | ---: | ---: | ---: |
| 50k cold | 31.9 s | 45.9 s | 77.1 s | 98.2 s |
| 50k no change | 29.7 s | 5.6 s | 43.5 s | 18.0 s |
| 50k 10 changed | 25.9 s | 4.9 s | 39.8 s | 18.1 s |

At 10k: projection 5.4 s cold, 1.0 s unchanged and 10 changed. Cold projection is no faster
(it writes everything, plus signatures); the 250k tier was not re-run. The remaining
unchanged-map cost is hashing every fact (about 5 s at 50k), census and the cached-facts read.

**Derived facts, bounded.** The `derived` step (cycle breakdown of each strongly connected
component) used a greedy cut search that re-checked the whole component after every edge it
cut; at 10,000 and 50,000 files it did not finish within 10 and 30 minutes. Components above 50
modules or 400 edges now get their cut from an ordering in linear time (see `cycleBreakdown` in
`runtime/graph/algorithms.mjs`). Whole maps with derived facts on, same machine, load average 6
at the start:

| Tier | Cold | No change | 10 changed | Peak RSS | Store |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10k | 16.0 s | 2.8 s | 4.1 s | 1014 MB | 438 MB |
| 50k | 81.4 s | 19.6 s | 23.3 s | 5964 MB | 2189 MB |

| Run | Census | Extraction | Link | Discovery | History | Coverage | Projection |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10k cold | 0.8 s | 8.7 s | 0.4 s | 0.1 s | 0.2 s | 0.0 s | 4.7 s |
| 10k no change | 0.7 s | 0.6 s | 0.4 s | 0.1 s | 0.0 s | 0.0 s | 0.9 s |
| 10k 10 changed | 0.7 s | 0.8 s | 0.3 s | 0.1 s | 0.2 s | 0.0 s | 1.0 s |
| 50k cold | 3.8 s | 40.6 s | 2.3 s | 0.4 s | 0.7 s | 0.1 s | 27.5 s |
| 50k no change | 5.8 s | 3.2 s | 2.1 s | 0.4 s | 0.1 s | 0.0 s | 8.1 s |
| 50k 10 changed | 5.5 s | 3.9 s | 2.2 s | 0.4 s | 1.1 s | 0.1 s | 5.0 s |

The rest of each total is the derived step and opening the store. The 250k tier has not been
re-run with these changes.

### SQLite staging for cold maps (#249)

Cold and full maps stage by default when the census has at least 1,000 files. Set
`map.staged: true` to stage smaller cold or full maps. Use the ordinary mapper at
any size with this setting in `.unknot/config.yaml`.

```yaml
map:
  staged: false
```

Staged maps stream extraction into SQLite in input order. Linkers read extraction
pages by path. Generic language summaries and per-file Python link output stay in
SQLite, and the clone linker reads indexed pairs of matching fingerprints one module
at a time. Cold projection sorts observations in SQLite and merges each node and edge
in observation order. Full maps over an existing generation use the ordinary
projection reconciliation. Incremental maps stage at 100,000 files and retain
the same changed-file linking and delta projection. SQLite holds their copied
link inputs, generic language summaries and clone summaries. This lets discovery
walk the inputs and look up its saved scans a file at a time. Kept link pages
use keyed reads, so projection does not retain the linkers' indexes. An unchanged
map reuses the saved result before opening any scratch tables.

The mapper publishes graph rows and derived records in one transaction. Extraction caches can
survive an interrupted map so that a retry can resume from them. SQLite removes the connection's
temporary tables on exit. The benchmark reports the size of the SQLite temporary database at
publication in `staging_bytes` and the time to tear down that database in
`staging_cleanup_ms`. SQLite's external sorting can allocate additional scratch space.

Use `--staged` or `--ordinary` to override the benchmark's map selection.
`--max-map-rss-mb` sets the RSS limit for every map. The worker's default V8
old-space ceiling is that limit minus 1,024 MiB (left for SQLite, buffers and native memory), with a 512 MiB floor. With no RSS limit,
the worker uses the machine-sized heap. `--heap-mb` overrides either default.
If the worker exhausts its heap under an RSS budget, the error is
`UK_BUDGET_EXCEEDED` and names the phase.

Use `--verify` to hash fact content, fact insertion order, nodes, edges, derived
records, and normalized findings independently of the timed map. This mode gives
both benchmark runs the same fixture commits when run on the same UTC day.
`--verify-incremental` maps the edited tree in a fresh store after the three
timed maps and compares the facts, nodes, edges and current derived records by
logical key. It reports a mismatch as a benchmark failure.

#### Earlier measurements with default staging

The original default-staging implementation ran on an Apple M5 Max with 18
cores, 64 GiB RAM and Node v26.13.1 (darwin arm64). Its 250k cold map peaked at
1,932 MiB with a 2,048 MiB RSS limit. The subsequent 10-file re-map exceeded the
budget in linking. Without an RSS limit, all three maps completed without
failures, and the cold graph contained 975,043 nodes and 3,018,088 edges.

The sampler ran every 100 ms. Process listing was blocked, so the sampled
peaks cover the mapper and its threads. The 100k and first 250k runs predated
the final clone-posting batches, membership index and smaller SQLite caches.

| Cold phase | 50k staged | 100k staged | 250k staged, first run | 250k staged, final |
| --- | ---: | ---: | ---: | ---: |
| Startup | 35.3 | 86.6 | 86.4 | 86.3 |
| Census | 112.7 | 231.1 | 317.7 | 317.8 |
| Extraction | 718.1 | 938.1 | 1,476.7 | 1,349.8 |
| All facts | 500.3 | 843.8 | 1,408.1 | 1,348.8 |
| Link | 972.0 | 1,787.7 | 2,227.2 | 1,841.8 |
| Quality | 968.9 | 1,991.1 | 2,300.6 | 1,680.3 |
| Discovery | 571.8 | 1,865.3 | 2,378.4 | 1,647.1 |
| History | 617.9 | 1,909.5 | 2,515.7 | 1,796.8 |
| Coverage | 595.8 | 1,871.1 | 2,498.9 | 1,760.7 |
| Projection | 626.7 | 1,871.1 | 2,624.6 | 1,874.8 |
| Derived | 369.9 | 1,500.4 | 2,276.3 | 1,500.0 |
| Publish | 357.3 | 1,459.8 | 1,997.5 | 1,373.7 |
| Cleanup | 357.3 | 1,459.8 | 1,997.5 | 1,176.5 |
| **OS high-water mark** | **1,013.8** | **2,036.7** | **2,629.4** | **1,874.8** |

Peaks are in MiB. The 50k, 100k and final 250k cold maps took 264.4 s, 445.1 s
and 953.5 s respectively. Their SQLite temporary allocations reached 770.9 MiB,
1,564.6 MiB and 3,912.5 MiB at publication. Cleanup took 17 ms, 28 ms and
45 ms respectively. The final unbudgeted 250k unchanged and edited re-maps
took 2.9 s and 12.6 s. The edited map peaked at 2,224.4 MiB.

The matched 10k and 50k `--verify` runs agreed on all six digests. The 10k graph
contained 39,293 nodes and 115,979 edges. The 50k graph contained 195,493 nodes
and 597,813 edges. The final staged 50k run also matched the ordinary digests.
Its cold OS peak was 1,013.8 MiB, 62.1% below the ordinary run's 2,675.0 MiB.
The benchmark runs overlapped other local work.

#### Incremental staging (#377)

The ordinary incremental mapper kept decoded extraction pages and copied link
inputs in memory across adapters. The generic linker expanded all kept
summaries, and discovery loaded a whole cache key before scanning any files.
The large incremental mapper keeps these records in SQLite and reads cached
link pages by path.

On an Apple M5 Max with Node v26.13.1 (darwin arm64),
`node scripts/bench.mjs --sizes 250k --heap-mb 1024 --verify-incremental`
completed all three timed maps with zero failures. This uses the V8 heap ceiling
of a 2,048 MiB RSS budget. The sandbox denied process listing with `EPERM`
during extraction on the `--max-map-rss-mb 2048` run, so the measurements
below cover the mapper and its threads.

| Map | Wall time | OS peak RSS |
| --- | ---: | ---: |
| Cold | 962.8 s | 1,826.1 MiB |
| Unchanged | 14.2 s | 495.9 MiB |
| Ten-file edit | 118.9 s | 1,619.3 MiB |

| Ten-file edit phase | Peak RSS (MiB) |
| --- | ---: |
| Startup | 85.9 |
| Census | 338.0 |
| Extraction | 709.3 |
| All facts | 846.2 |
| Link | 1,320.0 |
| Quality | 1,304.0 |
| Discovery | 1,345.6 |
| History | 1,588.5 |
| Coverage | 1,520.1 |
| Projection | 1,619.3 |
| Derived | 1,510.7 |
| Publish | 1,510.8 |
| Cleanup | 1,510.8 |

The edit stage used 196.4 MiB of SQLite scratch space at publication.
Projection reused its saved runs and read 30 pages, of which 10 changed.
The facts, nodes, edges and current derived rows matched the fresh map of
the edited tree.

On an Apple M5 Max with Node v26.13.1, the unbudgeted 10k and 50k checks gave
the following results. The benchmark runs shared the machine with other work.

| Tier | Baseline ten-file edit | Ten-file edit | Baseline edit / unchanged | Edit / unchanged |
| --- | ---: | ---: | ---: | ---: |
| 10k | 0.964 s | 0.842 s | 2.620 | 2.599 |
| 50k | 2.847 s | 2.145 s | 2.824 | 2.216 |

| Tier | Mapper | Cold | No change | 10 files changed |
| --- | --- | ---: | ---: | ---: |
| 10k | Ordinary | 30.097 s | 0.386 s | 0.920 s |
| 10k | Staged by default | 28.613 s | 0.347 s | 0.902 s |
| 50k | Ordinary | 198.617 s | 0.633 s | 1.884 s |
| 50k | Staged by default | 206.193 s | 0.737 s | 2.421 s |

The 50k unchanged and edited re-maps took 16.4% and 28.5% longer with staged
cold publication, exceeding the 10% timing target by 41 ms and 349 ms
respectively.

#### Earlier measurements with opt-in staging

On an 18-core Apple M5 Max with 64 GiB RAM and Node v26.13.1 (darwin arm64),
the 50k cold map took 138.2 s with the ordinary mapper and 120.2 s with staging,
a decrease of 13.0%. Peak RSS fell 47.0%. The 10k cold map took 28.6 s ordinary
and 29.9 s staged. Staged runs used `--heap-mb 1152` and ordinary runs used the
benchmark's default heap limit. Runs overlapped other local work.

The verified ordinary runs took 24.5 s at 10k and 180.2 s at 50k. Both fixture tiers
matched all six staged digests, including ordered facts and normalized findings.

Cold peak RSS in MiB, sampled every 100 ms. Process listing was blocked in the
sandbox, so the phase peaks cover the mapper and its threads.

| Cold phase | 10k ordinary | 10k staged | 50k ordinary | 50k staged |
| --- | ---: | ---: | ---: | ---: |
| Startup | 83.3 | 34.7 | 83.7 | 85.6 |
| Census | 112.5 | 64.4 | 167.2 | 170.0 |
| Extraction | 618.3 | 427.7 | 1,349.7 | 733.2 |
| All facts | 487.1 | 345.9 | 1,126.5 | 619.5 |
| Link | 620.7 | 485.8 | 1,667.2 | 1,246.4 |
| Quality | 620.2 | 550.4 | 1,664.2 | 1,393.3 |
| Discovery | 622.6 | 421.6 | 1,619.6 | 1,276.2 |
| History | 630.5 | 426.2 | 1,673.3 | 1,325.6 |
| Coverage | 630.5 | 426.3 | 1,673.4 | 1,308.8 |
| Projection | 846.0 | 571.0 | 2,737.0 | 1,340.0 |
| Derived | 814.6 | 566.7 | 2,687.5 | 1,171.6 |
| Publish | 806.2 | 566.8 | 2,654.4 | 1,171.7 |
| Cleanup | 806.1 | 314.9 | 2,654.0 | 1,171.1 |
| **OS high-water mark** | **847.7** | **769.8** | **2,737.0** | **1,451.3** |

The staged 50k run allocated 705.3 MiB in the SQLite temporary database at
publication. Tearing down staging took 12 ms. The persistent store after the
edited re-map was 400 MiB ordinary and 423 MiB staged. The no-change re-map took
0.5 s ordinary and 0.8 s staged. A re-map after 10 edits took 1.7 s ordinary and
2.1 s staged.

At 250k, the first staged attempt exhausted a 1,536 MiB V8 heap during linking.
The retry with `--heap-mb 2304` completed in 934.3 s and peaked at 7,048.5 MiB.
The same-host ordinary run took 1,528.7 s and peaked at 11,213.1 MiB. The staged
peak was 37.1% lower than that run and 35.6% above the historical 5,199 MB entry below.
Both mapped 975,043 nodes and 3,018,088 edges. The 2 GiB target remains open.

| 250k cold phase | Ordinary peak RSS (MiB) | Staged peak RSS (MiB) |
| --- | ---: | ---: |
| Startup | 83.9 | 85.9 |
| Census | 343.4 | 409.2 |
| Extraction | 3,844.1 | 1,451.7 |
| All facts | 3,639.0 | 1,415.1 |
| Link | 5,918.6 | 3,070.4 |
| Quality | 5,783.2 | 2,671.0 |
| Discovery | 5,469.5 | 2,553.2 |
| History | 5,756.3 | 2,678.6 |
| Coverage | 5,587.7 | 2,620.2 |
| Projection | 11,158.9 | 2,924.0 |
| Derived | 11,213.1 | 7,048.4 |
| Publish | 7,782.1 | 6,819.3 |
| Cleanup | 7,779.1 | 6,819.3 |
| **OS high-water mark** | **11,213.1** | **7,048.5** |

The 250k staged run allocated 3,584.0 MiB in the SQLite temporary database at
publication. Staging cleanup took 231 ms. These measurements preceded
the final changes to stream attribute decoding in derivation and discard projection
scratch with the temporary database.

### 250k after delta projection, and a same-day comparison (2026-10-18)

`node scripts/bench.mjs --sizes 50k,250k` on the development branch after 0.4.0, same machine.
It was not idle: other work kept the load average between 9 and 24 (on 10 cores) during the
run, so read the cold times as upper bounds.

| Tier | Cold | No change | 10 changed | Peak RSS | Store |
| --- | ---: | ---: | ---: | ---: | ---: |
| 250k | 1,222.5 s | 365.2 s | 379.4 s | 5,199 MB | 11,255 MB |

| Run | Census | Extraction | Link | Discovery | History | Coverage | Projection |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 250k cold | 51.6 s | 432.2 s | 84.9 s | 4.7 s | 6.2 s | 6.3 s | 556.8 s |
| 250k no change | 54.9 s | 135.3 s | 73.3 s | 8.7 s | 9.1 s | 4.2 s | 79.8 s |
| 250k 10 changed | 46.6 s | 63.5 s | 90.4 s | 8.7 s | 10.5 s | 8.7 s | 78.6 s |

Against the earlier 250k run, which preceded delta projection: re-maps are 2.3 times
(no change) and 3.6 times (10 changed) faster, projection on a re-map fell from 682 to 80 s,
and peak memory from 6,705 to 5,199 MB (the store grew from 10,401 to 11,255 MB). The cold map took 1,222 s against 654 s then.

To tell load from code, the 50k tier was run four times, alternating v0.3.3 and the branch:

| Run | Cold | No change | 10 changed | Load average at the end |
| --- | ---: | ---: | ---: | ---: |
| v0.3.3, round 1 | 108.1 s | 24.4 s | 28.9 s | 10.5 |
| branch, round 1 | 110.4 s | 29.7 s | 36.7 s | 10.2 |
| v0.3.3, round 2 | 108.1 s | 27.3 s | 33.6 s | 14.3 |
| branch, round 2 | 121.8 s | 33.2 s | 40.9 s | 33.9 |

Cold maps are the same within the noise of the load. Re-maps are about 20% slower. The graph is
identical (195,493 nodes, 597,813 edges), but the branch extracts 300,006 adapter-file pairs
against 200,006: the `contracts` adapter (messaging channels) and the `di` adapter read every
source file. Each pair is a cache lookup on every re-map even when it holds no facts, and the
extra time is spread over census, extraction, link and projection rather than one phase. The
cold 250k time therefore says more about the load during that run than about the code; a
v0.3.3 run at 250k on an idle machine would settle it.

### Re-map cost and store size on nopCommerce (#88)

Pinned public repository (`scripts/corpus.json`, 24,609 adapter-file pairs, 96 MB of source), cold
map, a re-map with no change, then three one-file edits, each committed. Same machine, not idle
(load average 19), so times are upper bounds; the work counts and sizes are exact. Before is `main`
at the time, after is this change. The facts and edges after the edits equal those of a cold map
of the final tree in both.

| Run | Before | After | Files re-extracted |
| --- | ---: | ---: | ---: |
| Cold map | 66.8 s | 16.5 s (load differed) | 24,609 |
| Re-map, no change | 9.0 s | 1.9 s (census only) | 0 |
| Re-map, one file edited | 10.4 to 21.9 s | 4.3 to 4.8 s | 6 adapter-file pairs (one file) |

| Store | Before | After |
| --- | ---: | ---: |
| After the cold map (database, write-ahead log and blobs) | 446 MB | 255 MB |
| Growth per one-file re-map | 1.75 MB | 0.01 to 0.02 MB |

Where a one-file re-map spent its time: the constant-use scan of the `literals` adapter read every
source file again (0.6 to 3.4 s here) because its cache key holds the blob of every file it reads,
and wrote its 1.8 MB result as a new blob each time without removing the old one. The write-ahead
log (about 180 MB after a cold map) counted toward the store until the database closed. What is
left in a one-file re-map is the census (about 1.4 s), reading every file's cached facts (0.6 s),
linking (0.6 s), hashing every fact in projection (0.6 s) and the derived facts (0.4 s): all
proportional to the repository, not to the change.

**Second part.** A profile of a one-file re-map on `main` after the first part (4.2 s, no-change
1.7 s) put the time in census 1.2 s, extraction 0.66 s, link 0.79 s, history 0.41 s (the whole
`git log --numstat` window again for one new commit), projection 0.56 s and derived facts 0.39 s.
History now reads only commits it has not seen, and the graph no longer stores clone
fingerprints. Measured with `main` and this change side by side on two clones, four committed
one-file edits each, alternating; the first round ran while another benchmark saturated the disk
and is left out (load average 9 to 17):

| Run | `main` | This change |
| --- | ---: | ---: |
| Re-map, one file edited (three rounds) | 3.4 to 3.9 s | 3.0 s |
| of which after the census | 2.4 to 2.8 s | 2.0 s |
| of which history | 0.37 to 0.39 s | 0.07 s |
| Re-map, no change | 1.1 to 1.4 s | 1.1 to 1.3 s |
| Edited / no change, per round | 2.4 to 3.3 | 2.4 to 2.6 |
| Store after a cold map | 250 MB | 233 MB (2.4 times the 96 MB tree) |

`node scripts/bench.mjs --sizes 10k,50k --gate`, same machine and load, before (`main`) and after:

| Tier | Cold | No change | 10 changed | Store | No change / cold | Changed / no change | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10k before | 26.0 s | 1.6 s | 4.2 s | 259 MB | 0.06 | 2.6 | 55 |
| 10k after | 14.9 s | 1.5 s | 3.8 s | 245 MB | 0.101 | 2.50 | 52.1 |
| 50k before | 725 s | 180 s | 355 s | 1,235 MB | 0.25 | 1.97 | n/a |
| 50k after | 147 s | 14.9 s | 19.4 s | 1,238 MB | 0.101 | 1.30 | 53.0 |

The 50k times are the census's: opening 50,000 files took 180 s in the `main` no-change re-map
(a disk saturated by other work) and 14.7 s against 7.5 s in the two re-maps after, so the 50k
ratios say more about the load than the code. The synthetic store is 50 times its tree because
the fixture files are a few hundred bytes each.

Scenario 2 (at most twice the no-change re-map) is still not met: what is left after the census is
extraction (0.5 s, reading every file's cached facts), link (0.55 s), projection (0.43 s) and
derived facts (0.29 s), each over the whole repository.

### Incremental linking, census cache and compact edges (#88, third part)

What a re-map still did over the whole repository after the second part, and what changed:

- **Census.** Every map stat'ed every file and read the first 4 KB of most. Entries of tracked files
  git sees unchanged are now kept in the store (`census:entry`) for the rules they were worked out
  under; a file with the same blob is neither stat'ed nor opened (`census.cached` in the summary).
- **Linking.** Each linker is told which files changed since the state it saved. `generic` keeps each
  file's link result with the keys it looked up and links again only the files that changed or read
  a key whose answer a changed file changed; `quality` re-pairs only modules sharing a fingerprint
  hash with a changed file (the postings are the reverse index); CODEOWNERS answers are kept per path.
  The summary's `link` says how many modules each linker linked again. Manifest changes, type-set or
  base changes, friend assemblies and a SCIP index still link everything.
- **Edges** are keyed by (source, type, target) in a `WITHOUT ROWID` table; the text id is computed,
  and the separate source index is gone (migration 3, `compact-edges`).

A one-file re-map of a 30.8k-file C# monolith (MewsSystems/mews, lexical C#, 210,713 nodes,
1,085,342 edges), `unknot map` from the CLI, the edit a comment appended and committed. `main` is
the run reported on #88; this change ran on the same machine (Apple M5 Max, Node 26.13, load 2 to
16):

| Run | `main` | This change |
| --- | ---: | ---: |
| Cold map | 163 s | 128 s |
| Re-map, no change | 4.7 s | 0.6 s (2.4 s the first time after the cold map) |
| Re-map, one file edited (a hub, `Enterprise.cs`) | 147 s | 25 to 31 s (1 file linked again by `generic`) |
| Re-map, one file edited (a leaf) | n/a | 25 s |
| Store (`du` of `.unknot`) | 3.5 GiB | 3.1 GiB (the tree is about 0.37 GiB) |

Most of the 147 s was linking that did not depend on the change: the ownership linker compiled
every CODEOWNERS rule again for every node (about 4 minutes of CPU under a profiler), the clone
linker re-paired every module, and the generic linker re-resolved every C# file. What is left of a
one-file re-map there is reading every file's cached facts (3.2 s), linking (9.6 s, mostly loading
the kept per-file results and the global analyses: member reach, inheritance, partial types),
discovery (1.7 s), projection (4.8 s) and derived facts (4.5 s).

`node scripts/bench.mjs --sizes 50k --gate`, same machine, `main` and this change back to back (load
average 3 to 16, so times are upper bounds):

| Run | Cold | No change | 10 changed | Store | No change / cold | Changed / no change | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main` | 49.8 s | 2.7 s | 12.0 s | 1,238 MB | 0.054 | 4.46 | 53.0 |
| this change (first run) | 47.1 s | 0.65 s | 10.7 s | 1,225 MB | 0.014 | 16.5 | 52.5 |
| this change (final, busier machine) | 78.0 s | 1.1 s | 12.2 s | 1,168 MB | 0.014 | 11.6 | 50.0 |

The first ratio is met with room. The second is not, and the census cache makes it look worse: the
no-change re-map fell from 2.7 s to under a second while the 10-file re-map still pays, over the
whole repository, for reading every file's cached facts (2.1 s), projection (2.9 s) and derived facts
(2.9 s), which this change does not touch, and for linking (3.3 s), where on these fixtures the
generic linker relinks 10 of 4,400 files at 10k but the JavaScript and Python linkers, which are not
incremental, and loading the kept results take the time. The third is about file size: the fixture
files are a few hundred bytes each, so the store is 50 times the tree whatever the edge encoding.

### Derived facts brought forward, cheaper hashing, fewer indexes (#145)

What a changed re-map still did over the whole repository after the third part, and what changed:

- **Derived facts** were recomputed from the whole graph: every node and edge read back from the
  store, then every component. Projection now reports the node and edge rows it wrote or deleted.
  Components depend only on IMPORTS edges, and the build check on packages, package containment and
  DEPENDS_ON, so when none of those changed the components stand, and only the node-level rows of
  changed modules, and the components and declared-only edges holding a module whose type, path, test
  flag or language changed, are worked out again from the store. Otherwise everything is recomputed,
  reading only the four edge types derived facts use. The summary's `derived` says which
  (`updated`, `recomputed` or `kept`).
- **Projection** still hashes every fact and reads every stored fact key, but a fact id no longer
  copies attributes that are already in canonical form (cached facts are): about half the CPU of
  hashing fact ids (1.5 to 1.9 s against 3.5 to 3.7 s for 376,000 facts, measured alternately in one
  process).
- **Reading cached facts**: an empty row (most rows of `contracts`, `di` and `security`) is not
  parsed, and a linker's saved state is read only by a linker that keeps one.
- **Store**: three indexes of the facts table that no query reads are dropped (migration 4, which
  does not raise `schema_version`). They were 75 MB of the 50k store and 353 MB of the 3.1 GB
  monolith store below; an existing store keeps the freed pages for later writes, a new one is smaller.

`node scripts/bench.mjs --sizes 50k --gate`, `main` and this change back to back on the same machine,
twice (Apple M5 Max, Node 26.13; other work kept the load average between 8 and 60, the second pair
ran at 8 to 10):

| Run | Cold | No change | 10 changed | Store | No change / cold | Changed / no change | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main`, first pair | 51.7 s | 0.5 s | 12.5 s | 1,168 MB | 0.01 | 24.2 | 50.0 |
| this change, first pair | 122.4 s | 1.0 s | 10.2 s | 1,092 MB | 0.008 | 10.5 | 46.8 |
| `main`, second pair | 48.8 s | 0.5 s | 12.0 s | 1,168 MB | 0.011 | 23.3 | 50.0 |
| this change, second pair | 49.3 s | 0.5 s | 8.8 s | 1,092 MB | 0.01 | 17.6 | 46.8 |

The first pair's branch run met a load spike (its cold map took 122 s), so only the second pair
compares. On a copy of the 50k fixture re-mapped five times after 10-file commits, a cold map of
the same tree and history stores the same facts, nodes, edges and derived facts (hashed row by row). Where the second pair's 10-file re-maps spent their time:

| Run | Census | Extraction | Link | Discovery | History | Coverage | Projection | Derived |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main` | 0.3 s | 2.0 s | 3.3 s | 0.3 s | 0.1 s | 0.2 s | 2.9 s | about 2.9 s |
| this change | 0.4 s | 2.0 s | 3.2 s | 0.3 s | 0.1 s | 0.2 s | 2.7 s | under 0.1 s |

The bound of at most twice the no-change re-map is still far off. The no-change re-map is the census
alone (0.4 to 0.5 s); a re-map after any change still reads every file's cached facts (2.0 s), links
(3.2 s) and hashes every fact (2.7 s). These are not made proportional here, for these reasons:

- Not reading every file's facts needs every consumer of them to work from a delta: the linkers
  build their indexes (types, modules, exports, member reach) from every file's facts, and discovery
  and coverage read them too.
- Projecting only the facts of changed files is not sound with the linkers as they are: several of
  them change other files' facts after loading them (the route-group and server-interface steps of
  the JavaScript, Python and generic linkers rewrite or drop facts of any file that holds an affected
  route or client, `contracts` replaces lists, and member attributes are dropped in place), so what a
  file contributes to the graph is not a function of its own cache row. Skipping its hash would need
  each of those steps to record what it changed per file.
- Incremental JavaScript and Python linking in the `generic` pattern (each file's result kept with
  the keys it read) would save at most their whole cost, about 0.5 s and 0.35 s of CPU in a 10-file
  re-map at 50k, less the cost of reading the kept results back (the `generic` linker spends about
  0.5 s of its 1.1 s doing that for 24,900 files). It would not change the ratio much, so it is not
  done here.

MewsSystems/mews (30.8k files, lexical C#, 210,713 nodes, 1,085,342 edges), `unknot map` from the
CLI, a comment appended to `Enterprise.cs` and committed, `main` and this change alternating on two
copies of the same store (load average 12 to 23):

| Run | `main` | This change |
| --- | ---: | ---: |
| Re-map, no change | 0.7 s | 0.7 s |
| Re-map, one file edited (three rounds) | 44 s, 30 s, 30 s | 27 s, 25 s, 23 s |
| of which derived facts | 9.3 s, 5.6 s, 5.4 s | 4 ms, 2 ms, 16 ms |
| of which link, projection, extraction, discovery | 11.8 to 12.4 s, 5.4 to 13.3 s, 3.6 to 5.5 s, 2.0 to 2.1 s | 11.0 to 12.1 s, 5.1 to 5.7 s, 3.5 to 3.9 s, 1.9 to 2.3 s |
| Store after a cold map (`du` of `.unknot`) | 3.1 GiB (#88) | 2.75 GiB (the tree is about 0.37 GiB) |

A cold map of the same tree has the same rows as the store after the four incremental maps: facts
(1,374,200), nodes, edges and derived facts hash the same. What is left of a one-file edit there is
mostly the `generic` linker (loading the kept per-file results and the global analyses: member reach,
inheritance, partial types), hashing every fact, and reading every file's cached facts.

The store stays about 47 times the tree on this fixture because each file is a few hundred bytes and
yields about 18 facts, each kept in the per-file cache, the facts table and the merged nodes and
edges. On the 50k store: per-file cache 347 MB, facts 323 MB plus its key and `object` index (63 MB),
edges 150 MB with their index, nodes 116 MB with theirs, derived facts 22 MB.

### Projection keeps the keys of unchanged runs of facts (#145)

Projection hashed every fact (its id and signature) and read every stored fact key on every changed
re-map. The keys are a function of a fact's content, so projection now cuts the fact list into runs at
content-defined points (where the subject changes to one whose hash ends in four zero bits, at most 256
facts) and keeps each run's keys in the per-file cache table (`projection:keys`, 24 bytes per fact,
keyed by a hash of the run's JSON). A run whose JSON hashes as one did in the last map takes its keys
from there. While the kept runs describe the facts table exactly (a stamp names the generation they were
written with, in the same transaction), new and stale facts are found from the runs hashed now, the runs
no longer present and the contents held by another number of runs, without reading the facts table; a
store without the stamp (an older release mapped it) is matched fact by fact as before, once. Facts
extracted by this map are taken as the cache will give them back (canonical JSON, parsed), so the next
map's runs match. The summary's `projection` says how many facts were hashed and how they were matched
(`runs` or `store`).

This also fixes a case where a re-map differed from a cold map: a fact held one more or one fewer time
with the same id and signature (a second copy elsewhere) did not rebuild the node or edge that merges its
copies, so its `fact_ids` and an edge's `count` kept the old number. The runs see the copies; matching
fact by fact still cannot, but it now runs only on a store without the stamp.

The facts table's `path` column is no longer written: no query reads it and it repeats the head of
`source_ref` (18 MB of the 50k store). Rows written before keep theirs.

Projection also ended every map by counting the nodes and edges tables: 4 to 12 s of a one-file re-map
on MewsSystems/mews (1.08M edges), more than the rest of projection. The counts are now kept with the
generation they describe and moved by the rows projection adds and deletes.

MewsSystems/mews (30.8k files, 1,372,768 facts, 210,714 nodes, 1,083,908 edges), `unknot map --json`
through `bin/unknot`, a comment appended to `Enterprise.cs` and committed, `main` and this change
alternating on two copy-on-write copies of one store. Both first re-mapped the copy once (the store was
older than both: 60,234 cache rows extracted again, everything linked; 1,645 s and 665 s at load 45 to
85), then:

| Round (load) | `main` | This change | `main` projection | This change's projection | Facts hashed |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 (45 to 60) | 260 s | 174 s | 62.4 s | 21.3 s | 136 |
| 2 (19 to 28) | 102 s | 31 s | 24.8 s | 6.5 s | 86 |
| 3 (15 to 18) | 21 s | 34 s | 4.7 s | 6.0 s | 86 |
| 4, with the kept counts (17 to 22) | 83 s | 30 s | 7.2 s | 4.5 s | 86 |
| 5 (21 to 23) | 52 s | 31 s | 8.1 s | 2.1 s | 86 |
| 6 (12 to 16) | 22.1 s | 18.5 s | 4.5 s | 2.5 s | 86 |

Rounds 1 to 3 ran before the counts were kept; in round 3 counting took the branch's projection over
`main`'s. Three rounds with a profiler on, between rounds 3 and 4, are left out. Every round ends with the same node, edge and fact counts on both sides. The store after the
rounds: 2,814 MB of pages in use on `main`'s copy and 2,725 MB on this change's (the kept keys take 31 MB
in 35,275 rows; the facts the first re-map rewrote lost their `path`), against a tree of about 0.37 GB.
Both files stay 4.08 GB because SQLite keeps freed pages for later writes (1.1 to 1.2 GB of each).
What is left of a one-file edit there at load 10 (19.6 s with a profiler on): the `generic` linker
5.3 s, reading every file's cached facts 3.6 s, projection 2.3 s (1.2 s of it serialising and hashing the
runs), discovery 1.7 s.

50k fixture, the kept store of a `main` run copied twice, `main` and this change alternating on the same
10-file commits (`process.cpuUsage` of the map; other work kept the load average between 17 and 140, so
wall times are not comparable across rows; the first commit warms the branch's kept runs):

| Commit | `main` CPU | Branch CPU | `main` projection | Branch projection | Branch facts hashed |
| --- | ---: | ---: | ---: | ---: | ---: |
| 51 (load 27 to 44) | 16.6 s | 13.8 s | 17.0 s | 3.3 s | 1,142 of 893,377 |
| 52 (load 28 to 42) | 15.4 s | 12.4 s | 3.8 s | 1.3 s | 1,496 of 893,377 |

The two stores hold the same rows afterwards, except the churn facts of the 30 touched files, whose
commit times differ between the copies. A profile of a later branch re-map at load 16 (7.9 s wall):
reading every file's cached facts 1.6 s (point reads and `JSON.parse`), git 0.6 s (census and
checkout), garbage collection 0.9 s, projection 0.9 s (of which 0.4 s serialising and hashing the runs),
the `generic` linker 0.9 s, the JavaScript linker 0.5 s, the Python linker 0.3 s.

`node scripts/bench.mjs --sizes 50k --gate`, `main` and this change (with the kept counts) back to back,
twice, at load 8 to 25:

| Run | Cold | No change | 10 changed | Store | No change / cold | Changed / no change | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main`, first pair | 183.9 s | 0.55 s | 9.3 s | 1,092 MB | 0.003 | 16.8 | 46.8 |
| this change, first pair | 59.6 s | 0.48 s | 6.3 s | 1,104 MB | 0.008 | 13.0 | 47.3 |
| `main`, second pair | 93.5 s | 0.55 s | 8.8 s | 1,092 MB | 0.006 | 16.0 | 46.8 |
| this change, second pair | 47.9 s | 0.51 s | 6.4 s | 1,104 MB | 0.011 | 12.6 | 47.3 |

The 10-file re-map's projection went from 2.6 s to 0.9 to 1.0 s, extraction (reading the cache) stayed
at 1.8 to 2.1 s and linking at 2.4 to 3.5 s. The cold maps met other work and do not compare (an
earlier pair at load 60 to 140: 449.6 s and 638.0 s, changed / no change 12.1 and 9.9). The store grows
by the kept keys (about 25 MB at 50k, 24 bytes per fact and a row per run) less the `path` column (18 MB).

The same at 10k, the tier `--release-gate` reads (load 85 to 95; cold-map projection 27.7 s and 27.8 s,
so keeping the runs costs a cold map nothing measurable):

| Run | Cold | No change | 10 changed | Store | No change / cold | Changed / no change | Changed / cold | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main` | 94.3 s | 1.0 s | 20.2 s | 217 MB | 0.011 | 19.9 | 0.215 | 46.0 |
| this change | 113.6 s | 1.1 s | 14.6 s | 219 MB | 0.010 | 13.0 | 0.129 | 46.5 |

The 10-file re-map's projection went from 6.7 s to 1.8 s there (before the kept counts).

What still runs over the whole repository on a changed re-map, and why it is not made proportional here:

- **Reading every file's cached facts** (1.6 s of the 7.9 s): every linker builds its indexes from every
  file's facts, and projection needs every fact to merge the nodes and edges a change touches. Not reading
  them needs the linkers to keep their indexes between maps and projection to merge from stored rows, a
  redesign of the pipeline.
- **Serialising the facts into runs** (0.4 s): a run is recognised by its JSON. Skipping unchanged runs
  without serialising them needs each producer to say which facts it left as they were, which the
  in-place rewrites of the linkers (route groups, server interfaces, member attributes, fingerprints)
  prevent today.
- **JavaScript and Python linking** (0.5 s and 0.3 s): the `generic` linker, which keeps each file's
  result and links only what a change reaches, takes 0.9 s at 50k, most of it reading its kept results
  back for 24,900 files; the same pattern for these two would cost about what they cost now.

With all three gone the changed re-map would still take about 5 of those 7.9 s (the `generic` linker and
the other linkers, the rest of projection, the census, discovery, history and garbage collection), several
times the no-change re-map; the bound of twice needs the redesign above.

The store bound cannot be met on this fixture whatever is cut from the caches: the graph itself (nodes
and edges with their indexes, 270 MB) is 11 times the 24 MB tree, because each file of a few hundred bytes
yields about 18 facts. On MewsSystems/mews (above) the nodes and edges with their indexes are about
860 MB, 2.3 times the tree, and the pages in use 2.7 GB, about 7 times: the facts table (788 to 921 MB
plus 171 MB of indexes) and the per-file cache (784 MB) are most of the rest. Meeting three times there
needs those two restructured, for example keeping a fact's attributes only once (they are in the per-file
cache and in the merged nodes and edges, and only `DEFINES` and `REFERENCES` edges' are read from the
facts table) and its time and commit once per generation; and reclaiming the 1.1 GB of free pages an old
store keeps needs a compaction step. Neither is done here.

### Empty extraction results share a cache entry (#145)

Several adapters can examine the same file and emit zero facts. On the 50k fixture, 193,281 such
results now occupy 50,002 file entries. Each entry identifies the file contents and classification.
An adapter version or option change invalidates that adapter's result. Older stores convert the
entries as a changed map reuses them. SQLite can reuse freed pages in an existing database.

One run per revision on 2026-11-28, Apple M5 Max, Node 26.13.1, using fresh stores and
`node scripts/bench.mjs --sizes 50k --gate`:

| Revision | Cold | No change | 10 changed | Store | Changed / no change | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before (`109c8f0`) | 107.82 s | 0.584 s | 7.71 s | 1,106 MiB | 13.19 | 47.38 |
| Shared empty entries | 60.44 s | 0.593 s | 7.48 s | 1,076 MiB | 12.62 | 46.07 |

Both changed maps extracted 60 adapter-file pairs and reused 299,946. Store size fell by 30.7 MiB.
Machine load varied during the runs, so the timing difference needs replication. The changed-map
target is 2× the unchanged time, and the store target is 3× the source tree.

### Compressed per-file extraction results (#145)

All adapters share the same cache encoding. Unknot compresses a nonempty extraction result
between 1 KiB and 16 MiB when compression saves space. Small results stay as JSON. An index on
the adapter column lets SQLite look up the census, linker and projection entries for one adapter.

The fresh-store benchmark used an Apple M5 Max, Node 26.13.1 and
`node scripts/bench.mjs --sizes 50k --gate` on 2026-11-28. The baseline is the shared-empty-entry
run above. Timings are one run per revision.

| Revision | Cold | No change | 10 changed | Whole store | Changed / no change | Store / tree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 60.44 s | 0.593 s | 7.48 s | 1,076 MiB | 12.62 | 46.07 |
| Compressed extraction results | 53.29 s | 0.501 s | 6.22 s | 906 MiB | 12.42 | 38.83 |

The no-change gate passed. The ten-file map still exceeded the 2× target and the whole store
exceeded the 3× tree-size target.

On the same 50k fixture, we restored the SQLite store and its corresponding linker cache before
each trial and reverted the same ten-file change three times per revision. The median changed
map took 15.36 s on `95b0ef6` and 14.11 s with compression. The individual timings ranged
from 7.72 to 16.65 s across both builds. That spread prevents a reliable speedup claim.
Each changed map reused 299,946 adapter-file results, extracted 60 and relinked 19 generic
modules and 10 quality modules.

Opening a copy of the old database built the index in 1.35 s and left all extraction results
as JSON. The first changed map on another copy took 17.33 s while
converting eligible entries. After compaction the resulting database contained 64,647 compressed entries and occupied 833 MiB, down from
1,003 MiB on the same revision of the fixture. An upgrade leaves freed SQLite pages available
for future writes. The mapper does not run a full compaction.

### Shared observation timestamps and commits (#145)

The 50k fixture held 893,337 facts with two distinct observation timestamp and commit pairs.
Schema 7 stores each pair once. An unchanged fact keeps the observation from its last change,
including when another fact changes in the same map.

On a copy of the schema 6 benchmark database, opening the store left all facts inline. The
next projection converts up to 5,000 rows per transaction. Comparing all 18 columns by fact
ID after conversion found zero differences. With both databases compacted, the file fell from
833 MiB to 784 MiB. Existing stores reuse the freed pages on later writes. This comparison
measures the SQLite database alone, while the store-to-tree gate measures the entire store.

### Grouped per-file linker results (#145)

A ten-file edit in the 50k fixture relinks 19 of 24,900 generic modules. To determine which
modules can reuse their results, the linker reads the prior lookups for all of them. Previously
this required 24,900 SQLite rows and one inflate per row. The same cached results now occupy
390 compressed pages. Rewriting an existing page and publishing the linker's input signatures
share one transaction. A missing or unreadable page causes its files to be linked again.

The old cache held 8,604,835 compressed bytes on the ten-file revert. The grouped cache held
5,152,026 bytes, including the source paths in the compressed data. These figures cover the
generic linker's payload only. The first changed map after an upgrade rebuilds the linker cache.
Subsequent ten-file remaps relinked 19 generic modules and 10 quality modules.

### Batched extraction-cache reads (#145)

On a changed map the mapper reads positive extraction results from every participating adapter.
A read-only test queried the same 106,725 rows from the compacted 50k database and checked the
same total payload and metadata length on every pass. Individual lookups took 0.79–0.89 s in
three trials. Groups of 64 took 0.24–0.26 s. This test measured lookups alone and excluded JSON
decoding, linking and projection.

The mapper skips known empty results before querying SQLite and consumes the remaining rows in
census order. Up to 64 KiB of payload per ordinary result fits in the prefetched batch. Larger
results are read one at a time with their current cache metadata. This bounds the extra buffered
payloads at 4 MiB and keeps existing stores readable.

On two copies of the same warm 50k store, four ten-file remaps alternately applied and reverted
the same edit. Extraction, including cache reads, took 3.76, 2.88, 3.57 and 3.17 s on the parent.
With batching it took 3.12, 2.53, 2.83 and 2.77 s. Every map reused 299,946 entries and extracted
60. Median total map time was 9.78 s on the parent and 8.70 s with batching on a shared machine.

### Compression of smaller extraction results (#145)

On the 50k fixture, sampling every sixth positive row per adapter produced 17,790 entries.
Lowering the compression threshold from 1,024 to 256 bytes and using DEFLATE level 5 reduced
the sample from 14,186,550 to 10,956,257 stored bytes. Encoding took 296 ms versus 152–175 ms
at the previous settings. Decoding and parsing recovered the same 72,341 facts.

The fresh 50k store used 869,137,515 bytes, down from 891,538,471 bytes, a reduction of
21.4 MiB. The encoding remains readable by versions that support compressed extraction rows.
Already compressed entries keep their bytes. A subsequent cache hit can compress a previously
plain result that meets the new threshold. Results above 16 MiB stay in plain JSON.

### Storing each graph endpoint name once (#145)

The 50k fixture had 597,823 edges referencing 195,502 distinct names. In a copy of its warm
schema 7 store, the edge table and reverse index occupied 150.7 MiB. After migration, the
edge rows, name dictionary and both indexes occupied 93.2 MiB in SQLite pages. Opening the
copy took 2 ms. The first projection's edge rebuild took 2.62 s. A comparison of all seven
public edge columns found the same rows and row count before and after conversion. Existing
database files retain freed pages for reuse.

Three alternating warm graph reads per layout on the same fixture gave median full graph load
times of 2.14 s before and 2.06 s after conversion. Peak process memory rose from 712 to
755 MiB. Filtering to four types (585,393 edges) took 2.17 s before and 2.37 s after conversion.
Both reads produced identical ordered edge digests in each layout. Forward and reverse endpoint
queries retain indexed plans, with extra lookups to resolve the names.

### Sharing incremental linker inputs (#145)

On the generated 50k fixture, the generic and quality linkers each saved the same
4,136,030 bytes of input signatures for 50,002 paths. Their linker-specific JSON
occupied 2 bytes and 51,708 bytes respectively. A shared Brotli snapshot at quality 1
held the signatures in 1,322,466 bytes. On this machine encoding took 9–12 ms and
decoding, parsing and counting the entries took 14–15 ms across three runs.

Each linker retains the snapshot from its own last successful publication. On a
changed map, linkers starting from the same snapshot share the file comparison.
The first changed map after upgrading rebuilds the older linker caches.

### Grouping per-file extraction results (#145)

On the 50k fixture, 106,725 positive cache entries held 428,722 extracted facts. Their
individual payloads occupied 65,772,718 bytes. Schema 9 packs nearby results from the
same adapter into pages of at most 64 files and 256 KiB of input JSON. Each file keeps
its own version, configuration and blob checks. The fixture used 1,706 pages with
20,470,799 compressed bytes, plus the per-file references and remaining individual rows.

During four alternating ten-file edits to copies of a warm 50k store, the first schema
9 map converted older entries during cache replay. Extraction took 3.49 s on that map
and 2.62 s with schema 8. The next three schema 9 extraction phases took 1.91, 1.70
and 1.73 s. On schema 8 they took 2.26, 2.46 and 2.26 s. All eight maps reused
299,946 entries and extracted 60. A separate cold map of the final commit agreed on
the facts, nodes, edges and derived rows.

### Framework evidence and symbol lookups during linking (#145)

On the 50k fixture, the JavaScript, Python and generic linkers together spent about
290 ms per changed map scanning for route groups, ORM relationships and implemented
HTTP interfaces. The fixture contained no matching framework evidence. Each adapter
now checks once which of those passes have work. An active pass still sees declarations
in every file. Python also builds a file's symbol lookup table on first use.

Across four alternating ten-file edits on copies of the same warm store, median time
in the link phase fell from 2.070 s to 1.791 s. Median JavaScript linker time fell
from 445 to 350 ms, Python from 336 to 204 ms and generic from 725 to 576 ms. These
changes add no persisted state.

The same fixture produced 86,538 calls that could supply arguments to route
helpers, across 42,900 modules. It contained zero grouped endpoints. In this
case each adapter discards the temporary call and mount attributes during
linking and skips the cross-file route lookup. Repositories with grouped
endpoints still resolve them against the repository's declarations.

### Projection cache for changed runs (#145)

On the edited 50k fixture, the saved runs for 893,357 facts used 21,440,568
bytes for IDs and signatures. Six-byte ID prefixes bring the payload to
5,360,142 bytes. The order of the 33,956 runs takes another 135,824 bytes
so that reordering evidence can update a merged attribute. The fact table
retains the full IDs and signatures. A changed
run uses the primary-key index to find the prior facts. If a removed prefix
matches more than one ID, projection compares the complete fact set.

The cache also records the counts of repeated fact IDs. The 50k fixture had
none. An existing store converts its full-key runs at the next projection.
SQLite can reuse the released space for later writes.

### Interned cache keys and compressed derived records (#145 M5, schema 18)

Where the bytes of a fresh 50k store went before this change (`dbstat`, tables with their
indexes, 606 MB database plus 23 MB of CAS):

| Group | MB | Dominated by |
| --- | ---: | --- |
| `fact_rows` | 199 | 893k rows, the id twice (row and primary-key index) |
| `nodes` | 126 | attributes |
| `file_index` (per-file caches) | 127 | each of 428k rows repeats its path, adapter name and a 71-byte config digest, in the row and in two indexes |
| edges and endpoint names | 72 | |
| `link_refs` | 46 | 362k rows of two text paths, in the table and its index |
| `derived` | 18 | one SCC record of 7.9 MB of JSON |
| extraction pages | 22 | the compressed extraction facts |

Schema 18 keeps each path once in `store_paths` and each adapter name and config digest once
in `store_keys`. Cache rows (`file_rows`, keyed by adapter and path id) and `link_refs` hold
integer ids. `file_index` is a view with INSTEAD OF triggers, so every reader and writer keeps
its SQL. A projection page's row is keyed by its file's path, under one adapter per section.
Derived bodies of 1 KiB or more are stored brotli-compressed, and `nodes_path`, an index no
query looks up by, is dropped. A path is deleted when no cache row or link reference names it.

`node scripts/bench.mjs` before (origin/main) and after, store bytes over tracked tree bytes:

| Tier | Tree | Store before | Store after | Ratio before | Ratio after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1k | 502,146 | 13,344,298 | 11,054,541 | 26.57× | 22.01× |
| 10k | 4,937,589 | 125,477,988 | 105,747,561 | 25.41× | 21.42× |
| 50k | 24,481,117 | 635,743,128 | 533,683,110 | 25.97× | 21.80× |

At 50k the cache rows and their indexes fell from 127 to about 68 MB, `link_refs` from 46 to
11 MB and `derived` from 18 to 4 MB; the name tables add 11 MB. The 3× target is not
reached: the facts table, node attributes and edges, about 400 MB, are the rest of #145 M5.

Re-map times did not change. Three alternating rounds on two copies of the same warm 50k store
(origin/main, and this change after migrating it), each a no-change map, a ten-file edit and its
reversion, 1-minute load 10 to 12 throughout (other jobs were running), medians:

| | No change | Ten-file edit | Reversion |
| --- | ---: | ---: | ---: |
| origin/main | 645 ms | 2,208 ms | 2,044 ms |
| schema 18 | 603 ms | 2,101 ms | 2,031 ms |

Edit and reversion exclude the history phase, which took 6.6 to 7.6 s in the later rounds of
both runtimes alike. Opening the populated 50k store migrates it in place: the first map
(unchanged tree, migration included) took 7.8 s, and the next edit linked and projected only
what it reached. That store and a cold map of the same tree by this change hold the same facts,
nodes and edges (compared at 10k, row by row, apart from commit timestamps).

### Compact graph and cache rows (schema 19, #145)

Schema 19 shares the graph name dictionary across fact subjects, known edge targets, and nodes.
Canonical fact IDs occupy 12 bytes in a fact row, and nodes with a single canonical evidence ID
use the same encoding. The backing table indexes the decoded ID for exact and prefix lookups. Source
profiles and observation stamps share integer keys, with inline provenance for uncommon profiles
after the dictionary fills. File cache rows store canonical content digests as binary and use
Brotli for large inline text when it saves space. Existing compressed extraction pages and
other binary cache payloads are reused.

The store attempts SQLite `VACUUM` after a migration and after any map when more than 25% of
pages are free. It retries an interrupted compaction or a checkpoint held up by a reader on a
later open or map. In a separate upgrade of a populated 1k store, all 16,341 facts, 3,938 nodes,
11,397 edges, 569 derived rows, 42 findings and 9,833 cache rows matched. The first map reused
the result with zero extractions. SQLite shrank from 10,391,552 to 8,769,536 bytes.

`node scripts/bench.mjs --sizes 10k,50k`, comparing schema 18 at `0416776` with schema 19.
The host was an Apple M5 Max with 64 GB RAM running Node 26.13.1. All maps reported zero
extraction failures. These are single runs under varying shared-machine load.

| Tier | Schema | Source tree bytes | Whole store bytes | Store / tree | Cold | No change | Ten-file edit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10k | 18 | 4,937,589 | 105,771,647 | 21.422× | 19.794 s | 0.456 s | 5.620 s |
| 10k | 19 | 4,937,589 | 94,269,050 | 19.092× | 60.769 s | 0.245 s | 1.062 s |
| 50k | 18 | 24,481,117 | 533,648,443 | 21.798× | 220.447 s | 0.609 s | 2.369 s |
| 50k | 19 | 24,481,117 | 476,744,816 | 19.474× | 268.485 s | 0.965 s | 2.049 s |

With `--vacuum`, the 50k probe began with 44,347 free pages out of 154,853 (28.6%).
Compaction and checkpointing took 2.380 s. The database fell from 634,277,888 bytes to
433,315,840 bytes and the freelist fell to zero. The scratch allocation and compaction are
measured separately from the table above.

### Linker cache and fact ID index (schema 20, #145)

The schema 19 snapshot of a 31,004-file C# repository held 168 MiB of compressed linker
payloads in `file_rows`. Of that, 125.23 MiB belonged to the quality linker. Its per-file
rows repeated hashes from extraction pages, and its reverse lookup buckets recorded each
eligible hash's occurrence count and the files containing it. Schema 20 reuses the extraction
page when its full hash sequence matches the linker's publication, and packs the reverse lookup
buckets with binary hashes and bucket-local path ordinals. The quality payloads fell to
67.53 MiB, and 25,513 of its 26,559 rows share an extraction page.

The 22.02 MiB of SCIP state includes document and symbol relations and per-file link results.
The 20.71 MiB of generic state includes resolved and rejected references, dependencies and
per-file link results. Extraction pages contain inputs to those linkers. The `link_refs`
table records which inputs a link looked up. Neither supplies the complete kept results of
these two linkers.

In the schema 19 snapshot, overflow pages in `file_rows` had 57.48 MiB of unused space.
The rowid table in schema 20 keeps larger records on the main table pages. The fact ID index
stores 12-byte keys and serves the incremental projection's prefix lookups. The graph views
reconstruct the textual IDs and decompress large node and fact attributes.

On the real snapshot, a schema 19 to 20 migration on Node 22.13.0 reduced SQLite from
1,188,114,432 to 978,206,720 bytes. The tracked tree was 227,287,801 bytes, giving ratios of
5.23× and 4.30×. The 3× target remains open. Ordered row digests matched for all 1,595,860
facts, 212,746 nodes, 1,251,760 edges, 44,784 derived rows and 7,570 findings.

| SQLite table or index | Schema 19 (MiB) | Schema 20 (MiB) |
| --- | ---: | ---: |
| `file_rows` and its adapter/path key | 278.46 | 173.29 |
| `fact_rows` | 190.68 | 163.20 |
| Fact ID index | 53.80 | 32.16 |
| `node_rows` | 130.68 | 93.62 |

For the synthetic tiers, `node scripts/bench.mjs --sizes 10k,50k --keep` built schema 19
stores on Node 26.13.1. The table compares each closed store with its copy after the in-place
migration. Both sizes include the whole `.unknot` directory and exclude live SQLite
sidecars. Both tiers retained the same node and edge counts.

| Tier | Source tree bytes | Schema 19 store bytes | Schema 19 store / tree | Schema 20 store bytes | Schema 20 store / tree |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10k | 4,937,589 | 93,757,992 | 18.99× | 78,180,904 | 15.83× |
| 50k | 24,481,117 | 474,338,013 | 19.38× | 403,456,733 | 16.48× |

### Compact references and payloads (schema 22, #145)

Schema 22 stores outgoing and reverse linker references as sorted lists of path IDs,
encoded as differences between consecutive IDs. Extraction and linker results share
compressed pages. Quality posting buckets share a paged path dictionary per configuration.

Nodes can recover paths already present in their graph IDs. A fixed dictionary compresses
graph attributes and canonical node evidence arrays use 12 bytes per fact ID plus an encoding
tag. Edge records use integer edge type keys, and finding bodies use the packed-text format.
The compatibility views continue to expose the original graph and finding values.

The migration uses indexed batches for JavaScript codecs and lets SQLite copy graph rows
and hold the posting dictionary. The migration test generates 165,000 fact rows with more
than 256 MiB of attributes and 50,000 paths with uneven reference fan-out. It runs the upgrade
in a child with a 256 MiB V8 old-space limit, checks both reference directions and asserts
that peak RSS grows by less than 256 MiB.

The generated migration test measured 150 MiB of peak RSS growth on an Apple M5 Max
with Node v26.13.1. A separate 500,000-fact probe measured 153 MiB. On a closed 1k
C# SCIP fixture, SQLite shrank from 8,765,440 to 6,647,808 bytes. Ordered digests
matched all 14,885 facts, 4,137 nodes, 7,799 edges, 161 derived rows, 15 findings
and 11,142 linker references.

The performance comparison used `node scripts/bench.mjs --sizes 50k --full --touch-files 10`
with and without `--csharp-scip` on an Apple M5 Max with 64 GB RAM and Node v26.13.1.
The baseline was `origin/main` (`26669f2`, store schema 20). Both versions used
default map staging. Every timed cold and full map reported zero extraction failures.
The full map ran on the populated store at the cold map's checkout.

| Fixture | Order | Base cold | Branch cold | Base full | Branch full |
| --- | --- | ---: | ---: | ---: | ---: |
| 50k mixed | Base, branch | 153.5 s | 136.4 s | 74.7 s | 60.2 s |
| 50k mixed | Branch, base | 143.0 s | 226.6 s | 68.2 s | 68.0 s |
| 50k C# SCIP | Branch, base | 242.7 s | 128.9 s | 81.2 s | 73.6 s |
| 50k C# SCIP | Base, branch | 260.2 s | 264.6 s | 142.2 s | 294.9 s |

The mixed full maps were faster on the branch in both orders. The mixed cold
timings crossed over, with extraction and linking both taking roughly twice as
long on the slower branch run. In the second SCIP full comparison, extraction
took 59.1 s on the base and 250.0 s on the branch, while linking took 75.2 s and
36.2 s respectively. The one-minute host load sampled during those full maps rose
from about 33 to 57 on 18 cores. Compressing a sample of 256 quality extraction
pages (16.2 MB uncompressed) used 24–27 ms of process CPU with DEFLATE and
31–32 ms with Brotli. The SCIP full-map regression remains unconfirmed under
comparable load.

The mixed tier kept 195,493 nodes and 597,813 edges. In the first pair, its store
fell from 444.9 MB to 380.7 MB after the ten-file re-map. The C# SCIP tier kept
206,303 nodes and 398,725 edges, and its store fell from 419.8 MB to 335.7 MB.
The store sizes include SQLite, CAS and live sidecars.

Upgrading the retained 50k SCIP baseline store after the ten-file re-map took
11.5 s and increased peak RSS by 232.7 MiB. SQLite shrank from 415,809,536 to
311,263,232 bytes. The first full map after the upgrade took 103.3 s and
matched the baseline's 206,313 nodes, 398,762 edges and SCIP coverage at that
checkout. It reported zero extraction failures.

### Fact evidence in extraction and linker pages (schema 23, #145)

The SQL `facts` relation reads evidence from immutable extraction and linker pages.
Projection stores a reference and any edits made to the extracted values. Repository-wide
observations have their own compressed blocks. A lookup keyed directly by the packed fact
ID retains endpoints, observation metadata, source type, expiry and digest. Projection
matching and catalog age queries read the lookup without decoding evidence. Common edge
signatures share a digest key. The endpoint and path dictionaries keep the complete text
once and compare it after each lookup in their short hash indexes.

Migration 23 streams existing evidence in row- and byte-bounded batches so `facts` is
readable immediately. The next map can reuse cached extraction and linker results and
move references off the temporary legacy payloads. With staging enabled, the map sorts
observations in SQLite and merges one node or edge at a time. Decoded fact caches have
byte budgets. A matching fact retains its generation, observation time and commit.
Rebinding checks the lookup and visits each remaining legacy block once to discard slots
that now refer to source pages. Block reference counts live apart from the compressed bodies.

New databases use incremental auto-vacuum. An older database gets one in-place SQLite
rebuild after the WAL is checkpointed. SQLite can require up to twice the database size
in additional space for that conversion. Later reclamation checkpoints between batches
of at most 4,096 pages and limits each call to 65,536 pages. A pending marker preserves
remaining work when a reader holds a WAL snapshot or when the call hits the page limit.

In the original schema 23 measurements, the schema 22 cold map of a 1,200-file mixed
fixture took 22.2 s on an Apple M5 Max with Node 26.13.1. Opening and migrating took
2.8 s. The first schema 23 map took 5.0 s,
reused the projection runs and performed zero extractions. The following map took
1.2 s. A fresh schema 23 map of the same tree took 33.3 s. Migration and rebind used
1.8 s of process CPU time, compared with 7.2 s for the schema 22 cold run. The migrated
database shrank from 8.3 MiB to 7.1 MiB and had zero free pages after rebind.

The bounded migration test upgrades 18,432 facts with 181 MiB of schema-22 storage
under a 96 MiB V8 heap limit. Migration and reclamation took 2.0 s, grew peak RSS by
56.3 MiB, and left a 1.5 MiB database with zero free pages. The fixture deliberately
uses highly compressible attributes to exercise the decoded byte limit across several
row batches and page flushes.

For #433, `node scripts/bench.mjs --sizes 10k --keep` at schema-22 revision
`4240edeb` produced the mixed fixture and its populated store. We opened copies
of that store in fresh processes and measured the first supervised map separately.
The benchmark used an Apple M5 Max and Node 26.13.1. Both rebinds reused 60,006
extraction results. The node and edge rows and fact observation metadata matched.

| Peak RSS | Untouched `4025ad7` | With #433 |
| --- | ---: | ---: |
| Schema 22 → 23 migration and reclamation | 202 MiB | 188 MiB |
| First map after migration | 686 MiB | 569 MiB |

A fresh cold map of the 10k fixture peaked at 679 MiB with #433. The regression
test also migrates and maps a generated 1,100-file store with more than 110 MiB of
decoded attributes under a 96 MiB V8 heap limit.

The mixed synthetic fixtures ran on an Apple M5 Max with Node 26.13.1. Store
size includes the SQLite database and other `.unknot` files. Wall-clock ratios
varied as other checks ran on the same machine.

| Fixture | Schema 22 store_mb (MiB) | Schema 23 store_mb (MiB) | Schema 22 changed / unchanged | Schema 23 changed / unchanged |
| --- | ---: | ---: | ---: | ---: |
| 300 files | 2–3 (2.50–2.51) | 2 (2.26–2.28) | 1.207, 2.235 | 1.443, 1.558 |
| 10,000 files | 71 (71.04–71.15) | 62 (61.96–62.12) | 2.251, 4.134 | 1.920, 2.496, 4.782 |

The observed 10k median fell from 3.193 to 2.496. One schema 23 sample exceeded the
earlier runs. The quick fixture also passed the cold-versus-incremental row digest check.

SQLite page allocation from `dbstat`, in KiB

| Data | Schema 22 object | Schema 23 object | Quick before | Quick after | 10k before | 10k after |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Extraction and linker pages | `extraction_pages` | `extraction_pages` | 124 | 136 | 3,804 | 4,060 |
| Cache rows | `file_rows` | `file_rows` | 308 | 308 | 6,872 | 6,872 |
| Node rows | `node_rows` | `node_rows` | 244 | 248 | 9,132 | 9,644 |
| Edge records | `edge_records` | `edge_records` | 124 | 124 | 7,976 | 7,816 |
| Node and edge names | `edge_names` | `edge_names` | 64 | 64 | 1,796 | 1,800 |
| Name lookup | `sqlite_autoindex_edge_names_1` | `edge_names_key` | 68 | 20 | 2,012 | 516 |
| Cache paths | `store_paths` | `store_paths` | 56 | 56 | 1,060 | 1,060 |
| Path lookup | `sqlite_autoindex_store_paths_1` | `store_paths_key` | 60 | 32 | 1,180 | 420 |
| Fact rows | `fact_rows` | — | 472 | 0 | 16,008 | 0 |
| Separate fact-ID index | `facts_id_key` | — | 120 | 0 | 3,928 | 0 |
| Fact lookup | — | `fact_lookup` | 0 | 216 | 0 | 7,300 |
| Subject index | `facts_subject_key` | `fact_lookup_subject` | 60 | 112 | 2,120 | 3,740 |
| Interned object index | `facts_object_key` | `fact_lookup_object` | 44 | 80 | 1,412 | 2,584 |
| Inline object index | `facts_object` | — | 4 | 0 | 4 | 0 |
| Observation index | `facts_observation` | — | 52 | 0 | 1,732 | 0 |
| Expiry index | — | `fact_lookup_expiry` | 0 | 4 | 0 | 4 |
| Catalog index | — | `fact_lookup_catalog` | 0 | 4 | 0 | 4 |
| Common edge digests | — | `fact_digest_keys` | 0 | 4 | 0 | 4 |
| Common digest index | — | `sqlite_autoindex_fact_digest_keys_1` | 0 | 4 | 0 | 4 |
| Fact blocks | — | `fact_blocks` | 0 | 76 | 0 | 2,296 |
| Block origin and reference counts | — | `fact_block_refs` | 0 | 32 | 0 | 728 |
| Block origin index | — | `fact_blocks_origin` | 0 | 12 | 0 | 264 |
| Block page references | — | `fact_block_sources` | 0 | 16 | 0 | 344 |
| Block reverse page index | — | `fact_block_sources_page` | 0 | 16 | 0 | 344 |
| Other SQLite objects | — | — | 704 | 692 | 8,572 | 8,468 |

## Real C# monolith: map, cold and warm

`scripts/bench-map.mjs` fetches a repository from `scripts/corpus.json` at its pinned commit
(default `nopcommerce`, a public ASP.NET Core monolith) into a directory outside this checkout,
then maps it twice in separate processes: cold (no store) and warm (unchanged tree, store kept).
It writes wall time, peak RSS (MB), files, nodes, edges and the store size to a JSON file.

```
node scripts/bench-map.mjs [--repo nopcommerce] [--work DIR] [--out FILE.json]
```

After the two maps it times one `decompose` dry run on the stored graph. The pinned `roslyn`
repository (large: pass `--repo roslyn`) has 35,502 mapped files:

| Roslyn 20b549ba, Node 22.23.5, darwin arm64 | Wall | Peak RSS |
|---|---|---|
| cold map | 201 s | 3,782 MB |
| warm map (no change) | 108 s | 2,809 MB |
| decompose before (origin/main, same store) | 20.1 s | 1,690 MB |
| decompose after (per-type edge index) | 8.0 s | 1,696 MB |

Store 4,371 MB, 203,474 nodes, 683,871 edges. Single runs on a machine shared with other agents,
so each is an upper bound; the decompose before and after ran back to back on the same store.
The saving is the per-type edge scan that `decompose` repeated for every node (a CPU profile of
the old code puts about 3.5 s of self time in `graph.edges`); the rest is store reads.

It needs `git` and network access for the first fetch, and spends nothing else. Run it on an idle
machine: numbers from a shared one are an upper bound.

### `architecture` on MewsSystems/mews (#157)

`unknot architecture` on a mapped store of MewsSystems/mews at 30b35157 (30.8k files, C# read
lexically; 210,715 nodes, 1,085,344 edges), `/usr/bin/time -l`, back to back on the same store:

| Node 22, darwin arm64, load average about 40-50 | Wall | CPU (user + sys) | Peak RSS |
|---|---|---|---|
| before (origin/main e0e4d2b) | 1,428 s | 481 s | 1,355 MB |
| after (parent index) | 47 s | 12 s | 1,583 MB |

The output (12 files) is byte-identical (`diff -r`). A CPU profile of the old container model
(`unitEdges` over every edge, 329 s on its own) put 324 of 370 s in the `CONTAINS` filter inside
`Graph.parent`: each edge into a hub such as `dependency:NUnit` (29,088 in-edges) rescanned all of
them. After the fix the views take 2.6 s together (the summary prints each one) and most of the
rest is reading the store into memory. The machine was shared and heavily loaded, so compare the
CPU column; peak RSS is a single sample and moves with garbage collection timing.
`tests/unit/artifacts/architecture.test.mjs` counts the in-edges the views scan on a 3,000-module
graph with one hub (108 million before, under ten times the edge count now).

## Reading the results against the targets

- **Cold map of 100,000 files, resumable and bounded by configured workers:** 5.5 minutes and
  3.3 GB peak on this machine. Extraction runs in at most `limits.workers` threads (default: cores
  minus one, at most 8) and commits to the per-file cache every 5,000 files, so an interrupted map
  continues from the last committed chunk (`tests/unit/graph/resume.test.mjs`). Chunked commits
  cost about 15% of cold-map time at 100k files (287 s without them).
- **Incremental map after a small commit, under two minutes:** 6.0 s at 10,000 files and 79 s at
  100,000. Most of that is fixed per-map work (census, linking, projection), not extraction, so
  it grows with repository size even when little changed; at 100k files it is inside the target
  but not by a wide margin.
- **Interactive finding explanation, under five seconds with cached evidence:** not part of this
  synthetic benchmark. On a real 1,987-file repository (17,065 nodes) `unknot explain` took
  1.8–2.1 s over three runs.
- **Scaling:** cold map is close to linear from 1k to 10k (7x for 10x the files) and grows
  faster from 10k to 100k (26x), where SQLite writes and memory pressure dominate.
- **A defect this benchmark found:** before the 100k run, cross-file linking passed its results
  through `Array.prototype.push(...facts)`, which throws past roughly 100k arguments. The builder
  recorded it as a link failure and continued, so the first 100k run reported exactly 300,000
  edges (containment only). Spreads that grow with the repository now go through
  `runtime/core/arrays.mjs`.

Measured on 2026-10-11 on an Apple-silicon Mac, Node 22.23, scip-typescript 0.4.0, single run:

| Mode | Wall time | Peak RSS | Coverage |
|---|---|---|---|
| `run` off | 5.9 s | 256 MB | lexical |
| `run` on | 4.7 s | 258 MB | semantic, 3,000 of 3,000 files |

On this repository, the indexer's cost is within the noise of one run. A build-based indexer (scip-dotnet, scip-java) runs the project's build and costs much more; measure it on your own repository.
