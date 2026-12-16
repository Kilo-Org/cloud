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

The migration uses dual write, backfill and switchover, as an
[earlier discussion of this migration](https://docs.google.com/document/d/1aWHmN11Txmx2xSulbavrVsWlmWS2FBX3soMN379-BCU/edit?tab=t.0#heading=h.bqew044lkiu5)
suggests:

1. **Create** the empty v2 table, with a partition for every month from the
   oldest old-table month onward.
2. **Dual write.** Every writer writes each row to the old tables and to v2 in
   the same statement. Readers keep reading the old tables, which stay
   complete.
3. **Backfill.** A scheduled job copies every older row into v2. Rows that are
   already there are skipped.
4. **Switch readers** to v2 one at a time, once the backfill is verified. Each
   switch can be undone by switching back, because the old tables are still
   complete.
5. **Stop writing the old tables** once every reader runs on v2. From then on
   v2 is the only ledger.

After step 5 the old tables stay in place, read-only; no rows are removed from
them.

An [alternative](#alternative-hard-coded-cutover) is a hard-coded cutover date
followed by a history copy. It is worth revisiting if the storage taken by
writing every row twice during the transition is a concern.

### Why dual write

- **Readers never read two tables.** They read the old tables until v2 is
  complete, then v2. No reader needs to merge tables or know where one table
  ends and the other begins.
- **Verifiable before switching.** While both tables are complete, a reader's
  result on v2 can be compared with its result on the old tables.
- **Cheap rollback.** Until the old writes stop, any reader can switch back.
- **No hard-coded instant.** Writers do not route rows by time, so deploy
  timing, late redeliveries and backdated rows need no special handling.
- **Deduplication stays as it is during the transition.** The old table's
  id-only primary key keeps catching reused ids.

The cost is a second insert per billed request, in the billing transaction,
for the duration of the dual write and backfill (see
[Dual write](#dual-write)).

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
| Migrations run before the new code is promoted. Web and gateway promote separately. | `.github/workflows/deploy-production.yml` | Every migration must work with the previous release. |
| Gateway functions run for up to 30 minutes, and both apps contain a writer. | `apps/ai-gateway/src/app/api/v1/[...path]/route.ts`, `packages/web-shared/AGENTS.md` | Old-release instances keep writing only the old tables for a while after the dual write ships. The backfill starts after they are gone. |
| `created_at` is set once in `toInsertableDbUsageRecord` and reused on redelivery. | `processUsage.ts` | A redelivery conflicts on the v2 primary key. |
| Some ids are reused with a new `created_at`: grader uploads (id derived from the graded case) and benchmark replays. | `services/auto-routing-benchmark/src/grader-usage.ts`, `packages/web-shared/src/lib/ai-gateway/handlers/llm-proxy.ts` | Once v2 is the only ledger, `(id, created_at)` alone would bill these twice. Today the id-only primary key catches them. |
| Redeliveries can carry a `created_at` days old, and sales demo seeding backdates rows up to 30 days. | `services/usage-ingest/`, `apps/web/src/lib/organizations/sales-demo-usage.ts` | Every month needs a v2 partition from the start, so a late row always has somewhere to go. |
| Current usage ids are UUIDv7; older rows have random v4 ids (`gen_random_uuid()`), and sales demo and grader ids carry no usable time. | `packages/worker-utils/src/usage-id.ts`, `packages/db/src/schema.ts` | Lookups pass the stored `created_at` where they have it and keep an id-only fallback. |
| `microdollar_usage_metadata.created_at` is nullable; sales demo metadata rows lack it. | `packages/db/src/schema.ts` | v2 takes `created_at` from the usage row, and the backfill joins metadata by id. |
| The only production delete is the sales demo reset; nothing updates ledger rows. | `apps/web/src/lib/organizations/sales-demo.ts` | During dual write, the reset deletes from both tables. The backfill skips the organizations the reset still covers, which reseeding fills. |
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
| Keep `machine_id` and the abuse-investigation signals (IP, location, JA4, user agent, request shape) in the row | **Yes** | They stay available beyond the 30-day R2 retention. The admin raw-usage view returns them today. |
| Keep `client_request_id` | **Yes** | Reserved for turn matching (T12; see `apps/web/src/lib/usage-analytics/README.md`). Null on almost every row, so nearly free. |
| Leave out `cache_discount` | **Yes** | Obsolete and never written. The old table keeps it because objects outside the migrations depend on it. The admin raw-usage view's replacement returns null for it. |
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

Each metadata row is written with its usage row and the same id, so v2 stores
them as one row, with the usage row's `created_at`:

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

Historic candidates are not backfilled to R2. They stay in the old metadata
table, unless the table option is chosen, in which case the backfill fills it
as well.

## Inventory

History tiers: **Recent** (minutes to hours), **Bounded** (a fixed window of 1
to 90 days), **Period** (user-chosen, up to "all"), **Full** (all history).

### Writers

| Writer | Location | Plan |
|---|---|---|
| Usage writer (`insertUsageRecord`) | `packages/web-shared/src/lib/ai-gateway/processUsage.ts` | Dual write, then v2 only (see [Dual write](#dual-write) and [Stopping the old writes](#stopping-the-old-writes)). Callers: the gateway (direct and SFO handoff), `/api/internal/usage/record` (usage-ingest consumer, auto-routing classifier, benchmark grader), the admin dev insert route, `apps/web/src/scripts/usage/benchmark-worker.ts`. |
| Sales demo seeding | `apps/web/src/lib/organizations/sales-demo-usage.ts` | Dual write, then v2 only. |
| Sales demo reset | `apps/web/src/lib/organizations/sales-demo.ts` (`sales-demo-reset` cron) | Delete from both tables during dual write, then v2 only. |
| Dev consume credits | `apps/web/src/app/api/dev/consume-credits/route.ts` | Dual write, then v2 only. |
| Local seeds and scripts | `dev/seed/`, `apps/web/src/scripts/db/seed-fake-usage-for-org.ts`, `apps/web/src/scripts/usage/` | Write both tables during dual write, then v2 only. |
| Test helper | `packages/web-shared/src/tests/helpers/microdollar-usage.helper.ts` | Parameterize by table during the transition. |

Enkrypt and Exa write their own ledgers; kiloclaw, the container usage meter
and the usage-ingest, auto-routing and benchmark services do not write this
one directly.

### Readers

Every reader below keeps reading the old tables until the backfill is
verified, then switches to v2 behind its own flag (see
[Switching readers](#switching-readers)). The plan column lists what else
changes.

| Reader | Location | Tier | Plan |
|---|---|---|---|
| Duplicate lookup `findAlreadyRecordedUsage` | `processUsage.ts` | Full (by id) | Unchanged during dual write; replaced by the v2 pre-check and `ON CONFLICT` afterwards. |
| First-usage probe | `processUsage.ts` | Full (existence) | Probes v2 once switched. |
| `hasGatewayUsage` | `apps/web/src/routers/user-router.ts` | Full (existence) | Counts usage in any scope; probes v2 once switched. |
| Spend-alert sweep and compute backfill | `apps/web/src/lib/spend-alerts/` (`dispatch-spend-alerts`) | Recent, 30 d backfill | Index-only on v2; numeric ids map back to the stored scope keys, or the scope key changes. |
| `usage_hourly` and `auto_routing_usage_hourly` builders | `apps/web/src/lib/usage-hourly-rollup.ts`, `auto-routing-usage-hourly-rollup.ts`, via `usage-analytics/request-source.ts` | Recent, backfill by slice | The v2 source reads lookup ids directly, with no metadata join (see [Rollups](#rollups)). |
| Usage analytics live rows and sales demo reads | `apps/web/src/lib/usage-analytics/query.ts`, `auto-routing-analytics/task-row-source.ts` | Recent; longer for sales demos | Same source helper. |
| Organization AI adoption interactions | `apps/web/src/lib/organizations/ai-adoption-interactions.ts`, `packages/web-shared/src/lib/organizations/organization-usage.ts` | Recent tail; the full requested range for sales demos | Switch. |
| `/api/up` | `apps/web/src/app/api/up/route.ts` | Recent | Switch. |
| Auto-routing benchmark production profile | `apps/web/src/app/api/internal/auto-routing-benchmark/production-profile/route.ts` | Recent | Switch. |
| Request log list and details | `apps/web/src/lib/request-logs/` | Bounded window at any start; details by id | Details pass the row's exact `created_at`, with an id-only fallback. |
| Enkrypt request details | `apps/web/src/routers/organizations/organization-request-logs-router.ts` | By id | Bounded by the Enkrypt row's `created_at`, with the id-only fallback. |
| Benchmark usage receipts | `packages/web-shared/src/lib/ai-gateway/handlers/benchmark-usage-receipts.ts` | Recent, by id | Bounded by the v7 id timestamp. |
| Code review billing summary | `apps/web/src/lib/code-reviews/db/code-reviews.ts` | Bounded | Add `created_at` bounds. |
| Agent briefing charge reconciliation | `apps/web/src/lib/agent-briefing/summary.ts` | Unbounded in SQL | Add a `created_at` bound. |
| Organization usage summary, Kilo Pass period usage (user and admin) | `apps/web/src/lib/organizations/organization-usage-summary.ts`, `apps/web/src/routers/kilo-pass-router.ts`, `apps/web/src/lib/kilo-pass/admin-period-usage.ts` | Bounded | Rollups where they already use them; raw parts switch. |
| Balance recomputation (user and organization) | `apps/web/src/lib/user/recompute-balances.ts`, `apps/web/src/lib/recomputeOrganizationBalances.ts` | **Full**, row order | Switch; v2 holds the full history. |
| Admin raw usage (`microdollar_usage_view`) | `apps/web/src/app/admin/api/users/heuristic-analysis/raw/route.ts` | Period, up to **full** | Replace the view with a v2 query returning the same fields; then retire the view and its handling in `services/sts/sql/harden-runtime-db-roles.sql`. |
| Admin provider-metadata download | `apps/web/src/app/admin/api/provider-metadata/download/route.ts` | **Full** in SQL | Bound to the 30-day R2 lifecycle plus a margin, so it prunes. |
| Benchmark scoreboard | `services/auto-routing-benchmark/src/scoreboard/production.ts`, `services/auto-routing-benchmark/scripts/scoreboard-prod.ts` | Bounded | Switch. |
| One-off scripts | `apps/web/src/scripts/d2025-08-22_grant-sonic-usage-compensation.ts`, `apps/web/src/scripts/usage/analyze-usage-metadata.ts` | Historic | Leave as is, on the old tables. |
| User data export | `services/user-data-export/` | Full | Reads the warehouse. The sync that loads it must read v2 before the old writes stop. |
| Outside the repo | A logical-replication publication over both tables, a production-only view, PostHog saved queries | n/a | Confirm with the owners, including whoever owns the data warehouse, whether they are still used; switch them to v2 before the old writes stop, or retire them. |

The profile usage chart, the Kilo Pass 3-month average, the admin grouped
heuristic analysis and the autocomplete November check read only rollups.

`softDeleteUser` keeps ledger rows as billing records. v2 stores no new PII.

## Rollups

| Rollup | Effect |
|---|---|
| `usage_hourly`, `auto_routing_usage_hourly` | The builders switch to a v2 source that reads lookup ids directly, with no metadata join, and keeps the builders' filters. |
| `usage_daily` | None; built from `usage_hourly`. |
| `spend_alert_hourly` | Switches with the spend-alert sweep. |

Built hours keep their values. Before a builder switches, sample hours are
rebuilt from both sources and compared.

## Dual write

- **One statement.** The writer adds the v2 insert to today's statement,
  gated on the old insert, so both rows commit or neither does. Today the
  metadata lookups are upserted inside that statement. The new model, provider
  and project lookups can be resolved there too, or in separate statements
  before it, as `recordEnkryptUsageLocally` does, if lock order requires it,
  at the cost of extra round trips. Phase 2 settles this and measures it.
- **Deduplication.** The old table's id-only primary key keeps deciding
  duplicates, exactly as today. A duplicate writes neither row.
- **Every month has a partition.** v2 has partitions for all of history, so a
  redelivery or a backdated sales demo row is written to v2 like any other.
- **Deletes.** The sales demo reset deletes the same rows from both tables in
  one transaction: the v2 delete removes exactly the ids the old delete
  removed, so a concurrent write between the two statements cannot leave them
  different.
- **Load.** The second insert adds WAL, index maintenance and latency to every
  billed request until the old writes stop. Measure it with the dual write
  behind a flag before relying on it.
- **Pausing.** If the flag is turned off, readers must be on the old tables
  while it is off. Late redeliveries keep their old `created_at`, so after the
  dual write is back on everywhere, the backfill reruns over every month, which
  is idempotent, and is verified again before any reader uses v2.
- **Reconciliation.** A daily check compares the previous day's counts and sums
  in both tables, so divergence shows up while readers still read the old
  tables. It starts once old-release writers, which write only the old tables,
  are gone; the backfill covers the days before.

## Backfill

A scheduled job copies the rows that predate the dual write into v2:

- It starts once every writer in production dual writes, so no new row can
  reach only the old tables.
- It walks the old tables by `created_at`, in small batches, and inserts into
  the live v2 partitions with `ON CONFLICT (id, created_at) DO NOTHING`. Rows
  the dual write already put in v2 are skipped, and a row is either committed
  in both tables or in neither, so the backfill and the dual write cannot race.
- It skips the sales demo organizations the daily reset still covers. Their
  rows are synthetic, a reset could delete a row while the backfill copies it,
  and reseeding writes them to both tables anyway. Soft-deleted demo
  organizations, which the reset skips, are copied like any other row.
- It runs like `usage-hourly-rollup`: every few minutes, with a time budget
  well below its maximum duration, under the cron run lock. Overlapping runs
  are harmless, because every insert is idempotent. Its progress lives in a
  small table, which also holds a switch to pause it without a deploy. It does
  nothing while replica lag is high.
- It maps owners and dimensions as the rollup source does: users missing from
  `kilocode_users` and anonymous usage get a null user, and text values become
  lookup ids capped like the rollup's. For values the rollup does not read,
  such as sessions, it follows the live writer's rules. `created_at` comes from
  the usage row. `cache_discount` is dropped. The old tables keep the original
  values.
- Historic partitions are frozen and analyzed once their month is complete.

**Verification.** Each month is compared with the old tables: row counts, cost
and token sums, checksums over ids and over resolved lookup values, and sample
per-owner sums. The skipped sales demo organizations are compared once each has
been reset successfully under dual write; the reset cron can skip or fail an
organization. Any difference blocks the readers' switch until the month is
reloaded.

## Switching readers

Once the backfill is verified, and every replica that serves reads has replayed
it, each reader switches to v2 behind its own flag, in its own PR:

- Recent and bounded readers first, then full-history readers.
- Where practical, a reader runs on both tables for a while and logs
  differences before it switches.
- Switching back is a flag change, as long as the old writes continue.

## Stopping the old writes

Once every reader, the rollup builders and the external consumers run on v2,
the writers stop writing the old tables. This is the point of no return: from
here on, the old tables fall behind, and rolling back means reconciling them
with v2, deletes included.

The v2 deduplication ships first, while every writer still dual writes, so that
web and gateway releases promoted at different times never disagree about a
duplicate. Only then do the old writes stop. From then on the v2 write path
deduplicates on its own:

- `ON CONFLICT (id, created_at) DO NOTHING` catches redeliveries, which carry
  their original `created_at`. v2 holds the full history, so this needs no
  age bound.
- A per-id advisory lock and a pre-check for the same id within a window `W`
  of the row's `created_at` catch reused ids with a new `created_at`. A match
  counts as a duplicate only when the owner matches; a match with another owner
  fails the write, as the id-only key makes it fail today.
- Every effect after the insert (balance, outbox, organization usage) runs only
  when a row was inserted.

Grader regrades can come more than `W` after the original, with the current
time and the same derived id, and would be billed again. Options are a stable
timestamp per case, which only helps cases graded after the change, or an
unbounded id probe for grader records, which are rare and which also covers
older cases ([open question 1](#open-questions)). By-id readers, such as request
log details and benchmark receipts, should not assume one row per id.

The old tables then stop changing, which their write counters and row counts on
the primary confirm. Old-table code is removed, and `packages/db/AGENTS.md`
records that v2 is the ledger and the old tables are a read-only archive.

## Alternative: hard-coded cutover

The [previous version of this plan](https://github.com/Kilo-Org/cloud/pull/14448)
routed each row by its `created_at` relative to a cutover instant `C` set in
code: rows before `C` to the old tables, rows from `C` to v2. Readers read both
tables until a scheduled job had copied the history into v2, with a boundary in
code telling them which table to read for each time range.

It writes each row once, and the old tables stop growing once records stamped
before `C` can no longer arrive, so the main duplicated data is the history
copy. Dual write also stores every row written
during the dual write and backfill twice, and keeps the old tables' indexes and
write-heavy vacuum settings busy until the old writes stop. If that storage or
write load is a concern, the cutover is the alternative.

Its costs are on the read side: every reader merges two tables with a moving
boundary, deploys and replicas need barriers so no row is counted twice, a
rollback leaves months split across both tables, and deduplication has to work
across both tables around `C`.

## Partition management

- **Partitions.** `microdollar_usage_v2_YYYY_MM`, UTC bounds as in migration
  `0437`, no default partition. The schema migration creates every month from
  the oldest old-table month through the next two; the
  `usage-partition-maintenance` cron keeps months ahead after that.
- **Storage parameters.** Every partition gets the insert-vacuum and freeze
  settings at creation, since a partitioned parent cannot hold them.
  `schema.test.ts` asserts them.
- **`ANALYZE`.** On PostgreSQL 15, analyzing the parent re-samples every
  partition, so each historic month adds one capped sample. Estimate the cost
  before the schema PR and again as the backfill fills the months. If it
  outgrows the weekly budget, give the ledger its own run, or analyze only the
  partitions and accept default statistics on the parent for joins and
  grouping.
- **Retention.** None, like the other usage ledgers.

## Replica-lag and lock safety

Every step follows `packages/db/AGENTS.md`:

- Creating v2 and its partitions touches only new objects.
- Monthly partition creation takes a brief lock on the parent, under a short
  lock timeout with retries.
- The backfill runs in small batches, pauses on replica lag, and resumes after
  a stop.

## Phased rollout

Each phase is one or more PRs and ends in a verifiable state. The PRs settle the
details this document leaves open.

### Phase 0: decisions and query bounds

Answer the [open questions](#open-questions). Bound the provider-metadata
download range, pass `created_at` with request-log detail lookups, and bound
the code review and briefing session queries, so they prune on v2.

- **Verification.** Query plans on a replica.
- **Rollback.** Revert.

### Phase 1: schema

Create `microdollar_usage_v2` with a partition for every month and its indexes,
add it to the partition cron, and add a CI job that runs the schema tests on
PostgreSQL 15.

- **Verification.** The previous release still works; the first weekly
  `ANALYZE` fits its budget.
- **Rollback.** Drop the empty table.

### Phase 2: dual write

Every writer writes both tables, behind a flag; the sales demo reset deletes
from both; the daily reconciliation check.

- **Verification.** Write latency and WAL stay acceptable; the reconciliation
  check shows both tables agree for every day since old-release writers are
  gone.
- **Rollback.** Turn the flag off (see [Dual write](#dual-write) for resuming).

### Phase 3: backfill

The backfill job and its verification.

- **Verification.** Every month matches the old tables; replica lag and the
  `ANALYZE` budget stay within bounds.
- **Rollback.** Pause the job. Nothing reads v2 yet.

### Phase 4: switch readers

One reader, or a small group, per PR, behind flags.

- **Verification.** Shadow comparisons, unchanged hourly totals and spend
  alerts, sample balance recomputations without a diff.
- **Rollback.** Switch the reader back.

### Phase 5: stop the old writes

Ship the v2-only write path with its deduplication, then stop the old writes
and remove old-table code.

- **Verification.** The old tables' write counters stop changing; duplicate
  rates are unchanged.
- **Rollback.** Before this phase ships, none is needed. After it, only by
  reconciling the old tables with v2, deletes included.

## Open questions

1. **Reused ids after the switchover.** What window `W` should the v2
   pre-check use, and which fix for grader regrades beyond it: a stable
   timestamp per case, or an unbounded id probe for grader records?
2. **Dual write cost.** Is the second insert's latency and WAL acceptable on
   the billing path, and is the storage of writing the transition twice
   acceptable, or should the [alternative](#alternative-hard-coded-cutover) be
   used?
3. **External consumers.** Are the logical-replication feed and the
   production-only view still used, and what loads the warehouse behind the
   user data export? This needs to be coordinated with whoever owns the data
   warehouse, and decides which consumers must switch to v2 before the old
   writes stop.
4. **`ANALYZE` budget.** If the estimate exceeds the weekly budget, which
   mitigation is preferred?
5. **Routing candidates.** What retention does the auto-routing visibility work
   need, and which of the [candidate options](#auto-routing-decision-columns)
   fits it? Should `routing_candidate_count` stay in the row?
