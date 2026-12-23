# Shared PostgreSQL database

This package owns shared PostgreSQL schema and Drizzle conventions. It does not
govern Durable Object SQLite or Wrangler migrations; follow the owning service
instructions and Durable Objects/Workers skills for those.

## Locations

- Schema: `packages/db/src/schema.ts`
- Generated migrations: `packages/db/src/migrations/`
- Generated migration metadata, snapshots, and journal: `packages/db/src/migrations/meta/`
- Drizzle configuration: `packages/db/drizzle.config.ts`
- Schema migration-consistency test: `packages/db/src/schema.test.ts`

## Schema and migrations

Change `packages/db/src/schema.ts` first, then generate migrations with
`pnpm drizzle generate`. Do not hand-write or edit generated DDL, snapshots, or
journal entries, except in the cases that this section lists. If generated DDL
is wrong, correct the schema and regenerate.

For an index declared with Drizzle's `.concurrently()`, the generated SQL may
receive only the hand edits below, which make the migration work with this
repository's transactional migrator and safe to retry. Do not alter the
generated index definition, name, or expression; leave snapshots, journal, and
all other generated DDL untouched. This narrow exception is not permission to
hand-edit arbitrary generated DDL.

A concurrent build can be cancelled on any table, not only a large one. It
waits for every transaction that was open when it started, on any table, so a
long-running query elsewhere on the primary (for example an analytics sync)
stalls it until the server default `statement_timeout` cancels it. A cancelled
build leaves an `INVALID` index under its name and has already committed the
migration's first transaction, but the migration is not recorded. Production
deploys then fail on every retry until the migration is fixed. Every
concurrent-index migration must therefore survive a retry:

1. Add `COMMIT;` immediately before and `BEGIN;` immediately after the unchanged
   generated `CREATE [UNIQUE] INDEX CONCURRENTLY` statement group, each
   separated with `--> statement-breakpoint`.
2. Add `SET statement_timeout = 0;` and `SET lock_timeout = 0;` after
   `COMMIT;`, and `RESET lock_timeout;` and `RESET statement_timeout;` before
   `BEGIN;`. A concurrent build waits on older transactions through lock
   waits, and a server default `statement_timeout` or `lock_timeout` cancels
   it, so both must be lifted. The deploy job's `timeout-minutes` still caps
   how long the build can wait.
3. Precede each `CREATE ... INDEX CONCURRENTLY` with `DROP INDEX CONCURRENTLY
   IF EXISTS` for the same index name, so a retry rebuilds an `INVALID` index.
4. Keep the first transaction, before `COMMIT;`, to DDL that locks only objects
   the migration creates: new tables, their indexes, and foreign keys between
   new tables. Wrap that unchanged generated DDL in a `DO` block that skips it
   when its first created object exists. That transaction is atomic, so one
   object marks whether all of it applied. Skip this step when the migration
   only builds indexes.
5. Give every generated statement that locks an existing table its own
   transaction (`BEGIN;` … `COMMIT;`), placed after the first transaction and
   before the concurrent-index group. That covers `ADD COLUMN`, an added foreign
   key to an existing table, and any other `ALTER` on an existing table. Guard
   each statement on its own catalog state, such as `pg_attribute` for a column,
   so a retry skips it without taking a lock. Give each such transaction
   `SET LOCAL lock_timeout` and retry a bounded number of times inside its `DO`
   block. A transaction that waits for a lock on one busy table while it holds a
   traffic-blocking lock on another deadlocks with live traffic that locks the
   two tables in the opposite order, and PostgreSQL kills one side. A failed
   attempt releases its lock request, so the retry loop stalls traffic for at
   most the timeout per attempt. Do not use `ADD COLUMN IF NOT EXISTS` as the
   guard: it takes the lock before it checks the column.

`0314_scheduled_briefing_snapshots.sql` shows the first four, and
`0370_anthropic_user_profiles.sql` shows the fifth. Do not add `IF NOT
EXISTS` to the `CREATE ... INDEX CONCURRENTLY` statements instead of step 3: it
skips an `INVALID` index and leaves it broken.

To recover a deploy that is already failing on a concurrent-index migration:

- Check `drizzle.__drizzle_migrations` to confirm the migration is not recorded.
- Check `pg_index.indisvalid` for each of its indexes.
- Check `pg_stat_activity` for long-running transactions.
- Check `pg_stat_activity` for a `CREATE INDEX CONCURRENTLY` left behind by a
  cancelled job. A blocked index build does not notice that its client
  disconnected, and it holds `SHARE UPDATE EXCLUSIVE` on the table, so a retry
  waits behind it without a limit.
- Read the message from the database log. `drizzle-kit migrate` exits with
  status 1 without printing a failed migration's error, so the provider's
  Postgres log is the only place that names it.
- Then make the unrecorded migration retry-safe as above. Editing it is safe
  because drizzle only compares the newest recorded migration timestamp.

While migrations are failing, do not redeploy or promote a deployment from the
Vercel UI. `deploy-production.yml` promotes only after its migration job
succeeds, so a failed run leaves a staged but unpromoted deployment whose code
expects the unapplied schema. Promoting or redeploying it from Vercel skips that
check and breaks production. The `Redeploy Web to Production` workflow
(`redeploy-web.yml`) does not run migrations either. Fix the migration and rerun
`Deploy to Production` instead.

Prefer `timestamp({ withTimezone: true })` over timestamps without time zone.
Review generated migrations for data loss. Prefer additive or staged schema
changes over destructive operations; when generated DDL is unsafe, revise the
schema and regenerate rather than editing generated artifacts.

Drop a table or column only after the deployed code no longer uses it. If a
dropped table has foreign keys to busy tables, the generated `DROP TABLE ...
CASCADE` locks the dropped table and every referenced table in one
transaction. That can deadlock with live writers. As an exception to the rules
above, you can hand-write this case:
drop each foreign key in its own transaction (`COMMIT;` / `BEGIN;`), then drop
the tables and columns. Set `SET LOCAL lock_timeout` in each transaction, use
`IF EXISTS` on every statement so a partial run can be retried, and leave the
snapshot and journal as generated. See `0317_drop_briefing_legacy_objects.sql`.

Only intentional `UPDATE` or `INSERT` data backfills may be appended after the
generated DDL, separated with the exact marker `--> statement-breakpoint`.
Prefer one generated migration per unshipped feature branch.

Load `database-migrations` for shared PostgreSQL migration work. Load
`git-rebase` for migration conflicts during a rebase.

When adding user or account PII to shared PostgreSQL, update `softDeleteUser` in
`apps/web/src/lib/user/index.ts` to delete or anonymize it and add corresponding
coverage in `apps/web/src/lib/user/index.test.ts`.

## Write amplification

Store shared defaults once and persist exceptions. A one-field JSONB edit can
rewrite the entire TOAST value. Estimate rows, bytes and WAL for bulk writes.
Account for autovacuum freeze passes on large append-heavy partitions. Pace
cleanup across runs: small transactions back to back can still overwhelm
cross-region replicas.

## Partitioned tables

Autovacuum analyzes partitions but never a partitioned parent, so joins and
grouping on the parent are planned with default estimates. The weekly
`analyze-partitioned-tables` cron (`apps/web/src/lib/analyze-partitioned-tables.ts`)
analyzes every partitioned table in `public`, including new ones; a large new
table must still fit its time budget, because ANALYZE on a parent also
re-analyzes every partition unless `ANALYZE ONLY` (PostgreSQL 18+) is used.

As an exception to "Schema and migrations", a generated migration may get a
hand-written `PARTITION BY` clause and a `DO` block that creates the partitions,
as `0437_enkrypt_usage_v2.sql` does, when a test in `schema.test.ts` asserts the
resulting partitioning.

## Microdollar usage: dual writes

`microdollar_usage` and `microdollar_usage_metadata` remain the source of truth
for all queries, rollups, exports and redelivery checks. `microdollar_usage_v2`
is an incomplete shadow ledger: one row per inference, partitioned by UTC
`created_at` month. Read cutover and retiring legacy writes are separate future
changes. Do not use v2 as a read fallback.

- Mirror every insert, update, delete and reset of either legacy table in the
  same statement or transaction, including demo and seed code. Match the core
  `(id, created_at)` exactly; metadata can be absent. Use
  `@kilocode/db/microdollar-usage-v2`. The gateway consumes the legacy inserts'
  `RETURNING` rows in its existing billing statement. Never debit twice.
- Reflect legacy schema changes in v2, its writer and the schema parity test in
  the same change. Reuse metadata lookup ids. Use bounded `usage_model`,
  `usage_provider`, `usage_project`, `usage_machine` and `usage_session` keys for
  repeating strings. Resolve distinct keys before inserting misses, in that
  writer's lock order. Never advance serials on every request.
- Write only `organization_numeric_id` for v2 organization attribution. Legacy
  usage keeps the UUID. The partial `(organization_numeric_id, created_at)`
  index is leaf-local. The partition cron creates it before attaching new leaves.
- `user_numeric_id` is null for anonymous usage. If the user is missing,
  soft-deleted or being deleted, or a supplied organization is missing or deleted,
  clear both account fields on the new v2 row. A matching `org-bot-key:<orgId>`
  represents a live organization without a personal account: retain only the
  organization. Personal usage keeps the live user and has a null
  `organization_numeric_id`. Like the legacy ledger, existing v2 rows are billing
  records retained on soft deletion.
- Keep the row narrow: nullable when absent, smallest adequate numeric type,
  no foreign keys, no new raw text, JSON, arrays, request bodies or duplicated
  diagnostics. `client_request_id` is the existing per-request exception.
  `cache_discount` is retired; routing candidates and their count belong in R2.
  Measure incremental bytes with `pg_column_size` and justify any index with a
  query. Keep per-leaf vacuum settings in sync between migration and
  `apps/web/src/lib/usage-partitions.ts`.

### Temporary v2 backfill

- Before retiring the UUID column, confirm numeric-only writers have rolled out,
  the operator reset is complete, and no UUID-only v2 rows remain.
- Use **Gateway → Monitoring → Usage backfill** (`/admin/gateway?tab=usage-backfill`)
  to enable, pause or resume the cron. First enable creates the checkpoint on
  the primary. The cron copies from March 1,
  2025 up to **but not including December 23, 2026 UTC**, once the cutoff is one hour old.
- Only an operator changes `paused`. Unhealthy or missing replica probes,
  ≥5 s replay lag, ≥32 MiB replay backlog or ≥1.5M inserts since vacuum on any
  v2 leaf end the current run. A replica disabled for reads still receives WAL, so
  `replica_disabled` also ends the run. The cron rechecks every minute and resumes
  automatically when safe. Replicas supply health signals only.
- Stop immediately at ≥10,000 pending on `usage-ingest-processing-eu`. Stop for
  ≥1% admission rejections in each of two adjacent one-minute windows, or ≥1
  persistence failure in each. Track these streaks independently. For queue calls
  to the usage writer, divide rejections by rejections + failed completions +
  estimated successful completions (`recorded` and `duplicate`, each weighted by
  `1 / sample_rate`). Do not count sampled `admitted` logs as well. Windows close
  30 s before each UTC minute; a success in the final 15 s is required even at low traffic.
- Retry transient o11y reads once within the shared 8 s probe (`ingest_monitor_error`).
  If a full probe cannot fit, end the run without changing the saved observation.
  Missing, incomplete or stale evidence (90 s),
  unavailable Redis, or no recent writer success stops copying. Roll out o11y first
  when possible: old web ignores `estimatedSuccesses`; new web holds until it is present.
- After a hold or expired state, resume at the saved pace on the second healthy
  observation in adjacent UTC minute buckets: below 5,000 pending, below 1%
  rejections and no persistence failures. Repeat probes can interrupt recovery
  but cannot advance it. A manual pause still requires an operator to resume.
- Start at 500 rows every 5 s, ten batches per run. After checking replica lag,
  WAL and vacuum progress, an admin can adjust batch size and minimum start
  interval in **Usage backfill**. A change ends the current run after any
  in-flight batch and applies on the next run. Never ramp automatically. The UI,
  admin API and cron share the ranges in `apps/web/src/lib/usage-backfill-pacing.ts`.
- In Axiom `vercel`, filter parsed `message.type` on `microdollar_usage_backfill`
  and group by `runId`. The summary ETA uses planner estimates and the current
  scheduled rate, not a full ledger count.
- To replay a gap, pause, rewind `cursor_at` and clear `cursor_id`. Existing
  `(id, created_at)` rows are skipped. At `cursor_at = end_at`, verify parity
  and remove the temporary cron by PR.

## Usage rollups

`usage_hourly` and `usage_daily` (completion markers `usage_hourly_hours` and
`usage_daily_days`) roll up `microdollar_usage` and
`microdollar_usage_metadata`. The `usage-hourly-rollup` cron builds them with
`apps/web/src/lib/usage-hourly-rollup.ts` and `usage-daily-rollup.ts`. Every
usage report scans them, so a wider row or another grouping key slows all
readers.

Add only numeric measures (counts and sums of tokens, cost or time) that:

- Are computable from the source tables. Only missing hours and hours marked for
  late-arrival repair are built, so existing hours keep the column default until `rebuildUsageHourlyHour`
  rebuilds them; readers must not rely on the measure before that.
- Sum from hours to days: store an average as a sum and a count, like
  `latency_ms_sum` and `latency_count`. Distinct counts and percentiles need a
  separate rollup.
- Go into both tables and both builders' measure lists. `usage_daily` keeps
  `usage_hourly`'s dimensions and measures; rebuilt hours rebuild their days.

Put new grouping dimensions, arrays, JSON, free text, session or request IDs,
and data only some rows have in a separate rollup. Key it only by the
dimensions its readers filter on, write it in the `usage_hourly` hour
transaction or give it its own completion marker, rebuild whole hours, limit it
to the source rows that need it, and handle erasure there (`softDeleteUser`) if
it stores user-linked identifiers. `auto_routing_usage_hourly` is the exception:
like `usage_hourly`, it is derived billing data and keeps erased users' ids.

Proposals beyond this must include measured row and byte growth and the latency
of existing reads.

## Enkrypt usage ledger

`enkrypt_usage_v2` has one row per Enkrypt guardrail call, in monthly
partitions. It bills guardrail charges and feeds the organization request logs,
and its bytes are paid on every call, in the table and every index. A new
column:

- Stores repeating text, such as models, projects, sessions, providers,
  decisions, detectors or error categories, as a lookup id. Reuse
  `usage_model`, `usage_project`, `usage_session` or `enkrypt_usage_decision`,
  `_guardrail` and `_detector`, and bound values first, as the writer does for
  model ids.
- Uses `organization_numeric_id` and `user_numeric_id`, and the smallest type:
  `smallint` for closed sets, `integer` for lookups, `bigint` only for ids that
  grow with traffic.
- Is null when unknown or absent, never a sentinel such as `0`, an empty array
  or a nil UUID.
- Holds nothing available elsewhere. Inference details are one join away
  through `microdollar_usage_id`; per-scan diagnostics belong in the guardrail
  report, archived in R2 by `lib/r2/kilo-routing-decision.ts`.
- Holds no user content (scanned text, prompts, responses, Enkrypt
  explanations), no JSON, and no arrays except short lists of lookup ids.

Added columns go at the end of the physical row, so check row size with
`pg_column_size`. Add no foreign keys and no index without a reader. Resolve new
lookups in the existing lookup statements of both `recordEnkryptUsageLocally`
and `recordEnkryptUsageBatchLocally`. A proposal for a new column states its
measured bytes per row.

## User IDs

A user ID is NOT always a UUID. It is an arbitrary string that may be a UUID or
another format; OAuth user IDs usually start with the prefix `oauth/`. This is
why `kilocode_users.id` and every user-ID reference (for example
`kilo_user_id`, `user_id`) is a `text()` column rather than `uuid()`. Do not
assume the UUID shape: avoid UUID validation, parsing, or `uuid()`-typed
columns and `::uuid` casts on user IDs, since they break for OAuth users.

## Timestamp boundaries

Drizzle/PostgreSQL `timestamp({ withTimezone: true, mode: 'string' })` values
can have production shape `2026-04-29 01:16:12.945+00`, which strict ISO
validators such as `z.string().datetime()` reject. Before sending DB-backed
timestamps in strict HTTP, queue, or JSON contracts, normalize to UTC ISO, for
example `new Date(value).toISOString()` or an existing domain serializer.

Keep strict validators. Add regression fixtures with production-shaped
PostgreSQL timestamp text when changing these boundaries.
