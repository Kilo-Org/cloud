# Historical usage copy

The authenticated `microdollar-usage-backfill` web cron runs every minute. **It is idle until
configured.** Only dictionaries, the shadow ledger and a singleton checkpoint are written.
Legacy usage remains authoritative. Do not disable live dual writes, replay billing, change
vacuum settings or switch reads as part of this job.

## Start, stop and recover

1. Confirm the partition cron has provisioned every UTC month from March 2025. Confirm all
   gateway, queue and reset writers are on dual-write builds and old deliveries have drained.
   Record the baseline below for an hour. Check free disk on primary **and** replicas against
   projected heap, indexes, dictionaries and retained WAL; leave at least 30% headroom.
2. Choose an exclusive UTC `end_at` **at least a day after confirmed steady-state dual writes**
   and at least 24 hours behind the primary clock. The first v2 row, deploy time or one clean
   hour is insufficient. To start sooner use a settled preliminary end, then extend it.
   An authorized operator starts the job once on the primary (replace the placeholder):

   ```sql
   INSERT INTO microdollar_usage_v2_backfill (end_at) VALUES ('<exclusive UTC timestamp>');
   ```

3. Watch `microdollar_usage_backfill` logs (`status`, `stop`, `slowestBatchMs`, `scanned`,
   `inserted`, `cursorAt`, SQLSTATE on failure). Read durable progress with
   `SELECT * FROM microdollar_usage_v2_backfill`. `budget` is normal. **Pause** with
   `UPDATE microdollar_usage_v2_backfill SET paused = true;` (one short transaction can finish).
   Failures retry the same page next tick. Pause after two consecutive failures or five idle
   minutes while active. Check locks, missing partitions and query plans; fix before resuming.
   Resume with `UPDATE microdollar_usage_v2_backfill SET paused = false;` after 30 healthy minutes.
4. `cursor_at = end_at` means this pass is complete. Extending `end_at` resumes inclusively
   there. For a late legacy write or gap, pause, save the checkpoint, then set `cursor_at` to
   the start of the affected interval, `cursor_id = NULL` and `end_at` to its exclusive end.
   Resume, verify and restore the saved bounds/cursor while paused if continuing a longer pass.
   Counters are cumulative across replays. Existing v2 rows are never overwritten: investigate
   mismatches separately. After verification remove the schedule by PR.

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

Sample settled minutes at the beginning, month boundaries, high traffic, throughout rollout
and beyond the chosen end. Use short timeouts; shrink the slice if it exceeds 1,000 rows.
Expect zero missing and mismatched rows. Also check the reverse direction in small bounded
windows for orphan v2 rows. Repeat after delayed writes drain; samples do not prove cutover parity.

```sql
WITH sample AS MATERIALIZED (
  SELECT id, created_at, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens
  FROM microdollar_usage WHERE created_at >= '<start UTC>' AND created_at < '<end UTC>'
  ORDER BY created_at, id LIMIT 1001
)
SELECT count(*) AS sampled, count(*) FILTER (WHERE v.id IS NULL) AS missing,
  count(*) FILTER (WHERE v.id IS NOT NULL AND
    (u.cost, u.input_tokens, u.output_tokens, u.cache_write_tokens, u.cache_hit_tokens, m.status_code, m.market_cost)
    IS DISTINCT FROM
    (v.cost, v.input_tokens, v.output_tokens, v.cache_write_tokens, v.cache_hit_tokens, v.status_code, v.market_cost)) AS mismatched
FROM sample u LEFT JOIN microdollar_usage_metadata m USING (id)
LEFT JOIN LATERAL (SELECT * FROM microdollar_usage_v2 WHERE id = u.id AND created_at = u.created_at LIMIT 1) v ON true;
```

Use `pg_class.reltuples` and `pg_stat_user_tables.n_live_tup` for `microdollar_usage` as rough
starting estimates, not `count(*)`. Include overlap in scanned work. ETA = remaining rows /
observed `Δscanned` per wall second including pauses. From Dec 22 noon UTC to Jan 4 2027 UTC
is 1,080,000 seconds: **926 rows/s per billion** before ramp and downtime. Recompute daily.
If that exceeds the demonstrated safe rate, move the date.
