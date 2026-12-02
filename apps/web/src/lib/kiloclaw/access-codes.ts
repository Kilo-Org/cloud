import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kiloclaw_access_codes } from '@kilocode/db/schema';
import { lt, ne, or } from 'drizzle-orm';

/**
 * Clean up access codes that are expired or already consumed.
 * Called by cron — codes are validated at redemption time regardless.
 */
export async function cleanupExpiredAccessCodes(): Promise<number> {
  const result = await db
    .delete(kiloclaw_access_codes)
    .where(
      or(
        lt(kiloclaw_access_codes.expires_at, new Date().toISOString()),
        ne(kiloclaw_access_codes.status, 'active')
      )
    )
    .returning({ id: kiloclaw_access_codes.id });

  return result.length;
}
