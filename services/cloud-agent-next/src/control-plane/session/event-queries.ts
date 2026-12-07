import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lt,
  lte,
  max,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import {
  createEventQueries,
  prefixUpperBound,
  type EventQueryFilters,
  type InsertEventParams,
  type UpsertEventParams,
} from '../../session/queries/events.js';
import { MAX_STREAM_FILTER_VALUES, type StoredEvent } from '../../websocket/types.js';
import { createSessionCostTotals } from './cost-total.js';
import { eventMutationCursor, events } from './sqlite-schema.js';

// Nearly every row is `kilocode`, so its index matches the whole table. The unary `+`
// keeps SQLite on the `entity_id` range for entity-prefixed reads.
export const isKilocodeRow = sql`+${events.stream_event_type} = 'kilocode'`;

/**
 * Rows kept in one session's event log. A Durable Object holds exactly one
 * session, so this column is the whole append-only log; without a bound it
 * grows toward the 10 GB per-object SQLite ceiling, and once reached every
 * INSERT fails until the session is wiped.
 *
 * The newest rows are what live replay, history paging and the tail read. Older
 * rows past this bound are dropped, unless they also carry durable state:
 * `message/*` (cost settlement and the history skeleton), `status/*`,
 * `session/*`, `conversation-source/*` and `cloud-status` (state an evicted
 * instance restores from), `commit/*` (autocommit settlement evidence) and
 * `message.part.removed` tombstones (they stop a buffer from resurrecting a
 * removed part).
 */
export const SESSION_EVENT_RETENTION_ROWS = 100_000;

/** Rows one prune pass deletes, so a large backlog does not hold one transaction. */
export const SESSION_EVENT_PRUNE_BATCH = 5_000;

/**
 * Highest mutation cursor any prune has deleted. Recorded for the replay-gap
 * diagnostic: a reconnect below it keeps replaying from its own cursor, so no
 * surviving row is skipped.
 */
export const PRUNED_THROUGH_CURSOR_KEY = 'control_plane_pruned_through_cursor';

/**
 * The rows a prune may delete. Every durable-state shape is excluded here, so
 * the select and the delete cannot drift apart.
 */
const PRUNABLE_ROW_SQL = `(
  entity_id IS NULL
  OR (
    entity_id NOT LIKE 'message/%'
    AND entity_id NOT LIKE 'status/%'
    AND entity_id NOT LIKE 'session/%'
    AND entity_id NOT LIKE 'commit/%'
    AND entity_id NOT LIKE 'conversation-source/%'
    AND entity_id <> 'cloud-status'
    AND CASE
      WHEN json_valid(payload) = 0 THEN 1
      ELSE json_extract(payload, '$.event') IS NOT 'message.part.removed'
    END
  )
)`;

const columns = {
  id: events.id,
  execution_id: events.execution_id,
  session_id: events.session_id,
  stream_event_type: events.stream_event_type,
  payload: events.payload,
  timestamp: events.timestamp,
  mutation_cursor: events.mutation_cursor,
};

/** The /stream parser bounds these lists; SQLite has a bound-parameter limit too. */
function assertFilterBounds(label: string, values: readonly string[]): void {
  if (values.length > MAX_STREAM_FILTER_VALUES)
    throw new RangeError(`${label} filter exceeds ${MAX_STREAM_FILTER_VALUES} values`);
}

function conditions(filters: EventQueryFilters): SQL[] {
  const result: SQL[] = [];
  if (filters.fromId !== undefined) result.push(gt(events.id, filters.fromId));
  if (filters.toId !== undefined) result.push(lte(events.id, filters.toId));
  if (filters.afterCursor !== undefined)
    result.push(gt(events.mutation_cursor, filters.afterCursor));
  if (filters.throughCursor !== undefined)
    result.push(lte(events.mutation_cursor, filters.throughCursor));
  if (filters.executionIds?.length) {
    assertFilterBounds('executionIds', filters.executionIds);
    result.push(inArray(events.execution_id, filters.executionIds));
  }
  if (filters.eventTypes?.length) {
    assertFilterBounds('eventTypes', filters.eventTypes);
    result.push(inArray(events.stream_event_type, filters.eventTypes));
  }
  if (filters.startTime !== undefined) result.push(gte(events.timestamp, filters.startTime));
  if (filters.endTime !== undefined) result.push(lte(events.timestamp, filters.endTime));
  if (filters.materialized) {
    result.push(
      eq(events.stream_event_type, 'kilocode'),
      inArray(
        sql<string>`json_extract(${events.payload}, '$.event')`,
        filters.materialized === 'updates'
          ? [
              'message.updated',
              'message.part.updated',
              'conversation.message.updated',
              'autocommit_completed',
            ]
          : ['message.removed', 'message.part.removed']
      )
    );
  }
  return result;
}

export function createSessionEventQueries(
  db: DrizzleSqliteDODatabase,
  storage: DurableObjectStorage
) {
  const costTotals = createSessionCostTotals(db, storage);
  const read = (filters: EventQueryFilters) =>
    db
      .select(columns)
      .from(events)
      .where(and(...conditions(filters)))
      .orderBy(filters.afterCursor === undefined ? asc(events.id) : asc(events.mutation_cursor))
      .$dynamic();

  const advanceCursor = (): number => {
    const { cursor } = db
      .insert(eventMutationCursor)
      .values({ id: 1, cursor: 1 })
      .onConflictDoUpdate({
        target: eventMutationCursor.id,
        set: { cursor: sql`${eventMutationCursor.cursor} + 1` },
      })
      .returning({ cursor: eventMutationCursor.cursor })
      .get();
    if (!Number.isSafeInteger(cursor)) throw new Error('Session mutation cursor exhausted');
    return cursor;
  };

  const write = (params: InsertEventParams & { entityId?: string }, unique: boolean) =>
    storage.transactionSync(() => {
      if (unique && params.entityId !== undefined) {
        const existing = db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.entity_id, params.entityId))
          .get();
        if (existing !== undefined) return null;
      }
      const cursor = advanceCursor();
      const costEntityId =
        params.entityId !== undefined && params.entityId.startsWith('message/')
          ? params.entityId
          : null;
      const before = costEntityId === null ? null : costTotals.readRow(costEntityId);
      const id = db
        .insert(events)
        .values({
          execution_id: params.executionId,
          session_id: params.sessionId,
          stream_event_type: params.streamEventType,
          payload: params.payload,
          timestamp: params.timestamp,
          entity_id: params.entityId,
          mutation_cursor: cursor,
        })
        .onConflictDoUpdate({
          target: events.entity_id,
          set: { payload: params.payload, timestamp: params.timestamp, mutation_cursor: cursor },
        })
        .returning({ id: events.id })
        .get().id;
      if (costEntityId !== null) costTotals.recordWrite(id, before);
      return id;
    });

  return {
    ...createEventQueries(db, storage.sql),
    /** A new revision with no row write, for a live change whose row is written later. */
    advanceCursor,
    insert(params: InsertEventParams): number {
      const id = write(params, false);
      if (id === null) throw new Error('Event insert failed');
      return id;
    },
    upsert(params: UpsertEventParams): number {
      const id = write(params, false);
      if (id === null) throw new Error('Event upsert failed');
      return id;
    },
    insertUnique(params: UpsertEventParams): number | null {
      return write(params, true);
    },
    findById(id: number): StoredEvent | null {
      return db.select(columns).from(events).where(eq(events.id, id)).get() ?? null;
    },
    findByEntityId(entityId: string): StoredEvent | null {
      return db.select(columns).from(events).where(eq(events.entity_id, entityId)).get() ?? null;
    },
    findByEntityPrefix(prefix: string): StoredEvent[] {
      const upper = prefixUpperBound(prefix);
      return db
        .select(columns)
        .from(events)
        .where(
          and(
            gte(events.entity_id, prefix),
            upper === null ? undefined : lt(events.entity_id, upper)
          )
        )
        .orderBy(asc(events.entity_id), asc(events.id))
        .all();
    },
    findByFilters(filters: EventQueryFilters): StoredEvent[] {
      const query = read(filters);
      return (filters.limit === undefined ? query : query.limit(filters.limit)).all();
    },
    *iterateByFilters(filters: Omit<EventQueryFilters, 'limit'>): Generator<StoredEvent> {
      const query = read(filters).toSQL();
      for (const row of storage.sql.exec<StoredEvent & Record<string, SqlStorageValue>>(
        query.sql,
        ...query.params
      )) {
        yield row;
      }
    },
    getUpdateCursor(): number {
      return (
        db
          .select({ cursor: eventMutationCursor.cursor })
          .from(eventMutationCursor)
          .where(eq(eventMutationCursor.id, 1))
          .get()?.cursor ?? 0
      );
    },
    getLatestEventId(): number | null {
      return (
        db
          .select({ id: max(events.id) })
          .from(events)
          .get()?.id ?? null
      );
    },
    /** `session.status` rows are upserted per native session (`native-events.ts`). */
    getLatestNativeStatus(kiloSessionId: string): StoredEvent | null {
      return (
        db
          .select(columns)
          .from(events)
          .where(
            and(
              eq(events.entity_id, `status/${kiloSessionId}`),
              eq(sql<string>`json_extract(${events.payload}, '$.event')`, 'session.status')
            )
          )
          .get() ?? null
      );
    },
    getTotalCostMicrodollars(sessionId: string, kiloSessionId: string): number {
      return costTotals.totalCostMicrodollars(sessionId, kiloSessionId);
    },
    readAncillaryBootstrap(
      maximumBytes = 1_048_576,
      limit = 100
    ): { events: StoredEvent[]; omittedItemCount: number } {
      const commit = and(
        isKilocodeRow,
        gte(events.entity_id, 'commit/'),
        lt(events.entity_id, 'commit0'),
        eq(sql<string>`json_extract(${events.payload}, '$.event')`, 'autocommit_completed')
      );
      const total = db.select({ count: count() }).from(events).where(commit).get()?.count ?? 0;
      const candidates = db
        .select({ id: events.id, bytes: sql<number>`length(cast(${events.payload} as blob))` })
        .from(events)
        .where(commit)
        .orderBy(desc(events.timestamp), desc(events.id))
        .limit(limit)
        .all();
      const result: StoredEvent[] = [];
      let bytes = 0;
      for (const candidate of candidates) {
        if (bytes + candidate.bytes + 512 > maximumBytes) continue;
        const row = db.select(columns).from(events).where(eq(events.id, candidate.id)).get();
        if (row === undefined) continue;
        bytes += candidate.bytes + 512;
        result.push(row);
      }
      return { events: result.reverse(), omittedItemCount: total - result.length };
    },
    /**
     * Drops up to `batch` of the oldest event rows past the `keep` newest ids
     * and the `keep` newest mutation cursors.
     *
     * Both bounds are needed. Insertion id bounds ordinary appends; the
     * mutation cursor keeps a row that was upserted long after it was inserted
     * (a v1 tool part receiving its terminal update) alive while its revision
     * is inside the newest window.
     *
     * The rows that carry durable state are never dropped: `message/*`,
     * `status/*`, `session/*`, `conversation-source/*`, `commit/*`,
     * `cloud-status`, and `message.part.removed` tombstones.
     *
     * A client replaying from a cursor older than the deleted range keeps
     * replaying from its own cursor, so every surviving row is delivered; the
     * dropped range is recorded in `PRUNED_THROUGH_CURSOR_KEY` for the gap
     * diagnostic.
     */
    pruneBeyondRetention(
      keep = SESSION_EVENT_RETENTION_ROWS,
      batch = SESSION_EVENT_PRUNE_BATCH
    ): number {
      const cutoffId = storage.sql
        .exec<{ id: number }>('SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?', keep)
        .toArray()[0]?.id;
      const cutoffCursor = storage.sql
        .exec<{ mutation_cursor: number }>(
          'SELECT mutation_cursor FROM events ORDER BY mutation_cursor DESC LIMIT 1 OFFSET ?',
          keep
        )
        .toArray()[0]?.mutation_cursor;
      if (cutoffId === undefined || cutoffCursor === undefined) return 0;
      const candidates = storage.sql
        .exec<{ id: number; mutation_cursor: number }>(
          `SELECT id, mutation_cursor FROM events
            WHERE id <= ?
              AND mutation_cursor <= ?
              AND ${PRUNABLE_ROW_SQL}
            ORDER BY id
            LIMIT ?`,
          cutoffId,
          cutoffCursor,
          batch
        )
        .toArray();
      if (candidates.length === 0) return 0;
      const lastId = candidates[candidates.length - 1].id;
      // A statement can carry few bound parameters. The candidates are the
      // smallest ids that satisfy the predicate, so the same predicate bounded
      // by the last candidate id deletes exactly that set.
      storage.sql.exec(
        `DELETE FROM events
           WHERE id <= ?
             AND mutation_cursor <= ?
             AND ${PRUNABLE_ROW_SQL}`,
        lastId,
        cutoffCursor
      );
      const highestCursor = candidates.reduce(
        (highest, row) => (row.mutation_cursor > highest ? row.mutation_cursor : highest),
        0
      );
      const prunedThrough = Number(storage.kv.get(PRUNED_THROUGH_CURSOR_KEY) ?? 0);
      if (highestCursor > prunedThrough) {
        storage.kv.put(PRUNED_THROUGH_CURSOR_KEY, highestCursor);
      }
      return candidates.length;
    },
    /** Highest mutation cursor a prune deleted; 0 until the log is pruned. */
    prunedThroughCursor(): number {
      return Number(storage.kv.get(PRUNED_THROUGH_CURSOR_KEY) ?? 0);
    },
  };
}

export type SessionEventQueries = ReturnType<typeof createSessionEventQueries>;
