import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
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

// KEY SHARE waits for the delete to finish instead of reading its old row version.
export async function sessionRowExists(
  connectionString: string,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  return getWorkerDb(connectionString).transaction(tx =>
    sessionRowExistsInTransaction(tx, kiloUserId, sessionId)
  );
}

export async function sessionRowExistsInTransaction(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
  const [row] = await tx
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, kiloUserId))
    )
    .limit(1)
    .for('key share');
  return row !== undefined;
}
