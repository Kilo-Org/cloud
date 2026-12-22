# Historical usage copy

The authenticated `microdollar-usage-backfill` web cron runs every minute. **It is idle until
configured.** It writes only dictionaries, the shadow ledger, its indexes and a singleton
checkpoint. All row reads and writes use the primary. Replicas are probed only for recovery
and WAL replay health. Legacy usage remains authoritative. Do not disable live dual writes, replay billing, change
vacuum settings or switch reads as part of this job.

## Start, stop and recover

1. **Before merging the column drop**, confirm all gateway, queue and reset writers use only
   `organization_numeric_id` on v2, old deployments have drained and the operator has reset the
   shadow ledger. Check for remaining UUID-only rows with `SELECT EXISTS (SELECT FROM
   microdollar_usage_v2 WHERE organization_id IS NOT NULL)` before the column is removed.
   The migration refuses to drop the old index if UUID-only rows remain: the copy skips
   existing rows. Check `pg_stat_progress_vacuum` for work on v2 leaves before merging;
   an active vacuum can outlast the short DDL retry budget.
   Keep the legacy tables and all shared dictionaries intact. After deployment, confirm every
   UTC month from March 2025 exists. The job provisions the numeric indexes automatically.
   Record the baseline below for an hour. Check free disk on primary **and** replicas against
   projected heap, indexes, dictionaries and retained WAL; leave at least 30% headroom.
2. The default range is **[2025-03-01 00:00 UTC, 2026-12-23 00:00 UTC)**. It includes the
   full reset day because demo requests can be dated ahead of the wall clock. The overlap
   with numeric-only writes is intentional: the copy skips matching `(id, created_at)` rows.
   The cutoff must be at least 24 hours behind the primary clock before copying begins.
   Index preparation can start earlier, after activation and a healthy probe.
   An authorized operator activates the job once on the primary:

   ```sql
   INSERT INTO microdollar_usage_v2_backfill DEFAULT VALUES;
   ```

3. Watch `microdollar_usage_backfill` logs (`status`, `stop`, `slowestBatchMs`, `scanned`,
   `inserted`, `cursorAt`, SQLSTATE on failure). Read durable progress with
   `SELECT * FROM microdollar_usage_v2_backfill`. `indexing`, `unsettled` and `budget` are
   normal during index setup, the settlement window and paced copying respectively. **Pause** with
   `UPDATE microdollar_usage_v2_backfill SET paused = true;` (one short transaction can finish).
   Failures retry the same page next tick. Pause after two consecutive failures or five idle
   minutes while copying. Check locks, missing partitions and query plans; fix before resuming.
   Resume with `UPDATE microdollar_usage_v2_backfill SET paused = false;` after 30 healthy minutes.
4. `cursor_at = end_at` means this pass is complete. Extending `end_at` resumes inclusively
   there. For a late legacy write or gap, pause, save the checkpoint, then set `cursor_at` to
   the start of the affected interval, `cursor_id = NULL` and `end_at` to its exclusive end.
   Resume, verify and restore the saved bounds/cursor while paused if continuing a longer pass.
   Counters are cumulative across replays. Existing v2 rows are never overwritten: investigate
   mismatches separately. After verification remove the schedule by PR.

Sales demo resets and page copies take conflicting transaction-scoped advisory locks before
reading the affected rows. A page yields to a reset; a reset waits for the in-flight page,
then deletes both copies by the original request keys. Replacements are dual-written even
behind the cursor. When checking a moving demo window, compare both ledgers in one statement.

Usage is paged by `(created_at, id)` below the cutoff. Metadata is first read between the
minimum and maximum timestamps of the missing requests in that page, capped at twice the
page size. Only unmatched IDs get a primary-key probe without a time filter: older metadata
can have a different or null timestamp. The copy never deletes or updates either source.

## Organization index rollout

The migration removes the old UUID index. Its replacement is a standalone partial B-tree on
each leaf, `(organization_numeric_id, created_at) WHERE organization_numeric_id IS NOT NULL`.
New partitions get the index before attachment. For existing leaves the backfill checks the
catalog after the initial health probe, builds and verifies **one** missing index concurrently
per invocation, newest first, and returns `indexing` with `partition`, `action` and `remaining`.
No rows are copied until every attached leaf is ready. A cancelled build can leave an invalid
index: a later invocation removes that exact standalone index concurrently, then the next one
rebuilds it. An active build causes `busy`; a conflicting definition fails without a drop.
Check `pg_stat_progress_create_index` and `pg_stat_activity` if a build takes multiple ticks.

## Rate and health gates

`apps/web/src/lib/microdollar-usage-backfill.ts` starts at **500 rows every 5 s**, at most ten
pages per 50 s run (5,000/min, 7.2M/day). A second invocation cannot bypass database pacing.
Keep batches small. Change `MIN_START_INTERVAL_MS` only by reviewed PR, one step at a time:
5,000 → 2,500 → 1,250 → 625 → 320 → 160 ms. No automatic increases or catch-up bursts.
Stay at each rate through at least two complete insert vacuums and a busy period (minimum
six hours). Recheck at each new month and after checkpoints. Revert the last increase on stress.

- Probe **every** replica including US-west before work and approximately every 20 s. Missing
  or unhealthy probes, ≥5 s replay delay, ≥32 MiB receive/replay gap or any v2 leaf ≥1.5M
  inserts since vacuum latch a pause and alert Sentry. Check `db_replication_health` too.
  Ramp only with p95 delay <1 s, no increasing WAL backlog and no missed probes.
- Compare `pg_stat_wal` byte deltas, disk latency and live usage-write p95 to the same load
  before starting. Hold above +10%; pause above +20% for five minutes, on blocked live writes,
  deadlocks, rising slot retention or shrinking disk headroom. Watch `pg_stat_progress_vacuum`
  and `pg_stat_user_tables` (`n_ins_since_vacuum`, `last_autovacuum`, `autovacuum_count`) on
  v2 leaves and dictionaries. A leaf freezes every ~500k inserts; pause if vacuum stalls or
  cannot finish before the next threshold. Do not force a bulk freeze.
- Local 100k synthetic fixture: ~181 B/tuple before indexes, ~530–690 B WAL/insert for two
  500-row pages. This excludes realistic full-page images and freeze WAL. Re-estimate from
  actual leaf and dictionary size deltas and incremental WAL across complete vacuum cycles.

## Verify and estimate

Sample settled windows at the beginning, month boundaries, high traffic, throughout rollout
and beyond the chosen end. Use short timeouts; shrink the slice if it exceeds 1,000 rows.
Expect zero missing and mismatched rows. Also check the reverse direction in small bounded
windows for orphan v2 rows. Repeat after delayed writes drain; samples do not prove cutover parity.

The copy applies the live writer's anonymization policy **at copy time**. A member deleted
since the request can therefore lose both user and organization attribution on a newly copied
row. Existing v2 billing records retain their original attribution. Review `org_unattributed`
separately from key mismatches before switching readers: confirm missing or deleted accounts,
and verify matching organization bot keys retain the paying organization.

```sql
WITH sample AS MATERIALIZED (
  SELECT id, created_at, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
         kilo_user_id, organization_id, model, requested_model, provider, inference_provider, project_id
  FROM microdollar_usage WHERE created_at >= '<start UTC>' AND created_at < '<end UTC>'
  ORDER BY created_at, id LIMIT 1001
)
SELECT count(*) AS sampled, count(*) FILTER (WHERE v.id IS NULL) AS missing,
  count(*) FILTER (WHERE v.id IS NOT NULL AND u.organization_id IS NOT NULL
    AND v.organization_numeric_id IS NULL) AS org_unattributed,
  count(*) FILTER (WHERE v.organization_numeric_id IS NOT NULL
    AND v.organization_numeric_id IS DISTINCT FROM o.organization_numeric_id) AS wrong_org,
  count(*) FILTER (WHERE v.user_numeric_id IS NOT NULL
    AND v.user_numeric_id IS DISTINCT FROM k.user_numeric_id) AS wrong_user,
  count(*) FILTER (WHERE v.id IS NOT NULL AND
    (left(u.model,256), left(u.requested_model,256), left(u.provider,256), left(u.inference_provider,256),
     left(u.project_id,256), nullif(left(m.session_id,500),''), nullif(left(m.parent_session_id,500),''),
     nullif(left(m.machine_id,500),'')) IS DISTINCT FROM
    (model.usage_model, requested.usage_model, provider.usage_provider, inference.usage_provider,
     project.usage_project, session.session_id, parent.session_id, machine.machine_id)) AS wrong_dimensions,
  count(*) FILTER (WHERE v.id IS NOT NULL AND
    (u.cost, u.input_tokens, u.output_tokens, u.cache_write_tokens, u.cache_hit_tokens, m.status_code, m.market_cost)
    IS DISTINCT FROM
    (v.cost, v.input_tokens, v.output_tokens, v.cache_write_tokens, v.cache_hit_tokens, v.status_code, v.market_cost)) AS mismatched
FROM sample u LEFT JOIN microdollar_usage_metadata m USING (id)
LEFT JOIN LATERAL (SELECT * FROM microdollar_usage_v2 WHERE id = u.id AND created_at = u.created_at LIMIT 1) v ON true
LEFT JOIN organizations o ON o.id = u.organization_id
LEFT JOIN kilocode_users k ON k.id = u.kilo_user_id
LEFT JOIN usage_model model ON model.usage_model_id = v.model_id
LEFT JOIN usage_model requested ON requested.usage_model_id = v.requested_model_id
LEFT JOIN usage_provider provider ON provider.usage_provider_id = v.provider_id
LEFT JOIN usage_provider inference ON inference.usage_provider_id = v.inference_provider_id
LEFT JOIN usage_project project ON project.usage_project_id = v.project_id
LEFT JOIN usage_session session ON session.session_numeric_id = v.session_numeric_id
LEFT JOIN usage_session parent ON parent.session_numeric_id = v.parent_session_numeric_id
LEFT JOIN usage_machine machine ON machine.machine_numeric_id = v.machine_numeric_id;
```

Use `pg_class.reltuples` and `pg_stat_user_tables.n_live_tup` for `microdollar_usage` as rough
starting estimates, not `count(*)`. Include overlap in scanned work. ETA = remaining rows /
observed `Δscanned` per wall second including pauses. From Dec 22 noon UTC to Jan 4 2027 UTC
is 1,080,000 seconds: **926 rows/s per billion** before ramp and downtime. Recompute daily.
If that exceeds the demonstrated safe rate, move the date.
