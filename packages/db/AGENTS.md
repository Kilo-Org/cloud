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

## Usage rollups

`usage_hourly` (with its completion marker `usage_hourly_hours`) and
`usage_daily` (with `usage_daily_days`) are performance rollups of
`microdollar_usage` and `microdollar_usage_metadata`, built by
`apps/web/src/lib/usage-hourly-rollup.ts` and
`apps/web/src/lib/usage-daily-rollup.ts` from the `usage-hourly-rollup` cron.
Their value is small, narrow rows that every usage report scans through the
`hour`/`day` BRIN index and the user and organization indexes. A wider row or
an extra grouping key slows every existing reader, not only the feature that
needs it.

Limit changes to these tables to numeric measures: counts and sums of tokens,
cost, or time. A new measure must:

- Be computable from the source tables, so rebuilding past hours backfills it.
  The cron builds only hours missing from `usage_hourly_hours`, so existing
  hours keep the column default until they are rebuilt with
  `rebuildUsageHourlyHour`. Readers must not rely on it for hours that have not
  been rebuilt.
- Sum correctly from hourly to daily. Averages do not, so store their sum and
  count, as `latency_ms_sum` and `latency_count` do. Distinct counts and
  percentiles cannot be summed and need a separate rollup.
- Be added to `usage_hourly` and `usage_daily` together, and to both builders'
  measure lists. `usage_daily` must keep the same dimensions and measures as
  `usage_hourly`; rebuilt hours trigger the matching days' rebuilds.

Anything else belongs in a separate rollup table, including:

- New grouping dimensions. They multiply the row count for every reader, even
  when only one feature groups by them.
- Arrays, JSON, free text, or per-entity identifiers such as session or request
  IDs. They bloat every row, repeat across dimension combinations, and bring
  account-erasure obligations, triggers, and user locks into a hot table.
- Feature-specific data that only some rows have, such as values that are null
  for most traffic.

For a separate rollup:

- Key it only by the dimensions its readers filter on.
- Write it in the same per-hour transaction as `usage_hourly`, or give it its
  own completion marker.
- Rebuild it by deleting and reinserting whole hours, as `usage_hourly` does.
- Scope it to the source rows that need it.
- If it stores user-linked identifiers, handle erasure in that table
  (`softDeleteUser`, as above).

A proposal to change these tables beyond that must include evidence: the
measured row-count and byte growth, and the latency of existing reads against
the changed table.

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
