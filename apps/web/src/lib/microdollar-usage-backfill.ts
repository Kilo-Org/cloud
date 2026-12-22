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
import { prepareUsageOrganizationIndex } from '@/lib/usage-v2-organization-indexes';

// Change only by review after observing freeze cycles. See docs/usage-v2-backfill.md.
const BATCH_ROWS = 500;
const MIN_START_INTERVAL_MS = 5_000;
const RUN_BUDGET_MS = 50_000;
const MAX_BATCHES = Math.ceil(RUN_BUDGET_MS / MIN_START_INTERVAL_MS);

type Cursor = { cursor_at: string; cursor_id: string | null; end_at: string };
type CopyResult = { scanned: number; inserted: number; cursor_at: string; complete: boolean };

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
    ), metadata_ins AS MATERIALIZED (
      SELECT m.* FROM nearby m JOIN microdollar_usage_ins u USING (id)
      UNION ALL
      SELECT fallback.* FROM microdollar_usage_ins u
      CROSS JOIN LATERAL (
        SELECT ${usageMetadataReturning} FROM microdollar_usage_metadata WHERE id = u.id LIMIT 1
      ) fallback
      WHERE NOT EXISTS (SELECT FROM nearby m WHERE m.id = u.id)
    ), ${backfillUsageV2CTEs},
    counts AS (
      SELECT (SELECT count(*)::int FROM page) AS scanned,
             (SELECT count(*)::int FROM usage_v2_ins) AS inserted
    ), tail AS (SELECT created_at, id FROM page ORDER BY created_at DESC, id DESC LIMIT 1)
    UPDATE microdollar_usage_v2_backfill b SET
      cursor_at = CASE WHEN counts.scanned < ${BATCH_ROWS} THEN b.end_at ELSE tail.created_at END,
      cursor_id = CASE WHEN counts.scanned = ${BATCH_ROWS} THEN tail.id END,
      scanned = b.scanned + counts.scanned, inserted = b.inserted + counts.inserted,
      last_started_at = transaction_timestamp()
    FROM counts LEFT JOIN tail ON true WHERE b.singleton
    RETURNING counts.scanned, counts.inserted, b.cursor_at::text, b.cursor_at = b.end_at AS complete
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
        cursor_at = end_at AS complete, end_at <= now() - interval '24 hours' AS settled,
        greatest(0, ceil(${MIN_START_INTERVAL_MS} - extract(epoch FROM (now() - last_started_at)) * 1000))::int AS wait_ms
      FROM microdollar_usage_v2_backfill WHERE singleton FOR UPDATE SKIP LOCKED
    `);
    if (!state) {
      const checkpoint = await tx.execute(sql`SELECT FROM microdollar_usage_v2_backfill`);
      return { status: checkpoint.rowCount ? 'busy' : 'unconfigured' };
    }
    if (!state.locked) return { status: 'busy' };
    if (state.paused) return { status: 'paused' };
    if (state.complete) return { status: 'complete' };
    if (!state.settled) return { status: 'unsettled' };
    if (state.wait_ms > 0) return { status: 'throttled', waitMs: state.wait_ms };
    const {
      rows: [page],
    } = await tx.execute<CopyResult>(copyPage(state));
    return { status: page.complete ? 'complete' : 'copied', ...page };
  });
}

async function safeToCopy(db: DrizzleDatabase) {
  const health = await collectReplicationHealth();
  if (
    !health.healthy ||
    health.replicas.length !== KNOWN_READ_REPLICA_COUNT ||
    health.replicas.some(
      r =>
        r.replay_delay_seconds === null ||
        r.replay_delay_seconds >= 5 ||
        r.receive_replay_gap_bytes === null ||
        Number(r.receive_replay_gap_bytes) >= 32 * 1024 * 1024
    )
  ) {
    return 'replication';
  }
  // Migration 0552 schedules an insert vacuum every 500k rows. Don't let multiple
  // cycles pile up while the previous partition is still freezing.
  const {
    rows: [stats],
  } = await db.execute<{ behind: boolean }>(sql`
    SELECT EXISTS (
      SELECT FROM pg_inherits WHERE inhparent = 'microdollar_usage_v2'::regclass
        AND pg_stat_get_ins_since_vacuum(inhrelid) >= 1500000
    ) AS behind
  `);
  return stats.behind ? 'vacuum' : null;
}

export async function runUsageBackfill(db: DrizzleDatabase) {
  const deadline = Date.now() + RUN_BUDGET_MS;
  const {
    rows: [state],
  } = await db.execute<{ paused: boolean; complete: boolean; cursor_at: string }>(sql`
    SELECT paused, cursor_at = end_at AS complete, cursor_at::text FROM microdollar_usage_v2_backfill
  `);
  if (!state || state.paused || state.complete) {
    return { status: !state ? 'unconfigured' : state.paused ? 'paused' : 'complete' };
  }
  let nextProbe = 0;
  const progress = {
    batches: 0,
    scanned: 0,
    inserted: 0,
    cursorAt: state.cursor_at,
    slowestBatchMs: 0,
  };
  while (progress.batches < MAX_BATCHES && Date.now() < deadline) {
    if (Date.now() >= nextProbe) {
      const stop = await safeToCopy(db);
      if (stop) {
        await db.execute(
          sql`UPDATE microdollar_usage_v2_backfill SET paused = true WHERE NOT paused`
        );
        return { status: 'unsafe', stop, ...progress };
      }
      // Index existing leaves before copying. New leaves are indexed before attachment.
      if (nextProbe === 0) {
        const indexing = await prepareUsageOrganizationIndex(db);
        if (indexing) return indexing;
      }
      nextProbe = Date.now() + 20_000;
      if (Date.now() >= deadline) break;
    }
    const started = Date.now();
    const batch = await backfillUsageBatch(db);
    if (batch.status === 'throttled') {
      if (Date.now() + batch.waitMs >= deadline) break;
      await sleep(batch.waitMs);
      continue;
    }
    if ('scanned' in batch) {
      progress.batches++;
      progress.scanned += batch.scanned;
      progress.inserted += batch.inserted;
      progress.cursorAt = batch.cursor_at;
      progress.slowestBatchMs = Math.max(progress.slowestBatchMs, Date.now() - started);
    }
    if (batch.status !== 'copied') return { status: batch.status, ...progress };
    const delay = started + MIN_START_INTERVAL_MS - Date.now();
    if (progress.batches === MAX_BATCHES || Date.now() + delay >= deadline) break;
    if (delay > 0) await sleep(delay);
  }
  return { status: 'budget', ...progress };
}
