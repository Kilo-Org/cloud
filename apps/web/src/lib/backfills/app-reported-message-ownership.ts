import { eq, isNull, sql } from 'drizzle-orm';
import { app_reported_messages, cliSessions } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_BATCHES_PER_REQUEST,
  type BackfillBatchResult,
} from '@/lib/backfills/batch';

/**
 * Reconciles reports written by the previous web deployment during the migration rollout
 * window, before the router wrote `kilo_user_id` on insert. A row is attributable only while
 * its CLI session still exists; account and session deletion either delete the linked report
 * or preserve its owner before clearing `cli_session_id`. Rows with no session link stay
 * unattributed until the 90-day retention cleanup removes them.
 */
export async function backfillAppReportedMessageOwnershipBatch(
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  let totalProcessed = 0;

  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    if (Date.now() >= deadlineAt) return { processed: totalProcessed, remaining: true };

    const rows = await db
      .select({
        report_id: app_reported_messages.report_id,
        kilo_user_id: cliSessions.kilo_user_id,
      })
      .from(app_reported_messages)
      .innerJoin(cliSessions, eq(app_reported_messages.cli_session_id, cliSessions.session_id))
      .where(isNull(app_reported_messages.kilo_user_id))
      .orderBy(app_reported_messages.report_id)
      .limit(BACKFILL_BATCH_SIZE);

    if (rows.length === 0) return { processed: totalProcessed, remaining: false };

    if (Date.now() >= deadlineAt) return { processed: totalProcessed, remaining: true };

    const updates = rows.map(row => sql`(${row.report_id}::uuid, ${row.kilo_user_id}::text)`);
    await db.execute(sql`
      UPDATE ${app_reported_messages}
      SET kilo_user_id = updates.kilo_user_id
      FROM (VALUES ${sql.join(updates, sql`, `)}) AS updates(report_id, kilo_user_id)
      WHERE ${app_reported_messages.report_id} = updates.report_id
        AND ${app_reported_messages.kilo_user_id} IS NULL
    `);

    totalProcessed += rows.length;

    if (rows.length < BACKFILL_BATCH_SIZE) return { processed: totalProcessed, remaining: false };
  }

  return { processed: totalProcessed, remaining: true };
}
