import { getWorkerDb } from '@kilocode/db/client';
import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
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

async function runPendingQuery<TResult>(query: () => Promise<TResult>): Promise<TResult> {
  try {
    return await query();
  } catch {
    // A scheduled caller catches this and resolves; an RPC caller must still reject.
    throw new SessionEraseQueryError();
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

  const eraseRows = async (
    rows: { kiloUserId: string; sessionId: string }[]
  ): Promise<boolean[]> => {
    const attempts = await Promise.all(
      rows.map(async ({ kiloUserId, sessionId }) => {
        try {
          await clearSessionLocalState(env, kiloUserId, sessionId, { deadlineAt });
          return { kiloUserId, sessionId, succeeded: true };
        } catch {
          logSessionErasePending(route, 'local_state_failed');
          return { kiloUserId, sessionId, succeeded: false };
        }
      })
    );

    const updateOutcomes = async (
      sessionIds: string[],
      kiloUserId: string,
      eraseAfter: string | null
    ): Promise<void> => {
      const [onlySessionId] = sessionIds;
      if (onlySessionId === undefined) return;
      const sessionCondition =
        sessionIds.length === 1
          ? eq(pending.session_id, onlySessionId)
          : inArray(pending.session_id, sessionIds);
      await db
        .update(pending)
        .set({ erase_after: eraseAfter })
        .where(
          and(
            eq(pending.kilo_user_id, kiloUserId),
            sessionCondition,
            isNotNull(pending.erase_after)
          )
        );
    };

    const byUser = new Map<string, { succeeded: string[]; failed: string[] }>();
    for (const { kiloUserId, sessionId, succeeded } of attempts) {
      let group = byUser.get(kiloUserId);
      if (!group) {
        group = { succeeded: [], failed: [] };
        byUser.set(kiloUserId, group);
      }
      (succeeded ? group.succeeded : group.failed).push(sessionId);
    }

    const retryAfter = new Date(Date.now() + ERASE_RETRY_MS).toISOString();
    for (const [kiloUserId, { succeeded, failed }] of byUser) {
      // Clear succeeded rows first: if the retry update throws, they stay cleared.
      await updateOutcomes(succeeded, kiloUserId, null);
      await updateOutcomes(failed, kiloUserId, retryAfter);
    }

    return attempts.map(({ succeeded }) => succeeded);
  };

  if (tree) {
    const rows = await runPendingQuery(() =>
      db
        .select({ kiloUserId: pending.kilo_user_id, sessionId: pending.session_id })
        .from(pending)
        .where(
          and(
            isNotNull(pending.erase_after),
            eq(pending.kilo_user_id, tree.kiloUserId),
            eq(pending.erase_root_session_id, tree.rootSessionId)
          )
        )
        .orderBy(pending.session_id)
        .limit(ERASE_BATCH_SIZE + 1)
        .for('key share')
    );

    const more = rows.length > ERASE_BATCH_SIZE;
    if (more) rows.pop();
    const outcomes = await eraseRows(rows);
    return !more && outcomes.every(Boolean);
  }

  const selectDueUsers = async (): Promise<string[]> => {
    const users = await runPendingQuery(() =>
      db
        .selectDistinct({ kiloUserId: pending.kilo_user_id })
        .from(pending)
        .where(
          and(isNotNull(pending.erase_after), lte(pending.erase_after, new Date().toISOString()))
        )
        .orderBy(pending.kilo_user_id)
    );
    return users.map(({ kiloUserId }) => kiloUserId);
  };

  const attempted = new Set<string>();
  const cursors = new Map<string, { rootSessionId: string; sessionId: string }>();
  const activeUsers = new Set<string>(await selectDueUsers());
  let completed = false;
  let allErased = true;

  for (;;) {
    if (Date.now() >= deadlineAt) return false;

    if (activeUsers.size === 0) {
      const dueUsers = await selectDueUsers();
      if (dueUsers.length === 0) {
        completed = true;
        break;
      }
      for (const kiloUserId of dueUsers) activeUsers.add(kiloUserId);
    }

    let progressed = false;
    for (const kiloUserId of Array.from(activeUsers)) {
      if (Date.now() >= deadlineAt) return false;

      const cursor = cursors.get(kiloUserId);
      const rows = await runPendingQuery(() =>
        db
          .select({
            kiloUserId: pending.kilo_user_id,
            sessionId: pending.session_id,
            rootSessionId: pending.erase_root_session_id,
          })
          .from(pending)
          .where(
            and(
              isNotNull(pending.erase_after),
              eq(pending.kilo_user_id, kiloUserId),
              lte(pending.erase_after, new Date().toISOString()),
              cursor
                ? sql`(${pending.erase_root_session_id}, ${pending.session_id}) > (${cursor.rootSessionId}, ${cursor.sessionId})`
                : undefined
            )
          )
          .orderBy(pending.erase_root_session_id, pending.session_id)
          .limit(ERASE_BATCH_SIZE + 1)
          .for('key share')
      );

      const more = rows.length > ERASE_BATCH_SIZE;
      if (more) rows.pop();

      if (rows.length === 0) {
        if (cursor !== undefined) {
          // Reached the end of this user's key range; restart from the beginning next round.
          cursors.delete(kiloUserId);
        } else {
          activeUsers.delete(kiloUserId);
        }
        continue;
      }

      if (more) {
        const lastRow = rows[rows.length - 1];
        cursors.set(kiloUserId, {
          rootSessionId: lastRow.rootSessionId,
          sessionId: lastRow.sessionId,
        });
      } else {
        cursors.delete(kiloUserId);
        activeUsers.delete(kiloUserId);
      }

      const pendingRows = rows.filter(
        ({ kiloUserId: rowUserId, sessionId }) => !attempted.has(`${rowUserId}\n${sessionId}`)
      );
      for (const { kiloUserId: rowUserId, sessionId } of pendingRows) {
        attempted.add(`${rowUserId}\n${sessionId}`);
      }
      if (pendingRows.length === 0) continue;

      const outcomes = await eraseRows(pendingRows);
      allErased = allErased && outcomes.every(Boolean);
      progressed = true;
    }

    if (!progressed && activeUsers.size === 0) return false;
  }

  return completed && allErased;
}
