# Adapters

Adapters turn repository content and evidence you supply into graph facts. They are the only code that understands a language, framework, database or infrastructure tool. They are also deliberately powerless: an adapter does not open files, spawn processes or touch the network. The runtime reads and redacts the input, hands text to the adapter, and runs any command an adapter asks for through the [broker](security-model.md#the-command-broker).

Everything here is static analysis of text, plus evidence files you export. Unknot does not connect to a database, a cloud account or a cluster. A fact from an adapter is a claim with a confidence, not a ground truth, and findings built on low-confidence facts say so.

## Confidence levels

| Level | Means |
|---|---|
| `high` | Structured, documented format parsed completely, or a real parser. |
| `medium` | Convention or heuristic match, or a lexical reader. Usually names and shapes, not semantics. Fact source is often `inference`. |
| `low` | A guess, or a deliberately pessimistic answer. |

The tables below give the usual level. The per-fact `confidence` is authoritative: `unknot graph node <id>` shows it.

## What is understood

### Languages

| Adapter | Covers | How | Confidence |
|---|---|---|---|
| `javascript` | JavaScript and TypeScript (`.js .mjs .cjs .jsx .ts .mts .cts .tsx`), `package.json`, `tsconfig*.json`, `jsconfig.json`, SvelteKit `+page.svelte` | A tokenizer and structural pass in this repository (not the TypeScript compiler). Imports, exports, functions, classes, per-function size and complexity, import resolution (relative paths, tsconfig and jsconfig settings, `resolve.alias` in `vite.config.*`, `vitest.config.*` and `webpack.config.*`, package `exports`). | Declarations and imports high; framework facts medium |
| `python` | Python, `pyproject.toml`, requirements | `python3 -I -S` calling `ast.parse` on text piped in, run through the broker. Without `python3`, a lexical reader in JavaScript. Relative and source-root imports are resolved directly; a unique flat sibling import is a low-confidence inference. | AST high; lexical fallback and flat-sibling inference low |
| `generic` | Go, Java, Kotlin, C#, Rust, Ruby, PHP, Scala, Swift, Dart, C, C++ and their build manifests (`go.mod`, `Cargo.toml`, Maven, Gradle, .NET, Bundler, Composer, SwiftPM, CMake) | Lexical: strips comments and strings, matches braces. No real parser. It records file and declaration size, function nesting and complexity, and type member counts for every language it reads. Where a language implements interfaces implicitly (Go, `structuralInterfaces` in the language table), a type whose methods have an interface's method names and parameter counts `IMPLEMENTS` it (`by: structural`, inferred). A type has the methods of the repository's types it embeds, as the language promotes them; embedded interfaces must resolve, an unexported method matches only one declared in the interface's directory, and an interface more than 25 types satisfy gets edges from the first 25 in id order, each with the full count (`satisfied_by`). A compile-time assertion (`var _ I = (*T)(nil)`, `implementsAssertion`) states an implementation too (`by: impl`). A qualified name in an assertion or an embed (`io.Reader`, `st.Store`) means a type of the package that qualifier names in the file: the import's alias, else the imported package's `package` clause; a dot import makes a package's names usable unqualified, a blank import names nothing, and a qualifier for a package outside the repository resolves to no repository type. Go imports record their alias (`alias`, including `.` and `_`). | Declarations and imports medium; structural metrics, ORM guesses and structural implementations low |
| `scip` | Any language, from a [SCIP](https://github.com/sourcegraph/scip) index you supplied (`index.scip`) or, only when opted in, from a brokered local indexer cache. | Observed, source type `lsp`, high: the compiler's own resolution (see [Semantic facts from a SCIP index](#semantic-facts-from-a-scip-index)) |
| `literals` | Identifier-like string constants in source and config files of any language: metric names, configuration keys (`Section:Key`, nested JSON and YAML keys), routes, roles, queue names | One lexical scan. Nodes `constant:<value>` with `subkind` (`metric`, `config_key`, `route`, `role`, `queue`, `other`) inferred from the line and labelled inferred; `DEFINES` edges from the module holding a constant or key, `REFERENCES` edges from modules that use the string or its constant's name. No spaces, 3 to 120 characters, a separator or route shape; prose, log messages, URLs and format strings are skipped. Capped by `adapters.literals.max_per_file` (200) and `max_per_repo` (20000), with a notice; `map` and `status` report the count | Definitions and literal uses medium; name-based uses and sub-kinds low |
| `quality` | Duplicated code, in any language | Token fingerprints with identifiers and literals collapsed, winnowed, compared across files | Medium (near-misses are included) |

**Partial types.** A C# `partial` type (`partialTypes` in the language table) declared in several files of one project and namespace is also one logical type node, `class:<namespace>.<Name>@<project>`: it lists the declaration `files` and the `members` (methods) of every part, and `CONTAINS` each per-file part. A nested partial type is merged under its containing type. Same-named types in different namespaces or projects stay separate. The hub detector counts such a type once: its fan-in and fan-out are the distinct files outside its parts, and the finding lists every declaration file.

**Build graph.** In the `generic` adapter a lexical reference follows the declared build graph. A source file belongs to the project whose manifest directory is its nearest ancestor (for its language's ecosystems), and to every .NET project that compiles it as a linked file (`<Compile Include="..\Shared\X.cs" />`). A reference from a file of a .NET project P links only to a declaration in P or in a project P reaches through `ProjectReference`s, directly or transitively, so a namespace declared in several projects resolves through P's references. A type the language hides is not linked from outside: a C# or Kotlin type that is not public, from another project, unless that project names P as a friend assembly (`<InternalsVisibleTo Include="P" />`, with `$(AssemblyName)` expanded, an `<AssemblyAttribute>` item for `InternalsVisibleTo`, or `[assembly: InternalsVisibleTo("P")]`); a Java type that is not public, from another package. A type is public when any declaration of it in the same project and namespace says so (the parts of a partial type), and a type nested in an interface is public without saying so. The same filter applies to member calls and to inheritance edges. A name written after a member access (`order.Status`, `order. Status`) is never a type reference. A file in no project keeps plain name matching, as does a project with unreadable references. For `ProjectReference` paths, the adapter resolves `$(MSBuildThisFileDirectory)` and `$(MSBuildProjectDirectory)` from the project directory. It resolves `$(SolutionDir)` using mapped solutions that list the project or, for an unlisted project, the nearest ancestor solution directory. A property that a `Directory.Build.props` or `Directory.Build.targets` sets to `$(MSBuildThisFileDirectory)` plus an optional literal suffix (the Arcade `<RepoRoot>$(MSBuildThisFileDirectory)</RepoRoot>`) resolves to that file's directory plus the suffix, for projects below that file; the nearest such file above the project that sets the property wins. The property's Condition is not evaluated, and a property the same file also sets to another value stays unresolved. Other property values, and properties set in the project itself or in imported files, are not read. Both slash styles work. A property-based reference resolves when it identifies a single mapped project file. Exact path spelling takes precedence over a case-insensitive match. The map notice names any MSBuild properties that prevented resolution. Maven and Gradle module dependencies are not used to cut edges yet: their manifests declare dependencies in forms the readers do not follow (property-substituted group ids, inherited parent dependencies, Gradle accessors and convention plugins), so only the visibility rules apply there. Binary `Reference`s are not read. `map` reports how many candidate edges the build graph refused (`build_graph.rejected` in `--json`).

If the language isn't in the table it is census-counted and ignored. The same is true of any file an adapter cannot read: extraction failures are listed in the `map` summary (`PARTIAL`), never swallowed. A file whose content does not parse (malformed YAML or JSON) is not a failure: it is listed once, with the adapter and the reason, as unparsed input (`unparsed` in `map --json`), contributes no facts, and leaves the map `complete`. It is not cached, so every map that reads it lists it again until it parses. Coverage is reported too: the summary's `coverage` lists, per language, the source files, the adapter and the parse quality (`syntax_tree`, `degraded`, `lexical`, or `not analysed` when no adapter read the file, as for F#, Razor, PowerShell and shell; files of an unknown extension are listed last as `other`); when the language with most source files is only read lexically the map is `partial` with an `unavailable` entry `language:<name>`, and other lexical languages get a notice. `diagnose` separately names every language and local analysis (size, complexity, nesting or member count) that did not run, so the absence of a finding is never presented as a clean result.

**Vendored files.** The census records third-party code as `vendored` and no adapter reads it as project source. A file is vendored when its path says so: `vendor/`, `third_party/`, `node_modules/`, `wwwroot/lib/`, `*.min.js`, a versioned library folder under a static-assets root such as `static/lib/jquery-3.1.0/`, or a `linguist-vendored` path in `.gitattributes`. It is also vendored when its header says so. Only the first 2 KB are read, and those bytes are already read to classify the file. Two header signs count in any language: a `/*!` banner that names a license, and a header that turns off both lint and type checks and also names emscripten or a URL. A JavaScript file also counts when its first 2 KB contain any of these:

- A block comment with a license or copyright statement, or an `SPDX-License-Identifier`, and also an external URL or a version. A license's own name, version and text URL are ignored for this test (`Apache License, Version 2.0`, `http://www.apache.org/licenses/LICENSE-2.0`, a URL ending in `/LICENSE`). So a project header that states its own license is project code.
- A UMD factory wrapper (`(function (global, factory) {`) as the first statement.
- The `***** BEGIN LICENSE BLOCK *****` marker that ace and other third-party libraries carry.
- Closure Library or Emscripten output.

A file marked `@odoo-module` is not vendored by those JavaScript signs. `linguist-vendored=false` (or `-linguist-vendored`) in `.gitattributes` keeps a path as project code whatever its path or header says.

An adapter may declare `capabilities.sniff` (`{ files: [globs], pattern }`): a file of those globs whose first 4000 characters match the pattern is read by the adapter whatever its name (the database adapter reads any `databaseChangeLog` file this way).
An adapter may declare `capabilities.generated_evidence` with globs for generated files it reads only for evidence. These reads count against the map budget. The generic adapter records lexical upgrade references in generated C# as file facts.

An adapter may declare `capabilities.context_files`: repository-level files (the ownership adapter's `CODEOWNERS` locations) that are read even when the scope excludes them, and are never counted as in-scope files.

An adapter can declare `capabilities.statement_flow: true` to supply extraction evidence for a function. Publish `attrs.statement_flow` with a `parameters` array and a complete, source-ordered `statements` array from one function scope. Each row has inclusive one-based `start` and `end` lines, `reads` (local binding names), `write` (one local name or null), `effect` and `exit`. Use distinct names for distinct bindings. Report `effect: "local"` only when the operation has known local effects. Supported exits are `next`, a prefix `guard` whose failing branch leaves the function, and a final `return`. Report `{ reason }` for an incomplete body or unresolved effect.

Adapters can also pass that contract through `extractionRegion` in `runtime/graph/extraction-region.mjs` and store its compact result as `attrs.extraction_region`. The JavaScript statement parser and Python AST adapter do this for local assignments. Arithmetic on unknown input types can invoke user code, so both require evidence of numeric operands, such as primitive numeric literals or an explicit numeric guard. A lexical adapter can omit the capability.

A method node may carry `attrs.member_access`: `reads` and `writes` list the own members it touches through `this` or `self` (a call `this.m()` is a read of `m`), and `foreign` maps a class name to the members it reads or writes, without calling them, through a parameter annotated with that class (`o: Order`, `order: "Order"`, `Optional[Order]`). The JavaScript/TypeScript and Python AST adapters publish it; for C# and the other generic-adapter languages the SCIP adapter works it out from the index, together with `param_names`, when one covers the file (constructors left out; `foreign` counts only uses whose receiver is the method's own parameter). Each list is sorted and capped at 60 names, and the attribute is absent when a method touches nothing. `local.large-class` joins methods that share a field or use each other (constructors left out) and names the groups that share no field; `local.feature-envy` reads `foreign`. Without the attribute both stay silent on that class or method.

A module node may carry `attrs.switches`: each `switch` statement (and C# switch expression) with at least two labels, as `{ line, on, labels }`, where `on` is the enum the labels qualify (`case Kind.A:` gives `on: 'Kind'`) or null for literal labels. The generic and JavaScript/TypeScript adapters publish it from the lexed text; `local.repeated-switch` reads it.

### Semantic facts from a SCIP index

Without an index, most languages are read lexically: names are matched, most calls are not seen, and an injected member can look used because another type has a member of the same name. A SCIP index carries what the compiler resolved. Unknot imports it when `index.scip` is at the repository root, or from the paths in the config (`adapters.scip.index`, one path or a list, relative to the repository; `adapters.scip.max_index_bytes` caps the size, default 2 GiB):

```yaml
adapters:
  scip:
    index: [build/index.scip]
```

You produce the index; these are the indexers' own commands, not Unknot's (`unknot doctor` prints them when no index is found):

- C#: `dotnet tool install --global scip-dotnet`, then `scip-dotnet index` in the solution folder. scip-dotnet builds the projects through Roslyn, so it needs the .NET SDK and restored packages.
- TypeScript and JavaScript: `npm install -g @sourcegraph/scip-typescript`, then `scip-typescript index` in the project folder (`--yarn-workspaces`, `--pnpm-workspaces` or `--infer-tsconfig` as the project needs).
- Java and Kotlin (scip-java) and Python (scip-python): see each indexer's README.

### Opt-in brokered indexers

Set `adapters.scip.run: true` to let Unknot run a maintained SCIP indexer when its project marker is present and its executable is on `PATH`. It is off by default. The command shape, language marker, output path and safety classification come from one built-in registry; it covers C#, TypeScript/JavaScript, Java/Kotlin/Scala, Python, Go, Rust, Ruby, C/C++, Dart and PHP.

```yaml
adapters:
  scip:
    run: true                 # default: false
    languages: [typescript]   # optional: restrict the registry rows
    timeout_ms: 300000        # per indexer; clamped to 1,000–1,800,000 ms
    memory_mb: 2048           # per indexer; clamped to 128–16,384 MiB
```

Each successful run writes only `.unknot/state/adapter-cache/scip/<language>.scip`, then imports it through the same reader as a supplied index. A supplied index for that language takes precedence. The cache is local state, not repository evidence: if Git tracks any path below `.unknot/state/adapter-cache/scip`, Unknot refuses that cache and does not run an indexer, leaving the language lexical with the reason in `scip.coverage`.

The broker uses a bare allowlisted executable, fixed argv, no shell and network disabled. An indexer that needs packages or a restore must find them locally; otherwise it fails and the map records a lexical fallback reason. The time and memory limits above apply to every run.

Some registry rows execute repository code. In particular, scip-dotnet and scip-java run build logic; a repository's `global.json`, `.npmrc`, Gradle wrapper and similar SDK or tool-selection files can steer that logic. Enabling `run` therefore executes repository build logic for rows marked as doing so, inside the command sandbox. `unknot doctor` lists every detected language with a registry row, whether its tool is installed, whether run is on and whether it would execute repository code; when its source files have none of that row's project markers, it names the required marker.

What it adds, per file the index covers (matched by repository path; documents for files outside the mapped scope are counted in a notice):

- the module's `parse_quality` is `semantic`; `map` reports the files per quality (`csharp 4 files ... semantic 3 + lexical 1`) and a notice when a language is mixed. Files the index does not cover keep their adapter's quality.
- `REFERENCES` module to module for resolved references, and `CALLS` where the referenced symbol is a method (source spans point at the first occurrence), as `observed` facts.
- `EXTENDS` and `IMPLEMENTS` between types, from the index's implementation relationships (an interface target gives `IMPLEMENTS`).
- the module's `semantic` attribute: definitions, types, member symbols and the members nothing references outside their own definition (`unreferenced`, capped at 50 names with the total beside it). A node per member symbol is not kept.
- for every indexed language, the unused-member decision (`declared_only` edges, `code.unused-injected-member`), made from the index alone. A member symbol (a field, property or attribute stored on the instance, including a constructor parameter kept as a property) defined in file F whose declared type is defined in another module M, with no read outside its own definition, is unused (`WriteAccess` without `ReadAccess` is a write, as in a constructor assignment; an occurrence with no role counts as a read). The member's type is the symbol's `is_type_definition` relationship, else a type defined elsewhere that occurs inside the member's definition range (its enclosing range, else its line), else the declared type of a parameter stored into it. F then holds M only through unused members when every other occurrence in F of a symbol defined in M is an import, a type occurrence in an unused member's definition, or in the declaration of a parameter that is only stored into unused members or never read; a method called, a member read or a type used anywhere else keeps the module in use. That replaces the lexical verdict for the file, including the receiver and name-only evidence, in every language, and the name-matched module `CALLS` of a C# file are dropped in favour of the index's. The edge carries `unused_evidence: semantic` and source type `lsp`, and names the members. The index does not state visibility: a name with a leading `_` or `#` (an unexported name in Go) is `private`, any other `public`, which errs towards the stricter checks. If an indexer does not set access roles, an assignment looks like a read and the member counts as used: the result errs towards keeping code.

A file that differs from the commit the index describes, in the working tree or through later commits, switches to lexical analysis; the rest of the index stands. That commit is the newest one on HEAD's first-parent history that is no later than the index file. With `run: true`, an index outdated by commits is set aside instead, so the run supplies a current one. Fresh SCIP documents can still supply inbound `REFERENCES` and `CALLS` when the edited file contains a matching declaration. The map notice counts the occurrences retained this way. Matching uses declaration names and, for C#, namespaces and enclosing types. It includes C# interface members. Re-run the indexer to refresh compiler resolution after signature or overload changes.

How it reads: the file is streamed one document at a time through a fixed window, in two passes, so memory is bounded by the symbol table (the symbols the repository defines), not the file size; a generated 97 MB index took about 1 s and 190 MB of RSS (a 195 MB one, 2 s and 280 MB). An index is read on every `map`. A truncated or malformed file, or a configured path that does not exist, makes the map `partial` with the reason. `doctor` reports whether an index is configured or found, how many files it covers, and how many of them changed since the commit it describes.

For C#, this is the semantic route: scip-dotnet builds the projects through Roslyn, and its index carries what Roslyn resolved. A direct Roslyn adapter (loading the solution itself) is not planned ([#29](https://github.com/QuintinBotes/unknot/issues/29), superseded by the SCIP importer and the brokered indexers of [#54](https://github.com/QuintinBotes/unknot/issues/54)).

### Frameworks and web conventions

Recognition is by pattern on names and shapes (imports, decorators, call shapes). A framework used through indirection is invisible.

| Area | Recognised |
|---|---|
| Node HTTP | Express, Fastify, Hono, Koa, NestJS decorators, plain `http` |
| Node frontend routing | Next.js app and pages routers (incl. `route.ts` handlers), SvelteKit file routes, React Router, Vue Router and Angular route tables |
| Frontend state | Redux-style stores, by call name |
| Python | Flask (incl. blueprints), FastAPI (incl. routers), Django URL configs, ORM models (see [ORM mappings](#orm-mappings-entities-and-tables)) |
| Other languages | HTTP routes, raw SQL strings and ORM mappings by annotation and naming convention (all `inference`, medium or low) |
| Messaging | Channel contracts from publisher calls and consumer calls/handlers; literals and resolved constants, with unresolved names retained (inferred) |
| Build topology | Nx, Lerna, pnpm workspaces, Turborepo, Rush, Bazel, Make |

Micro-frontend configuration is recognised by text patterns at medium confidence and stored as the module attribute `mfe`: Module Federation (`ModuleFederationPlugin`, `@module-federation` packages, `withModuleFederation`, `federation({...})`, with `name`, `remotes`, `exposes` and `shared` keys), single-spa `registerApplication` names, and Next.js multi-zone rewrites to external hosts. Not recognised in this version: Remix and Nuxt as named frameworks. Routes in Rails, Spring and similar come only from the generic adapter's lexical guesses.

### API and event contracts

| Format | Confidence |
|---|---|
| OpenAPI 2 and 3, AsyncAPI 2 and 3, Pact, Avro, JSON Schema | High (parsed structurally) |
| GraphQL SDL, Protocol Buffers | Medium (textual scan of operations and RPCs) |

`link` compares contracts with the endpoints found in code and marks `undocumented` and `unimplemented` ones. Both are medium confidence because path styles differ between frameworks.

#### HTTP operations: clients and endpoints

One rule covers every language: a method or function that declares an HTTP method and a route template through an attribute, annotation or decorator (or a router registration call) is an HTTP operation. On an interface, an abstract type or a type whose methods have no bodies it is a client operation; on a concrete handler it is an endpoint. A base path from the enclosing type, or a client-level `path` or `url` argument, is joined to the method's route, except where the language's routing treats a leading `/` as absolute (attribute routing in C#, where `/x` or `~/x` on a method replaces the type's route); Java and Kotlin annotations, decorators and router calls always append. The `generic` (0.1.11), `javascript` (0.1.15) and `python` (0.1.12) adapters read it at medium confidence, labelled `inference`. Detection is by shape, never by library: the spellings below are a table (`SYNTAX` in `adapters/language/http-ops.mjs`), and the library names are examples of what writes them.

| Language | Verb and route markers (examples) | Base path | Client when |
|---|---|---|---|
| C# | `[Get("orders/{id}")]`, `[HttpGet("x")]`, any verb-named attribute; `[Route("x")]` plus a bare `[HttpGet]`. Refit and ASP.NET controllers are examples | `[Route("v1")]` on the type; `[controller]` and `[action]` expand | interface, abstract type with `;` methods |
| Java, Kotlin | `@GET("x")`, `@GetMapping("x")`, `@RequestMapping(method = ..., path/value = ...)`, `@RequestLine("GET /x")`, `@GET` plus `@Path("x")` (endpoints only). Retrofit, Feign, Spring and JAX-RS are examples | `@RequestMapping("/v1")` or `@Path` on the type, or a `path` or `url` argument on another annotation of the type | interface, abstract type with abstract methods |
| TypeScript, JavaScript | decorators `@Get('x')`, `@Post('x')` on class methods; router calls `app.get('/x', ...)`, `router.post(...)`, `router.route('/x').get(...)` | `@Controller('base')` (or `@Client`, `@Route`, `@Path`) on the class | decorated members without a body: abstract or ambient declarations |
| Python | `@app.get("/x")`, `@router.post(...)` with a known router; a bare `@get("x")` on a concrete function | `APIRouter(prefix=...)`; `@client("/v1")` (or `@controller`, `@route`, `@prefix`) or a `base_path` / `prefix` class attribute | Protocol or ABC class, an `abstractmethod`, or a method whose body is only `...`, `pass`, a docstring or `raise NotImplementedError` |
| Go | `r.Get("/x", h)`, `mux.HandleFunc("/x", h)`, `Handle("GET /x", h)`; with no verb in the call, the one method the handler checks (`r.Method != http.MethodPost`) | a route group (below) | endpoints only |
| C# minimal APIs | `app.MapGet("/x", ...)` and the other `Map` verbs | a route group (below) | endpoints only |

A client is implemented at run time by a generated proxy, so when a concrete type in the repository implements or extends the interface (or abstract type), it is a server-side API declaration instead: link turns its routes into endpoints served by the implementer (the implementer's own markers win) and emits no client facts for it.

Not covered: routes built at run time, imperative calls (`fetch`, `HttpClient`), inheritance of a base path from a parent type. The other router registrations (Rust, Ruby, PHP) are read as endpoints only.

**Route groups.** A router group is part of the same rule: an object created with a path prefix (from the app or another group), held in a variable or chained directly, and mounted below another with another prefix. A route registered on it joins every prefix up the chain, so the endpoint equals what a client calls. The spellings are rows of `SYNTAX[language].groups`, never code per library: `derive` (a call `parent.MapGroup("/v1")` or `parent.Group("/v1")` that returns a group below its receiver), `scoped` (`r.Route("/v1", func(r chi.Router) { ... })`, whose callback registers on its parameter), `create` (a constructor, `APIRouter(prefix=...)`, `Blueprint(url_prefix=...)`, `express.Router()`), `mount` (`app.use('/v1', r)`, `app.include_router(r, prefix=...)`, `app.register_blueprint(bp, url_prefix=...)`, `Mount("/v1", r)`), `receiverArg` (a C# extension method receives its receiver as its first parameter) and `exports` (a module-level group another file may mount). Resolution is within the repository and by name:

- A group handed to a function that registers routes on its parameter (`v1.MapOrders()`, `registerOrders(g)`, `register(router)`) is followed when the function is in the repository: the endpoint takes the prefix of every call that hands it a group, one endpoint per distinct prefix, through further hand-offs.
- A group that another file mounts (`app.use('/v1', ordersRouter)` with `ordersRouter` imported, `app.include_router(orders.router, prefix=...)`) gives the routes declared on it the mount's prefix.
- When the prefix cannot be resolved (a prefix that is not a literal, or a registration function no call in the repository gives a group to) the endpoint is kept with the prefix it has and `prefix_unresolved: true`; it is never dropped.

Calls are matched to the function by name, so a name defined in several files only matches calls in the same file or directory. The link step (`routeGroups` in `adapters/language/http-ops.mjs`) finishes the routes that need another file; its inputs are link-only module attributes that are removed after linking.

Each client interface becomes a `contract` node (`kind: http_client`, with its `operations`), each distinct route a `contract` node (`kind: client_operation`, id `contract:GET /v1/orders/:id`) that the interface `DEFINES`, and the module that declares the interface `CONSUMES` the route. A client is never an `endpoint`: endpoint nodes remain what a repository serves. Routes compare as method plus path template with parameter names dropped (`routeKey` in `runtime/graph/routes.mjs`), so `{id}` and `{orderId}` are the same route.

`unknot workspace map` links a client route in one repository to the endpoint serving it in another (`CONSUMES` from the `contract` node to the `endpoint` node, `via: contract`); see [operations.md](operations.md).

#### Messaging channels: publishers and consumers

One rule covers source languages: a call or handler marker names a channel and a direction. The spellings are rows of `MESSAGING_SYNTAX` in `adapters/language/messaging-ops.mjs`; library names below are examples only. The `contracts` adapter (0.1.1) reads registered source-file globs, using the shared comment/string-aware lexical view. Existing language-adapter facts remain available. Recognition is medium-confidence inference and does not require an import from a particular library.

| Spelling family (library examples only) | Publisher evidence | Consumer evidence |
|---|---|---|
| Producer/consumer (Kafka clients) | `kafkaTemplate.send("orders.created", data)`, `KafkaProducer().send("orders.created")`, `producer.send({ topic: 'orders.created' })`, `Produce("orders.created", data)` / `ProduceAsync(...)` | `KafkaConsumer("orders.created")`, `consumer.subscribe({ topic: 'orders.created' })` / `{ topics: [...] }`, `Subscribe("orders.created")`, `@KafkaListener(topics = "orders.created")` |
| Exchange/queue (AMQP clients) | `basic_publish(exchange="orders", routing_key="orders.created")`, `channel.publish('orders', 'orders.created', data)`, `sendToQueue('orders', data)` | `basic_consume(queue="orders")`, `channel.consume('orders', handler)`, `@RabbitListener(queues = "orders")` |
| Queue client (cloud queue libraries) | `sendMessage({ QueueUrl: ordersQueue })`, `SendMessage(QueueUrl: ordersQueue)`, `CreateSender("orders")` | `receiveMessage({ QueueUrl: ordersQueue })`, `ReceiveMessage(QueueUrl: ordersQueue)`, `CreateReceiver("orders")`, `CreateProcessor("orders")` |
| Topic client (cloud messaging libraries) | `topic("orders.created").publish(data)` / `.publishMessage(data)` | topic consumer calls or topic handler markers from the other rows |
| Subject client (NATS clients) | `nc.publish("orders.created", data)` / `Publish(...)` | `nc.subscribe("orders.created")` / `Subscribe(...)` |
| Handler markers (decorator and attribute libraries) | publisher calls from the corresponding channel rows | `@MessagePattern("orders.created")`, `@EventPattern(...)`, `[QueueTrigger("orders")]`, `[ServiceBusTrigger("orders")]` |

A channel becomes a `contract` node (`kind: messaging_channel`), such as `contract:topic orders.created`, with module-to-channel `PUBLISHES` and `CONSUMES` edges. Channel types (topic, queue, exchange, subject) remain distinct; channel names compare exactly, including complete queue URLs. Literal subscription/listener arrays name one contract per entry. An empty AMQP exchange uses its routing key as a queue name; a named exchange retains its routing-key evidence without guessing which bound queues receive it.

C# event facts use `event:<type name>` nodes. The adapter recognizes MediatR notification declarations and dispatches through `IMediator`, `IPublisher` and `ISender`. It reads the first generic type argument of `INotificationHandler`, `IRequestHandler`, `IConsumer`, `IHandle`, `IHandleMessages`, `IEventHandler` and `IDomainEventHandler`. It also recognizes dispatches through `IPublishEndpoint`, `IEventBus` and `IDomainEventBus`. See [event configuration](configuration.md#events) for custom interfaces and methods.

An `Add` family call on an outbox-named collection or with an outbox entity argument is evidence of publication. A static event discriminator, when available, supplies the event name. Otherwise the adapter uses the type of the item added. Dispatch and handler edges carry source lines and represent lexical inference. Event IDs use simple type names, so same-named types in different namespaces share an entry. Dynamic payload types and publisher receivers whose type cannot be inferred may be absent from the catalogue.

String constants resolve from the literals adapter's `DEFINES` facts when present: a same-file definition wins, otherwise a unique name across the repository resolves. Conflicting definitions and computed names remain source-scoped contracts with `channel_unresolved: true`; equal variable spellings never link across repositories. Generic member verbs such as `publish`, `subscribe`, `send` and `consume` require a receiver shape stated in the table (bare `publish` and `subscribe` calls are subject spellings), preventing unrelated calls such as `ledger.consume('retries')` from becoming channel evidence. Recognition does not establish broker identity, delivery guarantees or payload compatibility.

Both sides count as `contracts.present`. Each channel row lists distinct consuming modules (`consumers`, `consumer_modules`); `clients.count` counts those consumers and `contracts.consumers_per_channel` is the largest consumer count across the candidate's channels. Publishers do not increase these counts. Workspace mapping links a consumer module to the publisher repository's channel (`CONSUMES`, `via: messaging`), carries the evidence back into each repository's decomposition, and orders release hints with the publisher first. Queue bindings, environment-dependent names, receiver aliases and dynamically constructed clients are not followed.

#### RPC and query clients: service/schema matching

Generated constructors and named query documents are the same client-contract mechanism, with constructor spellings in `RPC_CLIENT_SYNTAX` and protocol matching in `runtime/graph/routes.mjs`. The `contracts` adapter retains client declarations even when their service/schema is absent locally; workspace mapping can match them against another repository's declarations.

| Client spelling | Declaration read by the contracts adapter | Match |
|---|---|---|
| `new OrdersServiceClient(channel)` | protobuf `service OrdersService { rpc ListOrders (...) returns (...); }` | service name and calls such as `client.ListOrders(...)` / `client.listOrders(...)` |
| `OrdersServiceStub(channel)` | the same protobuf service | service and invoked method |
| `NewOrdersServiceClient(conn)` | the same protobuf service | service and invoked method |
| `gql` tagged named query, mutation or subscription | GraphQL schema root fields | named document retained; selected root fields match schema operations |
| `.graphql` / `.gql` named operations | the same schema | `query Orders { latest: orders { id } }` matches `Query.orders`; aliases and nested result fields do not change the match |

A constructor without visible method calls is service-wide evidence for all declared methods; method names compare without underscores and ignoring case. An unqualified service name that belongs to several protobuf packages stays unmatched. Each matching RPC or query operation becomes a `contract` node (`kind: client_operation`, protocol key such as `RPC ledger.OrdersService/ListOrders` or `GRAPHQL Query.orders`), defined by the client and consumed by its module. Service/schema endpoints remain separate nodes. These operations feed `contracts.present`, `clients.count` and workspace contract links alongside HTTP clients; HTTP path normalization is unchanged.

Matching is lexical evidence against a declaration, not proof of a deployed server. Anonymous GraphQL operations, interpolated documents, fragment-only root selections and generated-client aliases are not resolved. Named documents retain unmatched declarations rather than inventing schema fields. Scans are capped at 1.5 million source characters, 400 messaging operations and 400 client declarations per file; the adapter's existing 5,000-fact cap also applies.

#### ORM mappings: entities and tables

One rule covers every language: a code type (class, struct, model) that is mapped to a database table is an entity, and a module that reaches the table through that type is a reader or writer of it. The table is named by the code where the code names it (`table_name_basis` is then absent) and otherwise by the ORM's documented naming convention, marked `table_name_basis: 'convention'`. Detection is by shape, never by library: the spellings are rows of `ORM_SYNTAX` in `adapters/language/orm-maps.mjs`, and the library names below are examples of what writes them. The `generic`, `javascript`, `python` and `database` adapters read their own structures into one view and call the same pass, so every row states the same facts: a `table` node (with `orm`) and, from the module that maps it, an `OWNS_DATA` edge. A schema file (Prisma) declares the table without a module that owns it, so it has no edge.

| Library (example) | Entity is | Explicit table name | Convention when not named |
|---|---|---|---|
| JPA / Hibernate (Java, Kotlin) | `@Entity` | `@Table(name = "x")` | snake_case of the class |
| EF Core (C#) | `[Table("x")]`, `DbSet<T> Name`, `IEntityTypeConfiguration<T>` | `[Table("x")]`, `ToTable("x")` | snake_case of the `DbSet` member |
| SQLAlchemy (Python) | `__tablename__`, a `db.Model` base, `Table("x", metadata, ...)` | `__tablename__`, the `Table` name | snake_case of the class |
| Django (Python) | `models.Model` (not abstract) | `Meta.db_table` | `<app>_<lowercase class>` |
| TypeORM (TypeScript) | `@Entity` | `@Entity('x')`, `@Entity({ name })` | snake_case of the class |
| Sequelize (JavaScript) | `sequelize.define('X', ...)`, `Model.init(..., { sequelize })` | `tableName` option | pluralised model name |
| Prisma (schema file) | `model X { ... }` | `@@map("x")` | the model name |
| ActiveRecord (Ruby) | `< ApplicationRecord` | `self.table_name = "x"` | pluralised snake_case of the class |
| GORM (Go) | `gorm.Model` embedded, or a `TableName()` method | `TableName()` returns `"x"` | pluralised snake_case of the struct |
| Doctrine (PHP) | `#[ORM\Entity]` | `#[ORM\Table(name: 'x')]` | snake_case of the class |
| Eloquent (PHP) | `extends Model` | `protected $table = 'x'` | pluralised snake_case of the class |

EF Core links mapped entity declarations to their tables and to other mapped entities with `REFERENCES` edges tagged `orm: efcore`. Explicit `ToTable` mappings take precedence over `[Table]` and `DbSet` naming, including across partial contexts. A type registered through the fluent model builder without a named table uses its CLR type name. Navigation evidence comes from reference and collection auto-properties with a setter or init accessor, or from explicit fluent mappings. Matching FK properties, `[ForeignKey]` and fluent `HasForeignKey` calls add foreign-key evidence. Recognition excludes `[NotMapped]`, model-builder `Ignore` declarations and self-relationships. `unknot explain` cites navigation properties that coincide with dependency edges inside a cycle.

Access through the mapped type is the other half of the rule. A call such as `Order.objects.create(...)`, `Order::create(...)`, `session.add(Order(...))`, `em.persist(new Order())` or `ctx.Orders.Add(...)` (a `DbSet` member) makes the calling module `MUTATES` (or `QUERIES`) the table, with `via: orm`; the verbs are per-ORM rows in the same table (`access`). The entity may be declared in another file: the extractors record candidate calls as link-only module attributes (`orm_entities`, `orm_members`, `orm_access`) and `ormAccess` resolves them after all files are read, then removes them. A name that maps to several tables resolves only inside the file that declares it. Two entity types in different modules mapped to the same table, each written through, therefore give the `multiple-writers` detector two writers. In C#, `Add`, `AddRange` or `Remove` on a collection navigation (`reservation.Companionships.AddRange(xs)`) writes the element's table as an inferred, `low`-confidence edge when the receiver is typed in the file with an entity a `DbContext` maps with `DbSet<T>`, and that entity declares the member as a collection (`ICollection<Companionship> Companionships { get; set; }`).

Not covered: a repository or query helper reached through a variable whose type is not visible (`orderRepository.save(order)`), the Prisma client (`prisma.order.create`), Doctrine annotations in docblocks (attributes are read), and any mapping built at run time.

#### Dependency-injection containers: services and implementations

One rule covers every language: a container registration names a service type, the implementation type the container gives for it, and a lifetime. The spellings are rows of `DI_SYNTAX` in `adapters/language/di-ops.mjs` (one row per spelling: the call or annotation names, which type argument or argument is the service and which the implementation, and how the lifetime is spelled), read by one engine from the shared comment/string-aware lexical view, so a registration written in a comment or a string never counts. The `di` adapter (0.1.1, a framework pack separate from any language adapter) records the registrations of a file as a link-only module attribute and, at link time, resolves each name to the class and interface nodes the language adapters already emitted. Lifetimes are normalised to `singleton`, `scoped`, `transient` or `unknown`. Recognition is labelled `inference`: medium confidence for an explicit registration, low for a binding implied by component scanning. Library names below are examples of what writes each spelling.

| Languages | Registration spellings (examples) | Lifetime spelled by |
|---|---|---|
| C# | `AddSingleton`/`AddScoped`/`AddTransient<IService, Impl>()` and the `TryAdd...` forms, the self form `AddScoped<Impl>()`, `AddScoped(typeof(IService), typeof(Impl))` (Microsoft.Extensions.DependencyInjection); `RegisterType<Impl>().As<IService>()`, `.AsSelf()` (Autofac); `RegisterType<IService, Impl>()`, `RegisterSingleton<IService, Impl>()` (Unity, in a file with `using Unity` or `using Microsoft.Practices.Unity`, or that names `IUnityContainer`/`UnityContainer`, since other wrappers share the names) | the method name; Autofac `.SingleInstance()` is a singleton, `.InstancePerLifetimeScope()`/`.InstancePerRequest()` scoped, `.InstancePerDependency()` or nothing transient; Unity `RegisterSingleton` or a `new ContainerControlledLifetimeManager()` argument a singleton, else transient |
| Java, Kotlin | `bind(IService.class).to(Impl.class)`, `bind(IService::class.java).to(Impl::class.java)` (Guice); a `@Bean` method whose declared return type is the service and whose body returns a new implementation, and classes marked `@Component`, `@Service`, `@Repository`, `@Controller` or `@RestController` bound to each interface their declaration names (Spring, the second by component scanning); `@Binds` methods (Dagger) | `.in(Singleton.class)`, `.in(Scopes.SINGLETON)` or `.asEagerSingleton()`, else transient (Guice); `@Scope("prototype")` transient, `"request"`/`"session"` scoped, default singleton (Spring); `@Singleton`, else unknown (Dagger) |
| TypeScript, JavaScript | provider objects `{ provide: IService, useClass: Impl }` (NestJS, Angular); `bind<IService>(token).to(Impl)` on a container (InversifyJS) | `scope: Scope.REQUEST` scoped, `Scope.TRANSIENT` transient, default singleton; `.inSingletonScope()`, `.inRequestScope()`, `.inTransientScope()` or nothing transient |
| PHP | `$this->app->bind(IService::class, Impl::class)`, `app()->bind(...)`, `App::bind(...)`, and the `singleton(...)`/`scoped(...)` forms (Laravel) | the method name: `bind` transient, `singleton` a singleton, `scoped` scoped |
| Python | `binder.bind(IService, to=Impl, scope=singleton)` (injector) | `scope=singleton` is a singleton, else transient |
| Go | `wire.Bind(new(IService), new(*Impl))` (wire) | unknown (wire generates code; no lifetime is written) |

Every resolved registration states the same facts: the service type `RESOLVES_TO` the implementation type (`via: container`, with the container spelling, the lifetime, the registering file and its line), and the registering module `DEPENDS_ON` the module holding the implementation (`via: container`, with both type names and the lifetime). The dependency edge is runtime wiring, so an implementation module that only a registration references is not reported as dead code. A self-binding states only the dependency edge.

Property injection is a row option too. An Autofac chain with `.PropertiesAutowired()` (a selector argument is not evaluated) carries `properties: 'autowired'`, and a Unity registration with `new InjectionProperty("Name")` arguments carries the names given as string literals (`properties: ['Name']`; any other spelling is left out), on both edges. The C# member analysis then counts the implementation's public, non-static auto-properties with a public setter (`{ get; set; }`) as injected members: every one for `autowired`, only the named ones otherwise; a name the class does not declare matches nothing. Such a property nobody reads is a `code.unused-injected-member` finding (public, so it is never a proven deletion), with an `inferred` evidence entry naming the registration's file and line (`injected_by` on the `declared_only` edge). Without such a registration, public properties stay contract members. The class is named by simple name and counts when one file declares it or the registering file does. A Unity registration names the property in a string, which the member analysis reads as a possible use by name: that member is reported at low confidence, naming the registering file. The SCIP path does not read registrations.

In a C# file a name first resolves through the namespaces the registering file sees, as the C# linker resolves type names: a qualifier (`Factories.X`, `global::Shop.X`) under a namespace that file is in or imports, an alias, or an unqualified name declared in its own namespace or its ancestors, else in exactly one namespace its `using`s import (another file's `global using` is not read). Otherwise resolution is by simple name (namespaces, generic arguments, `::class`, `.class`, `::class.java`, `*` and `new(...)` are stripped): a type declared in the registering file wins, otherwise the name must match exactly one class or interface in the repository. A service named by a string or symbol token, a name nothing declares, and a name declared in several places stay unresolved: that side gets no edge, the other side still does, and `map` reports how many registrations could not be resolved. Not covered: registrations built at run time, assembly or package scanning beyond the component markers above, factories and instances handed to a container, framework configuration files, and which modules are injected with a service.

### Databases

The `database` adapter parses SQL and migrations and reads catalog exports you supply. It never connects, never runs SQL.

| Item | Support |
|---|---|
| Engines for DDL/DML parsing and lock forecasts | PostgreSQL (rules by major version 9 to 18), MySQL 5.7 and 8.0 (InnoDB online DDL), MariaDB 10.x, SQLite. Other engines are parsed but forecast with `low` confidence. |
| Not covered | SQL Server, Oracle, non-relational stores (analysis); stored-procedure bodies |
| Migration frameworks | Flyway, Liquibase (XML, YAML, JSON, formatted SQL), Rails, Django, Alembic, Prisma, golang-migrate, Knex, TypeORM, Sequelize, Atlas |
| Dynamic migrations | Loops, helper methods and computed table names are invisible |
| Catalog evidence (`evidence.db_metadata`) | PostgreSQL catalog JSON export (tables, columns, indexes with usage, constraints, roles, grants), `pg_stat_statements` (CSV or JSON), `EXPLAIN (FORMAT JSON)` plans |

Forecast confidence: `high` when engine and version are known and the statement is fully parsed; `medium` when it depends on something unknown (current column type, charset) or comes from a regex-read DSL migration; `low` for unknown engine or version on a version-sensitive rule, or an unmodelled statement. "Online" never means zero impact: every ALTER still queues for a lock and replicas replay it. `idx_scan` counters reset with statistics, so an `unused_candidate` index is a prompt to observe over a window, not a verdict. Details, export queries and the forecast fields are in `adapters/database/README.md`.

SQL in code comes from string literals that the language adapters (`javascript`, `python`, `generic`) read as statements, in any letter case. `UPDATE` counts only as `UPDATE <table> [[AS] alias] SET`, and `DELETE FROM <table> [[AS] alias]` only when the end of the string, `;`, `WHERE`, `USING` or `RETURNING` follows, so English such as "delete from the context menu" or "update the list, then set focus" is not SQL. A multi-table `UPDATE a JOIN b ... SET` or `UPDATE a, b SET` is therefore not read. The first argument of `describe`, `it` or `test` (a test name) is never SQL in the `javascript` and `generic` adapters.

### Infrastructure

| Adapter | Covers | Confidence |
|---|---|---|
| `iac` | Terraform and OpenTofu (HCL), CloudFormation (YAML, JSON, CDK synth output), ARM JSON, Pulumi YAML: declarations. Imported evidence: saved plan JSON, recorded state, actual-resource inventory, with drift detection between layers. | High for structured formats; Bicep is read lexically, medium |
| `k8s` | Kubernetes manifests (workloads, services, ingress, RBAC, network policies), Helm charts (rendered with `helm template` if installed), Kustomize overlays (rendered if installed), Dockerfiles and Compose files, Ansible, Puppet, Chef, Salt | High for manifests; rendered output goes through the same extractor; a missing renderer is recorded as a gap |

Secrecy rules in these adapters: Dockerfile and Compose `ENV`/`ARG` are recorded by name only; Ansible and similar record module and role names and counts, never variable values.

Unknot reasons over the layers of the state hierarchy it has: declared code, saved plan, recorded state, actual inventory. `unknot infrastructure` lists which are present. Drift against a layer you did not supply is unknown, not zero.

### Delivery, ownership and runtime

| Adapter | Covers | Confidence |
|---|---|---|
| `delivery` | CI/CD: GitHub Actions; GitLab CI, CircleCI, Azure Pipelines, Buildkite, Bitbucket Pipelines; Jenkinsfiles. Deployables, lockstep releases, duplicated pipelines. Feature flags from LaunchDarkly and Unleash exports and plain flag files (definitions only, never values). | GitHub Actions high; other YAML systems medium; Jenkinsfile (Groovy by regex) low. Deployable names are always an inference. |
| `wiring` | Source files that configuration starts by path: plugin `hooks.json`, `package.json` scripts, CI steps, Makefiles, Dockerfiles, Procfiles and other JSON, YAML and TOML. Each mention that names a file in the repository becomes a `REFERENCES` edge, so the module counts as an entry point, not dead code. Lockfiles and files over 512 KB are skipped. | Medium (a path in a string is not proof that it runs) |
| `ownership` | CODEOWNERS, OWNERS files, Backstage `catalog-info.yaml`, ADRs. E-mail owners are stored as a hash prefix; ADR text has e-mail addresses redacted. | High (but can disagree with the code) |
| `runtime` | Traces (OTLP JSON and JSON Lines, Jaeger JSON, Zipkin v2 JSON), metrics (Prometheus text, Prometheus HTTP API JSON, JSON and CSV time series), profiles (collapsed stacks, speedscope JSON), JSON service catalogs. Imported from `evidence.*` paths. Span attributes are allowlisted; unknown ones (often PII) are dropped. Facts expire. | As observed; sampling gaps are your data's |
| `security` | Secret-shaped text (kind and line only, never the value or nearby text). Optional scanners through the broker. | Medium |

External scanners are off during mapping unless you opt in per adapter in the config: `adapters.security.gitleaks: true`, and `adapters.security.semgrep_config: <local rules path>` (Unknot will not use `--config auto`, which calls the network). A tool that is missing or forbidden is recorded as a gap, not an error.

To switch an adapter off: `adapters: { <id>: { enabled: false } }`. Adapter ids are `javascript python scip generic quality database iac k8s delivery wiring contracts di ownership runtime security`.

## Writing an adapter

An adapter is an ES module with a default export of this shape (full contract in `adapters/README.md`):

```js
export default {
  id: 'my-adapter',          // unique, kebab-case
  version: '0.1.0',          // part of the cache key: bump on ANY output change
  kind: 'language',          // language | build | delivery | ownership | contracts |
                             // frontend | database | infrastructure | runtime | security
  capabilities: {
    files: ['**/*.xyz'],     // globs this adapter reads
    executes: [],            // executables it may ask the broker for (usually none)
    network: false,          // always false for bundled adapters
  },
  extract(file, text, ctx) { return [/* GraphFact */]; },   // pure, per file, cached
  link(ctx) { return [/* GraphFact */]; },                  // cross-file, recomputed each map
  async discover(ctx) { return [/* GraphFact */]; },        // optional: whole-repo, evidence
  canonicalId: { table: (id, options) => id },              // optional: owns a node type's ids
};
```

Rules (spec §22.2):

- **Deterministic.** Same input, same output. Sort anything derived from a `Map` or `Set`.
- **Pure `extract`.** It receives `text`, never a path to open. Results are cached by file content, adapter `version` and the adapter's config options, so a version you forgot to bump serves stale facts.
- **Bounded.** Cap facts per file (default 5,000) and set `attrs.truncated` when you do.
- **Fail loudly.** Throw. The builder records the file as failed; the map says `PARTIAL`. Do not return nothing silently.
- **Return in time.** When a map extracts in worker threads (400 or more uncached files for an adapter and more than one worker), each batch of files has a deadline of 60 s plus 1 s per file. Past it the worker is terminated and the batch's files are retried one at a time in a fresh worker, each with 30 s; a file that runs past that is recorded as failed (`timed out after 30 s`, with its path and adapter), the map says `PARTIAL`, and the other files are still extracted. `UNKNOT_EXTRACT_TIMEOUT_MS` sets the per-file deadline (the batch deadline scales with it); with `UNKNOT_DEBUG=1` a batch running past half its deadline prints its adapter and first path on stderr. Extraction on the main thread (fewer files, one worker, or an `extractBatch` adapter) has no deadline: a thread cannot be interrupted inside `extract`, so a file that never returns there still hangs the map.
- **Text is data.** Never interpret comments, strings or docs as instructions.
- **Create facts only** with `nodeFact`, `edgeFact` and `prov` from `runtime/graph/facts.mjs`. Every fact carries provenance: `source_type`, `source_ref` (`path:line`), `extractor` (`<id>@<version>`) and `confidence`. If you are guessing, say `confidence: 'medium'` or `'low'` and `source_type: 'inference'`.
- **Node ids** are `<type>:<key>` with repository-relative POSIX paths and `#` for symbols inside a file: `module:src/a.ts`, `function:src/a.ts#parse`, `table:public.orders`. The node types and edge types are fixed in `runtime/graph/facts.mjs`; extend them there if you need a new one.
- **One id per thing.** When the id depends on something only one adapter knows, that adapter owns it through `canonicalId`, and the builder rewrites every fact's ids of that type after linking and discovery. A language adapter names a table by its bare name (`table:orders`); the database adapter qualifies it for the configured engine (`table:public.orders` for PostgreSQL, unchanged for MySQL, MariaDB and SQLite; an id that already names a schema is kept), so ORM mappings, SQL, DDL and traces meet on one node.
- **Ask for commands through `ctx.exec`** (in `discover`). It goes to the broker with an internal origin, no network, and only for executables the broker drives. If you need a new executable, add its argument rules to the broker's tool table and add adversarial tests for it.
- **Evidence** from users comes through `ctx.readText(path)` for the paths in `config.evidence`, already checked for escape and credential names.
- **Redact.** Do not put secret values, SQL parameter values or personal data in `attrs`.

To add one to the build: put it under `adapters/<area>/`, register it in `adapters/registry.mjs` (order matters for `link`: language adapters first), and add tests under `tests/unit/adapters/<area>/` with fixtures in `tests/fixtures/`. See [CONTRIBUTING.md](../CONTRIBUTING.md).

Detectors read the graph the adapters build; to turn new facts into findings, see the detector contract in `runtime/diagnose/README.md`.
