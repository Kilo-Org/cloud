import { and, eq, sql } from 'drizzle-orm';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, session_closed_turns } from '@kilocode/db/schema';
import type { SessionClosedTurnReason, SessionClosedTurnRequestedModel } from '@kilocode/db/schema';
import { lockScopedUploadAccess } from './scoped-upload';

import type { SessionDataItem } from '../types/session-sync';

/** A `session_close` that names its turn, as the Session DO reports it to the ingest caller. */
export type ClosedTurn = {
  turnMessageId: string;
  /** Epoch milliseconds of the ingest that carried the close. */
  closedAt: number;
  reason: SessionClosedTurnReason;
  requestedModel: SessionClosedTurnRequestedModel | null;
  auto: boolean | null;
  continuationMessageIds: string[];
};

/** The closed turn a `session_close` item names, or undefined for a close without a turn. */
export function closedTurnFromItem(
  item: SessionDataItem,
  closedAt: number
): ClosedTurn | undefined {
  if (item.type !== 'session_close') return undefined;
  const { data } = item;
  if (data.turnId === undefined) return undefined;
  return {
    turnMessageId: data.turnId,
    closedAt,
    reason: item.data.reason,
    requestedModel: data.requestedModel ?? null,
    auto: data.isAuto ?? null,
    continuationMessageIds: [...new Set(data.continuationIds ?? [])].filter(
      id => id !== data.turnId
    ),
  };
}

// Drizzle expands an interpolated array into a parenthesised list, not a Postgres array.
function textArray(values: readonly string[]) {
  if (values.length === 0) return sql<string[]>`'{}'::text[]`;
  return sql<string[]>`ARRAY[${sql.join(
    values.map(value => sql`${value}`),
    sql`, `
  )}]::text[]`;
}

/**
 * A failed closed-turn write. The driver's message embeds bound parameters, which include
 * producer-supplied model and message IDs, so only the Postgres error code is kept.
 */
export class ClosedTurnWriteError extends Error {
  readonly code: string | undefined;
  constructor(code: string | undefined) {
    super(`closed turn write failed${code ? ` (${code})` : ''}`);
    this.name = 'ClosedTurnWriteError';
    this.code = code;
  }
}

function postgresErrorCode(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

/**
 * Save one row per closed turn. The organization is read from the session row in the same
 * statement, so a turn is recorded only for a session this user owns and carries the
 * organization the session holds when the close is recorded. A replayed close for a turn
 * that already has a row changes nothing. Returns how many rows were inserted.
 */
export async function recordClosedTurns(
  connectionString: string,
  kiloUserId: string,
  sessionId: string,
  closedTurns: readonly ClosedTurn[],
  expectedOrganizationId?: string | null
): Promise<number> {
  if (closedTurns.length === 0) return 0;
  try {
    const db = getWorkerDb(connectionString);
    return await db.transaction(async tx => {
      let organizationId = expectedOrganizationId;
      if (organizationId === undefined) {
        const [session] = await tx
          .select({ organizationId: cli_sessions_v2.organization_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.session_id, sessionId),
              eq(cli_sessions_v2.kilo_user_id, kiloUserId)
            )
          );
        if (!session) return 0;
        organizationId = session.organizationId;
      }
      // Serialize with account erasure and scope changes, and recheck membership at the write.
      if (!(await lockScopedUploadAccess(tx, kiloUserId, sessionId, organizationId))) {
        return 0;
      }
      return insertClosedTurns(tx, kiloUserId, sessionId, closedTurns);
    });
  } catch (error) {
    throw new ClosedTurnWriteError(postgresErrorCode(error));
  }
}

/**
 * Turns per insert statement. A turn binds at most 6 + MAX_SESSION_CLOSE_CONTINUATION_MESSAGE_IDS
 * parameters, so a statement stays far below the Postgres limit of 65535.
 */
export const CLOSED_TURN_INSERT_BATCH_SIZE = 100;

async function insertClosedTurns(
  db: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionId: string,
  closedTurns: readonly ClosedTurn[]
): Promise<number> {
  const turns = firstClosePerTurn(closedTurns);
  let inserted = 0;
  for (let start = 0; start < turns.length; start += CLOSED_TURN_INSERT_BATCH_SIZE) {
    const batch = turns.slice(start, start + CLOSED_TURN_INSERT_BATCH_SIZE);
    const values = sql.join(
      batch.map(
        turn =>
          sql`(${turn.turnMessageId}::text, ${new Date(turn.closedAt).toISOString()}::timestamptz, ${turn.reason}::text, ${turn.requestedModel === null ? null : JSON.stringify(turn.requestedModel)}::jsonb, ${turn.auto}::boolean, ${textArray(turn.continuationMessageIds)})`
      ),
      sql`, `
    );
    // One statement per batch: the session row supplies the owner and organization, so a
    // session this user does not own inserts nothing.
    const result = await db.execute<{ turn_message_id: string }>(sql`
      INSERT INTO ${session_closed_turns} (
        session_id, kilo_user_id, turn_message_id, organization_id, closed_at, reason,
        requested_model, auto, continuation_message_ids, created_at
      )
      SELECT s.session_id, s.kilo_user_id, t.turn_message_id, s.organization_id, t.closed_at,
        t.reason, t.requested_model, t.auto, t.continuation_message_ids, now()
      FROM ${cli_sessions_v2} s
      CROSS JOIN (VALUES ${values}) AS t(
        turn_message_id, closed_at, reason, requested_model, auto, continuation_message_ids
      )
      WHERE s.session_id = ${sessionId} AND s.kilo_user_id = ${kiloUserId}
      ON CONFLICT DO NOTHING
      RETURNING turn_message_id
    `);
    inserted += result.rows.length;
  }
  return inserted;
}

/** The first close reported for each turn, in report order, as a replayed close keeps the first row. */
function firstClosePerTurn(closedTurns: Iterable<ClosedTurn>): ClosedTurn[] {
  const turns = new Map<string, ClosedTurn>();
  for (const turn of closedTurns) {
    if (!turns.has(turn.turnMessageId)) turns.set(turn.turnMessageId, turn);
  }
  return [...turns.values()];
}
