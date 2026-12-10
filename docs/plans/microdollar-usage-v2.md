# `microdollar_usage_v2`: monthly-partitioned usage ledger

Status: proposal. This document changes no schema, migration or code.

## Decision

Move the inference usage ledger to one new table, `microdollar_usage_v2`. It
holds today's `microdollar_usage` and `microdollar_usage_metadata` columns in a
single row, except the auto-routing decision columns. Those move to a sparse
companion table, `auto_routing_decision_v2`, that has a row only for
auto-routed requests. Both are range-partitioned by month on `created_at`, with
primary key `(id, created_at)`. The model is `enkrypt_usage_v2`.

There is no history copy into v2 and the old table is never attached as a
partition:

1. Create the empty v2 table. Monthly partitions start at the cutover month.
2. Ship writers that route each row by its `created_at`:
   - `created_at < C` goes to the old tables.
   - `created_at >= C` goes to v2.

   `C` is 00:00 UTC on the first day of a month, set in code. Ship readers with
   the same change that read the old tables and v2 with the same predicates.
3. Move readers that need full raw history to rollups or to a per-account
   checkpoint.
4. Freeze the old tables once nothing can still write to them, at `C` plus the
   deduplication window. Export them to the archive, verify the export, and drop
   them. If a reader needs recent raw history, optionally copy the last N months
   into v2 first; month-aligned `C` makes this an `ATTACH` with no scan.

### Why not attach the old table as a partition

- **Columns.** A partition must have exactly its parent's columns. v2 would
  have to keep the text `kilo_user_id`, uuid `organization_id`, text model and
  provider columns, and `cache_discount`. That rules out every schema
  improvement below.
- **Primary key.** A partitioned table's primary key must include the partition
  key. Attaching the old table means first building a unique index on
  `(id, created_at)` over all of it. The table has well over a billion rows (see
  the comment on `microdollar_usage` in `packages/db/src/schema.ts`), so that
  is hours of `CREATE UNIQUE INDEX CONCURRENTLY` with no benefit afterwards.
- **Attach scan.** Attaching needs a validated `CHECK` on `created_at` that
  matches the partition bound, or `ATTACH` scans the whole table. The partition
  would also be one huge "month" that never ages out.
- **Foreign keys.** A foreign key to the old `id` would need `created_at`. Only
  one is left, and it is dropped anyway (see
  [Foreign keys](#foreign-keys)).

### Why not copy all history

- **Load.** Rewriting the whole ledger costs about as much WAL, replica lag and
  vacuum work as the table is large. It also has to stay correct against live
  writes and redeliveries.
- **Readers.** Most readers need hours to 90 days, and the long-range ones can
  read rollups (see [Inventory](#inventory)).
- **Retention.** Whatever history must be kept is kept in the archive. The
  decision is an open question.

### What v2 buys

- **Smaller rows and indexes.** Numeric user and organization ids, lookup ids
  for repeated text, and no obsolete columns (details in
  [Schema](#schema-for-microdollar_usage_v2)).
- **One row per request.** It drops a second tuple header, the duplicated id
  and `created_at`, and the metadata indexes. There is no join (see
  [One table](#one-table-for-usage-and-metadata)).
- **Retention is a metadata operation.** `DETACH PARTITION CONCURRENTLY`, then
  export, then `DROP`, instead of deleting rows from a single table.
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
| Some ids are reused with a new `created_at`. A grader upload's id is a hash of the graded case, and a benchmark replay reuses the id signed into its assignment. | `services/auto-routing-benchmark/src/grader-usage.ts`, `llm-proxy.ts` | The `(id, created_at)` key alone would bill these twice. Today the id-only primary key catches them. |
| Redeliveries can carry a `created_at` days old. The queue retries for about 2.3 hours, source queues keep messages for 4 days, and DLQs keep them for 14 days and replay unchanged bodies. | `services/usage-ingest/wrangler.jsonc`, `README.md`, `dlq-recovery.md` | Rows with `created_at < C` keep arriving for up to about 18 days after `C`. |
| Sales demo seeding writes rows backdated up to 30 days. | `apps/web/src/lib/organizations/sales-demo-usage.ts` | Under routing by `created_at`, the old tables receive demo rows until `C + 30 days`. |
| Usage ids are UUIDv7, minted at request start, before `created_at`. | `packages/worker-utils/src/usage-id.ts` | For gateway-minted v7 ids, the id timestamp is a lower bound on `created_at`, so lookups by id can prune partitions. It is not a bound for every row: sales demo seeding mints a v7 id now and stores a backdated `created_at`, and grader ids are not time-based. Lookups therefore pass the stored `created_at` where they have it and keep an id-only fallback. |
| Monthly partitions are already created by the `usage-partition-maintenance` cron, for 3 months ahead, with no default partition. | `apps/web/src/lib/usage-partitions.ts` | Add v2 to that cron. |
| Partitioned parents are analyzed weekly, within one shared 720 s budget. | `apps/web/src/lib/analyze-partitioned-tables.ts` | The v2 table has to fit that budget (see [Partition management](#partition-management)). |

## Schema for `microdollar_usage_v2`

Each change below states why it is worth making. A change is in only if its
value is clear.

| Change | Decision | Rationale |
|---|---|---|
| `user_numeric_id integer` instead of text `kilo_user_id` | **Yes** | Production `kilo_user_id` averages about 28 bytes and uses `en_US.UTF-8` collation, so every index descent and `GROUP BY` does a locale-aware text comparison. Per-entry arithmetic suggests the `(user, created_at)` index shrinks by about 45% and the created_at-leading rollup index by at least 30%. `kilocode_users.user_numeric_id` exists for exactly this purpose (see its schema comment). Rollups already key on it. |
| `organization_numeric_id integer` instead of uuid `organization_id` | **Yes** | It saves 12 bytes per organization row in the heap and in two indexes. `usage_hourly`, `usage_daily` and `enkrypt_usage_v2` already use it. Null still means personal usage. |
| Lookup ids for `model`, `requested_model`, `provider`, `inference_provider` and `project_id` | **Yes** | The values repeat heavily, and the rollup already maps them to `usage_model`, `usage_provider` and `usage_project` every hour. Storing ids moves that mapping into the writer and removes it from the rollup. Values are capped at 256 characters, as in the rollup and the Enkrypt writer. |
| Drop `cache_discount` | **Yes** | It is obsolete, and nothing reads or writes it. `abuse_classification` is already gone (PR #14437). |
| Drop the `organization_id` single-column partial index and `idx_created_at` | **Yes** | The `(organization, created_at)` index covers the first. The created_at-leading rollup index covers the second. |
| Token columns as `integer` instead of `bigint` | **No** | It would save 16 bytes per row. However, the wire contract (`@kilocode/usage-contracts`) allows any safe integer, so a malformed provider report would make a billable row fail to insert. Revisit only with a contract change and clamping. |
| `has_error` as a status code | **No** | It is already a 1-byte boolean. |
| Merge the metadata columns into the same row | **Yes** | See [One table](#one-table-for-usage-and-metadata). |
| `session_id` and `parent_session_id` as `bigint` ids pointing to `usage_session` | **Yes** | Most rows carry long session ids. A `bigint` shrinks the heap and the session index, as in `enkrypt_usage_v2`. Readers that filter by session resolve the id once: request logs, the code review billing summary, the agent briefing reconciliation, the admin provider-metadata download and the benchmark scoreboard. |
| Move `message_id` (the upstream generation id) to the R2 provider-metadata object | **Yes** | It is free text on every row, and the only PostgreSQL reader is `microdollar_usage_view` (admin raw usage). `api_request_log_2.generation_id` already keeps it for logged requests. The per-request R2 object (`kilo-routing-decision.ts`, keyed by usage id) is where per-request diagnostics live. R2 objects expire after 30 days, so admin raw usage shows the generation id only for recent rows. See [Generation id in R2](#generation-id-in-r2). |
| Move the auto-routing decision columns to `auto_routing_decision_v2` | **Yes** | See [Auto-routing decision columns](#auto-routing-decision-columns). |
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
| Today's metadata columns | as today | null | They keep their types and lookup ids, ordered by alignment, except as listed above. Session ids become `usage_session` ids, `message_id` moves to R2, and the auto-routing decision columns move to the companion table. `created_at` and `id` are not repeated. |

The core columns take roughly 125 bytes, about half of today's
`microdollar_usage` row. Merged rows also hold what is now a separate metadata
row, minus its tuple header, duplicated id, `created_at`, and two of its three
indexes. Text and JSON widths vary, so measure today's usage and metadata rows with
`pg_column_size` on staging before Phase 1 merges.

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
| `(user_numeric_id, created_at)` | Balance recomputation, profile usage, personal request logs, Kilo Pass period usage, autocomplete metrics, `hasGatewayUsage`, the first-usage probe. |
| `(organization_numeric_id, created_at) WHERE organization_numeric_id IS NOT NULL` | Organization request logs, reports and usage stats, organization balance recomputation, sales demo reset, the organization tail of the interactions chart. |
| `(created_at, user_numeric_id, organization_numeric_id, cost)` | Index-only spend-alert sweep, every 5 minutes. Also serves rollup time slices, `/api/up`, and the daily-rollup repair's day sums. |
| `(session_numeric_id) WHERE session_numeric_id IS NOT NULL` | Session filters: request logs, the code review billing summary, the briefing reconciliation, the provider-metadata download and the scoreboard. |

This is five indexes instead of today's nine across both tables, counting both
primary keys and the metadata `created_at` index. `auto_routing_decision_v2` adds its
primary key and a BRIN index over auto-routed rows only.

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
- Balance recomputation, the Kilo Pass period sums and the daily-rollup repair
  fetch one heap tuple per matching row. A user's rows are scattered across
  pages anyway, so row width barely changes the pages they read.

### Generation id in R2

Today's `KiloRoutingDecisionRecord` has no generation id field, and
`captureRoutingDecision` fixes the record when the provider is selected,
before the upstream response exists. The upload body reads the record plus
values that are captured lazily, such as the Enkrypt report and BYOK failover
attempts.

Storing the generation id there needs three things:

- an optional `generation_id` field on the record;
- a lazy capture, like `captureEnkryptReport`;
- a call that sets it from the response's id in the `llm-proxy` handler, where
  the capture is created (`createAiProviderMetadataCapture`).

If `routing_candidates` moves to R2, it uses the same mechanism.

Writers that have no capture keep no generation id. These are sales demo
seeding, the dev route, the classifier and the grader. The classifier and the
grader write the `'<missing>'` placeholder today anyway.

### Auto-routing decision columns

22 metadata columns hold the auto-routing decision. Per
`packages/usage-contracts/routing-metadata.md`, they are filled only for
`kilo-auto/efficient` and `kilo-auto/frontier` requests. They are null on every
other row, including the classifier's own billing rows.

| Group | Columns |
|---|---|
| Routing mode | `fresh_pick_mode`, `routing_mode_setting`, `routing_mode_source`, `routing_mode_override` |
| Fresh pick | `fresh_pick_model_id`, `fresh_pick_variant_id` |
| Candidates | `routing_candidates` (`jsonb`, up to 10 objects), `routing_candidate_count` |
| Labels | `task_type`, `subtask_type` |
| Classifier output | `context_complexity`, `reasoning_complexity`, `risk_level`, `execution_mode`, `requires_tools` |
| Decision | `routing_outcome`, `classification_source`, `switch_reason`, `model_switched`, `picked_model_id`, `picked_variant_id`, `routing_table_version_id` |

`auto_model_id` (the requested auto tier, on any `kilo-auto/*` request) and
`parent_session_id` (sent on manual usage too) are not auto-only. They stay in
`microdollar_usage_v2`.

**Rule.** A value from the auto-routing decision goes to
`auto_routing_decision_v2`; everything else goes to `microdollar_usage_v2`.
New routing fields, such as the custom-pool fields the contract plans, follow
the same rule and never alter the ledger.

**Why a companion table instead of null columns in the ledger.** Bytes are not
the reason: a null costs one bit in the row header, so 22 null columns add
about 3 bytes to each non-auto row. The reasons are these:

- **Schema churn.** Routing work changes often. Each `ADD COLUMN` on the
  partitioned ledger briefly locks the parent and every partition on the
  hottest write path.
- **Auto row width.** Auto rows would carry about 60 bytes of scalars plus the
  candidates JSON.
- **Ownership.** The routing work owns its table and can evolve it without
  touching billing.

**Table.** `auto_routing_decision_v2` has these properties:

- Columns: `id` and `created_at`, the same as the usage row, plus the decision
  columns.
- Partitioned and named like v2, with the same partition bounds.
- Primary key `(id, created_at)` and a BRIN index on `created_at`.
- No foreign keys, following the ledger convention.
- The writer inserts it in the same statement as the usage row, only when the
  request carries a decision, and only when the usage insert returned a row.

**Readers.** The join problem from two-table metadata is small here:

| Reader | Columns used | Access |
|---|---|---|
| Request-log detail view | All decision columns, for display | One row by `(id, created_at)` |
| Request-log list filters | `task_type`, `subtask_type` | Semi-join within the list's 1-hour window, applied to both tables |
| `auto_routing_usage_hourly` builder | `task_type`, `subtask_type`, `routing_outcome`, `picked_*`, `routing_table_version_id` | Hash join within each slice's time window, applied to both tables. It scans only routing-cohort rows. |

Core readers (billing, spend alerts, the general rollup) never touch it.

**Candidates.** Nothing in PostgreSQL reads `routing_candidates` or
`routing_candidate_count`; they are only written and checked on the way in.
The per-request R2 object already archives routing diagnostics keyed by usage
id, but it expires after 30 days. If 30 days is enough for the people working
on auto-routing visibility, move candidates to that object and keep only
`routing_candidate_count` in the companion table. This is an open question.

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
| Usage writer `insertUsageAndMetadataWithBalanceUpdate` (via `insertUsageRecord`) | `packages/web-shared/src/lib/ai-gateway/processUsage.ts` | usage + metadata INSERT, `kilocode_users` UPDATE, repair enqueue | Route by `created_at`. Below `C`, keep both inserts; at or above `C`, insert one v2 row. Use the v2 insert and pre-check described in [Cutover mechanics](#cutover-mechanics). Callers: the gateway (direct and SFO handoff), `/api/internal/usage/record` (usage-ingest consumer, auto-routing classifier, benchmark grader), the admin dev insert route, `scripts/usage/benchmark-worker.ts`. |
| Sales demo seeding | `apps/web/src/lib/organizations/sales-demo-usage.ts` | usage + metadata INSERT, `microdollar_usage_daily` upsert | Route by `created_at`. Write one v2 row per usage, with the metadata columns. |
| Sales demo reset | `apps/web/src/lib/organizations/sales-demo.ts` (`sales-demo-reset` cron) | metadata + usage DELETE by organization | Delete from the old tables and v2 until the old ones are dropped. |
| Dev consume credits | `apps/web/src/app/api/dev/consume-credits/route.ts` | usage INSERT | Dev only. Write v2. |
| Local seeds and scripts | `dev/seed/usage/usage-rows.ts`, `dev/seed/app/org-request-logs.ts`, `apps/web/src/scripts/db/seed-fake-usage-for-org.ts`, `apps/web/src/scripts/usage/lib/generate-mock-usage.ts`, `apps/web/src/scripts/usage/benchmark-insert-usage.ts`, `dev/seed/app/usage-evidence.ts` (reader) | INSERT, DELETE, TRUNCATE, SELECT | Switch to v2 when the old tables are dropped. |
| Test helper | `packages/web-shared/src/tests/helpers/microdollar-usage.helper.ts` | INSERT | Parameterize by table during the transition. |

These do not write the ledger:

- **Enkrypt and Exa** write `enkrypt_usage_v2` and `exa_usage_log`.
- **kiloclaw and container-usage-meter** do not write it. Kiloclaw embeddings
  go through the gateway, and the meter only updates balances.
- **The usage-ingest, auto-routing and benchmark services** send HTTP to the web
  writer.

### Readers

| Reader | Location | Key | Tier | Plan |
|---|---|---|---|---|
| Duplicate lookup `findAlreadyRecordedUsage` | `processUsage.ts` | id, user | Recent (up to the dedupe window) | Replaced by the in-statement pre-check and `ON CONFLICT`. |
| First-usage probe (`first_usage` CTE) | `processUsage.ts` | user | Full (existence) | The probe fires for personal requests but counts an earlier row in any scope. Before `C`, backfill `kilocode_users.has_usage` from usage in every scope, personal and organization. The probe then reads v2 only, and is removed once every user is flagged. |
| `hasGatewayUsage` | `apps/web/src/routers/user-router.ts` | user, primary | Full (existence) | Read both tables (cheap: one index probe each). Long term, use an "ever used" flag set by the same backfill. |
| Spend-alert sweep | `apps/web/src/lib/spend-alerts/sweep.ts` (`dispatch-spend-alerts`, every 5 min) | created_at, primary | Recent (3 h) | Union both tables, each index-only. |
| Spend-alert compute backfill | `apps/web/src/lib/spend-alerts/compute-backfill.ts` | created_at + scope | Bounded (30 d) | Union both. |
| `usage_hourly` builder | `apps/web/src/lib/usage-hourly-rollup.ts` via `usage-analytics/request-source.ts` | created_at slices, primary | Recent; backfill by slice | The source helper returns id-keyed rows from both tables. See [Rollups](#rollups). |
| `auto_routing_usage_hourly` builder | `apps/web/src/lib/routing-usage-hourly-rollup.ts` (manual or operator-triggered) | created_at slices | Recent, 30 d backfill | Same source helper, joined to `auto_routing_decision_v2` within each slice's window. |
| Usage analytics live tail and sales demo reads | `apps/web/src/lib/usage-analytics/query.ts` | created_at + scope | Recent (8 h tail); 30 d for demo orgs | Same source helper. |
| Organization AI adoption interactions | `apps/web/src/lib/organizations/ai-adoption-interactions.ts`, `packages/web-shared/src/lib/organizations/organization-usage.ts` | organization, created_at | Recent (8 h tail); range for demo orgs | Union both. |
| Daily-rollup repair `repairClaimedDailyUsageRollup` | `packages/web-shared/src/lib/ai-gateway/usage-daily-rollup-repairs.ts` (hourly cron) | owner, UTC day, primary | Bounded (one day, any age) | Union both. The repair recomputes from scratch, so it stays idempotent. |
| `/api/up` | `apps/web/src/app/api/up/route.ts` | created_at, primary | Recent (5 min) | Union, then v2 only. |
| Auto-routing benchmark production profile | `apps/web/src/app/api/internal/auto-routing-benchmark/production-profile/route.ts` | metadata created_at + auto model | Recent (6 h) | Union both. |
| Request log list | `apps/web/src/lib/request-logs/request-log-queries.ts`, personal and organization routers | scope + 1 h window | Bounded (1 h window at any start) | Union both. A window can sit anywhere in retained history. Task filters semi-join `auto_routing_decision_v2` within the same window. |
| Request log details | same | id + scope | Any age (by id) | Pass the row's `created_at` from the list. Fall back to an id-only probe of both tables, one primary-key descent per partition. Routing fields come from one `auto_routing_decision_v2` row by `(id, created_at)`. |
| Enkrypt request details | `apps/web/src/routers/organizations/organization-request-logs-router.ts` | id from `enkrypt_usage_v2.microdollar_usage_id` | Any age (by id) | Bound by the Enkrypt row's `created_at` (minted before the usage row), with the id-only fallback. |
| Benchmark usage receipts | `packages/web-shared/src/lib/ai-gateway/handlers/benchmark-usage-receipts.ts` | `id IN (...)`, primary | Recent (by id) | Bound by the v7 id timestamp. The Worker mints these ids just before the call. |
| Code review billing summary | `apps/web/src/lib/code-reviews/db/code-reviews.ts` | session + metadata created_at, primary | Bounded (review lifetime) | Union both; add `usage.created_at` bounds. |
| Agent briefing charge reconciliation | `apps/web/src/lib/agent-briefing/summary.ts` | user + session ids | Unbounded in SQL, recent in practice | Add a `created_at` bound from the briefing, then union. |
| Organization `usageStats` | `apps/web/src/routers/organizations/organization-router.ts` | organization, 30 d | Bounded (30 d) | Move to `usage_hourly`/`usage_daily` plus the raw tail and partial-day edges. Rollups exclude sales demo organizations, so those keep the raw query. Verify that results match the current query, including the rolling 30-day start. |
| Kilo Pass current-period usage (user and admin) | `apps/web/src/routers/kilo-pass-router.ts`, `apps/web/src/routers/admin-router.ts` | user, period, primary | Bounded (one period) | Union both. It needs fresh, exact sums, so it cannot use a rollup. |
| Kilo Pass 3-month average | `kilo-pass-router.ts` | `microdollar_usage_daily` only | Bounded (90 d) | No change. |
| Autocomplete November usage | `apps/web/src/lib/autocomplete-november-usage.ts` | user, fixed month | Bounded | Union both (it is a fixed past month, so the old table only). |
| Profile usage chart | `apps/web/src/app/api/profile/usage/route.ts` | user (+ organization), period | Period, with `all` = **full** | Move to `usage_daily` plus the raw tail and partial-day edges. Keep its scopes (personal, one organization, or both for the `all` view) and its `COALESCE(requested_model, model)` grouping. The `all` period starts at `USAGE_HOURLY_START` unless the rollup is backfilled earlier. |
| Autocomplete metrics | `user-router.ts` `getAutocompleteMetrics` | user, model, period | Period, with `all` = **full** | Same as the profile chart. Filter on the stored `model` id for the autocomplete model, as the raw query filters on `model`, not `requested_model`. |
| User balance recomputation | `apps/web/src/lib/user/recompute-balances.ts` (admin) | user, `ORDER BY created_at`, primary | **Full**, row order | Merge both tables in `created_at` order until archive. Then use a checkpoint (see [Full-history readers](#full-history-readers)). |
| Organization balance recomputation | `apps/web/src/lib/recomputeOrganizationBalances.ts` (admin) | organization, `ORDER BY created_at`, primary | **Full**, row order | Same as the user recomputation. |
| Admin raw usage (`microdollar_usage_view`) | `apps/web/src/app/admin/api/users/heuristic-analysis/raw/route.ts` | user, `since` up to `all`, paged | Period, with `all` = **full** | Replace the view with a two-table query. `all` becomes "retained history". The generation id (`message_id`) comes from the R2 provider-metadata object, so it is shown only for rows from the last 30 days. |
| Admin provider-metadata download | `apps/web/src/app/admin/api/provider-metadata/download/route.ts` | id / user / organization / range / session, keyset | **Full** in SQL | The R2 objects it fetches expire after 30 days (lifecycle rule in `packages/web-shared/AGENTS.md`), so bound the range to about 35 days and union both. |
| Benchmark scoreboard | `services/auto-routing-benchmark/src/scoreboard/production.ts`, `scripts/scoreboard-prod.ts` (psql on a replica) | session, created_at windows | Bounded | Union both. |
| One-off scripts | `apps/web/src/scripts/d2025-08-22_grant-sonic-usage-compensation.ts`, `scripts/usage/analyze-usage-metadata.ts` | various | Historic | Leave as is. They stop working when the old table is dropped, which is fine for completed one-off scripts. |
| User data export | `services/user-data-export/src/source-adapters.ts` | Warehouse copies of `microdollar_usage_metadata` and derived usage tables, by owner | Full | It reads the warehouse, not PostgreSQL. The external sync that loads the warehouse must read v2 before `C`. |
| Outside the repo | Warehouse sync or CDC; PostHog saved queries (`apps/web/src/scripts/posthog/audit-microdollar-usage.ts` searches them); the production-only `microdollar_usage_with_metadata` view (mentioned in `services/sts/sql/harden-runtime-db-roles.sql`) | n/a | n/a | Inventory them before Phase 2, switch them to v2 before `C`, and drop or recreate the view before the drop. See the open questions. |

`softDeleteUser` (`apps/web/src/lib/user/index.ts`) keeps ledger rows as billing
records and touches neither table. The only usage-derived erasure is nulling
`user_numeric_id` in `auto_routing_usage_hourly`. v2 changes nothing here and
stores no new PII. The archive inherits the old table's retention and erasure
obligations; see [Open questions](#open-questions).

### Full-history readers

Each has a path that does not need raw rows forever.

#### Balance recomputation (user and organization)

Today it walks every usage row in `created_at` order and interleaves it with
credit transactions. It records the cumulative usage before each transaction as
`original_baseline_microdollars_used`. A daily sum is not enough, because
transactions land mid-day.

Proposal: before the archive, write one checkpoint row per account to a new
table:

- the horizon `H`
- the exact sum of usage with `created_at < H`
- the baseline before every credit transaction older than `H`

Recomputation then starts from the checkpoint and reads raw rows from `H` on.
This needs a decision from the billing owners (see
[Open questions](#open-questions)).

`microdollar_usage_daily` cannot stand in yet, for three reasons:

- It has no backfill code in the repository.
- It has no completeness marker.
- Repairs fire only for owner-days that get new usage.

Its only reader reads three calendar months and treats missing sums as zero, so even that window is unverified until it is reconciled against raw sums. A complete daily sum still could not rebuild intra-day credit baselines.

#### Profile chart and autocomplete metrics, `all` period

`usage_daily` has day, model, tokens, cost and request count. `query.ts` already
combines it with a raw tail. The gap is history before `USAGE_HOURLY_START`.
Either backfill the rollup further back from the old table before the archive,
or define `all` as "since `USAGE_HOURLY_START`".

#### Admin raw usage `all`

This is an investigation tool. It reads retained raw history, and the archive
covers the rest.

#### Admin provider-metadata download

It is bounded by the 30-day R2 lifecycle, as listed in the inventory.

#### `hasGatewayUsage` and the first-usage probe

Both are existence checks. They become flags backfilled once from the old table.

## Foreign keys

| Foreign key | Status | Plan |
|---|---|---|
| `microdollar_usage_daily_repairs.usage_id` → `microdollar_usage(id)` `ON DELETE CASCADE` | Live | **Drop it in Phase 1**, before any v2 row exists. Otherwise the repair enqueue for a v2 usage id violates it. No reader joins on it: the drain uses the repair row's own `kilo_user_id`, `organization_id` and `usage_date`. The only effect is that sales demo resets leave orphan repair rows. The drain re-sums those days and deletes them, which is harmless. |
| `model_experiment_request.usage_id` | Table dropped (`0262_drop_model_experiment_tables.sql`) | None. |
| `cost_insight_rollup_repairs.usage_id` | Table dropped (`0204_drop_cost_insight_tables.sql`) | None. |

Logical references with no FK keep working, because the id is preserved:

- `enkrypt_usage_v2.microdollar_usage_id`
- `api_request_log_2.id`
- R2 provider-metadata keys

Joins through them should add a `created_at` bound so v2 can prune.

## Rollups

| Rollup | Built from | Effect of the cutover |
|---|---|---|
| `usage_hourly` | Raw usage + metadata in 5-minute slices. Hours older than 3 h with no `usage_hourly_hours` row are built newest first, from `USAGE_HOURLY_START`. | The request-source helper emits id-keyed rows from both tables. The old branch joins `usage_model`, `usage_provider` and `usage_project` (after the existing missing-value insert) and `kilocode_users`/`organizations`. The v2 branch reads ids directly from one table, with no metadata join. |
| `usage_daily` | `usage_hourly` only | None. |
| `auto_routing_usage_hourly` | Same source helper, routing cohort | Same as `usage_hourly`, plus a join to `auto_routing_decision_v2` with the slice's window on both tables. It still takes the account-erasure lock. |
| `spend_alert_hourly` | Raw usage `created_at` range, plus `compute_usage_charge` | Union both tables. The v2 branch keys by numeric ids and maps them back to the scope keys the alert tables store, or the scope key changes in the same PR. |
| `microdollar_usage_daily` | The repair queue re-sums one owner-day from raw usage | Union both tables. Drop the FK (see [Foreign keys](#foreign-keys)). |

No rollup has to know `C`. Because writers route by `created_at`, a given hour's
rows sit in exactly one table, except around a rollback (below). Readers that
union both tables with the same window are correct either way. The empty branch
costs one index probe. Rows that arrive after an hour settles are still missed
until `rebuildUsageHourlyHour` runs, as today.

## Cutover mechanics

### Routing

A shared module in `@kilocode/web-shared` exports `C`, the first instant written
to v2. Writers choose the table from the row's `created_at`, never from the wall
clock:

| Row's `created_at` | Destination |
|---|---|
| `< C` | old `microdollar_usage` and `microdollar_usage_metadata` |
| `>= C` | `microdollar_usage_v2`, plus `auto_routing_decision_v2` for auto-routed requests |

Readers never filter by `C`. They read both tables with the requested window,
so routing can change, for example on rollback, without hiding committed rows.

That gives three properties:

- **Fixed partitions.** v2 needs partitions only from `month(C)` on, and every
  row has exactly one possible home.
- **Clean old-table end.** No old-table row has `created_at >= C`. The old
  table stops receiving writes once no sender can produce a row with
  `created_at < C`. The [age bound](#age-bound) makes that point `C + W`.
- **Simple optional copy.** Copying recent old months is a standalone-table
  load plus `ATTACH`.

`C` must be at least a day after both apps run the routing code in production.
That leaves time for 30-minute gateway functions from the previous release to
drain, and for the usage-ingest consumer to reach the new web release.

### Age bound

Some senders can deliver a record long after its `created_at`:

- Usage-ingest DLQ replays resend the original body, up to 14 days of DLQ
  retention plus about 2.3 hours of retries.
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
- **Senders.** A permanent rejection is not retried. The usage-ingest consumer
  dead-letters the message. The grader deletes the upload, so the case is
  graded again with a new `created_at`.
- **Effects.** The bound guarantees that nothing writes `created_at < C` after
  `C + W`. It also turns the pre-check window below into a complete
  deduplication guarantee: a record outside the window cannot be inserted at
  all.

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
   ), decision_ins AS (
     -- Only when the request carries an auto-routing decision.
     INSERT INTO auto_routing_decision_v2 (id, created_at, ...)
     SELECT id, created_at, ... FROM usage_ins
     ON CONFLICT (id, created_at) DO NOTHING
   )
   ...
   ```

   - It runs only after the pre-check (step 5) finds nothing. The pre-check
     runs as its own statement while the advisory lock is held.
   - `ON CONFLICT` stays as a backstop for writers that do not take the lock,
     such as seeds and tests.
   - The usage row carries the metadata columns, so metadata needs no insert of
     its own.
   - The companion `auto_routing_decision_v2` insert reads `usage_ins`, so a
     duplicate attempt inserts neither row. Its own `ON CONFLICT` is a backstop.
   - The balance update in the same statement also reads `usage_ins`.
   - The steps after the statement run only when a row was inserted: the
     daily-rollup repair enqueue, the Bouncer outbox enqueue and the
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
     omits it once `created_at - W >= C`.
   - **Benchmark replays.** These reuse the signed id, but a 15-minute
     assignment TTL and one-use admission (`benchmark-case-admission.ts`,
     `case-inference.ts`) already fence them. The pre-check is a second guard
     for them.

The old-table branch also takes the advisory lock and runs the same cross-table
pre-check. Writers on either side of `C` then cannot race each other.

### Deduplication guarantee

Today, deduplication by id is unbounded in time. With v2:

- Deduplication by `(id, created_at)` stays unbounded.
- A reused id with a different `created_at` is deduplicated within `W` either
  way.
- The age bound means nothing older can be written anyway.

Confirm `W` against every sender's retry horizon:

| Sender | Horizon |
|---|---|
| Usage-ingest DLQ replay | 14 days of DLQ retention plus about 2.3 hours of retries |
| Sales demo backdating | 30 days |
| Auto-routing classifier retries | 24 hours |
| Grader upload and settlement retries | Unbounded today, bounded by the age bound |

`services/usage-ingest/dlq-recovery.md` needs a sentence stating this
guarantee and the age bound.

### Deploy order

| Step | Runs against | Why it is safe |
|---|---|---|
| Phase 1 migration (create v2, drop the repair FK) | Previous release | It adds only new, unused tables. Dropping the FK removes a check. |
| Phase 2 release (routing code, with `C` in the future; readers union both tables) | Phase 1 schema | v2 stays empty until `C`. The readers' empty branch costs one probe. |
| `C` passes | Phase 2 release | No deploy is needed. New `created_at` values land in v2, and late ones still land in the old table. |
| Phase 5 drop migration | A release that no longer references the old tables | A drop runs only after the release that stopped reading has been promoted. That takes two deploys. |

### Rollback

- **Before `C`.** Revert the Phase 2 release. v2 is empty.
- **After `C`.** Deploy with a later `C'`.
  - Rows from `[C, C')` then go to the old table again.
  - Rows already in v2 stay there.
  - Readers union both tables, so totals stay correct.
  - The cross-table pre-check keeps deduplication exact.
  - The month-aligned invariant no longer holds for `[C, C')`. Re-establish it
    before the optional copy: move those v2 rows back, or choose the copy
    boundary after `C'`.
- **Phase 1 schema rollback.** Drop the empty v2 tables. Re-adding the FK is
  possible with `NOT VALID` and then `VALIDATE`, but only if no v2 ids were
  enqueued.

## Partition management

- **Partitions.**
  - Names: `microdollar_usage_v2_YYYY_MM` and `auto_routing_decision_v2_YYYY_MM`.
  - Bounds: UTC with an explicit `+00` offset, as in migration `0437`.
  - No default partition. One would block `DETACH PARTITION CONCURRENTLY`, and
    the cron already keeps three months ahead.
- **Creation.**
  - The Phase 1 migration creates `month(C)` and the two months after it.
  - Add both tables to `apps/web/src/lib/usage-partitions.ts`.
  - The cron runs `CREATE TABLE ... PARTITION OF`, which briefly takes
    `ACCESS EXCLUSIVE` on the parent, and today it sets no `lock_timeout`. On
    this hot table, add `SET lock_timeout` with bounded retries, or create a
    standalone table and `ATTACH PARTITION` it (`SHARE UPDATE EXCLUSIVE` on the
    parent).
- **Storage parameters.** A partitioned parent cannot hold autovacuum
  parameters, so every partition needs them at creation (`WITH (...)` in both
  the migration and the cron):
  - insert-triggered vacuum every 500,000 rows
  - `autovacuum_freeze_min_age = 0`
  - `autovacuum_vacuum_cost_delay = 20`

  Extend `schema.test.ts` to assert them on every partition.
- **Ownership.** `harden-runtime-db-roles.sql` grants by relation kind, and the
  default privileges cover the migration-created parent. Partitions the runtime
  login creates have the same ownership caveat that `usage_hourly` has today, and
  that STS Stage 2 already tracks. v2 adds no new kind of problem but doubles
  the exposure.
- **`ANALYZE`.**
  - On PostgreSQL 15, `ANALYZE` on a parent re-samples every partition, up
    to `300 × default_statistics_target` pages each, within one shared weekly
    720 s budget and a 300 s per-statement cap.
  - Phase 1 must measure both parents on staging. `auto_routing_decision_v2`
    holds only auto-routed rows, so the ledger dominates. The cost grows by one
    partition a month.
  - If it outgrows the budget, there are three options:
    - give the ledger its own cron run
    - analyze the partitions directly (autovacuum already does) and accept
      default estimates on the parent, since PostgreSQL 15 has no
      `ANALYZE ONLY`
    - rely on retention to keep the partition count bounded
  - Rollup and report readers filter by partition key, so stale parent
    statistics mostly affect joins and grouping.
- **Retention.**
  - None by default: the usage-partition cron keeps ledgers forever because
    balance recomputation needs full history.
  - Once recomputation uses checkpoints, monthly retention can be:
    1. `DETACH PARTITION CONCURRENTLY`, which cannot run inside a transaction
       block. If it is interrupted, finish it with `DETACH PARTITION ... FINALIZE`.
    2. export the partition
    3. verify row count and cost sum against the export
    4. `DROP`
  - Choosing the horizon is an open question.

## Replica-lag and lock safety

Every step follows `packages/db/AGENTS.md`.

| Step | Locks | Replica and WAL impact | Safeguard |
|---|---|---|---|
| Create the v2 parents, partitions and indexes | Only new objects | Negligible (empty tables) | First-transaction `DO` block that skips when the first object exists. Plain `CREATE INDEX` on the empty parent. |
| Drop the repair FK | `microdollar_usage_daily_repairs` and `microdollar_usage` | None | Own transaction, `SET LOCAL lock_timeout`, bounded retry, `IF EXISTS` (as `0438_drop_legacy_enkrypt_usage.sql`). |
| Monthly partition creation | `ACCESS EXCLUSIVE` on the parent, briefly | Negligible | `lock_timeout` with retry, or standalone table plus `ATTACH`. |
| `has_usage` backfill | Row locks on `kilocode_users` | Proportional to the number of users | Batches keyed by user id, sleeps between batches, watch `pg_stat_replication` replay lag, resumable. |
| Optional copy of recent months | Standalone table during load; `SHARE UPDATE EXCLUSIVE` on the parent to attach | One month of WAL per load | Throttled batches with replica-lag checks; see below. |
| Export of the old tables | None (reads on a replica, or a snapshot) | None on the primary | Export from a replica or warehouse snapshot. Verify per-month counts and sums. |
| Drop the old tables, view and indexes | `ACCESS EXCLUSIVE` on the dropped tables | Small (catalog only) | Drop dependent views first. Drop the old metadata table's five lookup foreign keys, each in its own transaction. Then drop each table in its own transaction with `lock_timeout` and `IF EXISTS`. No `CASCADE`. |

### Optional copy of recent months

Run this only if a reader needs N months of raw rows after the archive. Start
after `C + W`, so the old table is frozen. Work newest first, from `month(C) - 1`:

1. `CREATE TABLE microdollar_usage_v2_YYYY_MM (LIKE microdollar_usage_v2)` with
   the storage parameters, and the same for `auto_routing_decision_v2`.
2. Load the month with `INSERT ... SELECT` from the old usage table, left-joined
   to old metadata on `id`. Match metadata whose `created_at` is in the same
   month's window or is null; sales demo metadata has no `created_at`. Work in
   throttled `(created_at, id)` batches, resolving numeric and lookup ids, and
   load the decision columns of auto-routed rows into the companion table.
   Pause while replica replay lag is above a threshold.
3. Build the primary key and every index of the parent after loading. They
   must be equivalent to the parent's indexes, because `ATTACH` builds any
   missing one while holding `ACCESS EXCLUSIVE` on the child. Use
   `CREATE INDEX CONCURRENTLY` with the
   retry-safe pattern.
4. `ALTER TABLE ... ADD CONSTRAINT ... CHECK (created_at >= ... AND created_at <
   ...) NOT VALID`, then `VALIDATE CONSTRAINT`. The check matches the partition
   bounds exactly.
5. In one transaction:
   - attach the partition, with no scan thanks to the validated check;
   - redefine the old-table read path to exclude that month, for example with a
     `microdollar_usage_legacy` view of `WHERE created_at < <month start>` that
     all old-table reads go through;
   - drop the now-redundant `CHECK`.

   Readers then never see a month in both tables.

## Phased rollout

Each phase is one or more PRs and ends in a verifiable state.

### Phase 0: decisions and independent reader moves

These PRs change no schema:

- Answer the [open questions](#open-questions).
- Move organization `usageStats`, the profile usage chart and autocomplete
  metrics to `usage_daily`/`usage_hourly` plus the live tail.
- Bound the provider-metadata download range to about 35 days.
- Pass `created_at` with request-log detail lookups, and add `created_at`
  bounds to the code review and briefing session queries.
- Optionally, drop `idx_microdollar_usage_organization_id` and `idx_created_at`
  on the old table with `DROP INDEX CONCURRENTLY`. That cuts write cost now.

- **Verification.** Compare each moved reader's output with the raw query for sample users and organizations on staging, including the partial current day.
- **Rollback.** Revert the individual PRs.

### Phase 1: schema

One migration PR:

- Create `microdollar_usage_v2` and `auto_routing_decision_v2`, with their
  partitions from `month(C)`, storage parameters and indexes.
- Drop the repair FK in its own transaction.
- Add partition provisioning to the `usage-partition-maintenance` cron.
- Extend `schema.test.ts` with the partition key, primary key names, storage
  parameters and pruning (`EXPLAIN`).

- **Verification.** Apply on staging. Measure row bytes with `pg_column_size` and the weekly `ANALYZE` duration. Confirm that the previous release still works, since nothing writes v2.
- **Rollback.** A migration that drops the empty tables.

### Phase 2: dual-table readers and the routing writer

| PR | Content |
|---|---|
| 2a: readers | A shared source module for "usage rows in a window" and "by id" over both tables, with owner-key resolution (text user id to numeric id). Convert every reader in the inventory, all rollup builders, the sales demo reset and the scoreboard queries. |
| 2b: writer | `C` set to a sentinel far in the future. The v2 insert path, the advisory lock and the cross-table pre-check. Every post-insert effect gated on insertion. The age bound, log-only at first and then enforced. Routing for sales demo seeding and the dev route. |
| 2c: backfill | A resumable `has_usage` backfill script, run before `C`. |

- **Verification.** Unit and integration tests with rows on both sides of `C`: rollup totals; spend alerts; balance recomputation order across tables (same timestamp text format); duplicates with the same and with a different `created_at`; the old-table pre-check; an unresolved organization fails the write. On staging, set `C` in the past and compare an hour's `usage_hourly` against the raw sum of both tables.
- **Rollback.** Revert. v2 is empty in production.

### Phase 3: cutover

One PR sets `C` to the first day of a month at least a week out, and staging
goes first.

**Verification after `C`:**

- v2 receives rows, and old-table rows all have `created_at < C`.
- Per-hour `usage_hourly` totals stay continuous across `C`.
- Spend alerts fire as before.
- The `duplicate` status rate from the usage record route is unchanged.
- No `not_recorded` spike.
- A balance recomputation dry run for sample accounts produces no diff.

**Rollback:** set a later `C'` (see [Rollback](#rollback)).

### Phase 4: retire old-table dependencies

Wait until `C + W`.

- Remove the old-table pre-check branch from the writer.
- Revoke `INSERT`, `UPDATE` and `DELETE` on the old tables from runtime roles,
  so the tables are provably frozen.
  - First, every sales demo organization must have been reset at least once
    after `C + 30 days`. Its reseeded rows then all land in v2, and no demo rows
    are left in the old tables.
  - The reset's old-table delete is removed in the same PR.
- Remove the first-usage probe's old branch once every user is flagged.
- Ship balance-recomputation checkpoints, if approved.
- Optionally, copy N recent months.

- **Verification.** `pg_stat_user_tables` shows no inserts into the old tables. Recomputation with checkpoints matches full recomputation for sample accounts.
- **Rollback.** Re-grant the privileges; the code branches are revertible.

### Phase 5: archive and drop

1. Export both old tables per month to the chosen archive.
2. Verify row counts and cost sums per month against the source.
3. Remove the old-table branches from every reader, `microdollar_usage_view`
   and its by-name grant, existence check, ownership check and privilege check in
   `harden-runtime-db-roles.sql`, then deploy.
4. Ship a drop migration, following `0438_drop_legacy_enkrypt_usage.sql`. Old
   metadata has five outgoing foreign keys to lookup tables (`http_user_agent`,
   `http_ip`, `vercel_ip_city`, `vercel_ip_country`, `ja4_digest`) that the
   writer touches on every request. Drop each in its own transaction with
   `lock_timeout`, before dropping the tables.
5. Update `packages/db/AGENTS.md` and the schema comments.

- **Verification.** The archive is readable, and spot checks match. Production deploys cleanly.
- **Rollback.** Before the drop, revert the code. After the drop, restore from the archive into standalone tables. That is slow, which is why the export must be verified first.

## Open questions

1. **Raw-ledger retention.** How long must raw per-request rows stay queryable
   in PostgreSQL, and how long in the archive? Billing disputes, audit, legal
   holds and tax rules all apply. Does the archive need per-user erasure, or do
   billing-record exemptions cover it?
2. **`microdollar_usage_daily` completeness.** Was a historical backfill run,
   and do its totals match raw sums for all history? If not, balance
   recomputation cannot use it, and the checkpoint table is needed.
3. **Balance recomputation semantics.** Is a per-account checkpoint (sum and
   per-transaction baselines before horizon `H`) acceptable to the billing
   owners? Alternatively, must recomputation always replay from the first row?
4. **Archive destination.** Is it the warehouse, R2 Parquet, or both? Who owns
   it, and where is restore documented?
5. **Deduplication window and age bound `W`.** Is 35 days right? It must
   cover DLQ replay and sales demo backdating. Records older than `W` are
   rejected, including grader payloads settled late. Is that acceptable for the
   benchmark grader, or should grader settlement get its own expiry?
6. **External consumers.** Which warehouse sync or CDC reads
   `microdollar_usage*` today, including the source of the user data export
   warehouse? Does the production-only `microdollar_usage_with_metadata` view
   still have users?
7. **Profile `all` before `USAGE_HOURLY_START`.** Backfill the rollup further
   back, or redefine `all`?
8. **Organization deletion.** Are organizations ever hard-deleted while usage
   for them can still arrive? This determines whether an unresolved organization
   can fail the write forever.
9. **`ANALYZE` budget.** If the staging measurement exceeds the weekly budget,
   which mitigation is preferred?
10. **Routing candidates.** Does anyone need `routing_candidates` for longer
    than the 30-day R2 retention? If not, it moves to the R2 provider-metadata
    object and leaves PostgreSQL.
11. **Generation id retention.** Moving `message_id` to R2 limits it to 30 days
    for requests without an `api_request_log_2` row. Does any support,
    billing-dispute or provider-reconciliation process need it longer?
