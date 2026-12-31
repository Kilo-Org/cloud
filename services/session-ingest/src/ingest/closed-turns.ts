import { getWorkerDb } from '@kilocode/db/client';
import { session_closed_turns } from '@kilocode/db/schema';
import type { SessionClosedTurnReason, SessionClosedTurnRequestedModel } from '@kilocode/db/schema';
import { describeDbFailure } from '../util/db-failure';
import { lockScopedUploadAccess, lockSessionUploadAccess } from './scoped-upload';

import type { SessionDataItem } from '../types/session-sync';

/** A `session_close` that names its turn. */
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

/** The turns an accepted batch closed, in batch order. Direct ingest and the queue share it. */
export function closedTurnsFromItems(
  items: readonly SessionDataItem[],
  closedAt: number
): ClosedTurn[] {
  return items.flatMap(item => closedTurnFromItem(item, closedAt) ?? []);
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

/**
 * Turns per insert statement. A turn binds at most 9 parameters (continuations bind as one
 * array), so a statement stays far below the Postgres limit of 65535.
 */
export const CLOSED_TURN_INSERT_BATCH_SIZE = 100;

/**
 * Save one row per closed turn, under the same lock and access recheck as a scoped upload, so
 * a revoked scope or erased account records nothing. The organization is the one the locked
 * session holds. A replayed close for a turn that already has a row changes nothing. Returns
 * how many rows were inserted.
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
      const access =
        expectedOrganizationId === undefined
          ? await lockSessionUploadAccess(tx, kiloUserId, sessionId, 'share')
          : await lockScopedUploadAccess(
              tx,
              kiloUserId,
              sessionId,
              expectedOrganizationId,
              'share'
            );
      if (!access) {
        console.info({ event: 'closed_turns_not_recorded', reason: 'upload_access_refused' });
        return 0;
      }
      // Deduplicate first (first close per turn wins), then sort ascending by turn
      // message id so concurrent same-session transactions acquire the closed-turn
      // unique-key locks in identical order and cannot deadlock (40P01).
      const turns = firstClosePerTurn(closedTurns).sort((a, b) =>
        a.turnMessageId < b.turnMessageId ? -1 : a.turnMessageId > b.turnMessageId ? 1 : 0
      );
      let inserted = 0;
      for (let start = 0; start < turns.length; start += CLOSED_TURN_INSERT_BATCH_SIZE) {
        const rows = await tx
          .insert(session_closed_turns)
          .values(
            turns.slice(start, start + CLOSED_TURN_INSERT_BATCH_SIZE).map(turn => ({
              session_id: sessionId,
              kilo_user_id: kiloUserId,
              turn_message_id: turn.turnMessageId,
              organization_id: access.organizationId,
              closed_at: new Date(turn.closedAt).toISOString(),
              reason: turn.reason,
              requested_model: turn.requestedModel,
              auto: turn.auto,
              continuation_message_ids: turn.continuationMessageIds,
            }))
          )
          .onConflictDoNothing()
          .returning({ turnMessageId: session_closed_turns.turn_message_id });
        inserted += rows.length;
      }
      return inserted;
    });
  } catch (error) {
    throw new ClosedTurnWriteError(describeDbFailure(error).sqlState ?? undefined);
  }
}

/** The first close reported for each turn, in report order, as a replayed close keeps the first row. */
function firstClosePerTurn(closedTurns: Iterable<ClosedTurn>): ClosedTurn[] {
  const turns = new Map<string, ClosedTurn>();
  for (const turn of closedTurns) {
    if (!turns.has(turn.turnMessageId)) turns.set(turn.turnMessageId, turn);
  }
  return [...turns.values()];
}
