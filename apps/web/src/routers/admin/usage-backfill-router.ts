import { microdollar_usage_v2_backfill as checkpointTable } from '@kilocode/db/schema';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import * as z from 'zod';
import {
  BATCH_ROWS,
  MAX_BATCHES,
  MIN_START_INTERVAL_MS,
  SETTLE_INTERVAL,
} from '@/lib/microdollar-usage-backfill';
import { getUsageOrganizationIndexProgress } from '@/lib/usage-v2-organization-indexes';

const BackfillState = z.enum([
  'unconfigured',
  'paused',
  'indexing',
  'blocked',
  'unsettled',
  'running',
  'complete',
]);
type BackfillState = z.infer<typeof BackfillState>;

const singleton = eq(checkpointTable.singleton, true);

async function readCheckpoint(connection: DrizzleConnection, forUpdate = false) {
  const query = connection
    .select({
      paused: checkpointTable.paused,
      scanned: checkpointTable.scanned,
      inserted: checkpointTable.inserted,
      cursorAt: checkpointTable.cursor_at,
      endAt: checkpointTable.end_at,
      lastStartedAt: checkpointTable.last_started_at,
      complete: sql<boolean>`${checkpointTable.cursor_at} = ${checkpointTable.end_at}`,
      settled: sql<boolean>`${checkpointTable.end_at} <= now() - ${SETTLE_INTERVAL}`,
    })
    .from(checkpointTable)
    .where(singleton);
  const rows = await (forUpdate ? query.for('update') : query);
  return rows.at(0);
}

type Checkpoint = NonNullable<Awaited<ReturnType<typeof readCheckpoint>>>;
type IndexProgress = Awaited<ReturnType<typeof getUsageOrganizationIndexProgress>>;

function backfillState(checkpoint: Checkpoint | undefined, indexes: IndexProgress): BackfillState {
  if (checkpoint?.complete) return 'complete';
  if (indexes.indexConflict) return 'blocked';
  if (!checkpoint) return 'unconfigured';
  if (checkpoint.paused) return 'paused';
  if (indexes.indexesTotal === 0 || indexes.indexesReady < indexes.indexesTotal) return 'indexing';
  return checkpoint.settled ? 'running' : 'unsettled';
}

function checkpointChanged() {
  return new TRPCError({
    code: 'CONFLICT',
    message: 'The backfill state changed. Refresh its status and try again.',
  });
}

function toIso(timestamp: string | null | undefined) {
  return timestamp == null ? null : new Date(timestamp).toISOString();
}

export const adminUsageBackfillRouter = createTRPCRouter({
  get: adminProcedure.query(async () => {
    const [checkpoint, indexes] = await Promise.all([
      readCheckpoint(db),
      getUsageOrganizationIndexProgress(db),
    ]);
    return {
      state: backfillState(checkpoint, indexes),
      enabled: checkpoint ? !checkpoint.paused && !checkpoint.complete : false,
      scanned: checkpoint?.scanned ?? 0,
      inserted: checkpoint?.inserted ?? 0,
      cursorAt: toIso(checkpoint?.cursorAt),
      endAt: toIso(checkpoint?.endAt),
      lastStartedAt: toIso(checkpoint?.lastStartedAt),
      ...indexes,
      batchRows: BATCH_ROWS,
      intervalMs: MIN_START_INTERVAL_MS,
      maxBatches: MAX_BATCHES,
    };
  }),

  setEnabled: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'usage_backfill.set_enabled' } })
    .input(z.object({ enabled: z.boolean(), expectedState: BackfillState }))
    .mutation(async ({ input }) => {
      const { enabled, expectedState } = input;
      addAdminAuditMetadata({ enabled, expectedState });

      // There is no row to lock on first activation. The unique key arbitrates concurrent
      // inserts without updating an existing row, including one the cron already paused.
      if (enabled && expectedState === 'unconfigured') {
        if ((await getUsageOrganizationIndexProgress(db)).indexConflict) throw checkpointChanged();
        const inserted = await db.execute(sql`
          INSERT INTO ${checkpointTable} DEFAULT VALUES ON CONFLICT (singleton) DO NOTHING
        `);
        if (!inserted.rowCount) throw checkpointChanged();
        return;
      }

      await db.transaction(async tx => {
        // The cron also locks this row to copy a batch or updates it to pause on an unsafe probe.
        const checkpoint = await readCheckpoint(tx, true);
        const indexes = await getUsageOrganizationIndexProgress(tx);
        const state = backfillState(checkpoint, indexes);
        if (state !== expectedState) throw checkpointChanged();
        if (enabled && indexes.indexConflict) throw checkpointChanged();
        if (!checkpoint) return;
        if (state === 'complete') {
          if (enabled) {
            throw new TRPCError({ code: 'CONFLICT', message: 'The backfill is already complete.' });
          }
          return;
        }
        if (checkpoint.paused === enabled) {
          await tx.update(checkpointTable).set({ paused: !enabled }).where(singleton);
        }
      });
    }),
});
