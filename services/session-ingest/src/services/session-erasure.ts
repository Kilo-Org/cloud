import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { Env } from '../env';
import { clearSessionLocalState } from './session-local-state';

const ERASE_BATCH_SIZE = 8;
const ERASE_RETRY_MS = 60_000;

/** The caller that observed a failed erase step. */
export type SessionEraseRoute = 'scheduled_sweep' | 'http_session_delete' | 'rpc_session_delete';

type SessionEraseFailureReason = 'pending_query_failed' | 'local_state_failed' | 'sweep_failed';

type PendingSessionErase = { kiloUserId: string; sessionId: string };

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

/**
 * Selects the due worklist in per-user round-robin order: each user's oldest due row first,
 * then the next oldest row per user, and so on. A large backlog for one user cannot fill the
 * whole batch while other users have due rows.
 *
 * The candidate set is bounded before ranking: one bounded pass takes at most `userLimit` due
 * users from the supporting partial index, plus one lookahead user only to report whether more
 * due users remain. The lateral step reads at most `limit` due rows per selected user, so the
 * window never sorts an entire user's backlog. Callers pass the last selected user as a cursor
 * so successive batches walk past it instead of reselecting the same users. The cursor and
 * lookahead flag come from the database so they follow the same collation as the selection.
 */
async function selectDueEraseBatch(
  db: WorkerDb,
  userLimit: number,
  limit: number,
  afterUserId: string | null
): Promise<{ rows: PendingSessionErase[]; nextUserId: string | null; hasMoreUsers: boolean }> {
  const now = new Date().toISOString();
  const cursor = afterUserId;
  const result = await db.execute<{
    kiloUserId: string;
    sessionId: string;
    nextUserId: string | null;
    hasMoreUsers: boolean;
  }>(sql`
    WITH due_users AS (
      SELECT
        u.kilo_user_id,
        ROW_NUMBER() OVER (ORDER BY u.kilo_user_id ASC) AS window_rank
      FROM (
        SELECT DISTINCT ON (r.kilo_user_id) r.kilo_user_id
        FROM cli_session_retirements AS r
        WHERE r.erase_after IS NOT NULL
          AND r.erase_after <= ${now}
          AND (${cursor}::text IS NULL OR r.kilo_user_id > ${cursor}::text)
        ORDER BY r.kilo_user_id ASC, r.erase_after ASC, r.session_id ASC
        LIMIT ${userLimit + 1}
      ) AS u
    ),
    selected_users AS (
      SELECT kilo_user_id
      FROM due_users
      WHERE window_rank <= ${userLimit}
    ),
    batch_state AS (
      SELECT
        (SELECT max(kilo_user_id) FROM selected_users) AS next_user_id,
        EXISTS (SELECT 1 FROM due_users WHERE window_rank > ${userLimit}) AS has_more_users
    ),
    candidates AS (
      SELECT u.kilo_user_id, r.session_id, r.erase_after, b.next_user_id, b.has_more_users
      FROM selected_users AS u
      CROSS JOIN batch_state AS b
      CROSS JOIN LATERAL (
        SELECT r.kilo_user_id, r.session_id, r.erase_after
        FROM cli_session_retirements AS r
        WHERE r.kilo_user_id = u.kilo_user_id
          AND r.erase_after IS NOT NULL
          AND r.erase_after <= ${now}
        ORDER BY r.erase_after ASC, r.session_id ASC
        LIMIT ${limit}
      ) AS r
    ),
    ranked AS (
      SELECT
        c.kilo_user_id,
        c.session_id,
        c.erase_after,
        c.next_user_id,
        c.has_more_users,
        ROW_NUMBER() OVER (
          PARTITION BY c.kilo_user_id
          ORDER BY c.erase_after ASC, c.session_id ASC
        ) AS user_rank
      FROM candidates AS c
    )
    SELECT
      r.kilo_user_id AS "kiloUserId",
      r.session_id AS "sessionId",
      ranked.next_user_id AS "nextUserId",
      ranked.has_more_users AS "hasMoreUsers"
    FROM ranked
    JOIN cli_session_retirements AS r
      ON r.kilo_user_id = ranked.kilo_user_id
     AND r.session_id = ranked.session_id
    ORDER BY ranked.user_rank ASC, ranked.erase_after ASC, ranked.session_id ASC
    LIMIT ${limit}
    FOR KEY SHARE OF r
  `);
  const first = result.rows[0];
  return {
    rows: result.rows.map(({ kiloUserId, sessionId }) => ({ kiloUserId, sessionId })),
    nextUserId: first?.nextUserId ?? null,
    hasMoreUsers: first?.hasMoreUsers ?? false,
  };
}

async function erasePendingRows(
  db: WorkerDb,
  env: Env,
  route: SessionEraseRoute,
  deadlineAt: number,
  rows: PendingSessionErase[]
): Promise<boolean> {
  const pending = cli_session_retirements;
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
  return outcomes.every(Boolean);
}

async function drainScopedSessionErases(
  db: WorkerDb,
  env: Env,
  route: SessionEraseRoute,
  deadlineAt: number,
  tree: { kiloUserId: string; rootSessionId: string }
): Promise<boolean> {
  const pending = cli_session_retirements;
  let rows: PendingSessionErase[] = [];
  try {
    rows = await db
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
      .for('key share');
  } catch {
    // A scheduled caller catches this and resolves; an RPC caller must still reject.
    throw new SessionEraseQueryError();
  }

  const more = rows.length > ERASE_BATCH_SIZE;
  if (more) rows.pop();
  const complete = await erasePendingRows(db, env, route, deadlineAt, rows);
  return !more && complete;
}

async function drainScheduledSessionErases(
  db: WorkerDb,
  env: Env,
  route: SessionEraseRoute,
  deadlineAt: number
): Promise<boolean> {
  const attempted = new Set<string>();
  let allOk = true;
  let cursor: string | null = null;
  while (Date.now() < deadlineAt) {
    let fetched: PendingSessionErase[] = [];
    let nextCursor: string | null = null;
    let hasMoreUsers = false;
    try {
      const batch = await selectDueEraseBatch(db, ERASE_BATCH_SIZE, ERASE_BATCH_SIZE + 1, cursor);
      fetched = batch.rows;
      nextCursor = batch.nextUserId;
      hasMoreUsers = batch.hasMoreUsers;
    } catch {
      // A scheduled caller catches this and resolves; an RPC caller must still reject.
      throw new SessionEraseQueryError();
    }

    if (fetched.length === 0) {
      if (cursor !== null) {
        cursor = null;
        continue;
      }
      return allOk;
    }

    const startedFromFirstUser = cursor === null;
    const more = fetched.length > ERASE_BATCH_SIZE || hasMoreUsers;
    const rows = fetched.length > ERASE_BATCH_SIZE ? fetched.slice(0, ERASE_BATCH_SIZE) : fetched;

    const fresh = rows.filter(row => {
      const key = `${row.kiloUserId}\n${row.sessionId}`;
      if (attempted.has(key)) return false;
      attempted.add(key);
      return true;
    });
    if (fresh.length === 0) return false;

    const complete = await erasePendingRows(db, env, route, deadlineAt, fresh);
    allOk = allOk && complete;
    if (!more && startedFromFirstUser) return allOk;
    cursor = nextCursor;
    if (Date.now() >= deadlineAt) return false;
  }
  return false;
}

export async function drainSessionErases(
  env: Env,
  route: SessionEraseRoute,
  deadlineAt: number,
  tree?: { kiloUserId: string; rootSessionId: string }
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  if (tree) {
    return drainScopedSessionErases(db, env, route, deadlineAt, tree);
  }
  return drainScheduledSessionErases(db, env, route, deadlineAt);
}
