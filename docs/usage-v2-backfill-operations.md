# Usage v2 backfill operations

Temporary runbook for copying `microdollar_usage` and `microdollar_usage_metadata`
into `microdollar_usage_v2`. Delete it with the cron. For the rollout and the
schema rules, see [the database guide](../packages/db/AGENTS.md#microdollar-usage-dual-writes).

## Control the job

Use **Gateway → Monitoring → Usage backfill** (`/admin/gateway?tab=usage-backfill`)
to enable, pause or resume the cron. The first enable creates the checkpoint on
the primary.

The default pace is 500 rows every 5 seconds, up to 12 batches per run. Check
replica lag, WAL and vacuum progress before changing the batch size or minimum
start interval. A change ends the current run after any in-flight batch and applies on
the next run. Allowed ranges are in `apps/web/src/lib/usage-backfill-pacing.ts`.

## Safety stops

A safety stop halts copying without changing `paused`. If replication is otherwise
healthy and replay delay reaches 5 seconds, the cron waits 5 seconds and reruns
the safety checks within the same run. It resumes at the saved pace only once all
checks pass. Other stops, or too little time for another check, defer recovery to
the next minute's invocation.

| Area | Stops on | Limits defined in |
|---|---|---|
| Replication | Unhealthy, missing, disabled or lagging replicas | `apps/web/src/lib/microdollar-usage-backfill.ts` |
| Vacuum | Too many inserts since the last vacuum on any v2 partition | `apps/web/src/lib/microdollar-usage-backfill.ts` |
| Live ingest | Queue backlog, sustained writer rejections or failures, or missing or stale health data | `apps/web/src/lib/usage-backfill-ingest.ts` |

A replica disabled for reads still receives WAL, so it also stops the job. After
an ingest stop, the job needs healthy observations in two adjacent UTC minutes.

## Monitor progress

In the Axiom `vercel` dataset, filter parsed `message.type` on
`microdollar_usage_backfill` and group by `runId`. A `replication_retry` event
marks each wait for replay lag to clear. Each minute's invocation can
wait up to 40 seconds for the previous run to release its lock (`lockWaitMs`).
A `locked` summary means it skipped that tick. The 58-second budget for starting
batches includes handoff, health checks and retry waits. Compare `totalScanned`
on two `batch` events over elapsed wall time to account for skipped ticks and
safety stops. The summary ETA uses a planner estimate and the current run's
rate over at least one minute, excluding the handoff wait.

## Replay a gap

1. Pause the job.
2. Rewind `cursor_at` and clear `cursor_id` in `microdollar_usage_v2_backfill`.
3. Resume the job. It skips existing `(id, created_at)` rows.

## Finish

When `cursor_at = end_at`, verify every month against the legacy tables. Then
remove the cron, its admin controls and this runbook by PR.
