# `microdollar_usage_v2`: monthly-partitioned usage ledger

Status: proposal. This document changes no schema, migration or code. It sets
the direction and the invariants; implementation details are left to the pull
requests of each phase.

## Decision

Move the inference usage ledger to one new table, `microdollar_usage_v2`. It
holds today's `microdollar_usage` and `microdollar_usage_metadata` columns in a
single row, including the auto-routing decision columns. The table is
range-partitioned by month on `created_at`, with primary key
`(id, created_at)`. The model is `enkrypt_usage_v2`.

The cutover happens first, at a hard-coded instant. The history follows in a
second step:

1. Create the empty v2 table. Monthly partitions start at the cutover month.
2. Ship writers that route each row by its `created_at`: rows before a
   cutover instant `C` go to the old tables, rows at or after it go to v2. `C`
   is 00:00 UTC on the first day of a month, set in code. Readers read both
   tables with the same window.
3. Freeze the old tables once nothing can still write to them, at `C` plus the
   deduplication window.
4. Copy the entire history from the frozen old tables into v2 with a scheduled
   job, one month at a time. A history boundary `B` in code tells readers which
   table to read for each time range, so no row is counted twice. Once `B`
   reaches the oldest month, readers read only v2.

The old tables are never deleted from. They stay in place, read-only, as the
source of the copy and as the fallback if the copy has to be rolled back.

### Earlier discussion

An
[earlier discussion of this migration](https://docs.google.com/document/d/1aWHmN11Txmx2xSulbavrVsWlmWS2FBX3soMN379-BCU/edit?tab=t.0#heading=h.bqew044lkiu5)
suggests a different strategy: dual write to both the old tables and v2,
backfill v2 from history, then switch readers over. This document does not
adopt it yet; the rest of it describes routing by `created_at` followed by a
history copy. Choosing between the two is an
[open question](#open-questions).

### Why copy all history

- **One source for readers.** Without the copy, every full-history reader and
  every reader whose window can sit anywhere in history (request logs, balance
  recomputation, admin raw usage) has to read two tables with two schemas
  forever.
- **The cutover stays small.** The copy runs against frozen tables, so it never
  races live writes or redeliveries, and it can pause at any month without
  affecting billing.
- **Load is controlled.** A throttled, replica-lag-aware job spreads the WAL of
  rewriting the ledger over days or weeks.
- **Nothing is lost.** The old tables keep every row, so the copy can be
  verified against them and redone.

### What v2 buys

- **Smaller rows and indexes.** Numeric user and organization ids, lookup ids
  for repeated text, and no obsolete columns (see
  [Schema](#schema-for-microdollar_usage_v2)).
- **One row per request.** No second tuple header, duplicated id and
  `created_at`, metadata indexes or join (see
  [One table](#one-table-for-usage-and-metadata)).
- **Cheaper vacuum and freeze.** Old months stop changing and stay frozen. Only
  the current partition needs the aggressive insert-vacuum settings that
  migrations `0384` and `0436` put on the whole table today.
- **Idempotent writes without an aborted transaction.** `ON CONFLICT DO NOTHING`
  replaces "raise a unique violation, then look the row up".

## Constraints from the current system

| Fact | Where | Consequence |
|---|---|---|
| Production runs PostgreSQL 15. Dev runs 18 and CI runs 16. | `services/sts/README.md`, `.github/workflows/ci.yml`, `dev/docker-compose.yml` | No `ANALYZE ONLY`, and tests can pass on features production lacks, so check DDL against 15. |
| Migrations run before the new code is promoted. Web and gateway promote separately. | `.github/workflows/deploy-production.yml` | Every migration must work with the previous release. The writer switch cannot be a migration. |
| Gateway functions run for up to 30 minutes, and both apps contain a writer. | `apps/ai-gateway/src/app/api/v1/[...path]/route.ts`, `packages/web-shared/AGENTS.md` | Both apps must run the routing code well before `C`. |
| `created_at` is set once in `toInsertableDbUsageRecord` and reused on redelivery. | `processUsage.ts` | A redelivery conflicts on the v2 primary key. |
| Some ids are reused with a new `created_at`: grader uploads (id derived from the graded case) and benchmark replays. | `services/auto-routing-benchmark/src/grader-usage.ts`, `packages/web-shared/src/lib/ai-gateway/handlers/llm-proxy.ts` | `(id, created_at)` alone would bill these twice. Today the id-only primary key catches them. |
| Redeliveries can carry a `created_at` days old: queue retries, a 4-day source retention, and 14-day DLQs that replay unchanged bodies. Sales demo seeding backdates rows up to 30 days. | `services/usage-ingest/`, `apps/web/src/lib/organizations/sales-demo-usage.ts` | Old-table rows keep arriving for weeks after `C` unless an age bound stops them. |
| Current usage ids are UUIDv7, minted at request start; older rows have random v4 ids (`gen_random_uuid()`), and sales demo and grader ids carry no usable time. | `packages/worker-utils/src/usage-id.ts`, `packages/db/src/schema.ts` | Lookups pass the stored `created_at` where they have it and keep an id-only fallback. |
| `microdollar_usage_metadata.created_at` is nullable; sales demo metadata rows lack it. | `packages/db/src/schema.ts` | The copy takes `created_at` from the usage row and joins metadata by id. |
| The `usage-partition-maintenance` cron creates monthly partitions ahead, with no default partition. | `apps/web/src/lib/usage-partitions.ts` | Add v2 to that cron. |
| Partitioned parents are analyzed weekly within one shared time budget. | `apps/web/src/lib/analyze-partitioned-tables.ts` | v2, including its historic months, has to fit that budget. |
| Organizations are soft-deleted (`deleted_at`). Only a dev route and a local script hard-delete them. | `packages/db/src/schema.ts` | An organization id on a usage row always resolves to a numeric id. |

## Schema for `microdollar_usage_v2`

A change is in only if its value is clear.

| Change | Decision | Rationale |
|---|---|---|
| `user_numeric_id integer` instead of text `kilo_user_id` | **Yes** | The text id averages about 28 bytes and compares with a locale-aware collation. The numeric id shrinks the user and rollup indexes substantially. Rollups already key on it. |
| `organization_numeric_id integer` instead of uuid `organization_id` | **Yes** | Saves 12 bytes per organization row in the heap and two indexes. Null still means personal usage. |
| Lookup ids for `model`, `requested_model`, `provider`, `inference_provider` and `project_id` | **Yes** | The values repeat heavily, and the rollup already maps them to `usage_model`, `usage_provider` and `usage_project`. Storing ids moves that mapping into the writer. |
| `session_id` and `parent_session_id` as `usage_session` ids | **Yes** | A large minority of rows carry a session id of about 30 bytes. Same convention as `enkrypt_usage_v2`. |
| Merge the metadata columns into the same row | **Yes** | See [One table](#one-table-for-usage-and-metadata). |
| Keep the auto-routing decision columns in the row | **Yes** | See [Auto-routing decision columns](#auto-routing-decision-columns). |
| Keep the abuse-investigation signals (IP, location, JA4, user agent, request shape) in the row | **Yes** | They stay available for investigations beyond the 30-day R2 retention. |
| Keep `client_request_id` | **Yes** | Reserved for turn matching (T12; see `apps/web/src/lib/usage-analytics/README.md`). Null on almost every row, so nearly free. |
| Leave out `cache_discount` | **Yes** | Obsolete and never written. The old table keeps it because objects outside the migrations depend on it. |
| Move `machine_id` to the per-request R2 record | **Pending** | Nothing in the repository reads it, and it is the widest remaining text column. It waits on [external consumers](#open-questions). |
| Token columns as `integer` | **No** | The wire contract allows any safe integer, so a malformed provider report would make a billable row fail to insert. |
| Foreign keys from or to the ledger | **No** | Ids are logical references, as in `usage_hourly` and `enkrypt_usage_v2`, so an insert does no extra lookups. |

Core columns come first, widest alignment first, as in `enkrypt_usage_v2`, then
today's metadata columns, with the auto-routing decision columns at the end.
Columns added later go at the end of the physical row. Measure today's row
sizes with `pg_column_size` on a replica before the schema PR.

Anonymous usage gets a null `user_numeric_id`; its IP stays in `http_ip_id`. No
reader filters ledger rows by an anonymous id.

An organization id that does not resolve fails the write, which retries, as in
`recordEnkryptUsageLocally`. It is never stored as null, which would turn
organization usage into personal usage.

### Indexes

Derived from the [inventory](#inventory), declared on the parent:

| Index | Serves |
|---|---|
| PK `(id, created_at)` | Idempotent insert, id lookups, the deduplication pre-check. |
| `(user_numeric_id, created_at)` | Balance recomputation, personal request logs, Kilo Pass period usage, `hasGatewayUsage`, the first-usage probe. |
| `(organization_numeric_id, created_at)`, partial on non-null | Organization request logs and summaries, organization balance recomputation, sales demo reset. |
| `(created_at, user_numeric_id, organization_numeric_id, cost)` | Index-only spend-alert sweep, rollup time slices, `/api/up`. |
| Session id, partial on non-null | Session filters: request logs, code review billing, briefing reconciliation, provider-metadata download, scoreboard. |

Five indexes instead of today's nine across both tables.

### One table for usage and metadata

Every metadata row is written with its usage row, with the same id and
`created_at`, so v2 stores them as one row:

- **Joins.** PostgreSQL cannot prune a join of two partitioned tables on `id`
  alone; it probes every partition of the other side. The rollup source,
  request logs, code review summary, briefing reconciliation, benchmark profile
  and scoreboard join today. On one table, none of them needs to.
- **Column placement.** Features add columns often. With one table, no column
  has to pick a side, and none has to move later.
- **Writes and storage.** One heap tuple and one primary key per request.
- **Simpler edge cases.** The sales demo path that matches metadata by id alone
  disappears.

The cost is a wider row for readers that need only core columns. The hottest,
the spend-alert sweep, is index-only. The others fetch one scattered tuple per
row either way.

### Auto-routing decision columns

22 metadata columns hold the auto-routing decision, filled on roughly 1% of
rows. All of them except `routing_candidates` stay in the row: they are small
smallints, integers and booleans, about 60 to 100 bytes on a decided request
and a few bytes of null bits elsewhere. That is cheaper than a companion table,
which would add a second insert, a second partitioned table and a join.

**Rule.** Small typed scalars go in the row. Lists, JSON and other large values
go elsewhere.

**Candidates.** `routing_candidates` is the only large value: about 1.3 KB on
under 1% of rows, with no reader in PostgreSQL. Where it goes depends on the
retention the auto-routing visibility work needs:

| Option | When it applies |
|---|---|
| The existing per-request R2 record (AI provider metadata bucket) | Up to its 30-day lifecycle, read one request at a time. Best effort, written after the response. |
| A new R2 bucket with a matching lifecycle | Longer retention, read one request at a time. |
| A narrow partitioned table keyed by `(id, created_at)` | Longer retention where a table is worth its cost, or when candidates must be queried with SQL. Written with the ledger row, never lost, but it needs its own partitions, `ANALYZE` budget and joins. |

The R2 options need a candidates field in the per-request record, captured by
the `llm-proxy` handler, and read by the request-log detail view. Whether
`routing_candidate_count` stays in the row, so counts outlive the chosen
retention, is also open. Both are [open questions](#open-questions).

The history copy does not move historic candidates. They stay in the old
metadata table, unless the table option is chosen, in which case the copy fills
it as well.

## Inventory

History tiers: **Recent** (minutes to hours), **Bounded** (a fixed window of 1
to 90 days), **Period** (user-chosen, up to "all"), **Full** (all history).

### Writers

| Writer | Location | Plan |
|---|---|---|
| Usage writer (`insertUsageRecord`) | `packages/web-shared/src/lib/ai-gateway/processUsage.ts` | Route by `created_at` (see [Writer](#writer)). Callers: the gateway (direct and SFO handoff), `/api/internal/usage/record` (usage-ingest consumer, auto-routing classifier, benchmark grader), the admin dev insert route, `apps/web/src/scripts/usage/benchmark-worker.ts`. |
| Sales demo seeding | `apps/web/src/lib/organizations/sales-demo-usage.ts` | Route by `created_at`; one v2 row per usage. |
| Sales demo reset | `apps/web/src/lib/organizations/sales-demo.ts` (`sales-demo-reset` cron) | Delete from both tables until Phase 4. |
| Dev consume credits | `apps/web/src/app/api/dev/consume-credits/route.ts` | Write v2. |
| Local seeds and scripts | `dev/seed/`, `apps/web/src/scripts/db/seed-fake-usage-for-org.ts`, `apps/web/src/scripts/usage/` | Switch to v2 in Phase 2. |
| Test helper | `packages/web-shared/src/tests/helpers/microdollar-usage.helper.ts` | Parameterize by table during the transition. |

Enkrypt and Exa write their own ledgers; kiloclaw, the container usage meter
and the usage-ingest, auto-routing and benchmark services do not write this
one directly.

### Readers

"Both tables" below means the shared source module's two branches. From Phase
5 on, the module splits them at the [history boundary](#history-boundary) `B`;
once the copy finishes, readers read only v2.

| Reader | Location | Tier | Plan |
|---|---|---|---|
| Duplicate lookup `findAlreadyRecordedUsage` | `processUsage.ts` | Full (by id) | Replaced by the pre-check and `ON CONFLICT`. |
| First-usage probe | `processUsage.ts` | Full (existence) | Relies on `kilocode_users.has_usage`, which only personal writes set and older accounts lack. Backfill it before `C`, read both tables until the old tables are frozen, backfill once more, then read v2 only. |
| `hasGatewayUsage` | `apps/web/src/routers/user-router.ts` | Full (existence) | Counts usage in any scope, which `has_usage` does not track. Read both tables (one index probe each), then v2 only. |
| Spend-alert sweep and compute backfill | `apps/web/src/lib/spend-alerts/` (`dispatch-spend-alerts`) | Recent, 30 d backfill | Both tables, each index-only. |
| `usage_hourly` and `auto_routing_usage_hourly` builders | `apps/web/src/lib/usage-hourly-rollup.ts`, `auto-routing-usage-hourly-rollup.ts`, via `usage-analytics/request-source.ts` | Recent, backfill by slice | The source helper emits rows from both tables (see [Rollups](#rollups)). |
| Usage analytics live rows and sales demo reads | `apps/web/src/lib/usage-analytics/query.ts`, `auto-routing-analytics/task-row-source.ts` | Recent; longer for sales demos | Same source helper. |
| Organization AI adoption interactions | `apps/web/src/lib/organizations/ai-adoption-interactions.ts`, `packages/web-shared/src/lib/organizations/organization-usage.ts` | Recent | Both tables. |
| `/api/up` | `apps/web/src/app/api/up/route.ts` | Recent | Both tables, then v2 only. |
| Auto-routing benchmark production profile | `apps/web/src/app/api/internal/auto-routing-benchmark/production-profile/route.ts` | Recent | Both tables. |
| Request log list and details | `apps/web/src/lib/request-logs/` | Bounded window at any start; details by id | Both tables. Details pass the row's exact `created_at`, with an id-only fallback. |
| Enkrypt request details | `apps/web/src/routers/organizations/organization-request-logs-router.ts` | By id | Bounded by the Enkrypt row's `created_at`, with the id-only fallback. |
| Benchmark usage receipts | `packages/web-shared/src/lib/ai-gateway/handlers/benchmark-usage-receipts.ts` | Recent, by id | Bounded by the v7 id timestamp. |
| Code review billing summary | `apps/web/src/lib/code-reviews/db/code-reviews.ts` | Bounded | Both tables, with `created_at` bounds added. |
| Agent briefing charge reconciliation | `apps/web/src/lib/agent-briefing/summary.ts` | Unbounded in SQL | Add a `created_at` bound, then both tables. |
| Organization usage summary, Kilo Pass period usage (user and admin) | `apps/web/src/lib/organizations/organization-usage-summary.ts`, `apps/web/src/routers/kilo-pass-router.ts`, `apps/web/src/lib/kilo-pass/admin-period-usage.ts` | Bounded | Rollups where they already use them; raw parts read both tables. |
| Balance recomputation (user and organization) | `apps/web/src/lib/user/recompute-balances.ts`, `apps/web/src/lib/recomputeOrganizationBalances.ts` | **Full**, row order | Merge both tables in `created_at` order, with the same timestamp text format. |
| Admin raw usage (`microdollar_usage_view`) | `apps/web/src/app/admin/api/users/heuristic-analysis/raw/route.ts` | Period, up to **full** | Replace the view with a two-table query; then retire the view and its handling in `services/sts/sql/harden-runtime-db-roles.sql`. |
| Admin provider-metadata download | `apps/web/src/app/admin/api/provider-metadata/download/route.ts` | **Full** in SQL | Bound to the 30-day R2 lifecycle plus a margin, then both tables. |
| Benchmark scoreboard | `services/auto-routing-benchmark/src/scoreboard/production.ts`, `services/auto-routing-benchmark/scripts/scoreboard-prod.ts` | Bounded | Both tables. |
| One-off scripts | `apps/web/src/scripts/` | Historic | Leave as is, on the old tables. |
| User data export | `services/user-data-export/` | Full | Reads the warehouse. The sync that loads it must read v2 before `C`. |
| Outside the repo | A logical-replication publication over both tables, a production-only view, PostHog saved queries | n/a | Confirm with the owners, including whoever owns the data warehouse, whether they are still used; switch them to v2 before `C` or retire them. |

The profile usage chart, the Kilo Pass 3-month average, the admin grouped
heuristic analysis and the autocomplete November check read only rollups.

`softDeleteUser` keeps ledger rows as billing records. v2 stores no new PII.

## Rollups

| Rollup | Effect |
|---|---|
| `usage_hourly`, `auto_routing_usage_hourly` | The request-source helper emits rows from both tables. The v2 branch reads lookup ids directly, with no metadata join, and keeps the builders' filters. |
| `usage_daily` | None; built from `usage_hourly`. |
| `spend_alert_hourly` | Both tables; the v2 branch maps numeric ids back to the stored scope keys, or the scope key changes in the same PR. |

No rollup has to know `C`: a given hour's rows sit in one table, and readers
that read both with the same window are correct either way. During the history
copy, the helper applies `B` like every other reader. The copy does not touch
built hours; sample historic hours are rebuilt from v2 and compared before `B`
moves past them.

## Cutover

### Routing

A shared module exports `C`. Writers choose the table from the row's
`created_at`, never from the wall clock. Readers never filter by `C`, so routing
can change, for example on rollback, without hiding committed rows. No
old-table row has `created_at >= C`, and the old tables stop receiving writes
once no sender can produce a row before `C`.

`C` must be at least a day after both apps run the routing code, so
long-running gateway functions and the usage-ingest consumer have moved to the
new release.

### Age bound

The writer rejects a record whose `created_at` is older than a window `W`
(proposed: 35 days) or in the future, with a permanent outcome that senders do
not retry. It ships log-only first and is enforced before `C`. The usage
contract and every sender (the SFO handoff, the usage-ingest consumer and the
grader) need to handle the new outcome before enforcement. With the bound,
nothing writes the old tables after `C + W`.

### Writer

The v2 write keeps today's single statement and adds:

- a per-id advisory lock, because concurrent attempts for one id happen;
- a pre-check for the same id within `W` of the row's `created_at`, in v2 and,
  near `C`, in the old tables, counted as a duplicate only when the owner
  matches;
- `ON CONFLICT (id, created_at) DO NOTHING` as the backstop;
- every effect after the insert (balance, outbox, organization usage) gated on
  a row having been inserted.

Lookup ids are resolved before the insert in a fixed order, as
`recordEnkryptUsageLocally` does. The old-table write takes the same lock and
pre-check, so writers on either side of `C` cannot race. The old-table branch
of the pre-check stays until `C + 2W`.

### Deduplication guarantee

Deduplication by `(id, created_at)` stays unbounded, and a reused id with a
different `created_at` is caught within `W`. Redeliveries carry their original
`created_at`, so the age bound makes that complete for them.

Grader regrades are the exception: after an ambiguous write, the case is graded
again with the current time and the same derived id. A regrade more than `W`
later would be billed again, where today's id-only key catches it. Options are a
stable timestamp per case, or an unbounded id probe for grader records, which
are rare ([open question 1](#open-questions)).

### Rollback

- **Before `C`.** Revert. v2 is empty.
- **After `C`.** Deploy a later `C'`. Rows in `[C, C')` then go to the old
  tables again, rows already in v2 stay there, and readers still read both.
  Those months then hold rows in both tables with disjoint ids; the history
  copy handles them first (see [Split months](#split-months)).

## History copy

After the old tables are frozen, a scheduled job copies every old-table row
into v2. The old tables are not changed, so they remain the reference for
verification and the fallback for rollback.

### History boundary

Once a month is copied, its rows exist in both tables. A second constant in the
shared module, `B`, splits every reader query: `created_at < B` from the old
tables, `created_at >= B` from v2.

- `B` starts at `month(C)`. A month is loaded and attached while it sits below
  `B`, so readers do not see it in v2 yet. Once it is verified, a deploy lowers
  `B` past it.
- `B` is a constant in the deployed code, so each query reads both branches
  with one value. Between two releases with different values, the months in
  between exist in both tables, so each query still counts every row once.
- By-id reads take an old-table match only below `B` and a v2 match only from
  `B`.
- Readers keep their own endpoint rules (some windows include their end), so a
  window ending exactly at `B` still reads v2.
- When `B` reaches the oldest month, the old branch and `B` are removed.

Before the copy starts, readers have no `B`, which is correct because no row
exists in both tables yet.

**Barriers.** No reader without `B` may still be serving, including the
standalone scoreboard script, when the first month is attached. Before `B` is
lowered past a month, every serving replica has replayed its attach. Before a
month is detached, readers with a lower `B` have drained.

Consumers that query v2 directly, outside the shared module, see attached
months immediately and must read only `created_at >= B` until the copy
finishes. Attaching a loaded table does not emit its rows to logical
replication.

### Split months

After a rollback, the months in `[C, C')` hold v2 originals and old rows. They
are copied first, into the existing v2 partitions, while readers skip old rows
that already exist in v2. After verification against a baseline of the v2
originals, `B` is set to `month(C)`. These partitions also hold live rows, so
they are never detached; undoing the copy deletes only the copied rows.

### The copy job

A cron in `apps/web`, like `usage-hourly-rollup`:

- It runs every few minutes, with a time budget well below its maximum
  duration, and starts a step only when it fits comfortably. The next run
  continues.
- The Redis run lock keeps runs apart; if Redis is unreachable, the run is
  skipped.
- Its progress lives in a small table, committed with each step's work, so
  runs resume where the last one stopped. The table also holds a switch, off
  by default, to pause the job without a deploy.
- It does nothing while replica lag is high.
- Months go newest first. Each is created as a standalone table with v2's
  indexes and a `CHECK` matching the partition bound, loaded in small batches,
  frozen and analyzed, verified, and then attached. The matching indexes and
  `CHECK` let the attach skip its scan and index builds. A sorted index build
  after loading would write less WAL, but it cannot be split into steps that
  fit a run.
- It stops at the attach. Lowering `B` stays a deploy.

### Mapping old rows

The copy maps owners and dimensions as the rollup source does: users missing
from `kilocode_users` and anonymous usage get a null user, and text values
become lookup ids capped like the rollup's. For values the rollup does not
read, such as sessions and the anonymous IP, it follows the live writer's
rules. `created_at` comes from the usage row. `cache_discount` is dropped, and
historic `routing_candidates` stay in the old metadata table. The old tables
keep the original values.

Before loading a month, the job counts rows whose organization does not
resolve, and rows whose metadata timestamp differs from the usage row's. Both
are expected to be zero or explained.

### Verification and rollback

Before attaching, each month is compared with the old tables per day: row
counts, cost and token sums, checksums over ids and over resolved lookup
values, and sample per-owner sums. After attaching, and before `B` moves, the
month must prune correctly, be replayed on every replica, and rebuild sample
hours identically. Any difference blocks the month.

A month not yet below `B` is detached and dropped. A month already past `B` is
first hidden again by a deploy that raises `B`. The old tables never change, so
a rollback loses nothing.

## Partition management

- **Partitions.** `microdollar_usage_v2_YYYY_MM`, UTC bounds as in migration
  `0437`, no default partition.
- **Creation.** The schema migration and the `usage-partition-maintenance`
  cron create months from a floor, the planned first v2 month, onward, with a
  short lock timeout. Historic months come only from the copy job.
- **Storage parameters.** Every partition gets the insert-vacuum and freeze
  settings at creation, since a partitioned parent cannot hold them.
  `schema.test.ts` asserts them.
- **`ANALYZE`.** On PostgreSQL 15, analyzing the parent re-samples every
  partition, and historic months add one capped sample each. Estimate the cost
  before the schema PR and again before the copy. If it outgrows the weekly
  budget, give the ledger its own run or analyze only the partitions.
- **Retention.** None, like the other usage ledgers.

## Replica-lag and lock safety

Every step follows `packages/db/AGENTS.md`:

- Creating v2 touches only new objects.
- Partition creation and attach take brief locks on the parent, under a short
  lock timeout with retries.
- Backfills (`has_usage`) and the history copy run in small batches, pause on
  replica lag, and resume after a stop.
- Detaching a copied month during a rollback briefly blocks v2 writes in its
  final phase, so it runs at low traffic.

## Phased rollout

Each phase is one or more PRs and ends in a verifiable state. The PRs settle the
details this document leaves open.

### Phase 0: decisions and query bounds

Answer the [open questions](#open-questions). Bound the provider-metadata
download range, pass `created_at` with request-log detail lookups, and bound
the code review and briefing session queries.

- **Verification.** Query plans on a replica.
- **Rollback.** Revert.

### Phase 1: schema

Create `microdollar_usage_v2` with its first partitions and indexes, add it to
the partition cron, and add a CI job that runs the schema tests on PostgreSQL
15.

- **Verification.** The previous release still works; the first weekly
  `ANALYZE` fits its budget.
- **Rollback.** Drop the empty table.

### Phase 2: dual-table readers and the routing writer

The shared source module and every reader on it; the v2 write path with `C`
far in the future; the age bound and its sender handling; the first
`has_usage` backfill.

- **Verification.** Tests with rows on both sides of `C`, including rollup
  totals, spend alerts, balance recomputation order and duplicates.
- **Rollback.** Revert; v2 is empty.

### Phase 3: cutover

Set `C` to the first day of a month at least a week out.

- **Verification.** v2 receives rows; hourly totals, spend alerts, duplicate
  rates and sample balance recomputations are unchanged.
- **Rollback.** A later `C'`.

### Phase 4: retire old-table dependencies

After `C + W`: remove the sales demo reset's old-table delete once every live
demo organization has been reset into v2; confirm the old tables are frozen by
their write counters and row counts on the primary staying unchanged for a
week; rerun the `has_usage` backfill and drop the probe's old branch; at
`C + 2W`, drop the old-table pre-check.

- **Rollback.** The code branches are revertible.

### Phase 5: history copy

Add `B` to the shared module; ship the copy job; lower `B` month by month;
finally remove the old branch.

- **Verification.** The per-month checks, unchanged sums and sample balance
  recomputations after each `B` move, replica lag and the `ANALYZE` budget.
- **Rollback.** Raise `B`, then detach the copied months.

## Open questions

1. **Deduplication window and age bound `W`.** Is 35 days right, including for
   late grader settlements? Which fix for grader regrades beyond `W`?
2. **Strategy.** Routing by `created_at` followed by a history copy, as this
   document describes, or dual write, backfill and switchover, as the
   [earlier discussion](#earlier-discussion) suggests?
3. **External consumers.** Are the logical-replication feed and the
   production-only view still used, and what loads the warehouse behind the
   user data export? This needs to be coordinated with whoever owns the data
   warehouse. The answer decides whether `machine_id` can move to R2 and which
   consumers must switch to v2.
4. **`ANALYZE` budget.** If the estimate exceeds the weekly budget, which
   mitigation is preferred?
5. **Routing candidates.** What retention does the auto-routing visibility work
   need, and which of the [candidate options](#auto-routing-decision-columns)
   fits it? Should `routing_candidate_count` stay in the row?
