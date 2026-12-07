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
import {
  EVENT_PRUNE_NEXT_AT_KEY,
  EVENT_RETENTION_BATCH,
  EVENT_RETENTION_KEEP,
} from './event-pruning.js';
import { eventMutationCursor, events } from './sqlite-schema.js';

// Nearly every row is `kilocode`, so its index matches the whole table. The unary `+`
// keeps SQLite on the `entity_id` range for entity-prefixed reads.
export const isKilocodeRow = sql`+${events.stream_event_type} = 'kilocode'`;

const columns = {
  id: events.id,
  execution_id: events.execution_id,
  session_id: events.session_id,
  stream_event_type: events.stream_event_type,
  payload: events.payload,
  timestamp: events.timestamp,
  mutation_cursor: events.mutation_cursor,
};

/**
 * Entity prefixes whose rows are authoritative transcript or session state.
 * `history.ts`, the message-result API (V1 assistant text), child sessions and
 * web transcript caches read them with no version metadata to fall back on, so
 * retention must never delete one, at any age.
 */
const PROTECTED_ENTITY_PREFIXES = [
  'message/',
  'part/',
  'status/',
  'session/',
  'commit/',
  'conversation-source/',
  'terminal-message/',
] as const;

/**
 * The one predicate the retention sweep may delete through. Only disposable
 * append-only rows (no entity id, or an entity that is not one of the
 * authoritative prefixes) are prunable. Every cutoff read, overflow check and
 * delete uses this constant, so they cannot drift.
 */
export const prunableEventPredicate = sql`(
  ${events.entity_id} IS NULL
  OR (
    ${sql.join(
      PROTECTED_ENTITY_PREFIXES.map(
        prefix => sql`${events.entity_id} NOT LIKE ${`${prefix}%`}`
      ),
      sql` AND `
    )}
    AND ${events.entity_id} IS NOT 'cloud-status'
  )
)`;

/** Whether a row written under this entity id may ever be pruned. */
export function isPrunableEntityId(entityId: string | null | undefined): boolean {
  if (entityId === null || entityId === undefined) return true;
  if (entityId === 'cloud-status') return false;
  return !PROTECTED_ENTITY_PREFIXES.some(prefix => entityId.startsWith(prefix));
}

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

/** Hooks the Session DO supplies so a growing log schedules its own sweep. */
export type SessionEventQueryOptions = {
  /** Called after a prunable write left the log above the retention window. */
  onPruneScheduled?: (() => void) | undefined;
};

export function createSessionEventQueries(
  db: DrizzleSqliteDODatabase,
  storage: DurableObjectStorage,
  options?: SessionEventQueryOptions
) {
  const costTotals = createSessionCostTotals(db, storage);
  const read = (filters: EventQueryFilters) =>
    db
      .select(columns)
      .from(events)
      .where(and(...conditions(filters)))
      .orderBy(filters.afterCursor === undefined ? asc(events.id) : asc(events.mutation_cursor))
      .$dynamic();

  /**
   * Whether the log holds more than `keep` prunable rows. One bound parameter
   * (the offset); no id list ever reaches SQLite.
   */
  function hasPrunableOverflow(keep = EVENT_RETENTION_KEEP): boolean {
    return (
      db
        .select({ id: events.id })
        .from(events)
        .where(prunableEventPredicate)
        .orderBy(desc(events.id))
        .limit(1)
        .offset(keep)
        .get() !== undefined
    );
  }

  /**
   * A prunable row alone does not arm an alarm: the window must actually be
   * overfull first, so a small or idle session never wakes for retention.
   */
  function maybeSchedulePrune(id: number, entityId: string | undefined): void {
    if (id <= EVENT_RETENTION_KEEP) return;
    if (!isPrunableEntityId(entityId)) return;
    if (typeof storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY) === 'number') return;
    if (!hasPrunableOverflow(EVENT_RETENTION_KEEP)) return;
    storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, Date.now());
    options?.onPruneScheduled?.();
  }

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

  const write = (params: InsertEventParams & { entityId?: string }, unique: boolean) => {
    const id = storage.transactionSync(() => {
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
      const insertedId = db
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
      if (costEntityId !== null) costTotals.recordWrite(insertedId, before);
      return insertedId;
    });
    if (id !== null) maybeSchedulePrune(id, params.entityId);
    return id;
  };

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
    /**
     * Delete at most `batch` prunable rows outside the window, oldest id first.
     *
     * The window is measured over prunable rows only: `keep` prunable rows
     * delete nothing, `keep + 1` deletes exactly the oldest, and `keep = 1`
     * keeps the newest. A row must fall below both the id and mutation-cursor
     * cutoffs, so a re-upserted live row is never caught by its old id.
     *
     * The delete is one SQLite statement with three bound parameters — never
     * an id list, which would hit Cloudflare's 100-parameter cap at a
     * 5,000-row batch.
     */
    pruneBeyondRetention(
      keep = EVENT_RETENTION_KEEP,
      batch = EVENT_RETENTION_BATCH
    ): { deleted: number; hasMore: boolean } {
      if (!Number.isSafeInteger(keep) || keep < 1)
        throw new RangeError('Event retention window must be positive');
      if (!Number.isSafeInteger(batch) || batch < 1)
        throw new RangeError('Event retention batch must be positive');
      const cutoffId = db
        .select({ id: events.id })
        .from(events)
        .where(prunableEventPredicate)
        .orderBy(desc(events.id))
        .limit(1)
        .offset(keep)
        .get()?.id;
      const cutoffCursor = db
        .select({ cursor: events.mutation_cursor })
        .from(events)
        .where(prunableEventPredicate)
        .orderBy(desc(events.mutation_cursor))
        .limit(1)
        .offset(keep)
        .get()?.cursor;
      if (cutoffId === undefined || cutoffCursor === undefined) {
        return { deleted: 0, hasMore: false };
      }
      const victims = db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            prunableEventPredicate,
            lte(events.id, cutoffId),
            lte(events.mutation_cursor, cutoffCursor)
          )
        )
        .orderBy(asc(events.id))
        .limit(batch);
      const deleted = db
        .delete(events)
        .where(inArray(events.id, victims))
        .returning({ cursor: events.mutation_cursor })
        .all();
      return { deleted: deleted.length, hasMore: deleted.length >= batch };
    },
    hasPrunableOverflow,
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
  };
}

export type SessionEventQueries = ReturnType<typeof createSessionEventQueries>;
