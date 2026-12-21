import { getWorkerDb } from '@kilocode/db/client';
import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, isNotNull, lte } from 'drizzle-orm';
import type { Env } from '../env';
import { clearSessionLocalState } from './session-local-state';

const ERASE_BATCH_SIZE = 8;
const ERASE_RETRY_MS = 60_000;

/** The caller that observed a failed erase step. */
export type SessionEraseRoute = 'scheduled_sweep' | 'http_session_delete' | 'rpc_session_delete';

type SessionEraseFailureReason = 'pending_query_failed' | 'local_state_failed' | 'sweep_failed';

/**
 * A failed worklist query. An RPC caller must still reject, so it receives this fixed code
 * instead of the database exception, which can quote the owner and session identifiers.
 */
class SessionEraseQueryError extends Error {
  constructor() {
    super('session_erase_query_failed');
    this.name = 'SessionEraseQueryError';
  }
}

/** Maps a caught drain failure to the fixed reason recorded in the safe event. */
export function sessionEraseFailureReason(error: unknown): SessionEraseFailureReason {
  return error instanceof SessionEraseQueryError ? 'pending_query_failed' : 'sweep_failed';
}

/**
 * Logs the stable record of a failed erase step. The worklist rows and a caught error can quote
 * the owner and session identifiers, so the record carries only the route and a fixed reason.
 */
export function logSessionErasePending(
  route: SessionEraseRoute,
  reason: SessionEraseFailureReason
): void {
  console.error('session_erase_pending', { route, reason });
}

export async function drainSessionErases(
  env: Env,
  route: SessionEraseRoute,
  deadlineAt: number,
  tree?: { kiloUserId: string; rootSessionId: string }
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const pending = cli_session_retirements;
  let rows: { kiloUserId: string; sessionId: string }[] = [];
  try {
    rows = await db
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
  } catch {
    // A scheduled caller catches this and resolves; an RPC caller must still reject.
    throw new SessionEraseQueryError();
  }

  const more = rows.length > ERASE_BATCH_SIZE;
  if (more) rows.pop();
  const outcomes = await Promise.all(
    rows.map(async ({ kiloUserId, sessionId }) => {
      let retryAfter: string | null = null;
      try {
        await clearSessionLocalState(env, kiloUserId, sessionId, { deadlineAt });
      } catch {
        logSessionErasePending(route, 'local_state_failed');
        retryAfter = new Date(Date.now() + ERASE_RETRY_MS).toISOString();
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
