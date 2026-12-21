import 'server-only';

import { lt } from 'drizzle-orm';
import { app_reported_messages } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

export const appReportedMessageRetentionDays = 90;

export async function cleanupAppReportedMessages(now = new Date()) {
  const cutoff = new Date(
    now.getTime() - appReportedMessageRetentionDays * 24 * 60 * 60 * 1_000
  ).toISOString();

  const deleted = await db
    .delete(app_reported_messages)
    .where(lt(app_reported_messages.created_at, cutoff));

  return {
    cutoff,
    deletedCount: deleted.rowCount ?? 0,
  };
}
