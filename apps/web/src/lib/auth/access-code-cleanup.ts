import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { deleteRowsInBatches } from '@kilocode/web-shared/lib/batched-delete';
import { kiloclaw_access_codes } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';

/**
 * Clean up access codes that are expired or already consumed in bounded batches.
 * Called by cron — codes are validated at redemption time regardless.
 */
export async function cleanupExpiredAccessCodes(): Promise<number> {
  return deleteRowsInBatches({
    executor: db,
    table: kiloclaw_access_codes,
    where: sql`${kiloclaw_access_codes.expires_at} < ${new Date().toISOString()} OR ${kiloclaw_access_codes.status} <> 'active'`,
  });
}
