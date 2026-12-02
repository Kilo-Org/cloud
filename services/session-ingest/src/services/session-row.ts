import { sql } from 'drizzle-orm';
import type { SessionDeleteTransaction } from './session-delete-serialization';

// Creation and personal deletion take the same owner/ID lock before taking any
// session row locks. Sort by the actual lock key so overlapping trees agree on
// the acquisition order even in the event of a hash collision.
export async function lockSessionRetirement(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  sessionIds: readonly string[]
): Promise<void> {
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(key)
    FROM (
      SELECT DISTINCT hashtextextended(jsonb_build_array('session-retirement', ${kiloUserId}::text, id)::text, 0) AS key
      FROM unnest(${sql.param(sessionIds)}::text[]) AS ids(id)
      ORDER BY key
    ) AS locks
  `);
}
