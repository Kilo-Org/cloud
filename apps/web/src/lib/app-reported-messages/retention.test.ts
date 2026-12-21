import { app_reported_messages } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';
import { appReportedMessageRetentionDays, cleanupAppReportedMessages } from './retention';

const DAY_MS = 24 * 60 * 60 * 1_000;

describe('cleanupAppReportedMessages', () => {
  it('deletes old owned and legacy rows, keeps fresh rows, and reports no content', async () => {
    const user = await insertTestUser();
    const now = new Date('2026-12-21T12:00:00.000Z');
    const oldCreatedAt = new Date(
      now.getTime() - (appReportedMessageRetentionDays + 1) * DAY_MS
    ).toISOString();
    const freshCreatedAt = new Date(now.getTime() - DAY_MS).toISOString();
    const canary = `SYNTHETIC_CANARY_RETENTION_${crypto.randomUUID()}`;

    const [oldOwned, oldLegacy, fresh] = await db
      .insert(app_reported_messages)
      .values([
        {
          report_type: 'unparsed',
          signature: {},
          message: { text: canary },
          created_at: oldCreatedAt,
          kilo_user_id: user.id,
        },
        {
          report_type: 'unparsed',
          signature: {},
          message: { text: canary },
          created_at: oldCreatedAt,
        },
        {
          report_type: 'unparsed',
          signature: {},
          message: { text: canary },
          created_at: freshCreatedAt,
          kilo_user_id: user.id,
        },
      ])
      .returning({ report_id: app_reported_messages.report_id });
    if (!oldOwned || !oldLegacy || !fresh) {
      throw new Error('Missing inserted reported messages');
    }

    try {
      const result = await cleanupAppReportedMessages(now);

      expect(result.cutoff).toBe(
        new Date(now.getTime() - appReportedMessageRetentionDays * DAY_MS).toISOString()
      );
      expect(result.deletedCount).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(result)).not.toContain(canary);

      const remaining = await db
        .select({ report_id: app_reported_messages.report_id })
        .from(app_reported_messages)
        .where(
          inArray(app_reported_messages.report_id, [
            oldOwned.report_id,
            oldLegacy.report_id,
            fresh.report_id,
          ])
        );
      expect(remaining.map(row => row.report_id)).toEqual([fresh.report_id]);
    } finally {
      await db
        .delete(app_reported_messages)
        .where(eq(app_reported_messages.report_id, fresh.report_id));
    }
  });
});
