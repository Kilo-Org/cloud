import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';

/** Whether Postgres still holds this user's session row. */
export async function sessionRowExists(
  connectionString: string,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  const db = getWorkerDb(connectionString);
  const [row] = await db
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, sessionId),
        eq(cli_sessions_v2.kilo_user_id, kiloUserId)
      )
    )
    .limit(1);
  return row !== undefined;
}
