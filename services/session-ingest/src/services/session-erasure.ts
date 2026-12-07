import { getWorkerDb } from '@kilocode/db/client';
import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, isNotNull, lte } from 'drizzle-orm';
import type { Env } from '../env';
import { clearSessionLocalState } from './session-local-state';

const ERASE_BATCH_SIZE = 8;

export async function drainSessionErases(
  env: Env,
  deadlineAt: number,
  tree?: { kiloUserId: string; rootSessionId: string }
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const pending = cli_session_retirements;
  const rows = await db
    .select({ kiloUserId: pending.kilo_user_id, sessionId: pending.session_id })
    .from(pending)
    .where(
      and(
        isNotNull(pending.erase_after),
        tree
          ? and(
              eq(pending.kilo_user_id, tree.kiloUserId),
              eq(pending.erase_root_session_id, tree.rootSessionId)
            )
          : lte(pending.erase_after, new Date().toISOString())
      )
    )
    .orderBy(tree ? pending.session_id : pending.erase_after)
    .limit(ERASE_BATCH_SIZE + 1)
    .for('key share');

  const more = rows.length > ERASE_BATCH_SIZE;
  if (more) rows.pop();
  const outcomes = await Promise.all(
    rows.map(async ({ kiloUserId, sessionId }) => {
      let retryAfter: string | null = null;
      try {
        await clearSessionLocalState(env, kiloUserId, sessionId, { deadlineAt });
      } catch (error) {
        console.error('Session erase failed', { kiloUserId, sessionId, error });
        retryAfter = new Date(Date.now() + 60_000).toISOString();
      }
      await db
        .update(pending)
        .set({ erase_after: retryAfter })
        .where(
          and(
            eq(pending.kilo_user_id, kiloUserId),
            eq(pending.session_id, sessionId),
            isNotNull(pending.erase_after)
          )
        );
      return retryAfter === null;
    })
  );
  return !more && outcomes.every(Boolean);
}
