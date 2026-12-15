# `microdollar_usage_v2`: monthly-partitioned usage ledger

Status: proposal. This document changes no schema, migration or code.

## Decision

Move the inference usage ledger to one new table, `microdollar_usage_v2`. It
holds today's `microdollar_usage` and `microdollar_usage_metadata` columns in a
single row, including the auto-routing decision columns. Only the routing
candidate list moves out, to R2. The table is range-partitioned by month on
`created_at`, with primary key `(id, created_at)`. The model is
`enkrypt_usage_v2`.

The cutover happens first, at a hard-coded instant. The history follows in a
second step:

1. Create the empty v2 table. Monthly partitions start at the cutover month.
2. Ship writers that route each row by its `created_at`:
   - `created_at < C` goes to the old tables.
   - `created_at >= C` goes to v2.

   `C` is 00:00 UTC on the first day of a month, set in code. Ship readers with
   the same change that read the old tables and v2 with the same predicates.
3. Keep readers on the rollups where they already are, and move others where
   that is cheaper than reading raw rows.
4. Freeze the old tables once nothing can still write to them, at `C` plus the
   deduplication window.
5. Copy the entire history from the frozen old tables into v2 with a scheduled
   job, one month at a time, each month loaded as a standalone table and
   attached as a partition.
   A history boundary `B` in code tells readers which table to read for each
   time range, so no row is counted twice. Once `B` reaches the oldest month,
   readers read only v2.

The old tables are never deleted from. They stay in place, read-only, as the
source of the copy and as the fallback if the copy has to be rolled back.

### Why copy all history

- **One source for readers.** Without the copy, every full-history reader and
  every reader whose window can sit anywhere in history (request logs, balance
  recomputation, admin raw usage) has to read two tables with two schemas
  forever. After the copy they read only v2.
- **The cutover stays small.** The copy runs after the cutover, against frozen
  tables, so it never races live writes or redeliveries, and it can pause or
  stop at any month without affecting billing.
- **Load is controlled.** Rewriting the ledger costs about as much WAL and
  replica lag as the table is large. A scheduled job loads throttled batches
  into unattached tables, with replica-lag checks, and spreads that over days or
  weeks (see
  [History copy](#history-copy)).
- **Nothing is lost.** The old tables keep every row, so the copy can be
  verified against them and redone.

### What v2 buys

- **Smaller rows and indexes.** Numeric user and organization ids, lookup ids
  for repeated text, and no obsolete columns (details in
  [Schema](#schema-for-microdollar_usage_v2)).
- **One row per request.** It drops a second tuple header, the duplicated id
  and `created_at`, and the metadata indexes. There is no join (see
  [One table](#one-table-for-usage-and-metadata)).
- **Cheaper vacuum and freeze.** Old months stop changing and stay frozen. Only
  the current partition needs the aggressive insert-vacuum settings that
  migrations `0384` and `0436` put on the whole table today.
- **Idempotent writes without an aborted transaction.** `ON CONFLICT DO NOTHING`
  replaces "raise a unique violation, then look the row up".

## Constraints from the current system

| Fact | Where | Consequence |
|---|---|---|
| Production runs PostgreSQL 15. Dev runs 18 and CI runs 16. | `services/sts/README.md`, `.github/workflows/ci.yml`, `dev/docker-compose.yml` | No `ANALYZE ONLY`. `ANALYZE` on a partitioned parent re-samples every partition. Tests can pass on features production lacks, so check DDL against 15. |
| Migrations run before the new code is promoted. Web and gateway promote separately. | `.github/workflows/deploy-production.yml` (`db-gate`, `promote-*`) | Every migration must work with the previous release. The writer switch cannot be a migration. |
| Gateway functions run for up to 1800 s. | `apps/ai-gateway/src/app/api/v1/[...path]/route.ts` | Old-release writers can still be finishing 30 minutes after promotion. `C` must be later than that. |
| Both apps contain a writer. The gateway writes locally when the Frankfurt handoff fails, and the web app writes for the usage-ingest consumer. | `packages/web-shared/AGENTS.md` | Both apps must ship the routing change before `C`. |
| `created_at` is set once in `toInsertableDbUsageRecord`, travels in the queue message, and is reused on redelivery. | `processUsage.ts` | A redelivery has the same `(id, created_at)` and conflicts on the v2 primary key. |
| Some ids are reused with a new `created_at`. A grader upload's id is a hash of the graded case, and a benchmark replay reuses the id signed into its assignment. | `services/auto-routing-benchmark/src/grader-usage.ts`, `packages/web-shared/src/lib/ai-gateway/handlers/llm-proxy.ts` | The `(id, created_at)` key alone would bill these twice. Today the id-only primary key catches them. |
| Redeliveries can carry a `created_at` days old. The queue retries for up to about 2.3 hours (`src/retry-policy.ts`), source queues keep messages for 4 days, and DLQs keep them for 14 days and replay unchanged bodies. | `services/usage-ingest/wrangler.jsonc`, `README.md`, `dlq-recovery.md` | Rows with `created_at < C` keep arriving for about 18 days after `C`, longer if a message is replayed more than once, until the age bound stops them. |
| Sales demo seeding writes rows backdated up to 30 days. | `apps/web/src/lib/organizations/sales-demo-usage.ts` | Under routing by `created_at`, the old tables receive demo rows until `C + 30 days`. |
| Usage ids are UUIDv7, minted at request start, before `created_at`. | `packages/worker-utils/src/usage-id.ts` | For gateway-minted v7 ids, the id timestamp is a lower bound on `created_at`, so lookups by id can prune partitions. It is not a bound for every row: sales demo seeding mints a v7 id now and stores a backdated `created_at`, and grader ids are not time-based. Lookups therefore pass the stored `created_at` where they have it and keep an id-only fallback. |
| Older rows predate UUIDv7. The old table's `id` default is `gen_random_uuid()` (v4). | `packages/db/src/schema.ts` | Copied history has random ids, so nothing may derive a time bound from a copied row's id. |
| `microdollar_usage_metadata.created_at` is nullable, and sales demo metadata rows are written without it. | `packages/db/src/schema.ts`, `sales-demo-usage.ts` | The copy takes `created_at` from the usage row and joins metadata by id alone. |
| Monthly partitions are already created by the `usage-partition-maintenance` cron, for 3 months ahead, with no default partition. | `apps/web/src/lib/usage-partitions.ts` | Add v2 to that cron. |
| Partitioned parents are analyzed weekly, within one shared 720 s budget. | `apps/web/src/app/api/cron/analyze-partitioned-tables/route.ts`, `apps/web/src/lib/analyze-partitioned-tables.ts` | The v2 table has to fit that budget (see [Partition management](#partition-management)). |

## Schema for `microdollar_usage_v2`

Each change below states why it is worth making. A change is in only if its
value is clear.

| Change | Decision | Rationale |
|---|---|---|
| `user_numeric_id integer` instead of text `kilo_user_id` | **Yes** | Production `kilo_user_id` averages about 28 bytes and uses `en_US.UTF-8` collation, so every index descent and `GROUP BY` does a locale-aware text comparison. Per-entry arithmetic suggests the `(user, created_at)` index shrinks by about 45% and the created_at-leading rollup index by at least 30%. `kilocode_users.user_numeric_id` exists for exactly this purpose (see its schema comment). Rollups already key on it. |
| `organization_numeric_id integer` instead of uuid `organization_id` | **Yes** | It saves 12 bytes per organization row in the heap and in two indexes. `usage_hourly`, `usage_daily` and `enkrypt_usage_v2` already use it. Null still means personal usage. |
| Lookup ids for `model`, `requested_model`, `provider`, `inference_provider` and `project_id` | **Yes** | The values repeat heavily, and the rollup already maps them to `usage_model`, `usage_provider` and `usage_project` every hour. Storing ids moves that mapping into the writer and removes it from the rollup. Values are capped at 256 characters, as in the rollup and the Enkrypt writer. |
| Leave out `cache_discount` | **Yes** | It is obsolete and never written. The old table keeps it only because database objects outside the migrations depend on it. |
| Drop the `organization_id` single-column partial index and `idx_created_at` | **Yes** | The `(organization, created_at)` index covers the first. The created_at-leading rollup index covers the second. |
| Token columns as `integer` instead of `bigint` | **No** | It would save 16 bytes per row. However, the wire contract (`@kilocode/usage-contracts`) allows any safe integer, so a malformed provider report would make a billable row fail to insert. Revisit only with a contract change and clamping. |
| `has_error` as a status code | **No** | It is already a 1-byte boolean. |
| Merge the metadata columns into the same row | **Yes** | See [One table](#one-table-for-usage-and-metadata). |
| `session_id` and `parent_session_id` as `bigint` ids pointing to `usage_session` | **Yes** | A large minority of rows carry a session id of about 30 bytes. A `bigint` shrinks those rows and the session index, as in `enkrypt_usage_v2`. Readers that filter by session resolve the id once: request logs, the code review billing summary, the agent briefing reconciliation, the admin provider-metadata download and the benchmark scoreboard. |
| Keep `client_request_id` | **Yes** | It holds the client's `x-kilo-request` message id, joinable to PostHog `parentMessageID`. Nothing reads it back yet, but the usage-analytics request source reserves it for turn matching (T12; see `apps/web/src/lib/usage-analytics/README.md`). It is null on almost every row, so it costs nearly nothing. It goes at the end of the row. |
| Move `machine_id` to the per-request R2 object | **Pending** | Nothing in the repository reads it, and it is the widest remaining text column (about 60 bytes on roughly a third of rows). It is known before the response, so it can go into the R2 record when it is created. It waits on [external consumers](#open-questions). |
| Keep the auto-routing decision columns in the row, and move `routing_candidates` to R2 | **Yes** | See [Auto-routing decision columns](#auto-routing-decision-columns). |
| Foreign keys from v2, including today's metadata lookup foreign keys (`http_user_agent` and the others) | **No** | This follows the `usage_hourly` and `enkrypt_usage_v2` convention: ids are logical references, so an insert does no extra lookups. |

### Proposed columns

Columns are ordered widest alignment first, as in `enkrypt_usage_v2`.

| Column | Type | Null | Notes |
|---|---|---|---|
| `created_at` | `timestamptz` | not null | Partition key. Set by the sender. |
| `cost` | `bigint` | not null | Microdollars. |
| `input_tokens`, `output_tokens`, `cache_write_tokens`, `cache_hit_tokens` | `bigint` | not null | |
| `id` | `uuid` | not null | Usage id. Usually UUIDv7. |
| `user_numeric_id` | `integer` | null | Null for anonymous `anon:` usage and for users missing from `kilocode_users`, matching `usage_hourly`. |
| `organization_numeric_id` | `integer` | null | Null means personal usage. |
| `model_id`, `requested_model_id` | `integer` | null | Point to `usage_model`. |
| `provider_id`, `inference_provider_id` | `integer` | null | Point to `usage_provider`. |
| `project_id` | `integer` | null | Points to `usage_project`. |
| `has_error` | `boolean` | not null | |
| Today's metadata columns | as today | null | They keep their types and lookup ids, ordered by alignment, except as listed above. Session ids become `usage_session` ids, and `routing_candidates` moves to R2. The auto-routing decision columns go at the end of the row. `created_at` and `id` are not repeated. |

The core columns take roughly 125 bytes, about half of today's
`microdollar_usage` row. Merged rows also hold what is now a separate metadata
row, minus its tuple header, duplicated id, `created_at`, and two of its three
indexes. Text and JSON widths vary, so measure today's usage and metadata rows with
`pg_column_size` on a production read replica before Phase 1 merges.

Columns added later go at the end of the physical row, as they do today.

Anonymous rows lose the client IP that `kilo_user_id` (`anon:{ip}`) carries
today. The IP stays in the same row's `http_ip_id`. No reader filters ledger
rows by an anonymous id.

An organization that cannot be resolved must make the write fail and retry, as
in `recordEnkryptUsageLocally`. It must never be stored as null, which would
silently turn organization usage into personal usage. Phase 1 must confirm that
organizations are never hard-deleted while usage can still arrive for them.

### Indexes

They are derived from the [inventory](#inventory). Each index is declared on the
parent, so it cascades to every partition.

| Index | Serves |
|---|---|
| PK `(id, created_at)` | Idempotent insert, id lookups (request log details, Enkrypt details, benchmark receipts, the deduplication pre-check). |
| `(user_numeric_id, created_at)` | Balance recomputation, personal request logs, Kilo Pass period usage, `hasGatewayUsage`, the first-usage probe. |
| `(organization_numeric_id, created_at) WHERE organization_numeric_id IS NOT NULL` | Organization request logs, the raw part of the organization usage summary, organization balance recomputation, sales demo reset, the organization tail of the interactions chart. |
| `(created_at, user_numeric_id, organization_numeric_id, cost)` | Index-only spend-alert sweep, every 5 minutes. Also serves rollup time slices and `/api/up`. |
| `(session_numeric_id) WHERE session_numeric_id IS NOT NULL` | Session filters: request logs, the code review billing summary, the briefing reconciliation, the provider-metadata download and the scoreboard. |

This is five indexes instead of today's nine across both tables, counting both
primary keys and the metadata `created_at` index.

### One table for usage and metadata

Every metadata row is written in the same statement as its usage row, with
the same id and `created_at`, so v2 stores them as one row:

- **Joins.** PostgreSQL cannot tell that two tables' `created_at` values are
  equal. A join of two partitioned tables on `id` alone probes every partition
  of the other side. Joining on `(id, created_at)` needs
  `enable_partitionwise_join`, which is off by default.
  - The readers that join today are the rollup source, request logs, the code
    review summary, the briefing reconciliation, the benchmark profile and the
    scoreboard.
  - On one table, none of them needs a join.
- **Column placement.** Features add columns often, and today each one has to
  pick a table. Moving a column between tables later means rewriting every
  partition. With one table plus one fixed rule (below), no column needs a
  judgement call.
- **Writes and storage.** One heap tuple, one primary key and no metadata
  `created_at` index per request. The writer's statement has one insert
  instead of two.
- **Simpler edge cases.** The sales demo `metadataById` path disappears. It
  exists only because demo metadata rows have no `created_at`.

The trade-off is a wider row for readers that need only core columns:

- The spend-alert sweep, the hottest of them, is index-only and unaffected.
- Balance recomputation and the Kilo Pass period sums
  fetch one heap tuple per matching row. A user's rows are scattered across
  pages anyway, so row width barely changes the pages they read.

### Per-request R2 record

The usage ledger does not store the upstream response id (OpenRouter's `gen-…`
id and the like). The gateway archives it in the per-request R2 object keyed by
usage id (`lib/r2/upstream-id.ts`), with a 30-day lifecycle. Logged requests also
keep it in `api_request_log_2.generation_id`. Values that move
to R2 follow the same pattern:

- They are only for per-request diagnostics, read one request at a time.
- They are acceptable to lose occasionally. The object is uploaded best effort
  after the response, outside the billing transaction, and only for gateway
  requests through `llm-proxy`.
- No rollup, billing path or filter depends on them.

### Auto-routing decision columns

22 metadata columns hold the auto-routing decision. They are filled only for
requests the auto router decided: `kilo-auto/efficient`, `kilo-auto/balanced`
and `kilo-auto/frontier`, roughly 1% of rows. Every other row, including
`kilo-auto/free`, `kilo-auto/small` and the classifier's own billing rows, has
them null.

| Group | Columns |
|---|---|
| Routing mode | `fresh_pick_mode`, `routing_mode_setting`, `routing_mode_source`, `routing_mode_override` |
| Fresh pick | `fresh_pick_model_id`, `fresh_pick_variant_id` |
| Candidates | `routing_candidates` (`jsonb`, up to 10 objects), `routing_candidate_count` |
| Labels | `task_type`, `subtask_type` |
| Classifier output | `context_complexity`, `reasoning_complexity`, `risk_level`, `execution_mode`, `requires_tools` |
| Decision | `routing_outcome`, `classification_source`, `switch_reason`, `model_switched`, `picked_model_id`, `picked_variant_id`, `routing_table_version_id` |

All of them except `routing_candidates` stay in `microdollar_usage_v2`, at the
end of the row. They are 13 smallints, 6 integers and 2 booleans, so a decided
request carries roughly 60 to 100 bytes of them, and every other row about 3
bytes of null bits. That is cheaper than a companion table, which would add a
second insert, a second partitioned table to maintain and analyze, and a join
(with the time window repeated on both sides) to the routing rollup and the
request logs.

**Rule.** Small typed scalars go in the row. Lists, JSON and other large values
go to R2. Columns added later go at the end of the row; adding a nullable column
with no default only changes the catalog, under a short `lock_timeout` with
retries.

**Candidates.** `routing_candidates` is the only large value: about 1.3 KB on
the roughly 0.7% of rows that have it, a few bytes averaged over all rows.
Nothing in PostgreSQL reads it. By default it moves to R2, keyed by usage id:

- It is known when the router decides, before provider selection. The
  per-request R2 object (`lib/r2/kilo-routing-decision.ts`) has no slot for it:
  `captureRoutingDecision` takes the provider routing decision and ignores later
  calls, and `KiloRoutingDecisionRecordSchema` (`providers/routing-decision.ts`)
  has no candidates field. The
  change therefore needs:
  - an optional `auto_routing_candidates` field on the record schema, with the
    same projection and bounds as the usage contract (up to 10 entries);
  - a separate capture method, like `captureEnkryptReport`, called by the
    `llm-proxy` handler with the projected list from the auto-routing decision
    and read at upload time;
  - the same optional field in the request-log record parser
    (`apps/web/src/lib/request-logs/routing-details.ts`), which otherwise strips
    unknown keys.
- `routing_candidate_count` stays in the row, so counts survive the R2
  retention.
- Like every R2 value, candidates are best effort: written after the response,
  only for gateway requests through `llm-proxy`.

Where the list is stored depends on how it will be read:

| Option | When it applies |
|---|---|
| **Existing AI provider metadata object (default).** | Candidates are read one request at a time, for no longer than the bucket's 30-day lifecycle. |
| **New R2 bucket**, written by the same capture, with a lifecycle that matches the required retention. | Candidates are read one request at a time, but for longer than 30 days. |
| **A narrow partitioned table**, `microdollar_usage_routing_candidates`, keyed by `(id, created_at)` like v2, monthly partitions on `created_at`, holding only the list. | Candidates must be queried with SQL: aggregated across requests, filtered, or joined to the ledger. It needs the same partition provisioning, storage parameters and `ANALYZE` budget as v2. The writer inserts it in the same statement as the v2 row, only when the list is present, with the same `ON CONFLICT` backstop. Readers join it on `(id, created_at)` with the time window repeated on both sides so both prune. Unlike R2, it is written in the billing transaction and is never lost. |

The history copy does not carry `routing_candidates` into R2. Copied rows keep
`routing_candidate_count`, and the lists stay in the old metadata table, which
is never deleted from. If the table option is chosen, the copy fills it for
historic rows as well.

## Inventory

History tiers:

- **Recent**: minutes to hours.
- **Bounded**: a fixed window of 1 to 90 days.
- **Period**: user-chosen, up to "all".
- **Full**: all history.

Test files and local-only seeds are listed separately.

### Writers

| Writer | Location | Tables | Plan |
|---|---|---|---|
| Usage writer `insertUsageAndMetadataWithBalanceUpdate` (via `insertUsageRecord`) | `packages/web-shared/src/lib/ai-gateway/processUsage.ts` | usage + metadata INSERT, `kilocode_users` UPDATE | Route by `created_at`. Below `C`, keep both inserts; at or above `C`, insert one v2 row. Use the v2 insert and pre-check described in [Cutover mechanics](#cutover-mechanics). Callers: the gateway (direct and SFO handoff), `/api/internal/usage/record` through `saveUsageRelatedDataLocally` (usage-ingest consumer, auto-routing classifier, benchmark grader), the admin dev insert route (`apps/web/src/app/admin/api/users/[id]/dev/insert-usage-record/route.ts`), `apps/web/src/scripts/usage/benchmark-worker.ts`. |
| Sales demo seeding | `apps/web/src/lib/organizations/sales-demo-usage.ts` | usage + metadata INSERT | Route by `created_at`. Write one v2 row per usage, with the metadata columns. |
| Sales demo reset | `apps/web/src/lib/organizations/sales-demo.ts` (`sales-demo-reset` cron) | metadata + usage DELETE by organization | Delete from both until Phase 4. Demo rows are backdated at most 30 days, so a live demo organization reset after `C + 30 days` has none left in the old tables. Soft-deleted demo organizations are not reset and keep their old rows (see [Phase 4](#phase-4-retire-old-table-dependencies)). |
| Dev consume credits | `apps/web/src/app/api/dev/consume-credits/route.ts` | usage INSERT | Dev only. Write v2. |
| Local seeds and scripts | `dev/seed/usage/usage-rows.ts` (raw rows for sales demo organizations only), `dev/seed/app/org-request-logs.ts`, `apps/web/src/scripts/db/seed-fake-usage-for-org.ts`, `apps/web/src/scripts/usage/lib/generate-mock-usage.ts`, `apps/web/src/scripts/usage/benchmark-insert-usage.ts`, `dev/seed/app/usage-evidence.ts` (reader) | INSERT, DELETE, TRUNCATE, SELECT | Switch to v2 in Phase 2. |
| Test helper | `packages/web-shared/src/tests/helpers/microdollar-usage.helper.ts` | INSERT | Parameterize by table during the transition. |

These do not write the ledger:

- **Enkrypt and Exa** write `enkrypt_usage_v2` and `exa_usage_log`.
- **kiloclaw and container-usage-meter** do not write it. Kiloclaw embeddings
  go through the gateway, and the meter only updates balances.
- **The usage-ingest, auto-routing and benchmark services** send HTTP to the web
  writer.

### Readers

"Union both" and "read both tables" below mean the shared source module's two
branches. From Phase 5 on, the module splits them at the
[history boundary](#history-boundary) `B`; once the copy finishes, the old
branch is removed and these readers read only v2.

| Reader | Location | Key | Tier | Plan |
|---|---|---|---|---|
| Duplicate lookup `findAlreadyRecordedUsage` | `processUsage.ts` | id, user | Full (by id) | Replaced by the in-statement pre-check and `ON CONFLICT`. |
| First-usage probe (`first_usage` CTE) | `processUsage.ts` | user | Full (existence) | The probe fires only for a personal request when the user's balance shows no prior usage and `has_usage` is false, and it counts an earlier row in any scope. The writer already sets `kilocode_users.has_usage` and skips the probe once it is set, but accounts that predate the column start false. Before `C`, backfill the flag from usage in every scope. Organization writes do not set the flag, so the probe keeps reading both tables until the old tables are frozen and a final backfill has run (Phase 4). It then reads v2 only. |
| `hasGatewayUsage` | `apps/web/src/routers/user-router.ts` | user, primary | Full (existence) | Read both tables (cheap: one index probe each). It counts rows in any scope, including organization and zero-cost rows, so it cannot use `has_usage`, which only personal writes set. A flag would need to be set on every write in any scope; until then it probes the ledger, and v2 only after Phase 5. |
| Spend-alert sweep | `apps/web/src/lib/spend-alerts/sweep.ts` (`dispatch-spend-alerts`, every 5 min) | created_at, primary | Recent (3 h) | Union both tables, each index-only. |
| Spend-alert compute backfill | `apps/web/src/lib/spend-alerts/compute-backfill.ts` | created_at + scope, via `sweepHourlyBuckets` | Bounded (30 d) | Covered by the sweep's union. |
| `usage_hourly` builder | `apps/web/src/lib/usage-hourly-rollup.ts` via `usage-analytics/request-source.ts` | created_at slices, primary | Recent; backfill by slice | The source helper returns id-keyed rows from both tables. See [Rollups](#rollups). |
| `auto_routing_usage_hourly` builder | `apps/web/src/lib/auto-routing-usage-hourly-rollup.ts` (`auto-routing-usage-rollup` cron, gated by `AUTO_ROUTING_USAGE_SCHEDULED_BUILDS_ENABLED`) | created_at slices | Recent, 30 d backfill | Same source helper. |
| Usage analytics live rows and sales demo reads | `apps/web/src/lib/usage-analytics/query.ts` (`usageSourceSql`), also used by `apps/web/src/lib/auto-routing-analytics/task-row-source.ts` | created_at + scope | Recent (hours not yet built, capped in production by `maxLiveMs` from `read.ts`, unbounded elsewhere); for sales demo orgs, the request window from `USAGE_HOURLY_START` (`liveUsageCoverage`), with seeded rows covering 30 d | Same source helper. |
| Organization AI adoption interactions | `apps/web/src/lib/organizations/ai-adoption-interactions.ts`, `packages/web-shared/src/lib/organizations/organization-usage.ts` | organization, created_at | Recent (8 h tail); range for demo orgs | Union both. |
| `/api/up` | `apps/web/src/app/api/up/route.ts` | created_at, primary | Recent (5 min) | Union, then v2 only. |
| Auto-routing benchmark production profile | `apps/web/src/app/api/internal/auto-routing-benchmark/production-profile/route.ts` | metadata created_at + auto model | Recent (6 h) | Union both. |
| Request log list | `apps/web/src/lib/request-logs/request-log-queries.ts` (model filter from `model-prefix.ts`, shared with the provider-metadata download), personal and organization routers | scope + 1 h window | Bounded (1 h window at any start) | Union both. A window can sit anywhere in history. |
| Request log details | same | id + scope | Any age (by id) | Pass the row's `created_at` from the list. Fall back to an id-only probe of both tables, one primary-key descent per partition. Routing candidates come from the R2 object, like the other per-request details. |
| Enkrypt request details | `apps/web/src/routers/organizations/organization-request-logs-router.ts` | id from `enkrypt_usage_v2.microdollar_usage_id` | Any age (by id) | Bound by the Enkrypt row's `created_at` (minted before the usage row), with the id-only fallback. |
| Benchmark usage receipts | `packages/web-shared/src/lib/ai-gateway/handlers/benchmark-usage-receipts.ts` | `id IN (...)`, primary | Recent (by id) | Bound by the v7 id timestamp. The Worker mints these ids just before the call. |
| Code review billing summary | `apps/web/src/lib/code-reviews/db/code-reviews.ts` | session + metadata created_at, primary | Bounded (review lifetime) | Union both; add `usage.created_at` bounds. |
| Agent briefing charge reconciliation | `apps/web/src/lib/agent-briefing/summary.ts` | user + session ids | Unbounded in SQL, recent in practice | Add a `created_at` bound from the briefing, then union. |
| Organization usage summary (`usageStats`) | `apps/web/src/lib/organizations/organization-usage-summary.ts` | organization, 30 d | Bounded (30 d) | Already reads rollups for built hours. Its raw part (gaps, partial edge hours, the unbuilt tail, and all of a sales demo organization) unions both tables. |
| Kilo Pass current-period usage, user | `apps/web/src/routers/kilo-pass-router.ts` (`getCurrentPeriodInferenceMicrodollars`) | user, period, primary | Bounded (one period) | Union both. It runs only when the user has no usage baseline, and needs a fresh, exact sum. |
| Kilo Pass current-period usage, admin | `apps/web/src/lib/kilo-pass/admin-period-usage.ts` | user, period | Bounded (one period) | Already reads rollups for built hours. Its raw gaps and tail union both tables. |
| User balance recomputation | `apps/web/src/lib/user/recompute-balances.ts` (admin) | user, `ORDER BY created_at`, primary | **Full**, row order | Merge both tables in `created_at` order (see [Full-history readers](#full-history-readers)). |
| Organization balance recomputation | `apps/web/src/lib/recomputeOrganizationBalances.ts` (admin) | organization, `ORDER BY created_at`, primary | **Full**, row order | Same as the user recomputation. |
| Admin raw usage (`microdollar_usage_view`) | `apps/web/src/app/admin/api/users/heuristic-analysis/raw/route.ts` | user, `since` up to `all`, paged | Period, with `all` = **full** | Replace the view with a two-table query, and once nothing reads the view, remove its grant, its existence and owner check, and its privilege verification from `services/sts/sql/harden-runtime-db-roles.sql` together. `all` reads both tables. |
| Admin provider-metadata download | `apps/web/src/app/admin/api/provider-metadata/download/route.ts` | id / user / organization / range / session, keyset | **Full** in SQL | The R2 objects it fetches expire after 30 days (lifecycle rule in `packages/web-shared/AGENTS.md`), so bound the range to about 35 days and union both. |
| Benchmark scoreboard | `services/auto-routing-benchmark/src/scoreboard/production.ts`, `services/auto-routing-benchmark/scripts/scoreboard-prod.ts` (psql on a replica) | session, created_at windows | Bounded | Union both. |
| One-off scripts | `apps/web/src/scripts/d2025-08-22_grant-sonic-usage-compensation.ts`, `apps/web/src/scripts/usage/analyze-usage-metadata.ts` | various | Historic | Leave as is. They keep reading the old tables. |
| User data export | `services/user-data-export/src/source-adapters.ts` | Warehouse copies of `microdollar_usage_metadata` and derived usage tables, by owner | Full | It reads the warehouse, not PostgreSQL. The external sync that loads the warehouse must read v2 before `C`. |
| Outside the repo | A logical-replication publication with a column list over both tables; the production-only `microdollar_usage_with_metadata` view (mentioned in `services/sts/sql/harden-runtime-db-roles.sql`); PostHog saved queries (`apps/web/src/scripts/posthog/audit-microdollar-usage.ts` searches them) | n/a | n/a | The publication and the view reference `cache_discount`, `machine_id`, `http_ip_id`, `vercel_ip_country_id` and `session_id`, among others. Their replication slots are currently inactive. Confirm with the owners whether they are still used, then switch them to v2 before `C` or retire them. Copied history does not reach a publication (see [External consumers](#external-consumers)). |

These read only rollups and need no change: the profile usage chart
(`apps/web/src/app/api/profile/usage/route.ts`, via `readProfileUsage`), the
Kilo Pass 3-month average, the admin grouped heuristic analysis, and the
autocomplete November check.

`softDeleteUser` (`apps/web/src/lib/user/index.ts`) keeps ledger rows as billing
records and touches neither table. `usage_hourly` and
`auto_routing_usage_hourly` are derived billing data and keep erased users' ids
(older routing hours carry a null user until rebuilt); personal-scope
`spend_alert_hourly` rows are deleted. v2 changes nothing here and stores no new
PII. The old tables stay as they are, and the history copy moves no new PII into
v2.

### Full-history readers

Until the [history copy](#history-copy) finishes, every full-history reader
reads both tables through the shared source module, split at the history
boundary `B`. Afterwards they read only v2.

#### Balance recomputation (user and organization)

It walks every usage row in `created_at` order and interleaves it with credit
transactions. It records the cumulative usage before each transaction as
`original_baseline_microdollars_used`, so it needs raw rows, not daily sums.
Until the copy finishes, it merges the old tables (below `B`) and v2 (from `B`)
in `created_at` order. Both return the same timestamp text format, which
matters because the walk compares timestamps as strings.

#### Admin raw usage `all`

This is an investigation tool. It pages through both tables, split at `B`, until
the copy finishes.

#### Admin provider-metadata download

It is bounded by the 30-day R2 lifecycle, as listed in the inventory.

#### `hasGatewayUsage` and the first-usage probe

Both are existence checks. The first-usage probe relies on `has_usage`,
backfilled before `C` and once more from the frozen old tables in Phase 4.
`hasGatewayUsage` counts usage in any scope, which `has_usage` does not track,
so it keeps probing the ledger unless a flag set on every write is added. After
the copy, both read v2 only.

## Foreign keys

No foreign key references `microdollar_usage.id`. Logical references with no FK
keep working, because the id is preserved:

- `enkrypt_usage_v2.microdollar_usage_id`
- `api_request_log_2.id`
- R2 provider-metadata keys

Joins through them should add a `created_at` bound so v2 can prune.

## Rollups

| Rollup | Built from | Effect of the cutover |
|---|---|---|
| `usage_hourly` | Raw usage + metadata in 5-minute slices. Hours older than 3 h with no `usage_hourly_hours` row are built newest first, from `USAGE_HOURLY_START`. | The request-source helper emits id-keyed rows from both tables. The old branch joins `usage_model`, `usage_provider` and `usage_project` (after the existing missing-value insert) and `kilocode_users`/`organizations`. The v2 branch reads ids directly from one table, with no metadata join. |
| `usage_daily` | `usage_hourly` only | None. |
| `auto_routing_usage_hourly` | Same source helper, routing cohort; built by its own cron when enabled | Same as `usage_hourly`. |
| `spend_alert_hourly` | Raw usage `created_at` range, plus `compute_usage_charge` | Union both tables. The v2 branch keys by numeric ids and maps them back to the scope keys the alert tables store, or the scope key changes in the same PR. |

No rollup has to know `C`. Because writers route by `created_at`, a given hour's
rows sit in exactly one table, except around a rollback (below). Readers that
union both tables with the same window are correct either way. The empty branch
costs one index probe. Rows that arrive after an hour settles are still missed
until `rebuildUsageHourlyHour` runs, as today.

During the history copy the request-source helper applies `B` like every other
reader, so a rebuilt historic hour reads each row from exactly one table. The
copy does not touch the rollups: built hours keep their values. The v2 branch
keeps the builders' filters, including the exclusion of sales demo and
unmapped organizations. Phase 5 rebuilds a sample of historic hours from both
branches into a scratch comparison and checks every dimension and measure
before `B` moves past them.

## Cutover mechanics

### Routing

A shared module in `@kilocode/web-shared` exports `C`, the first instant written
to v2. Writers choose the table from the row's `created_at`, never from the wall
clock:

| Row's `created_at` | Destination |
|---|---|
| `< C` | old `microdollar_usage` and `microdollar_usage_metadata` |
| `>= C` | `microdollar_usage_v2` |

Readers never filter by `C`. They read both tables with the requested window,
so routing can change, for example on rollback, without hiding committed rows.

That gives two properties:

- **Fixed partitions.** Live writes need partitions only from `month(C)` on,
  and every row has exactly one possible home. Older months are added later by
  the [history copy](#history-copy).
- **Clean old-table end.** No old-table row has `created_at >= C`. The old
  table stops receiving writes once no sender can produce a row with
  `created_at < C`. The [age bound](#age-bound) makes that point `C + W`.

`C` must be at least a day after both apps run the routing code in production.
That leaves time for 30-minute gateway functions from the previous release to
drain, and for the usage-ingest consumer to reach the new web release.

### Age bound

Some senders can deliver a record long after its `created_at`:

- Usage-ingest DLQ replays resend the original body after up to 14 days of DLQ
  retention plus the scheduled retries. A replayed message can dead-letter and
  be replayed again, so this is not a hard bound.
- Sales demo seeding backdates rows up to 30 days.
- The benchmark grader stores a pending usage payload in D1 and resends it
  unchanged whenever the case is settled, with no age check
  (`settleStoredClientCase` in
  `services/auto-routing-benchmark/src/client-eval.ts`).

The wire contract checks the timestamp format but not its age. Phase 2
therefore adds an age bound to the writer: a record whose `created_at` is
older than `W` (proposed: 35 days) or more than a few minutes in the future is
rejected with a permanent error.

- **Rollout.** The bound first ships in log-only mode, to measure how often it
  would fire, and is enforced before `C`.
- **Contract.** `UsageRecordResponseSchema` in `@kilocode/usage-contracts` has
  only `recorded`, `duplicate` and `not_recorded`. Phase 2b adds a permanent
  rejection outcome and ships its handling in every sender before the bound is
  enforced:
  - **SFO handoff client** (`usage-record-client.ts`): today a parsed outcome
    returns without retry or fallback, and an HTTP error triggers the local
    write. It must treat the new outcome as final and skip the local write.
  - **Usage-ingest consumer** (`consume-usage.ts`): today it only acknowledges
    or retries. Dead-lettering needs an explicit step, such as publishing the
    body to the DLQ and then acknowledging.
  - **Benchmark grader**: drops the pending payload.
- **Effects.** `W` is an enforced acceptance policy, not a measured retry
  horizon. It guarantees that nothing writes `created_at < C` after `C + W`.
  For a redelivery, which carries its original `created_at`, it also makes the
  pre-check window below a complete deduplication guarantee: a record outside
  the window cannot be inserted at all. It does not cover an id resent with a
  fresh `created_at` (see [Deduplication guarantee](#deduplication-guarantee)).

### Insert path for v2

The v2 branch keeps today's single CTE statement for the ledger rows. These
changes apply.

1. **Transaction.** Set `isolationLevel: 'read committed'` explicitly. Today the
   transaction inherits the database default.
2. **Advisory lock.** Take `pg_advisory_xact_lock(hashtextextended(id::text, 0))`
   in its own statement, before the insert statement.
   - Concurrent attempts for one id can happen: the usage-ingest stall hedge
     copies a message to the global queue when the main send stalls.
   - Under `READ COMMITTED`, each statement takes its snapshot when it starts.
     Only a statement after the lock sees a duplicate that committed while this
     one waited.
   - A 64-bit hash collision only serializes two unrelated inserts.
3. **Lookups.** Resolve missing `usage_model`, `usage_provider` and
   `usage_project` values before the insert statement, in a fixed order with
   separate statements, as `recordEnkryptUsageLocally` does. Data-modifying
   CTEs give no lock-order guarantee. `user_numeric_id` and
   `organization_numeric_id` come from scalar subqueries on `kilocode_users` and
   `organizations`. An organization id that does not resolve raises an error,
   and the write retries.
4. **Idempotent insert.** The statement is:

   ```sql
   WITH usage_ins AS (
     INSERT INTO microdollar_usage_v2 ...
     SELECT ...
     ON CONFLICT (id, created_at) DO NOTHING
     RETURNING id, created_at
   )
   ...
   ```

   - It runs only after the pre-check (step 5) finds nothing. The pre-check
     runs as its own statement while the advisory lock is held.
   - `ON CONFLICT` stays as a backstop for writers that do not take the lock,
     such as seeds and tests.
   - The usage row carries the metadata and routing decision columns, so they
     need no insert of their own.
   - The balance update in the same statement also reads `usage_ins`.
   - The steps after the statement run only when a row was inserted: the
     Bouncer outbox enqueue and the
     organization consumption or usage mutation.
   - The writer then reports `duplicate` without raising and catching a unique
     violation. `isUsageRowConflict` and its constraint-name matching are not
     needed for v2, where each partition's primary key has its own name.
5. **Pre-check.** It covers what the primary key cannot:

   ```sql
   -- Each probe returns the stored owner, which the writer compares.
   SELECT user_numeric_id, organization_numeric_id FROM microdollar_usage_v2
   WHERE id = $id
     AND created_at >= $created_at - W
     AND created_at <= $created_at + W;

   -- Only while $created_at - W < C.
   SELECT kilo_user_id, organization_id FROM microdollar_usage WHERE id = $id;
   ```

   - **Same id, new `created_at`.** It catches a grader regrade, which
     rebuilds the same hash-derived id with a new `created_at` after its
     earlier write response failed.
   - **Original in the other table.** It catches a duplicate whose original sits
     in the other table near `C`.
   - **Order.** The window is symmetric, so it works whichever attempt
     commits first.
   - **Owner mismatch.** As in `findAlreadyRecordedUsage` today, a match only
     counts as `duplicate` when the owner matches. A match with another owner
     fails the write and reports it.
   - **Cost.** The v2 branch prunes to a few partitions and probes the primary
     key in each. The old-table branch is one primary-key probe, and the writer
     omits it once `created_at - W >= C`. That condition stays in the code
     until `C + 2W`: a record stamped just below `C + W` still runs the probe,
     passes the age bound until just before `C + 2W`, and can have a same-id
     original in the old table just below `C`.
   - **Benchmark replays.** These reuse the signed id, but a 15-minute
     assignment TTL and one-use admission (`benchmark-case-admission.ts` in
     `@kilocode/web-shared`, `case-inference.ts` in the benchmark service)
     already fence them. The pre-check is a second guard
     for them.

The old-table branch also takes the advisory lock and runs the same cross-table
pre-check. Writers on either side of `C` then cannot race each other.

### Deduplication guarantee

Today, deduplication by id is unbounded in time. With v2:

- Deduplication by `(id, created_at)` stays unbounded.
- A reused id with a different `created_at` is deduplicated within `W` either
  way.
- A redelivery carries its original `created_at`, so the age bound means
  nothing older than the window can be written anyway.

Grader regrades are the exception. After an ambiguous write and a deleted
upload, `client-eval.ts` grades the case again and builds the usage with the
current time, and `grader-usage.ts` derives the same id from the case, not from
the time. A regrade more than `W` after the original passes both the age bound
and the window, and is billed again, where today's id-only primary key would
catch it. Two fixes, to be chosen in [open question 1](#open-questions):

- **Stable timestamp.** The grader keeps the first attempt's `created_at` for a
  case, so the `(id, created_at)` primary key deduplicates it without a bound.
  A regrade older than `W` is then rejected, and its grader charge is lost if
  the original never committed.
- **Unbounded probe for grader records.** The writer probes every v2 partition
  and the old table by id for grader records, one primary-key descent per
  partition. Grader writes are rare, so the cost is small.

Confirm `W` against every sender's retry horizon:

| Sender | Horizon |
|---|---|
| Usage-ingest DLQ replay | 14 days of DLQ retention plus up to about 2.3 hours of scheduled retries, per replay |
| Sales demo backdating | 30 days |
| Auto-routing classifier retries | 24 hours |
| Grader upload and settlement retries | Unbounded today, bounded by the age bound |

`services/usage-ingest/dlq-recovery.md` needs a sentence stating this
guarantee and the age bound.

### Deploy order

| Step | Runs against | Why it is safe |
|---|---|---|
| Phase 1 migration (create v2) | Previous release | It adds only new, unused tables. |
| Phase 2 release (routing code, with `C` in the future; readers union both tables) | Phase 1 schema | v2 stays empty until `C`. The readers' empty branch costs one probe. |
| `C` passes | Phase 2 release | No deploy is needed. New `created_at` values land in v2, and late ones still land in the old table. |

### Rollback

- **Before `C`.** Revert the Phase 2 release. v2 is empty.
- **After `C`.** Deploy with a later `C'`.
  - Rows from `[C, C')` then go to the old table again.
  - Rows already in v2 stay there.
  - Readers union both tables, so totals stay correct.
  - The cross-table pre-check keeps deduplication exact.
  - The months in `[C, C')` then hold rows in both tables, with disjoint ids.
    The history copy handles them first (see [split months](#split-months)).
  - `month(C)` stays the first v2 month. Phases 4 and 5 measure `W` from `C'`.
- **Phase 1 schema rollback.** Drop the empty v2 table.

## History copy

After the old tables are frozen (Phase 4), Phase 5 copies every old-table row
into v2. The old tables are not changed: no row is deleted or updated, so they
remain the reference for verification and the fallback for rollback.

### History boundary

Once a month is copied, its rows exist in both tables. Readers must count each
of them once. A second constant in the shared module, the history boundary
`B`, splits every reader query:

| Range | Read from |
|---|---|
| `created_at < B` | old tables only |
| `created_at >= B` | v2 only |

`C` here is the first cutover instant, the start of v2. A rollback moves the
writers' constant to `C'` but leaves `month(C)` as the first v2 month, and `B`
never rises above it.

- **Same module as the readers.** Phase 2a already routes every reader through
  one source module for "usage rows in a window" and "by id". Phase 5 adds `B`
  there, so all readers, including the rollup source and the scoreboard, use
  the same rule. The module skips a branch only when the window cannot contain
  a row on that side of `B`, under the reader's own endpoint rule. Request logs
  use `(start, end]` and the spend-alert sweep `[start, end]`, so a window that
  ends exactly at `B` still reads v2. Tests cover rows at exactly `B`.
- **Each query is consistent.** `B` is a constant in the deployed code, so a
  query reads one `B` for both branches. Between two releases that both have a
  `B`, each query still counts every row once, because the months between the
  two values exist in both tables.
- **By-id reads.** A lookup by id takes an old-table match only when its
  `created_at < B`, and a v2 match only when its `created_at >= B`. One id can
  still match two rows with different `created_at` values (see
  [Mapping old rows](#mapping-old-rows)). Detail lookups therefore pass the
  row's exact `created_at` from the list, at full microsecond precision rather
  than a JavaScript `Date`, keep the authorization scope, and pick the newest
  match deterministically when only an id is known.
- **Writers ignore `B`.** Phase 5 starts at least `W` after the final writer
  cutover (`C`, or `C'` after a rollback), and the age bound
  rejects anything older than `W`, so every write lands at or above `month(C)`,
  the highest value `B` takes.
- **Moving `B`.** `B` starts at `month(C)`. A month is loaded and attached
  while it sits below `B`, so shared-module readers do not see it in v2 yet. A later deploy
  lowers `B` past it, once it is verified. `B` can move one month or several
  months per deploy.
- **End state.** When `B` reaches the oldest old-table month, a final PR
  removes the old branch from the module and `B` with it. Readers then read only
  v2.

Before Phase 5, readers have no `B`: they read both tables over the whole
window, which is correct because until then no row exists in both tables.

### Deploy barriers

Code constants change only at a deploy, and old instances, standalone scripts
and lagging replicas keep running in between. These barriers keep every query
correct:

- **Before the first attach.** Every reader in production runs the Phase 5a
  module with `B`, and no release without `B` is still serving. That includes
  the standalone scoreboard script, which runs from an operator's checkout. A
  reader without `B` would read an attached historic month from both tables.
  Split months, if any, are copied before this, under their own `NOT EXISTS`
  readers and wait (see [Split months](#split-months)).
- **Before lowering `B`.** The month is attached on the primary, and every
  replica that serves reads has replayed past the attach (its replay LSN is
  past the primary's LSN after the attach commit). Replicas lag independently
  (see `packages/web-shared/src/lib/drizzle.ts`), and a reader with the new `B`
  on a replica without the partition would miss the month.
- **Before detaching.** A rollback deploys a higher `B` first, and no instance
  with the lower `B` is still serving when the month is detached. Direct
  consumers of v2 outside the module are coordinated separately (see
  [External consumers](#external-consumers)).

### Split months

Without a rollback after `C`, no old-table row has `created_at >= C`, and `B`
can start at `month(C)` directly.

After a rollback to `C'`, the months in `[C, C')` hold rows in both tables, in
partitions v2 already has: v2 originals written before the rollback, and old
rows written after it, with disjoint ids. Those old rows are copied first:

1. Deploy readers whose old branch, for `created_at >= C` only, skips rows
   that also exist in v2 (`NOT EXISTS` on the v2 primary key, in the same
   statement, so one snapshot decides both). The range is bounded, so this
   costs one primary-key probe per old row in it. Wait until no release
   without it is serving.
2. Record a baseline of the v2 originals in `[C, C')`: per-day counts, sums and
   checksums.
3. Copy the old rows in `[C, C')` into the existing v2 partitions with
   `INSERT ... ON CONFLICT (id, created_at) DO NOTHING`, in throttled batches.
4. Verify that v2 now equals the baseline plus the old rows, wait until every
   serving replica has replayed past the last copy insert, then deploy
   `B = month(C)`, which drops the `NOT EXISTS` branch.

These partitions also hold live originals, so they are never detached or
dropped. To undo step 3, delete from v2 only the rows whose
`(id, created_at)` exists in the old tables in `[C, C')`, while the
`NOT EXISTS` readers are deployed. After step 4 that means redeploying them
first and waiting until no release with `B` alone is serving.

### Loading a month

Months are copied newest first, from `month(C) - 1` down to the oldest month in
the old table, by a scheduled job, not a migration or a manual script.

**The job.** A `microdollar-usage-v2-history-copy` cron in `apps/web`, like
`usage-hourly-rollup`:

- It runs every few minutes, under `withCronRunLock`. Its time budget is well
  below `maxDuration`, for example half, and it starts a step only when that
  step's statements fit comfortably in the time left. The next run continues.
- Its state lives in a small progress table added by a Phase 5 migration: an
  `enabled` switch, off by default, the month in progress, its step, the last
  loaded `created_at` range, the old tables' write counters and row counts when
  the month started, and the verification results.
- Each run reads `enabled` from the table, so an operator can pause or resume
  the job with one `UPDATE`, without a deploy.
- **Serialization.** The Redis run lock keeps runs apart. Today
  `withCronRunLock` runs the job unlocked when Redis is unreachable, so it gets
  an option to skip the run instead; the next run tries again. Each step
  commits its progress in the same transaction as its work, so the next run
  resumes where the last one stopped.
- Every statement is bounded so it finishes well inside one run. A run skips
  its work while replica replay lag is above a threshold.
- It stops at the attach. Lowering `B` stays a deploy, after the post-attach
  checks.

**Steps for one month:**

1. **Standalone table.** Create `microdollar_usage_v2_YYYY_MM` with v2's
   columns, the partition storage parameters, the primary key, the other v2
   indexes with identical definitions and predicates, and
   `CHECK (created_at >= '<month> +00' AND created_at < '<next month> +00')`,
   matching the partition bound exactly. The table is empty, so all of this is
   instant, and it is not attached, so no reader or writer sees it.
2. **Throttled batches.** Insert the month in small `created_at` ranges, oldest
   first, each range in its own transaction:
   - Read old usage rows through the old table's created_at-leading rollup
     index, and `LEFT JOIN` metadata on `id` alone.
   - The old tables are frozen, so the reads can also go to a caught-up
     replica.
   - The job records the old tables' `pg_stat_user_tables` write counters and
     row counts on the primary (a replica counts only its local activity) in
     the progress row, in the transaction that starts the month, compares them
     again before it attaches, and stops if they changed.
3. **Freeze and statistics.** Every few batches, and once after the last one,
   the job runs `VACUUM (FREEZE)` on the standalone table. `VACUUM` cannot
   run in a transaction, so it runs on its own and its progress is recorded
   afterwards; repeating it after an interrupted run only repeats work. Each run visits only
   the pages loaded since the previous one, because the visibility map lets it
   skip all-frozen pages, so it stays bounded and the month is fully frozen
   before it is attached. Insert-triggered autovacuum alone would leave a month
   below its threshold, or the tail after the last trigger, for a later
   aggressive vacuum. Then `ANALYZE` the table, which samples a bounded number
   of pages.
4. **Verification.** Run the [pre-attach checks](#verification-per-month), one
   day per statement.
5. **Attach.** `ALTER TABLE microdollar_usage_v2 ATTACH PARTITION ... FOR
   VALUES FROM ... TO ...` in its own transaction with `SET LOCAL lock_timeout`
   and bounded retries. It takes `SHARE UPDATE EXCLUSIVE` on the parent, the
   `CHECK` lets it skip the validation scan, and it adopts the matching primary
   key and indexes instead of building them under its lock. Then drop the
   `CHECK`.

**Indexes before loading.** A sorted index build after loading writes less WAL,
but a single `CREATE INDEX` or `CHECK` validation over a whole month cannot be
split, and would not fit in one run of the job. With the indexes and `CHECK` in
place from the start, every step is a bounded batch. The cost is index
maintenance on every inserted row, which the throttling and lag checks absorb.
The job also loads [split months](#split-months), with the same batches,
`INSERT ... ON CONFLICT DO NOTHING` into the live partitions.

### Mapping old rows

The copy applies the same owner and dimension mapping as the old branch of the
request-source helper, and, for values that helper does not read, the live
writer's rules:

- **Owners.** `kilo_user_id` resolves to `user_numeric_id`. Anonymous ids and
  users missing from `kilocode_users` become null, as in `usage_hourly`.
  Where an anonymous row has no `http_ip_id`, the copy fills it from the
  `anon:{ip}` id, normalized with the writer's `clientIpLiteral` (bare public
  IP literal, no brackets, port or scope; anything else records no address). `organization_id` resolves to `organization_numeric_id`, and
  it must never become null: before loading a month, count rows whose
  organization no longer resolves (see [open questions](#open-questions)).
- **Lookups.** Model, provider and project text resolve to `usage_model`,
  `usage_provider` and `usage_project`, capped at 256 characters as in the
  rollup. `session_id` and `parent_session_id` resolve to `usage_session` as the
  Enkrypt writer resolves them: an empty string becomes null. Missing values are
  inserted before each batch, in a fixed order.
- **Timestamps.** `created_at` always comes from the usage row. Metadata
  `created_at` can be null (sales demo rows) and is not used. The writer sets
  both to the same value, but the rollup source joins metadata only inside a
  window (the slice for `usage_hourly`, the whole hour for
  `auto_routing_usage_hourly`), so before loading, count per month the metadata rows whose
  `created_at` is null or differs from the usage row. Those rows are the only
  ones where a v2 rebuild of an hour could differ from an old-table rebuild.
- **Ids.** Copied ids are kept unchanged. Older ones predate UUIDv7, so no reader may
  derive a time bound from a copied row's id. An id can appear in v2 with two
  `created_at` values, for example a grader regrade written to v2 more than `W`
  after the original. That is a distinct row under `(id, created_at)`, as it
  would have been without the copy.
- **Dropped values.** `cache_discount` is not copied. `routing_candidates`
  stays in the old metadata table (see
  [Auto-routing decision columns](#auto-routing-decision-columns)).
  `machine_id` is copied if it is still a v2 column.

The old tables keep the original values, including text longer than the cap
and the full anonymous id.

### Verification per month

**Before attaching**, compare the standalone table with the old tables on a
replica, per day, after applying the [mapping](#mapping-old-rows) to the old
side:

- row count, and the count of non-null values in each copied column
- sums of `cost` and each token column
- an order-independent checksum, such as the sum of
  `hashtextextended(id::text || created_at::text, 0)`
- per-column checksums over the resolved values of every lookup-id column
  (sessions, `http_ip_id` and the other metadata lookups), joining v2's ids back
  to their dictionaries; the rollup rebuilds below cannot catch these, because
  neither builder groups by them
- per-owner sums for a sample of users and organizations

**After attaching, before `B` is lowered past the month:**

- an `EXPLAIN` shows that a query bounded to the month prunes to its partition
- every serving replica has replayed the attach (see
  [Deploy barriers](#deploy-barriers))
- sample hours rebuilt from v2 match rebuilds from the old tables (see
  [Rollups](#rollups))

Any difference blocks the month. A month that is not yet attached is dropped
and loaded again; an attached one goes through the copy rollback below.

Split months are verified against their baseline instead (see
[Split months](#split-months)).

### Copy rollback

This applies to months loaded as standalone tables. Split months are never
detached.

- **`B` not yet lowered past the month.** No shared-module reader sees it in
  v2. Direct consumers of v2 may, so coordinate with them. Detach it
  with `DETACH PARTITION CONCURRENTLY` and drop it.
- **`B` already lowered past the month.** Deploy a higher `B` first, wait until
  no instance with the lower `B` is serving, then detach and drop it.
- The old tables are never changed by the copy, so a rollback loses nothing.

### External consumers

- **Logical replication.** Attaching a loaded table does not emit its rows, so
  a publication over v2 receives no rows from loaded months. The split-month
  inserts are ordinary inserts and are published, so a subscriber of v2 that
  also has the old tables must deduplicate them on `(id, created_at)`. A
  subscription refresh or initial table copy sees every attached month.
- **Direct queries.** A consumer that queries v2 outside the shared module sees
  attached months immediately and must read only `created_at >= B` until the
  copy finishes, or it counts history twice.

Consumers that need history keep reading it from the old tables or their own
copy of them until the copy finishes.

## Partition management

- **Partitions.**
  - Names: `microdollar_usage_v2_YYYY_MM`.
  - Bounds: UTC with an explicit `+00` offset, as in migration `0437`.
  - No default partition, as in `enkrypt_usage_v2`. The cron keeps three months
    ahead.
- **Creation.**
  - `C` is set only in Phase 3, so Phase 1 and the cron create nothing below a
    floor, the planned first v2 month, kept in the same shared module as `C`.
    The cron starts at the later of the floor and the current month and
    creates that month and the two after it.
    The Phase 1 migration creates the floor month and the two after it, with
    hand-written partition DDL as in migration `0437`, since Drizzle cannot
    express partitions.
  - Add `microdollar_usage_v2` to `apps/web/src/lib/usage-partitions.ts`, with
    the floor.
  - The cron runs `CREATE TABLE ... PARTITION OF`, which briefly takes
    `ACCESS EXCLUSIVE` on the parent, and today it sets no `lock_timeout`. On
    this hot table, run it in a transaction with `SET LOCAL lock_timeout` and
    bounded retries (a session `SET` is unsafe through the transaction-mode
    pooler, see `analyze-partitioned-tables.ts`), or create a standalone table
    and `ATTACH PARTITION` it (`SHARE UPDATE EXCLUSIVE` on the parent).
  - If `C` ends up later than the floor, the months between them have empty v2
    partitions. Before the history copy loads such a month, it checks that the
    partition is empty, detaches it and drops it.
  - Other historic months, before `month(C)`, are created only by the
    [history copy](#loading-a-month), as loaded standalone tables that are then
    attached. The cron never creates months in the past.
- **Storage parameters.** A partitioned parent cannot hold autovacuum
  parameters, so every partition needs them at creation (`WITH (...)` in both
  the migration and the cron):
  - insert-triggered vacuum every 500,000 rows
  - `autovacuum_freeze_min_age = 0`
  - `autovacuum_vacuum_cost_delay = 20`

  Extend `schema.test.ts` to assert them on every partition. Historic
  partitions get the same parameters, so the assertion has no exception; the
  copy job freezes them while it loads them, and they then barely change.
- **Ownership.** `harden-runtime-db-roles.sql` grants by relation kind, and the
  default privileges cover the migration-created parent. Partitions the runtime
  login creates, by the cron or the history copy job, have the same ownership
  caveat that `usage_hourly` has today, and that STS Stage 2 already tracks. v2
  adds no new kind of problem but doubles the exposure.
- **`ANALYZE`.**
  - On PostgreSQL 15, `ANALYZE` on a parent re-samples every partition, up
    to `300 × default_statistics_target` pages each, within one shared weekly
    720 s budget and a 300 s per-statement cap.
  - Phase 1 must estimate the parent's cost from production catalog
    statistics. The cost grows by one partition a month.
  - The history copy adds one partition per historic month, each sampled up
    to the same page cap, so the parent's cost grows by that cap times the
    number of historic months. Phase 5 re-estimates it with the capped page
    estimate in `analyze-partitioned-tables.ts` before the first attach, and
    applies a mitigation below if needed.
  - If it outgrows the budget, there are two options:
    - give the ledger its own cron run
    - analyze the partitions directly (autovacuum already does) and accept
      default estimates on the parent, since PostgreSQL 15 has no
      `ANALYZE ONLY`
  - Rollup and report readers filter by partition key, so stale parent
    statistics mostly affect joins and grouping.
- **Retention.** None. Partitions are kept, like the other usage ledgers.

## Replica-lag and lock safety

Every step follows `packages/db/AGENTS.md`.

| Step | Locks | Replica and WAL impact | Safeguard |
|---|---|---|---|
| Create the v2 parent, partitions and indexes | Only new objects | Negligible (empty tables) | One transaction, so it applies atomically. Plain `CREATE INDEX` on the empty parent (a partitioned parent cannot build indexes concurrently). Partition DDL is hand-written as in `0437`. |
| Monthly partition creation | `ACCESS EXCLUSIVE` on the parent, briefly | Negligible | `SET LOCAL lock_timeout` in a transaction with retry, or standalone table plus `ATTACH`. |
| `has_usage` backfill | Row locks on `kilocode_users` | Proportional to the number of users | Batches keyed by user id, sleeps between batches, watch `pg_stat_replication` replay lag, resumable. |
| History copy: load a month into a standalone table | Only the new, unattached table; `ACCESS SHARE` on the old tables | Proportional to the month's rows, for the heap and every index, since indexes are maintained during the load | The scheduled job: small `created_at`-range batches in their own transactions, a few per run, skipped while `pg_stat_replication` replay lag is high, resumable from the progress table. Reads can go to a replica. |
| History copy: `ATTACH PARTITION` | `ACCESS EXCLUSIVE` on the loaded table, `SHARE UPDATE EXCLUSIVE` on the parent | Negligible: the matching `CHECK` skips the validation scan, and the matching indexes are adopted | Own transaction with `SET LOCAL lock_timeout` and bounded retry. |
| History copy: split months after a rollback | Row locks on new rows in live partitions | Proportional to the copied rows | `INSERT ... ON CONFLICT DO NOTHING` in throttled batches with the same lag checks. |
| History copy rollback | `DETACH PARTITION CONCURRENTLY`: `SHARE UPDATE EXCLUSIVE` on the parent while it waits, then a brief `ACCESS EXCLUSIVE` in its final phase, which waits for open readers of the parent and blocks v2 writes meanwhile | Negligible | Run outside a transaction block, at low traffic, with a bounded wait; retry after an interrupted detach with `DETACH ... FINALIZE`. |

## Phased rollout

Each phase is one or more PRs and ends in a verifiable state.

### Phase 0: decisions and query bounds

These PRs change no schema:

- Answer the [open questions](#open-questions).
- Bound the provider-metadata download range to about 35 days.
- Pass `created_at` with request-log detail lookups, at full precision, and add
  `created_at` bounds to the code review and briefing session queries.

Optionally, a separate migration PR drops `idx_microdollar_usage_organization_id`
and `idx_created_at` on the old table with `DROP INDEX CONCURRENTLY`, outside a
transaction as the concurrent-index rules in `packages/db/AGENTS.md` require.
That cuts write cost now. The history copy does not need `idx_created_at`: it
walks the created_at-leading rollup index.

- **Verification.** Check the bounded queries' plans with `EXPLAIN` on a production replica.
- **Rollback.** Revert the individual PRs.

### Phase 1: schema

One migration PR:

- Create `microdollar_usage_v2`, with its partitions from the floor month, storage
  parameters and indexes.
- Add partition provisioning to the `usage-partition-maintenance` cron.
- Extend `schema.test.ts` with the partition key, primary key names, storage
  parameters and pruning (`EXPLAIN`).

- **Verification.** Apply locally on PostgreSQL 15. CI runs PostgreSQL 16, so this phase adds a CI job that applies the migrations and runs `schema.test.ts` on PostgreSQL 15, where partitioning and `ANALYZE` behave as in production. Confirm that the previous release still works, since nothing writes v2. After the production deploy, check the first weekly `ANALYZE` run's duration.
- **Rollback.** A migration that drops the empty tables.

### Phase 2: dual-table readers and the routing writer

| PR | Content |
|---|---|
| 2a: readers | A shared source module for "usage rows in a window" and "by id" over both tables, with owner-key resolution (text user id to numeric id). Convert every reader in the inventory, all rollup builders, the sales demo reset and the scoreboard queries. |
| 2b: writer | `C` set to a sentinel far in the future. The v2 insert path, the advisory lock and the cross-table pre-check. Every post-insert effect gated on insertion. The age bound, log-only at first and then enforced, with a permanent rejection outcome in `@kilocode/usage-contracts` handled by every sender first. Routing for sales demo seeding and the dev route. |
| 2c: backfill | A resumable `has_usage` backfill script, run before `C`. |

- **Verification.** Unit and integration tests with rows on both sides of `C`: rollup totals; spend alerts; balance recomputation order across tables (same timestamp text format); duplicates with the same and with a different `created_at`; the old-table pre-check; an unresolved organization fails the write. Locally, set `C` in the past and compare an hour's `usage_hourly` against the raw sum of both tables.
- **Rollback.** Revert. v2 is empty in production.

### Phase 3: cutover

One PR sets `C` to the first day of a month at least a week out.

**Verification after `C`:**

- v2 receives rows, and old-table rows all have `created_at < C`.
- Per-hour `usage_hourly` totals stay continuous across `C`.
- Spend alerts fire as before.
- The `duplicate` status rate from the usage record route is unchanged.
- No `not_recorded` spike.
- A balance recomputation dry run for sample accounts produces no diff.

**Rollback:** set a later `C'` (see [Rollback](#rollback)).

### Phase 4: retire old-table dependencies

Wait until `C + W`. The steps run in this order, each as its own PR:

1. **Sales demo reset.** Once every live sales demo organization has been
   reset at least once after `C + 30 days`, its reseeded rows are all in v2.
   Remove the reset's old-table delete and let the previous release drain.
   The reset skips soft-deleted organizations (`sales-demo-reset` cron,
   `sales-demo.ts`), so their demo rows stay in the old tables. That is
   acceptable: the history copy carries them like any other row, and the
   rollup builders exclude them as they do today.
2. **Freeze.** No code path writes the old tables any more: the writers route
   by `created_at`, the age bound stops late records after `C + W`, and step 1
   removed the last delete. Confirm it on the primary: record the old tables'
   `pg_stat_user_tables` insert, update and delete counters, plus their row
   counts (the counters do not register a `TRUNCATE`), and require them
   unchanged for a week. Recheck them before the step 3 backfill and at the
   start of Phase 5. No trigger or privilege change is needed.
3. **First-usage flag.** The flag is set only by personal writes, so
   organization usage written to the old tables after the Phase 2 backfill is
   not reflected in it. The probe keeps its old-table branch until here; rerun
   the backfill from the now frozen old tables, then remove that branch. After
   Phase 5, v2 holds the full history and the probe needs no second table.
4. **Old pre-check.** At `C + 2W`, remove the old-table pre-check branch from
   the writer.
5. **Docs.** Update `packages/db/AGENTS.md` and the schema comments: the old
   tables are read-only history, and new code writes and reads v2.

- **Verification.** `pg_stat_user_tables` shows no inserts, updates or deletes
  on the old tables after the freeze.
- **Rollback.** The code branches are revertible.

### Phase 5: history copy

Starts after Phase 4, once the old tables are frozen and the writer cutover is
final.
See [History copy](#history-copy).

| PR | Content |
|---|---|
| 5a: boundary | Add `B = month(C)` to the shared source module, so every reader splits at it and skips the old branch for windows entirely at or after `B`. After a rollback, first ship the [split months](#split-months) `NOT EXISTS` branch and copy those months. Nothing is attached until no release without `B` is serving (see [Deploy barriers](#deploy-barriers)). |
| 5b: copy job | The progress table migration and the `microdollar-usage-v2-history-copy` cron, off until its `enabled` switch is set: standalone table with indexes and matching `CHECK`, throttled batches with replica-lag checks, periodic `VACUUM (FREEZE)`, the pre-attach verification queries, and `ATTACH`. Re-estimate the `ANALYZE` cost and apply a mitigation if needed. |
| 5c: lower `B` | One deploy per verified month or group of months, newest first, each after every serving replica has replayed the attach. |
| 5d: v2 only | Once `B` reaches the oldest month, remove the old branch and `B` from the module, and remove the remaining two-table code (balance recomputation merge, admin raw usage, `hasGatewayUsage`). Update `packages/db/AGENTS.md`: v2 holds the full history and the old tables are a read-only archive. |

- **Verification.**
  - For each month, the [per-month checks](#verification-per-month): against
    the old tables before attaching, and pruning, replica replay and sample
    rollup rebuilds after attaching.
  - After each `B` move: raw sums from the source module over the moved months
    match the sums before the move, balance recomputation dry runs for sample
    accounts with rows in those months produce no diff, and request-log lists
    for an hour in those months return the same rows.
  - Replica replay lag stays within its threshold throughout, and the weekly
    `ANALYZE` run stays within its budget.
- **Rollback.** See [Copy rollback](#copy-rollback). Raise `B` by deploy, wait
  for the lower `B` to drain, then detach and drop the loaded partitions. Split
  months keep their partitions; their copied rows are deleted by
  `(id, created_at)` instead. The old tables are unchanged, so readers return
  to exactly the pre-copy results.

## Open questions

1. **Deduplication window and age bound `W`.** Is 35 days right? It must
   cover DLQ replay and sales demo backdating. Records older than `W` are
   rejected, including grader payloads settled late. Is that acceptable for the
   benchmark grader, or should grader settlement get its own expiry? Which fix
   for grader regrades beyond `W` (see
   [Deduplication guarantee](#deduplication-guarantee)): a stable timestamp per
   case, or an unbounded id probe for grader records?
2. **External consumers.** Is the logical-replication feed over these tables,
   or the production-only `microdollar_usage_with_metadata` view, still used?
   What loads the warehouse behind the user data export? The answer decides
   whether `machine_id` can move to R2, and which consumers must switch to v2.
3. **Organization deletion.** Are organizations ever hard-deleted while usage
   for them can still arrive? This determines whether an unresolved organization
   can fail the write forever. The history copy has the same problem for old
   rows whose organization no longer exists: they cannot become personal
   usage, so they need a decision before their month is copied, for example a
   tombstone `organizations` row that gives them a numeric id.
4. **`ANALYZE` budget.** If the estimate exceeds the weekly budget,
   which mitigation is preferred?
5. **Routing candidates retention.** How long does the auto-routing visibility
   work need `routing_candidates`, and does it need to query them with SQL? Up
   to 30 days, read per request, they go in the existing AI provider metadata
   object; longer needs a new bucket with a matching lifecycle; SQL queries need
   the narrow candidates table.
6. **Abuse-investigation signals.** `http_ip_id`, the Vercel location ids,
   `ja4_digest_id`, `http_user_agent_id`,
   `has_tools`, `system_prompt_kind_id` and `is_byok` are read only by the admin
   raw-usage view (and the user agent by the request-log detail view). Should
   they move to the 30-day R2 record? That would shorten retention of IP and
   location data but limit abuse investigations to 30 days.
7. **Partition key.** Partitioning by the UUIDv7 `id` instead of `created_at`
   would make deduplication a plain primary key on `id` and make id lookups hit
   one partition. It costs every sender minting time-based v7 ids, larger
   time-leading indexes, and counting each request at its start time instead of
   its completion time. It also rules out the history copy as designed, because
   older rows have random v4 ids with no time in them. Is that acceptable to
   billing?
