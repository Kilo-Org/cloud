import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import {
  backfillUsageV2CTEs,
  tryUsageBackfillLock,
  usageMetadataReturning,
} from '@kilocode/db/microdollar-usage-v2';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { KNOWN_READ_REPLICA_COUNT } from '@kilocode/web-shared/lib/read-replicas';
import { collectReplicationHealth } from '@/lib/replication-health';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { prepareUsageOrganizationIndex } from '@/lib/usage-v2-organization-indexes';
import { createBackfillTelemetry, type BackfillTelemetry } from '@/lib/usage-backfill-telemetry';

// Change only by review after observing freeze cycles. See packages/db/AGENTS.md.
export const BATCH_ROWS = 500;
export const MIN_START_INTERVAL_MS = 5_000;
export const SETTLE_INTERVAL = sql`interval '24 hours'`;
const RUN_BUDGET_MS = 50_000;
export const MAX_BATCHES = Math.ceil(RUN_BUDGET_MS / MIN_START_INTERVAL_MS);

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
function copyPage({ cursor_at, cursor_id, end_at }: Cursor) {
  const after = cursor_id
    ? sql`AND (created_at, id) > (${cursor_at}::timestamptz, ${cursor_id}::uuid)`
    : sql``;
  return sql`
    WITH page AS MATERIALIZED (
      SELECT * FROM microdollar_usage
      WHERE created_at >= ${cursor_at}::timestamptz AND created_at < ${end_at}::timestamptz ${after}
      ORDER BY created_at, id LIMIT ${BATCH_ROWS}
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
      ORDER BY created_at LIMIT ${2 * BATCH_ROWS}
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
    ), ${backfillUsageV2CTEs},
    counts AS (
      SELECT (SELECT count(*)::int FROM page) AS scanned,
             (SELECT count(*)::int FROM usage_v2_ins) AS inserted,
             (SELECT count(*)::int FROM fallback_ids) AS metadata_fallbacks
    ), tail AS (SELECT created_at, id FROM page ORDER BY created_at DESC, id DESC LIMIT 1)
    UPDATE microdollar_usage_v2_backfill b SET
      cursor_at = CASE WHEN counts.scanned < ${BATCH_ROWS} THEN b.end_at ELSE tail.created_at END,
      cursor_id = CASE WHEN counts.scanned = ${BATCH_ROWS} THEN tail.id END,
      scanned = b.scanned + counts.scanned, inserted = b.inserted + counts.inserted,
      last_started_at = transaction_timestamp()
    FROM counts LEFT JOIN tail ON true WHERE b.singleton
    RETURNING counts.scanned, counts.inserted, counts.metadata_fallbacks,
      b.scanned::float8 AS total_scanned, b.inserted::float8 AS total_inserted,
      b.cursor_at::text, b.end_at::text, b.cursor_at = b.end_at AS complete
  `;
}

type Batch =
  | { status: 'unconfigured' | 'busy' | 'paused' | 'unsettled' | 'complete' }
  | { status: 'throttled'; waitMs: number }
  | ({ status: 'copied' | 'complete' } & CopyResult);

export async function backfillUsageBatch(db: DrizzleDatabase): Promise<Batch> {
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
        greatest(0, ceil(${MIN_START_INTERVAL_MS} - extract(epoch FROM (now() - last_started_at)) * 1000))::int AS wait_ms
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
    if (state.wait_ms > 0) return { status: 'throttled', waitMs: state.wait_ms };
    const {
      rows: [page],
    } = await tx.execute<CopyResult>(copyPage(state));
    return { status: page.complete ? 'complete' : 'copied', ...page };
  });
}

async function safeToCopy(db: DrizzleDatabase, telemetry: BackfillTelemetry) {
  telemetry.context.phase = 'replication';
  const health = await collectReplicationHealth();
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
  if (!safe) return health.disabledReplicas.length ? 'replica_disabled' : 'replication';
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
  return maxInsertsSinceVacuum >= 1_500_000 ? 'vacuum' : null;
}

export async function runUsageBackfill(db: DrizzleDatabase, telemetry = createBackfillTelemetry()) {
  const { context, log } = telemetry;
  context.phase = 'checkpoint';
  const deadline = Date.now() + RUN_BUDGET_MS;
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
  let nextProbe = 0;
  log('start', {
    batchRows: BATCH_ROWS,
    minStartIntervalMs: MIN_START_INTERVAL_MS,
    maxBatches: MAX_BATCHES,
  });
  const progress = {
    batches: 0,
    scanned: 0,
    inserted: 0,
    metadataFallbacks: 0,
    cursorAt: state.cursor_at,
    slowestBatchMs: 0,
  };
  while (progress.batches < MAX_BATCHES && Date.now() < deadline) {
    if (Date.now() >= nextProbe) {
      const stop = await safeToCopy(db, telemetry);
      if (stop) {
        context.phase = 'pause';
        await db.execute(
          sql`UPDATE microdollar_usage_v2_backfill SET paused = true WHERE NOT paused`
        );
        return { status: 'unsafe', stop, ...progress };
      }
      // Index existing leaves before copying. New leaves are indexed before attachment.
      if (nextProbe === 0) {
        context.phase = 'indexing';
        try {
          const indexing = await prepareUsageOrganizationIndex(db, telemetry);
          if (indexing) return indexing;
        } catch (error) {
          // A cancelled build can leave an invalid index. Don't repeatedly rebuild it
          // against the same blocker. Resume after checking old snapshots and locks.
          const code = getPostgresErrorCode(error);
          if (code !== '57014' && code !== '55P03') throw error;
          await db.execute(
            sql`UPDATE microdollar_usage_v2_backfill SET paused = true WHERE NOT paused`
          );
          return { status: 'unsafe', stop: 'index_timeout', code, ...progress };
        }
      }
      nextProbe = Date.now() + 20_000;
      if (Date.now() >= deadline) break;
    }
    const started = Date.now();
    context.phase = 'copy';
    const batch = await backfillUsageBatch(db);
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
    const delay = started + MIN_START_INTERVAL_MS - Date.now();
    if (progress.batches === MAX_BATCHES || Date.now() + delay >= deadline) break;
    if (delay > 0) await sleep(delay);
  }
  return { status: 'budget', ...progress };
}
