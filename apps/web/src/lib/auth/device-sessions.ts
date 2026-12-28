import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { device_refresh_tokens } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';

/** Rows one expired refresh-token delete statement removes at most. */
export const DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one refresh-token cleanup run issues at most. */
export const DEVICE_REFRESH_TOKEN_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete refresh tokens whose expiry has passed in bounded, indexed batches.
 * @returns the number of deleted rows.
 */
export async function cleanupExpiredDeviceRefreshTokens(): Promise<number> {
  const cutoff = new Date().toISOString();
  let deleted = 0;
  for (let batch = 0; batch < DEVICE_REFRESH_TOKEN_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${device_refresh_tokens}
      WHERE token_hash = ANY (ARRAY(
        SELECT token_hash FROM ${device_refresh_tokens}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
