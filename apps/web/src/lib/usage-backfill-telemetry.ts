import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';

// Log only operational fields. In particular, never include the cursor UUID, source
// records, raw replica reports (URLs/errors), query plans or Drizzle errors.
export function createBackfillTelemetry() {
  const started = Date.now();
  const context = {
    type: 'microdollar_usage_backfill',
    runId: randomUUID(),
    phase: 'lock',
    cursorAt: null as string | null,
    endAt: null as string | null,
    totalScanned: 0,
    totalInserted: 0,
  };
  function log(event: string, fields: Record<string, unknown>) {
    console.log(JSON.stringify({ ...context, event, ...fields }));
  }
  function failure(error: unknown) {
    const code = getPostgresErrorCode(error);
    console.error(
      JSON.stringify({
        ...context,
        event: 'summary',
        status: 'failed',
        code,
        durationMs: Date.now() - started,
      })
    );
    return { source: context.type, phase: context.phase, sqlstate: code ?? 'unknown' };
  }
  return { context, log, failure, started };
}

export type BackfillTelemetry = ReturnType<typeof createBackfillTelemetry>;

// EXPLAIN without ANALYZE estimates the remaining timestamp range from planner statistics.
// Subtracting cumulative scans from a table count would double-count replays and include
// live traffic past the cutoff. Ties at the cursor make this estimate slightly conservative.
export async function backfillEstimate(
  db: DrizzleDatabase,
  telemetry: BackfillTelemetry,
  scanned: number,
  lockWaitMs = 0
) {
  const { cursorAt, endAt } = telemetry.context;
  if (!scanned || !cursorAt || !endAt) return {};
  const now = Date.now();
  // The handoff overlaps the previous run. Charge at least one scheduled minute,
  // or the full time after acquisition if this run took longer.
  const rowsPerSecond = scanned / Math.max(60, (now - telemetry.started - lockWaitMs) / 1000);
  try {
    const estimatedRemainingRows = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '100ms'; SET LOCAL statement_timeout = '1s'`);
      const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }>(sql`
        EXPLAIN (FORMAT JSON) SELECT id FROM microdollar_usage
        WHERE created_at >= ${cursorAt}::timestamptz AND created_at < ${endAt}::timestamptz
      `);
      return rows[0]['QUERY PLAN'][0].Plan['Plan Rows'];
    });
    return {
      rowsPerSecond,
      estimatedRemainingRows,
      estimatedCompletionAt: new Date(
        now + (1000 * estimatedRemainingRows) / rowsPerSecond
      ).toISOString(),
    };
  } catch (error) {
    // Optional diagnostics cannot turn committed pages into a failed cron run.
    return { rowsPerSecond, estimateUnavailable: true, estimateCode: getPostgresErrorCode(error) };
  }
}
