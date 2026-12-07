import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

/**
 * Serializes every registration of one push token, Live Activity and widget alike, so an
 * owner check across all of the token's rows cannot race another account's first write.
 * Take it before any row change and before any other lock in the transaction.
 */
export async function lockActivityToken(tx: DrizzleTransaction, token: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`user-activity-token:${token}`}, 0))`
  );
}
