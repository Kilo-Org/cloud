import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { device_auth_requests } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';

/** Rows one expired device-auth-request delete statement removes at most. */
export const DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one device-auth-request cleanup run issues at most. */
export const DEVICE_AUTH_REQUEST_CLEANUP_MAX_BATCHES = 10;

/**
 * Clean up expired device auth requests in bounded, indexed batches.
 * Should be called periodically (e.g., via cron job).
 */
export async function cleanupExpiredDeviceAuthRequests(): Promise<number> {
  const cutoff = new Date().toISOString();
  let deleted = 0;
  for (let batch = 0; batch < DEVICE_AUTH_REQUEST_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${device_auth_requests}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${device_auth_requests}
        WHERE expires_at <= ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
