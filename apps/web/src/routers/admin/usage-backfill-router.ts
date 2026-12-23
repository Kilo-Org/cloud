import { microdollar_usage_v2_backfill as checkpointTable } from '@kilocode/db/schema';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { and, eq, lt, sql } from 'drizzle-orm';
import * as z from 'zod';
import { SETTLE_INTERVAL } from '@/lib/microdollar-usage-backfill';
import {
  BackfillPacing,
  DEFAULT_BACKFILL_PACING,
  maxBackfillBatches,
} from '@/lib/usage-backfill-pacing';

const BackfillState = z.enum(['unconfigured', 'paused', 'unsettled', 'running', 'complete']);
type BackfillState = z.infer<typeof BackfillState>;

// An operator must still be able to pause or correct a saved pace if ranges narrow.
const ExpectedPacing = z.object({ batchRows: z.int(), intervalMs: z.int() });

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
      batchRows: checkpointTable.batch_rows,
      intervalMs: checkpointTable.interval_ms,
      complete: sql<boolean>`${checkpointTable.cursor_at} = ${checkpointTable.end_at}`,
      settled: sql<boolean>`${checkpointTable.end_at} <= now() - ${SETTLE_INTERVAL}`,
    })
    .from(checkpointTable)
    .where(singleton);
  const rows = await (forUpdate ? query.for('update') : query);
  return rows.at(0);
}

type Checkpoint = NonNullable<Awaited<ReturnType<typeof readCheckpoint>>>;

function backfillState(checkpoint: Checkpoint | undefined): BackfillState {
  if (!checkpoint) return 'unconfigured';
  if (checkpoint.complete) return 'complete';
  if (checkpoint.paused) return 'paused';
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
    const checkpoint = await readCheckpoint(db);
    const pacing = checkpoint ? ExpectedPacing.parse(checkpoint) : DEFAULT_BACKFILL_PACING;
    return {
      state: backfillState(checkpoint),
      enabled: checkpoint ? !checkpoint.paused && !checkpoint.complete : false,
      scanned: checkpoint?.scanned ?? 0,
      inserted: checkpoint?.inserted ?? 0,
      cursorAt: toIso(checkpoint?.cursorAt),
      endAt: toIso(checkpoint?.endAt),
      lastStartedAt: toIso(checkpoint?.lastStartedAt),
      ...pacing,
      maxBatches: BackfillPacing.safeParse(pacing).success
        ? maxBackfillBatches(pacing.intervalMs)
        : null,
    };
  }),

  setPacing: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'usage_backfill.set_pacing' } })
    .input(
      z.object({ expected: ExpectedPacing, expectedEnabled: z.boolean(), pacing: BackfillPacing })
    )
    .mutation(async ({ input }) => {
      const { expected, expectedEnabled, pacing } = input;
      addAdminAuditMetadata({ expected, expectedEnabled, pacing });
      // Compare and update atomically without changing the cursor or enabling the job.
      const result = await db
        .update(checkpointTable)
        .set({ batch_rows: pacing.batchRows, interval_ms: pacing.intervalMs })
        .where(
          and(
            singleton,
            lt(checkpointTable.cursor_at, checkpointTable.end_at),
            eq(checkpointTable.paused, !expectedEnabled),
            eq(checkpointTable.batch_rows, expected.batchRows),
            eq(checkpointTable.interval_ms, expected.intervalMs)
          )
        );
      if (!result.rowCount) throw checkpointChanged();
    }),

  setEnabled: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'usage_backfill.set_enabled' } })
    .input(
      z.object({
        enabled: z.boolean(),
        expectedState: BackfillState,
        expectedPacing: ExpectedPacing.optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { enabled, expectedState, expectedPacing } = input;
      addAdminAuditMetadata({ enabled, expectedState, expectedPacing });

      // There is no row to lock on first activation. The unique key arbitrates concurrent
      // inserts without overriding another operator's pause.
      if (enabled && expectedState === 'unconfigured') {
        const inserted = await db.execute(sql`
          INSERT INTO ${checkpointTable} DEFAULT VALUES ON CONFLICT (singleton) DO NOTHING
        `);
        if (!inserted.rowCount) throw checkpointChanged();
        return;
      }

      await db.transaction(async tx => {
        // The cron holds this row lock while copying a batch.
        const checkpoint = await readCheckpoint(tx, true);
        const state = backfillState(checkpoint);
        if (state !== expectedState) throw checkpointChanged();
        if (!checkpoint) return;
        if (state === 'complete') {
          if (enabled) {
            throw new TRPCError({ code: 'CONFLICT', message: 'The backfill is already complete.' });
          }
          return;
        }
        // Don't resume at a pace another operator changed since the last refresh.
        // A pause must remain available regardless of the displayed pace.
        if (
          enabled &&
          checkpoint.paused &&
          (!expectedPacing ||
            !BackfillPacing.safeParse(expectedPacing).success ||
            checkpoint.batchRows !== expectedPacing.batchRows ||
            checkpoint.intervalMs !== expectedPacing.intervalMs)
        ) {
          throw checkpointChanged();
        }
        if (checkpoint.paused === enabled) {
          await tx.update(checkpointTable).set({ paused: !enabled }).where(singleton);
        }
      });
    }),
});
