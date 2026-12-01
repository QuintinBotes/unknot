# Getting runtime evidence out of a hosted observability vendor

Unknot can query an explicitly configured Tempo backend. It also reads files you export and list under `evidence.traces`, `evidence.metrics` and `evidence.profiles` in `.unknot/config.yaml`. Without them, decomposition's runtime signals (chattiness, independent scaling, call coupling) stay unknown rather than zero. You can also import [table usage](#import-table-usage) or [call volumes, latency and errors](#import-table-call-volumes-latency-and-errors) directly. This page shows how to produce those files from a hosted vendor. Vendor details were taken from the vendors' own documentation (linked per section); anything not verified is said so.

## Collecting traces from Tempo

A project can enable one read-only Grafana Tempo query frontend. Add its exact HTTPS origin,
the name of an environment variable holding a read-only bearer token, and the time window
to `.unknot/config.yaml`. List the hostname in the network allowlist. For example:

```yaml
network:
  allowed_domains: [tempo.example.org]
limits:
  max_network_requests: 21
connectors:
  tempo:
    origin: https://tempo.example.org
    token_env: TEMPO_READ_TOKEN
    window: PT1H
    max_traces: 20
```

Run `unknot config accept` in a terminal and make the named credential available in your
environment. Run `unknot import tempo` to collect. `unknot status` shows the latest collection
time, expiry and whether coverage was partial. Later maps reuse its derived facts offline.
Each successful collection replaces the previous Tempo collection, including an empty result.

The broker makes one search and one GET per distinct returned trace ID. Each request consumes
the run's network budget before it is sent. The default search limit is 20 and the maximum is
1,000. The connector requires valid HTTPS certificates and rejects redirects. It reads the v2
trace-by-ID response and applies the same byte, span and fact limits as a local OTLP export,
with the byte cap shared across the entire collection. It counts spans starting in the queried
window. Reaching the search limit, receiving a partial trace, or truncating the parsed results
marks coverage partial. Expiry uses the window end and the runtime adapter's TTL. An interrupted
or refused query preserves the last published collection. [Tempo HTTP API](https://grafana.com/docs/tempo/latest/api_docs/)

## What Unknot needs

| Need | Used for | Source |
|---|---|---|
| Which service calls which (client span to server span, `peer.service`, `http.route`) | Call coupling, cross-boundary calls per request | Traces |
| Request rate per service over time | `request_rate_p95`, `request_rate_cv` (independent scaling) | Metrics |
| Error ratio per service | Error hotspots | Metrics (or 5xx counters) or span status |
| CPU, memory, replicas per service | `cpu_cores_p95`, `memory_bytes_p95`, `replicas` | Metrics |
| Table reads and writes (`db.sql.table`, `db.statement`) | Shared-table evidence, when your instrumentation records them | Traces |

A day or a week of normal traffic is more useful than a peak hour. The service label must identify the same service in metrics and traces.

## Accepted formats

| Config key | Accepted |
|---|---|
| `traces` | OTLP JSON (`resourceSpans`), OTLP JSON Lines (one export request per line), Jaeger JSON (`{"data":[...]}`), Zipkin v2 JSON (array of spans, or array of traces) |
| `metrics` | Prometheus text exposition; Prometheus HTTP API JSON (`/api/v1/query` vector, `/api/v1/query_range` matrix); a JSON array of rows; CSV with a header |

Recognised metric names (others are ignored): `cpu_cores`, `container_cpu_usage_cores`, `memory_bytes`, `container_memory_working_set_bytes`, `process_resident_memory_bytes`, `request_rate`, `requests_per_second`, `http_requests_per_second`, `http_requests_total`, `http_server_requests_total`, `error_ratio`, `replicas`, `kube_deployment_status_replicas`, and the 5xx counters; see `adapters/runtime/metrics.mjs`. The service comes from the first of the labels `service`, `service_name`, `app`, `application`, `deployment`, `job`.

A Prometheus API response names its metric by the series' `__name__` label, else a `metric` label, else a top-level `"metric"` key you add to the saved file. Aggregations such as `sum by (service) (...)` drop `__name__`, so add the key (see below). A response with no name anywhere yields no samples; Unknot does not guess.

Span attributes are allowlisted at import; unknown attributes (often personal data) are dropped. Still strip secrets and personal data before saving: do not commit files that contain tokens, and keep query strings and user identifiers out of exports where you can.

## Import table usage

Run `unknot map` first, then run `unknot import runtime exports/table-usage.csv --source apm --json`.
The command detects table usage from the `table` field. Use a CSV header, a JSON array, or a JSON object with a `rows` array. The `caller` and `callee` fields identify a call export, so put those rows in a separate file.

```csv
endpoint,table,operation,count,window
GET /orders/{id},dbo.orders,read,1200,P7D
endpoint:POST /orders,dbo.orders,write,80,P7D
,dbo.inventory,,45,
```

```json
[{"endpoint":"GET /orders/{id}","table":"dbo.orders","operation":"read","count":1200,"window":"P7D"}]
```

- `table` and `count` are required. The count is a non-negative integer. Table matching is case-insensitive. Use a schema-qualified name to resolve tables that share a bare name.
- `endpoint` is optional. Give a method and route template or the exact endpoint node ID. Template parameter names may differ from the mapped route. Omit the field for hits with no endpoint attribution.
- `operation` is optional. Use `read` or `write` when the export identifies the operation.
- `window` is an optional ISO start/end interval or duration such as `P7D`. When omitted, the import time is recorded as a point observation. Evidence expires at the observed end plus the runtime TTL.

The report counts matched and unmatched rows, matched tables, endpoint-to-table edges and matched hits. Unmatched or ambiguous references are reported and skipped. A malformed row rejects the file.
On the graph, matched rows add to the table's `runtime_hits`. Attributed rows also add to the endpoint's `RUNTIME_TABLE_ACCESS` edge. Inspect the edge with `unknot graph edges RUNTIME_TABLE_ACCESS --evidence --json`. Its `count` is broken down into `read_count`, `write_count` and `unknown_count`.

Rows add across the export and across source labels. Use disjoint counts when combining endpoint-attributed and table-only rows. Re-importing identical contents with the same source is idempotent. A different file with that source replaces its previous rows. Maps re-match stored rows to the current graph.

## Import table: call volumes, latency and errors

`decompose` needs measured traffic across a boundary: how many calls cross it, how slow they are and how often they fail. The simplest way to give it that is one table, whatever produced it. Import it with:

```
unknot import runtime <file> [--source <label>] [--json]
```

The file is CSV (with a header) or JSON (an array of row objects, or `{"rows": [...]}`). An example is `tests/fixtures/runtime/import-table.csv`.

| Column | Required | Meaning |
|---|---|---|
| `caller` | yes | Who makes the call (see "Naming a caller or callee"). |
| `callee` | yes | Who receives it. |
| `operation` | no | A label such as the method or span name. Rows for the same caller and callee combine. |
| `count` | yes | Calls in the window: a non-negative integer. |
| `p95_ms` | no | 95th percentile latency in milliseconds. Empty means not measured. |
| `error_rate` | no | Failed calls as a ratio from 0 to 1 (not a percentage). Empty means not measured. |
| `window` | yes | Over what time the numbers were taken: an ISO 8601 interval `2026-09-01T00:00:00Z/2026-09-08T00:00:00Z`, or a duration (`P7D`, `PT24H`, `7d`, `24h`) that ends when you import. |

```csv
caller,callee,operation,count,p95_ms,error_rate,window
shop/orders/o0.js,shop/stock/s0.js,reserve,12000,45.5,0.012,P7D
GET /v1/orders/{id},shop/stock/s0.js,read,90,15,0,P7D
```

### Naming a caller or callee

Each side is matched onto a graph node, in this order:

1. A route template, optionally with a method: `GET /v1/orders/{id}`. `{id}`, `:id` and `<int:id>` are the same parameter, whatever it is called. It matches an endpoint or route node, else a string constant with that exact value. A route without a method that fits several methods is ambiguous and is not guessed.
2. A module path relative to the repository root: `shop/orders/o0.js`.
3. A service name. It matches a service node from imported traces or a catalog, or a name you map to code in `.unknot/config.yaml`, which also makes a service node:

   ```yaml
   adapters:
     runtime:
       service_map:
         orders-api: services/orders
   ```

4. A code symbol: `createOrder`, `Orders.create`, or `src/orders/create.ts#createOrder` when the bare name is defined in more than one place.

A row whose caller or callee matches nothing is reported and left out; it never fails the import. A row that breaks the format (a negative count, a ratio above 1, an unreadable window) refuses the whole file and stores nothing, with the first 20 problems listed.

### What is stored, and how it behaves

- Matched rows become `RUNTIME_CALLS` edges between the matched nodes (the same edge type traces produce), with `calls`, `p95_ms`, `error_rate`, the window, the source label, the import time and an expiry (the window end plus `ttl_days`, default 14). `unknot status` lists them as stale when the expiry passes; `decompose` still uses them then, marked stale, one confidence step lower (see [decomposition.md](decomposition.md)). One edge holds one caller and callee pair: rows for the pair, from any source, combine as calls added, the largest p95, an error rate weighted by calls, and the span of the windows. Do not import overlapping windows of the same traffic under two sources.
- The rows are kept in the project's store and re-matched on every `unknot map`, so a re-map keeps them even when files move.
- Importing the same file again with the same source changes nothing (it says "unchanged"). A different file with the same `--source` replaces the earlier import. A different source adds to the others. The default source is the file name.
- The import command reads one file you name. The file must be inside the repository, outside `.unknot/`, and not a credential path (`.env`, keys, and so on).
- The command runs `unknot map` for you so the graph carries the rows. It says how many rows matched, how many did not, and why for the first 20 that did not.

### Exporting the table from an OpenTelemetry-compatible trace backend

Any backend that stores OpenTelemetry spans can produce this table with one aggregation: group the server-side spans by calling service, called service and route, over a window you choose, and count them. This recipe is generic; check span and attribute names against what your instrumentation emits, because they vary.

1. Choose the window, for example the last 7 days of normal traffic. Use the same start and end in the query and in the `window` column.
2. Select the spans for calls that cross a service boundary. A call is a client span (kind `CLIENT`) and the server span (kind `SERVER`) that is its child; the caller is the client span's service (`service.name` of its resource), the callee is the server span's service, and the operation is the server span's route (the `http.route` attribute, a template such as `/v1/orders/{id}`, or `rpc.method`). Spans with no parent in another service are not calls between services.
3. Group by caller, callee and route. For each group compute the span count (`count`), the 95th percentile of the server span duration in milliseconds (`p95_ms`) and the share of spans with error status or an HTTP status of 500 or above (`error_rate`, as a ratio).
4. Write the groups as CSV with the header above, putting the route template in `operation` and the interval in `window`. Name the callee as the route (`GET /v1/orders/{id}`) when you want the row matched to an endpoint, or as the callee service name when you map services to code with `service_map`.

If your backend can run SQL over exported spans (for example a trace table in a data warehouse), the query has this shape. Column names are placeholders for your schema:

```sql
SELECT
  c.service_name                                             AS caller,
  CONCAT(s.http_method, ' ', s.http_route)                   AS callee,
  s.http_route                                               AS operation,
  COUNT(*)                                                   AS count,
  APPROX_PERCENTILE(s.duration_ms, 0.95)                     AS p95_ms,
  AVG(CASE WHEN s.status = 'ERROR' OR s.http_status >= 500 THEN 1.0 ELSE 0.0 END) AS error_rate,
  '2026-09-01T00:00:00Z/2026-09-08T00:00:00Z'                AS window
FROM spans s
JOIN spans c ON c.trace_id = s.trace_id AND c.span_id = s.parent_span_id
WHERE s.kind = 'SERVER' AND c.kind = 'CLIENT'
  AND c.service_name <> s.service_name
  AND s.start_time >= TIMESTAMP '2026-09-01 00:00:00'
  AND s.start_time <  TIMESTAMP '2026-09-08 00:00:00'
GROUP BY 1, 2, 3
```

Percentile function names differ between engines (`APPROX_PERCENTILE`, `PERCENTILE_CONT`, `quantile`). If the backend exposes the same aggregation through an HTTP query API instead, run the equivalent query there and convert the result to CSV or JSON with the columns above. Sampled traces make `count` approximate: scale it by the sampling rate before importing, or say so in `--source` (for example `traces-sampled-10pct`). The export contains route templates and service names only; keep user identifiers and query strings out of it.

## Database query statistics: which statements touch which tables

Unknot works for any database from one documented format and one mechanism. You export statement statistics from your database to a file; Unknot never connects to a database or runs SQL. The file answers "which statements touch which tables, how often, and which tables are written together in one transaction". `unknot import database-stats <file> [--format pg|sqlserver|mysql|normalised] [--source label] [--window w]` validates the file, stores it, and attaches facts to the table nodes the graph already has.

### The normalised format

CSV with a header, a JSON array of rows, or `{"rows": [...], "transactions": [...]}`:

| Column | Meaning |
|---|---|
| `statement_id` | Required. Any stable id for the statement (a digest, a query id). |
| `text` | Optional. The normalised statement (literals as `?` or `$1`; literals are redacted again on import). Used to find tables when the two table columns are empty. |
| `calls` | Required. Executions in the window, a non-negative integer. |
| `total_ms`, `mean_ms`, `rows` | Optional non-negative numbers. |
| `tables_read`, `tables_written` | Optional. Table names, `;`-separated in CSV, an array in JSON; `schema.name` or `name`. When either is given they are used as they are and `text` is not parsed. |
| `window` | Required unless `--window` supplies it. An ISO interval `start/end` or a duration (`P7D`, `24h`) ending at import time. |
| `source` | Optional label of where the row came from. |
| `transaction_id` | Optional. Rows that share a `transaction_id` run in one transaction. |

Transactions can instead be listed as `"transactions": [["place", "reserve"], {"transaction_id": "t2", "statements": ["a", "b"], "count": 40}]`: lists of statement ids, with an optional execution count. Any database that records which statements ran in one transaction (a trace, an audit log, an application log) can produce this; the statistics views below do not record it, so those exports have no transaction grouping unless you add it.

A row that breaks the format (a negative count, an unreadable window, no text and no tables) refuses the whole file and stores nothing, with the first 20 problems listed.

### Readers for each database's own view

Each reader is a small column mapping; `--format` selects one, and the default detects it from the header. All the views below are the database's own; Unknot does not define them. Check column names against your version.

- **PostgreSQL**, `pg_stat_statements` (`--format pg`): `\copy (SELECT queryid, query, calls, total_exec_time, mean_exec_time, rows FROM pg_stat_statements) TO 'pg_stats.csv' CSV HEADER`. Older versions name the time columns `total_time` and `mean_time`; both are read. When the view has `stats_since` and you add `stats_until`, they become the window.
- **SQL Server**, Query Store (`--format sqlserver`): the query text joined to the runtime statistics, durations in microseconds:

  ```sql
  SELECT q.query_id, qt.query_sql_text,
         SUM(rs.count_executions) AS count_executions,
         SUM(rs.avg_duration * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) AS avg_duration,
         SUM(rs.avg_rowcount * rs.count_executions) / NULLIF(SUM(rs.count_executions), 0) AS avg_rowcount,
         MIN(i.start_time) AS start_time, MAX(i.end_time) AS end_time
  FROM sys.query_store_query q
  JOIN sys.query_store_query_text qt ON qt.query_text_id = q.query_text_id
  JOIN sys.query_store_plan p ON p.query_id = q.query_id
  JOIN sys.query_store_runtime_stats rs ON rs.plan_id = p.plan_id
  JOIN sys.query_store_runtime_stats_interval i ON i.runtime_stats_interval_id = rs.runtime_stats_interval_id
  GROUP BY q.query_id, qt.query_sql_text;
  ```

- **MySQL**, `performance_schema.events_statements_summary_by_digest` (`--format mysql`), timers in picoseconds:

  ```sql
  SELECT DIGEST, DIGEST_TEXT, COUNT_STAR, SUM_TIMER_WAIT, AVG_TIMER_WAIT,
         SUM_ROWS_SENT, SUM_ROWS_AFFECTED, FIRST_SEEN, LAST_SEEN
  FROM performance_schema.events_statements_summary_by_digest
  WHERE DIGEST_TEXT IS NOT NULL;
  ```

For any other database, write the normalised columns directly.

### How tables are found

One shared, conservative extractor reads the statement text: `FROM` and `JOIN` (read), `UPDATE`, `INSERT INTO`, `REPLACE INTO`, `DELETE FROM`, `TRUNCATE`, `SELECT ... INTO` and `MERGE INTO` (write), with `USING` read. It skips CTE names, temporary tables (`#name`) and table variables, quoted and bracketed identifiers keep their case, and a three- or four-part name is reduced to `schema.name`. Text it cannot read (other statement kinds, an unterminated quote, a multi-table `DELETE`) contributes no guessed tables; the import counts these statements and reports the number.

### What is stored, and how it behaves

- A statement becomes a `query` node (calls, times, rows) with `QUERIES` edges to the tables it reads and `MUTATES` edges to the tables it writes, each carrying the call count. Only tables the graph already has are attached; the import reports the matched tables and lists the unmatched names with how many statements named them. A name without a schema matches the one table of that name, and is left unmatched when several tables share it.
- Tables written by statements of one transaction get a `SHARES_TRANSACTION_WITH` edge, with the number of transactions, their calls, the window, the sources and an expiry (the window end plus `ttl_days`, default 14, the same setting as the runtime import). The shared-table-writer and cross-boundary-transaction signals read it: `decompose` reports transactions that write tables owned on both sides of a boundary as measured evidence, labelled `observed`, with the window (`transaction_evidence` in the record) and its age (`evidence_age`). Expired facts are still counted, marked stale, lower the confidence one step and are named in the evidence gaps.
- Rows are kept in the project's store and re-matched on every `unknot map`. Importing the same file again with the same source changes nothing; a different file with the same `--source` replaces the earlier import.
- The file must be inside the repository, outside `.unknot/`, and not a credential path. Statement text is redacted on import (literals become `?`).
- The PostgreSQL catalog adapter reads the same formats from `evidence.db_metadata` files, with the same facts it always produced for `pg_stat_statements`.

## Delivery history: how often each unit deploys, and with what

Unknot works for any CI/CD system from one documented format. You export deployment rows to a file; Unknot never contacts a CI/CD system. The file answers "how often does each deployable unit deploy, how often does a deploy fail, how long does a change take to reach production, and which units are released together". `unknot import deliveries <file> [--source <label>] [--environment <name>]` validates the file, stores it, and turns it into facts on the deployable units.

### The format

A JSON array of rows, JSON Lines (one row object per line), or CSV with a header. One row per deployment:

| Field | Required | Meaning |
|---|---|---|
| `unit` | yes | Name of the deployable unit (service, app, package). |
| `deployed_at` | yes | ISO 8601 timestamp the deployment finished. |
| `status` | yes | `success`, `failure` or `rolled_back`, case-insensitive. Aliases: `succeeded`, `ok` count as success; `failed`, `error` as failure; `rollback`, `reverted` as rolled back. Any other value (`canceled`, `skipped`, `running`, ...) is not a deployment: the row is skipped and counted. |
| `environment` | no | Default `production`. Only rows of the chosen environment count (`--environment`, default `production`); others are skipped and counted. |
| `commit` | no | Commit id deployed. |
| `committed_at` | no | ISO time of the oldest commit in the deployment. Lead time is `deployed_at - committed_at`; a negative or missing value gives no lead time for that row. |
| `release` | no | A release or train id. Units whose rows share a `release` id were released together. |
| `code_root` | no | Repository-relative directory holding the unit's code. |

```csv
unit,deployed_at,status,environment,commit,committed_at,release,code_root
orders-api,2026-09-08T10:30:00Z,success,production,9f2c1aa,2026-09-07T09:00:00Z,2026.37,services/orders
billing,2026-09-08T10:31:00Z,success,production,41bd0e0,2026-09-06T15:00:00Z,2026.37,services/billing
```

A row that breaks the format refuses the whole file and stores nothing, naming the first bad rows: a missing `unit`, `deployed_at` or `status`, a timestamp that does not parse, or a `code_root` that is absolute or contains `..` segments. The observed window of an import is the earliest to the latest counted `deployed_at`.

### What is stored, and how it behaves

- Each unit with at least one counted deployment becomes a `deployable` node (`deployable:<unit>`, the id the CI adapter already uses, so the measured data merges onto a CI-derived node of the same name without erasing its `co_deployed_with`) carrying `attrs.delivery`: `deployments`, `failures` and `rolled_back` counts; `change_failure_rate`, (failures + rolled back) / deployments; `deploys_per_week`, deployments over the observed window; `lead_time_median_hours` and `lead_time_p90_hours` (nearest-rank p90; both null when no row has a lead time); `code_root`, the value the unit's rows name most often, else the code root of a service node with the same name, else null; and the sources, `imported: true`, the import time, the observed window and an expiry (the window end plus `adapters.delivery.ttl_days`, default 14, the same default as database statistics):

  ```yaml
  adapters:
    delivery:
      ttl_days: 14
  ```

- Each pair of units sharing at least one `release` id gets a `RELEASED_WITH` edge from the lexicographically smaller unit to the larger, with the number of shared release ids (`releases`), their `share` of the smaller side's counted release ids, the sources, the window and the expiry.
- Rows from several sources for one unit combine their counts and keep the union of their windows. Do not import overlapping windows of the same deployments under two sources.
- Rows are kept in the project's store and re-projected on every `unknot map`. Importing the same file again with the same source changes nothing; a different file with the same `--source` replaces the earlier import. The command re-maps so the graph holds the rows, and reports how many deployments and units it counted, which units' code roots hold modules (matched), and how many rows were skipped as not deployments or as other environments.
- The file must be inside the repository, outside `.unknot/`, and not a credential path.

### How decompose uses it

A unit belongs to a candidate when at least one member module's path is under the unit's `code_root` (`.` or empty means the whole repository). For each candidate with a placed unit, the record's `delivery_evidence` is labelled `observed` and lists, per unit, its deployments, deploys per week, change failure rate, median lead time, how many member modules lie under its code root, and the units it was released with (with their shares), with the window and the sources. `service.deploy_coupling` is the largest share of a `RELEASED_WITH` edge between a unit of the candidate and a unit outside it, omitted when there is none. Expired delivery facts are ignored and named in the evidence gaps; with no delivery history at all the gap says deploy frequency, change failure rate and lead time are unknown; and when no unit's code root contains a member, the gap says the units could not be placed and that a `code_root` column places them. Delivery evidence never records or infers a decomposition driver.

### Converting a vendor export

There are no vendor readers; convert an export to the rows above. Two recipes, both placeholders to adapt (one run per deploy workflow or project, setting `unit` and `code_root` each time):

GitHub Actions runs of one deploy workflow. `conclusion` values other than success or failure are passed through and skipped on import; these fields carry no lead time or release id, so both stay unknown:

```bash
gh run list --workflow <file> --json conclusion,updatedAt,headSha,workflowName --limit 200 \
  | jq '[.[] | select(.conclusion != null) | {
      unit: "orders-api",
      deployed_at: .updatedAt,
      status: (if .conclusion == "success" then "success"
               elif .conclusion == "failure" then "failure"
               else .conclusion end),
      environment: "production",
      commit: .headSha,
      code_root: "services/orders"
    }]' > exports/orders-api-deliveries.json
```

GitLab deployments of one project (`GET /projects/:id/deployments?environment=production`). A `failed` status is read as failure on import; `deployable.commit.created_at` is the deployed commit's time, so lead time is measured from that commit rather than the oldest one in the deployment:

```bash
curl -s "https://example.com/api/v4/projects/<id>/deployments?environment=production&per_page=100" \
  -H "PRIVATE-TOKEN: $TOKEN" \
  | jq '[.[] | {
      unit: "billing",
      deployed_at: (.finished_at // .updated_at),
      status: .status,
      environment: (.environment.name // "production"),
      commit: .sha,
      committed_at: .deployable.commit.created_at,
      code_root: "services/billing"
    }]' > exports/billing-deliveries.json
```

## Vendor-neutral recipes

### Metrics: PromQL HTTP API to a JSON file

Any PromQL-compatible endpoint returns the same response shape. Query request rate per service over a week at 5 minute resolution:

```bash
curl -sG "$PROM_URL/api/v1/query_range" \
  -H "$AUTH_HEADER" \
  --data-urlencode 'query=sum by (service) (rate(http_server_requests_total[5m]))' \
  --data-urlencode "start=$(date -u -v-7d +%s)" \
  --data-urlencode "end=$(date -u +%s)" \
  --data-urlencode 'step=300' \
  | jq '. + {metric: "request_rate"}' > .unknot/evidence/request-rate.json
```

(`date -v-7d` is BSD/macOS; on GNU use `date -u -d '7 days ago' +%s`.) `rate(...)` of a counter is already a rate, so name it `request_rate`. Add one file per quantity, for example `cpu_cores` from `sum by (service) (rate(container_cpu_usage_seconds_total[5m]))`, or `replicas`. A raw counter query that keeps `__name__` (for example `http_server_requests_total` with its `code` label) needs no `metric` key. Instant queries (`/api/v1/query`) work too but give one point, so no rate variation.

### Traces: OpenTelemetry Collector `file` exporter

If your services send OTLP to a Collector, add a second exporter to the traces pipeline, next to the vendor's. Spans then land locally in OTLP JSON Lines, one export request per line:

```yaml
exporters:
  file/unknot:
    path: /var/lib/otelcol/unknot-traces.jsonl
    format: json
    rotation: { max_megabytes: 200, max_backups: 3 }

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [file/unknot]   # add this beside your vendor exporter
```

The `file` exporter is in the Collector contrib distribution; `format` defaults to `json`, and with no compression each line is one JSON object ([README](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/exporter/fileexporter/README.md)). Do not set `compression`; Unknot reads plain text. Capture for a representative period, copy the file into the repository's evidence directory, and remove the exporter afterwards if you do not want the disk usage. Add a `probabilistic_sampler` or `tail_sampling` processor to the file branch only if the volume is a problem; sampling makes call counts approximate.

### Config

```yaml
evidence:
  traces:
    - .unknot/evidence/traces.jsonl
  metrics:
    - .unknot/evidence/request-rate.json
    - .unknot/evidence/cpu-cores.json
```

Then `unknot map`; `unknot status` shows evidence as stale after its expiry, so refresh the files on a schedule.

## Vendors

### Coralogix

Metrics. Coralogix's Metrics API is PromQL compatible: `https://api.<region domain>/metrics`, with `/api/v1/query` and `/api/v1/query_range` beneath it, authenticated with `Authorization: Bearer <API key>`. The key needs the `DataQuerying` role preset or the `metrics.data-api#high:ReadData` permission ([Metrics API](https://coralogix.com/docs/user-guides/data-query/metrics-api/)). Region domains include `eu1.coralogix.com`, `eu2.coralogix.com`, `us1.coralogix.com`, `us2.coralogix.com`, `us3.coralogix.com`, `ap1.coralogix.com`, `ap2.coralogix.com`, `ap3.coralogix.com` ([domains](https://coralogix.com/docs/user-guides/account-management/account-settings/coralogix-domain/); that page lists team hostnames, so the `api.` prefix is taken from the Metrics API page's example `api.eu2.coralogix.com`).

```bash
curl -sG "https://api.<region domain>/metrics/api/v1/query_range" \
  -H "Authorization: Bearer $CX_API_KEY" \
  --data-urlencode 'query=sum by (service_name) (rate(http_server_requests_total[5m]))' \
  --data-urlencode "start=$(date -u -v-7d +%s)" --data-urlencode "end=$(date -u +%s)" \
  --data-urlencode 'step=300' \
  | jq '. + {metric: "request_rate"}' > .unknot/evidence/request-rate.json
```

Metric and label names are whatever your services send; check them in Coralogix first. The page gives no `query_range` example of its own and points to the Prometheus HTTP API for parameters.

Traces. Coralogix documents a DataPrime query API (`POST https://api.<region domain>/api/v1/dataprime/query`, bearer key, body `{"query": "source spans | limit 100"}`; [docs](https://coralogix.com/docs/dataprime/API/direct-archive-query-http-api/)). Its results are Coralogix rows, not OTLP, Jaeger or Zipkin, and no converter is provided here, so they are not importable as they are. Use the Collector recipe above and add `file/unknot` beside the Coralogix exporter.

### Datadog

Metrics. `GET /api/v1/query` on your site's API host takes `from`, `to` (seconds) and `query` ([docs](https://docs.datadoghq.com/api/latest/metrics/query-timeseries-points/)). It uses Datadog query syntax, not PromQL, and returns `series[].pointlist` of `[ms, value]`, which Unknot does not read directly; convert with `jq` to the accepted JSON rows. The documented site list (for example `datadoghq.com`, `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`) names the app host; the API host is `api.<site>`, per the page's `api.datadoghq.com` example. Authentication: `DD-API-KEY` and `DD-APPLICATION-KEY` headers (the page's own sample shows a bearer token form; check which your organization uses). Put the metric you want in the query; the one below is a placeholder, use your own request-hit metric.

```bash
curl -sG "https://api.<site>/api/v1/query" \
  -H "DD-API-KEY: $DD_API_KEY" -H "DD-APPLICATION-KEY: $DD_APP_KEY" \
  --data-urlencode "from=$(date -u -v-7d +%s)" --data-urlencode "to=$(date -u +%s)" \
  --data-urlencode 'query=sum:<your.request.hits.metric>{*} by {service}.as_rate()' \
  | jq '[.series[] | {service: (.scope | capture("service:(?<s>[^,]+)").s)} as $l
         | .pointlist[] | {metric: "request_rate", value: .[1], timestamp: .[0], labels: $l}]' \
  > .unknot/evidence/request-rate.json
```

Traces. Not verified: Datadog's span-search API output is Datadog's own format, so it is not importable as is. Send OTLP through a Collector with the `file` exporter alongside the Datadog exporter.

### Grafana Cloud

Metrics. Grafana Cloud Metrics (Mimir) serves the Prometheus HTTP API. Use HTTP basic auth, user = your metrics instance ID, password = a Cloud Access Policy token; copy the query endpoint and instance ID from the Prometheus card in the Cloud Portal ([docs](https://grafana.com/docs/grafana-cloud/send-data/metrics/metrics-prometheus/query-http-api/)). The docs show `/api/v1/query` appended to that endpoint; `query_range` is the same Prometheus API on the same base (no separate example in that page).

```bash
curl -sG -u "$METRICS_INSTANCE_ID:$GC_TOKEN" "<query endpoint>/api/v1/query_range" \
  --data-urlencode 'query=sum by (service) (rate(http_server_requests_total[5m]))' \
  --data-urlencode "start=$(date -u -v-7d +%s)" --data-urlencode "end=$(date -u +%s)" \
  --data-urlencode 'step=300' \
  | jq '. + {metric: "request_rate"}' > .unknot/evidence/request-rate.json
```

Traces. Tempo's `GET /api/v2/traces/<traceid>` returns OTLP JSON by default ([docs](https://grafana.com/docs/tempo/latest/api_docs/)), one trace per call, and `/api/search` (TraceQL `q`, `start`, `end`, `limit`) lists trace IDs. Fetching many traces is possible but I did not verify the Grafana Cloud trace host or auth form; for volume, prefer the Collector recipe. Each response is one trace; the importer reads one OTLP document per file or one per line, so check that the saved JSON has `resourceSpans` at its top level (I did not verify whether the v2 response nests it) before listing it.

### Honeycomb

Metrics and traces. The Query Results API returns aggregated query results, not spans, and is not Prometheus-shaped ([docs](https://docs.honeycomb.io/api/query-results)): `POST /1/query_results/{datasetSlug}` with the `X-Honeycomb-Team` key (needs "Manage Queries and Columns" and "Run Queries"), results polled by ID, data from the past 7 days, rate limited. Its output is not an accepted format, and I did not verify a span-export API. Use the Collector recipe with `file/unknot` beside the Honeycomb exporter for traces, and derive request rates from your Prometheus-compatible store if you have one.

## Checklist before saving

- Strip personal data and secrets: no API keys in files or shell history committed to the repository; no user identifiers in span attributes you added; exports of `db.statement` are redacted by Unknot at import but not at rest, so check the raw file.
- Keep files outside version control if they are large; evidence paths must stay inside the repository and must not have credential-like names.
- Re-export on a schedule; imported facts expire.

## Workflow samples

Run `unknot decompose workflows workflows.json --json` after `unknot map` and `unknot decompose`. Select the current, non-overlapping DEC IDs from `decompose list` in the manifest's `groups` array. Use graph node IDs for steps, such as `module:orders.js` or `function:billing.js#refund`. A node's source file determines its group. [Complete checkout, refund and asynchronous dispatch example](../tests/fixtures/runtime/workflows.json)

Set `version` to 1, give the export a `source` label and specify a UTC `window` with an inclusive start and exclusive end. Each workflow has an `id` and a `samples` array. Give each sample its own ID, observation timestamp, graph generation and ordered steps. A sample from another generation or outside the declared window is stale. An empty samples array marks a declared workflow as unobserved.

The report counts transitions between consecutive resolved steps. A step outside the selected groups, an unknown node or an incoming `"handoff": "unknown"` breaks the sequence. Crossings in a partial sample count only its observed segments. Step indices start at zero. Identical copies of a sample count once per workflow. Conflicting copies produce an error. Running the report reads the graph and leaves the saved recommendations and campaign state intact.

## Behavior parity

Run `unknot verify parity parity.json --json` on a sanitized harness export. Give `version: 1`, `baseline_revision` and `candidate_revision`, and list every expected operation and case ID in `expected`. Each baseline and candidate row repeats that pair, names the revision actually exercised and supplies an observation. Use opaque, shareable labels for IDs and field names. [Complete request/response and event example](../tests/fixtures/runtime/parity.json)

Each observation has three required fields.

- `status` is a numeric HTTP status or `null` for an event.
- `output` maps a slash-prefixed field path to a JSON scalar. A harness can supply a digest for a sensitive value. Use decimal strings for exact monetary quantities and large integers. The comparator distinguishes types, missing fields and explicit nulls. Field path segments accept ASCII letters, digits, underscores, periods and hyphens.
- `effects` is an ordered array of string summaries or digests. Its length and each position are compared.

Declare exact output paths such as `/timestamp` in `ignore_output_paths` to exclude them from all comparisons. To check baseline stability, include additional observations from the same build under the baseline row's `repeats`. Missing rows, duplicate rows, disagreement among baseline repeats and revision mismatches produce an incomplete case. The denominator always comes from `expected`. Rows outside that inventory produce an error.

The report shows both revisions, the exclusions, case counts, and differing field paths or effect indices. Printed results omit observed values. Both evidence commands read local JSON files up to 16 MiB inside the project and outside its state and credential paths. Parity comparison leaves proof obligations and approvals unchanged.

## External module dependencies

Run `unknot import dependencies deps.json` from an initialized project. The analyzer supplies a producer label, the full Git commit it analyzed, repository-relative module paths, and directed edges. For example, a compiler for a billing DSL can report a reference on line 12 of the invoice module.

```json
{
  "version": 1,
  "producer": "billing-compiler",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "modules": ["billing/invoice.dsl", "billing/ledger.dsl"],
  "edges": [
    {"from": "billing/invoice.dsl", "to": "billing/ledger.dsl", "line": 12, "evidence": "reference"}
  ]
}
```

Replace the example revision with the analyzed commit. Each endpoint must appear in `modules`. The line is one-based in `from`. Evidence is one of `import`, `reference` or `build`. Use the category your analyzer actually observed. Use slash-separated paths inside the repository and its configured scope. Generated, vendored, oversized, binary, credential and symlink entries are excluded by the census. The manifest accepts at most 16 MiB, 10,000 unique modules and 50,000 distinct edge observations per producer. Reusing the producer label replaces its previous export. Empty module and edge arrays withdraw that producer's facts.

`unknot graph edges IMPORTS --from billing/invoice.dsl --evidence --json` lists the contributing observations, including source lines, producer, revision, manifest path and SHA-256 digest. Use `unknot graph cycles` and `unknot decompose` as usual. A scoped map includes only edges whose two endpoints are mapped.

Dependency exports provide partial evidence. A missing edge remains unknown. After a revision change, or when a mapped declared file differs from the reported commit, remapping marks the export stale and omits its edges. Run the analyzer again and import a fresh export. The format accepts only module dependencies. It supplies no parser coverage, verification results or approvals.
