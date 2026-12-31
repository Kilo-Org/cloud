import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import {
  backfillUsageV2CTEs,
  tryUsageBackfillLock,
  usageMetadataReturning,
} from '@kilocode/db/microdollar-usage-v2';
import {
  resolveUsageDimensions,
  usageV2DimensionValues,
  type UsageV2DimensionSourceRow,
} from '@kilocode/db/usage-dimension-resolver';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { KNOWN_READ_REPLICA_COUNT } from '@kilocode/web-shared/lib/read-replicas';
import { collectReplicationHealth } from '@/lib/replication-health';
import { INGEST_PROBE_BUDGET_MS, ingestSafety } from '@/lib/usage-backfill-ingest';
import { BackfillPacing, maxBackfillBatches, RUN_BUDGET_MS } from '@/lib/usage-backfill-pacing';
import { createBackfillTelemetry, type BackfillTelemetry } from '@/lib/usage-backfill-telemetry';

export const SETTLE_INTERVAL = sql`interval '1 hour'`;
const HEALTH_RECHECK_MS = 20_000;
const REPLICATION_RETRY_MS = 5_000;

type Cursor = { cursor_at: string; cursor_id: string | null; end_at: string };
type CopyResult = {
  scanned: number;
  inserted: number;
  metadata_fallbacks: number;
  total_scanned: number;
  total_inserted: number;
  cursor_at: string;
  end_at: string;
  complete: boolean;
};

// Bind the timestamps as PostgreSQL text, not JS dates: truncating a microsecond can
// strand the cursor. idx_created_at supplies the presorted key for an incremental sort;
// the UUID only orders ties. Limit the source BEFORE excluding previously mirrored rows.
function pageAfter({ cursor_at, cursor_id }: Pick<Cursor, 'cursor_at' | 'cursor_id'>) {
  return cursor_id
    ? sql`AND (created_at, id) > (${cursor_at}::timestamptz, ${cursor_id}::uuid)`
    : sql``;
}

function pageDimensionRows({ cursor_at, cursor_id, end_at }: Cursor, batchRows: number) {
  return sql`
    WITH page AS MATERIALIZED (
      SELECT id, created_at, model, requested_model, provider, inference_provider, project_id
      FROM microdollar_usage
      WHERE created_at >= ${cursor_at}::timestamptz AND created_at < ${end_at}::timestamptz ${pageAfter({ cursor_at, cursor_id })}
      ORDER BY created_at, id LIMIT ${batchRows}
    ), microdollar_usage_ins AS MATERIALIZED (
      SELECT p.* FROM page p WHERE NOT EXISTS (
        SELECT FROM microdollar_usage_v2 v WHERE v.id = p.id AND v.created_at = p.created_at
        OFFSET 0
      )
    ), nearby AS MATERIALIZED (
      SELECT id, session_id, parent_session_id, machine_id FROM microdollar_usage_metadata
      WHERE created_at >= (SELECT min(created_at) FROM microdollar_usage_ins)
        AND created_at <= (SELECT max(created_at) FROM microdollar_usage_ins)
      ORDER BY created_at LIMIT ${2 * batchRows}
    ), fallback_ids AS MATERIALIZED (
      SELECT u.id FROM microdollar_usage_ins u
      WHERE NOT EXISTS (SELECT FROM nearby m WHERE m.id = u.id)
    ), metadata_ins AS MATERIALIZED (
      SELECT m.* FROM nearby m JOIN microdollar_usage_ins u USING (id)
      UNION ALL
      SELECT fallback.* FROM fallback_ids u
      CROSS JOIN LATERAL (
        SELECT id, session_id, parent_session_id, machine_id FROM microdollar_usage_metadata WHERE id = u.id LIMIT 1
      ) fallback
      LIMIT ${batchRows}
    )
    SELECT u.model, u.requested_model, u.provider, u.inference_provider, u.project_id,
      m.session_id, m.parent_session_id, m.machine_id
    FROM microdollar_usage_ins u
    LEFT JOIN metadata_ins m ON m.id = u.id
  `;
}

function copyPage(cursor: Cursor, batchRows: number) {
  const { cursor_at, end_at } = cursor;
  const after = pageAfter(cursor);
  return sql`
    WITH page AS MATERIALIZED (
      SELECT * FROM microdollar_usage
      WHERE created_at >= ${cursor_at}::timestamptz AND created_at < ${end_at}::timestamptz ${after}
      ORDER BY created_at, id LIMIT ${batchRows}
    ), microdollar_usage_ins AS MATERIALIZED (
      SELECT p.* FROM page p WHERE NOT EXISTS (
        SELECT FROM microdollar_usage_v2 v WHERE v.id = p.id AND v.created_at = p.created_at
        OFFSET 0 -- correlated PK probe with runtime partition pruning, never hash the ledger
      )
    ), nearby AS MATERIALIZED (
      -- Prefer one contiguous range over random UUID probes on the large metadata index.
      -- Bound even this read: identical timestamps and gaps need not have similar density.
      SELECT ${usageMetadataReturning} FROM microdollar_usage_metadata
      WHERE created_at >= (SELECT min(created_at) FROM microdollar_usage_ins)
        AND created_at <= (SELECT max(created_at) FROM microdollar_usage_ins)
      ORDER BY created_at LIMIT ${2 * batchRows}
    ), fallback_ids AS MATERIALIZED (
      SELECT u.id FROM microdollar_usage_ins u
      WHERE NOT EXISTS (SELECT FROM nearby m WHERE m.id = u.id)
    ), metadata_ins AS MATERIALIZED (
      SELECT m.* FROM nearby m JOIN microdollar_usage_ins u USING (id)
      UNION ALL
      SELECT fallback.* FROM fallback_ids u
      CROSS JOIN LATERAL (
        SELECT ${usageMetadataReturning} FROM microdollar_usage_metadata WHERE id = u.id LIMIT 1
      ) fallback
      -- Both tables have unique IDs and the two branches are disjoint. Expose
      -- that page bound so PostgreSQL doesn't overestimate the join and hash
      -- all of kilocode_users for each large batch.
      LIMIT ${batchRows}
    ), ${backfillUsageV2CTEs},
    counts AS (
      SELECT (SELECT count(*)::int FROM page) AS scanned,
             (SELECT count(*)::int FROM usage_v2_ins) AS inserted,
             (SELECT count(*)::int FROM fallback_ids) AS metadata_fallbacks
    ), tail AS (SELECT created_at, id FROM page ORDER BY created_at DESC, id DESC LIMIT 1)
    UPDATE microdollar_usage_v2_backfill b SET
      cursor_at = CASE WHEN counts.scanned < ${batchRows} THEN b.end_at ELSE tail.created_at END,
      cursor_id = CASE WHEN counts.scanned = ${batchRows} THEN tail.id END,
      scanned = b.scanned + counts.scanned, inserted = b.inserted + counts.inserted,
      last_started_at = transaction_timestamp()
    FROM counts LEFT JOIN tail ON true WHERE b.singleton
    RETURNING counts.scanned, counts.inserted, counts.metadata_fallbacks,
      b.scanned::float8 AS total_scanned, b.inserted::float8 AS total_inserted,
      b.cursor_at::text, b.end_at::text, b.cursor_at = b.end_at AS complete
  `;
}

type Batch =
  | { status: 'unconfigured' | 'busy' | 'paused' | 'unsettled' | 'complete' | 'pacing_changed' }
  | { status: 'throttled'; waitMs: number }
  | ({ status: 'copied' | 'complete' } & CopyResult);

export async function backfillUsageBatch(
  db: DrizzleDatabase,
  runPacing?: BackfillPacing
): Promise<Batch> {
  return db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL lock_timeout = '100ms'; SET LOCAL statement_timeout = '4s';
      SET LOCAL idle_in_transaction_session_timeout = '5s'; SET LOCAL jit = off`);
    const {
      rows: [state],
    } = await tx.execute<
      Cursor & {
        locked: boolean;
        paused: boolean;
        complete: boolean;
        settled: boolean;
        wait_ms: number;
      }
    >(sql`
      SELECT ${tryUsageBackfillLock} AS locked, paused, cursor_at::text, cursor_id, end_at::text,
        cursor_at = end_at AS complete, end_at <= now() - ${SETTLE_INTERVAL} AS settled,
        batch_rows AS "batchRows", interval_ms AS "intervalMs",
        greatest(0, ceil(interval_ms - extract(epoch FROM (now() - last_started_at)) * 1000))::int AS wait_ms
      FROM microdollar_usage_v2_backfill WHERE singleton FOR UPDATE SKIP LOCKED
    `);
    if (!state) {
      const checkpoint = await tx.execute(sql`SELECT FROM microdollar_usage_v2_backfill`);
      return { status: checkpoint.rowCount ? 'busy' : 'unconfigured' };
    }
    if (!state.locked) return { status: 'busy' };
    if (state.complete) return { status: 'complete' };
    if (state.paused) return { status: 'paused' };
    if (!state.settled) return { status: 'unsettled' };
    // A save waits for the in-flight page's row lock. Don't start another page
    // with a stale pace or mix two different batch caps in one invocation.
    const { batchRows, intervalMs } = BackfillPacing.parse(state);
    if (runPacing && (runPacing.batchRows !== batchRows || runPacing.intervalMs !== intervalMs)) {
      return { status: 'pacing_changed' };
    }
    if (state.wait_ms > 0) return { status: 'throttled', waitMs: state.wait_ms };
    const { rows: dimensionRows } = await tx.execute<UsageV2DimensionSourceRow>(
      pageDimensionRows(state, batchRows)
    );
    await resolveUsageDimensions(tx, usageV2DimensionValues(dimensionRows), { remember: false });
    const {
      rows: [page],
    } = await tx.execute<CopyResult>(copyPage(state, batchRows));
    return { status: page.complete ? 'complete' : 'copied', ...page };
  });
}

async function checkSafety(db: DrizzleDatabase, telemetry: BackfillTelemetry, deadline: number) {
  if (Date.now() + INGEST_PROBE_BUDGET_MS > deadline) return { stop: 'budget' } as const;

  // Join both probes before releasing the cron lock, even if one fails: ingest
  // may still be publishing recovery state. Keep ingest stops first as before.
  const [ingest, replication] = await Promise.allSettled([
    ingestSafety(telemetry, deadline),
    collectReplicationHealth().then(health => ({ health, checkedAt: Date.now() })),
  ]);
  if (ingest.status === 'rejected') throw ingest.reason;
  if (ingest.value.stop !== null) return ingest.value;
  telemetry.context.phase = 'replication';
  if (replication.status === 'rejected') throw replication.reason;
  const { health, checkedAt } = replication.value;
  // Disabling read routing also suppresses the probe but does not stop WAL delivery.
  // Never increase write load while a physical replica cannot be monitored.
  const expectedReplicas = KNOWN_READ_REPLICA_COUNT - health.disabledReplicas.length;
  const safe =
    health.healthy &&
    health.disabledReplicas.length === 0 &&
    health.replicas.length === expectedReplicas &&
    health.replicas.every(
      r =>
        r.replay_delay_seconds !== null &&
        r.replay_delay_seconds < 5 &&
        r.receive_replay_gap_bytes !== null &&
        Number(r.receive_replay_gap_bytes) < 32 * 1024 * 1024
    );
  telemetry.log('replication', {
    healthy: health.healthy,
    safeToCopy: safe,
    expectedReplicas,
    disabledReplicas: health.disabledReplicas,
    probeErrors: health.errors.length,
    replicas: health.replicas.map(replica => ({
      name: replica.name,
      status: replica.status,
      replayDelaySeconds: replica.replay_delay_seconds,
      replayGapBytes:
        replica.receive_replay_gap_bytes === null ? null : Number(replica.receive_replay_gap_bytes),
    })),
  });
  if (!safe) {
    return { stop: health.disabledReplicas.length ? 'replica_disabled' : 'replication' } as const;
  }
  if (Date.now() >= deadline) return { stop: 'budget' } as const;
  // Migration 0552 schedules an insert vacuum every 500k rows. Don't let multiple
  // cycles pile up while the previous partition is still freezing.
  telemetry.context.phase = 'vacuum';
  const { rows: partitions } = await db.execute<{
    partition: string;
    insertsSinceVacuum: number;
  }>(sql`
    SELECT leaf.relname AS partition, pg_stat_get_ins_since_vacuum(leaf.oid)::float8 AS "insertsSinceVacuum"
    FROM pg_inherits JOIN pg_class leaf ON leaf.oid = inhrelid
    WHERE inhparent = 'microdollar_usage_v2'::regclass ORDER BY leaf.relname
  `);
  const maxInsertsSinceVacuum = Math.max(0, ...partitions.map(p => p.insertsSinceVacuum));
  telemetry.log('vacuum', { maxInsertsSinceVacuum, partitions });
  if (maxInsertsSinceVacuum >= 1_500_000) return { stop: 'vacuum' } as const;
  // A slower ingest or vacuum check must not extend the replica sample's lifetime.
  return {
    stop: null,
    expiresAt: Math.min(ingest.value.expiresAt, checkedAt + HEALTH_RECHECK_MS),
  } as const;
}

export async function runUsageBackfill(
  db: DrizzleDatabase,
  telemetry = createBackfillTelemetry(),
  budgetMs = RUN_BUDGET_MS
) {
  const { context, log } = telemetry;
  context.phase = 'checkpoint';
  const deadline = Date.now() + Math.max(0, budgetMs);
  const {
    rows: [state],
  } = await db.execute<{
    paused: boolean;
    complete: boolean;
    cursor_at: string;
    end_at: string;
    scanned: number;
    inserted: number;
  }>(sql`
    SELECT paused, cursor_at = end_at AS complete, cursor_at::text, end_at::text,
      batch_rows AS "batchRows", interval_ms AS "intervalMs",
      scanned::float8 AS scanned, inserted::float8 AS inserted FROM microdollar_usage_v2_backfill
  `);
  if (state) {
    context.cursorAt = state.cursor_at;
    context.endAt = state.end_at;
    context.totalScanned = state.scanned;
    context.totalInserted = state.inserted;
  }
  if (!state || state.paused || state.complete) {
    return { status: !state ? 'unconfigured' : state.complete ? 'complete' : 'paused' };
  }
  const pacing = BackfillPacing.parse(state);
  const maxBatches = maxBackfillBatches(pacing.intervalMs);
  let nextProbe = 0;
  log('start', {
    batchRows: pacing.batchRows,
    minStartIntervalMs: pacing.intervalMs,
    maxBatches,
  });
  const progress = {
    batches: 0,
    scanned: 0,
    inserted: 0,
    metadataFallbacks: 0,
    cursorAt: state.cursor_at,
    slowestBatchMs: 0,
  };
  while (progress.batches < maxBatches && Date.now() < deadline) {
    if (Date.now() >= nextProbe) {
      const safety = await checkSafety(db, telemetry, deadline);
      if (safety.stop === 'budget') break;
      // Leave nextProbe due so every gate must pass again before copying.
      if (
        safety.stop === 'replication' &&
        Date.now() + REPLICATION_RETRY_MS + INGEST_PROBE_BUDGET_MS < deadline
      ) {
        log('replication_retry', { waitMs: REPLICATION_RETRY_MS });
        await sleep(REPLICATION_RETRY_MS);
        continue;
      }
      if (safety.stop !== null) return { status: 'unsafe', stop: safety.stop, ...progress };
      // Pull the last recheck forward to the start of the final safety window.
      // Even a 10s pacing interval then leaves room for the full 8s ingest probe.
      const checkedAt = Date.now();
      const finalWindow = deadline - HEALTH_RECHECK_MS;
      nextProbe = Math.min(checkedAt < finalWindow ? finalWindow : deadline, safety.expiresAt);
      if (Date.now() >= deadline) break;
      if (Date.now() >= nextProbe) continue;
    }
    const started = Date.now();
    context.phase = 'copy';
    const batch = await backfillUsageBatch(db, pacing);
    if (batch.status === 'throttled') {
      if (Date.now() + batch.waitMs >= deadline) break;
      await sleep(batch.waitMs);
      continue;
    }
    if ('scanned' in batch) {
      const batchMs = Date.now() - started;
      const fromCursorAt = context.cursorAt;
      context.cursorAt = batch.cursor_at;
      context.endAt = batch.end_at;
      context.totalScanned = batch.total_scanned;
      context.totalInserted = batch.total_inserted;
      progress.batches++;
      progress.scanned += batch.scanned;
      progress.inserted += batch.inserted;
      progress.cursorAt = batch.cursor_at;
      progress.metadataFallbacks += batch.metadata_fallbacks;
      progress.slowestBatchMs = Math.max(progress.slowestBatchMs, batchMs);
      log('batch', {
        batch: progress.batches,
        batchMs,
        fromCursorAt,
        scanned: batch.scanned,
        inserted: batch.inserted,
        metadataFallbacks: batch.metadata_fallbacks,
        executionRowsPerSecond: (batch.scanned * 1000) / Math.max(1, batchMs),
      });
    }
    if (batch.status !== 'copied') return { status: batch.status, ...progress };
    const delay = started + pacing.intervalMs - Date.now();
    if (progress.batches === maxBatches || Date.now() + delay >= deadline) break;
    if (delay > 0) await sleep(delay);
  }
  return { status: 'budget', ...progress };
}
