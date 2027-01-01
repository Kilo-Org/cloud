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
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { MESSAGE_ITEM_ID_PREFIX } from '@kilocode/session-ingest-contracts';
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
  EVENT_PRUNE_BATCH_DELAY_MS,
  EVENT_PRUNE_NEXT_AT_KEY,
  EVENT_PRUNABLE_COUNT_KEY,
  EVENT_PRUNED_THROUGH_KEY,
  EVENT_RETENTION_BATCH,
  EVENT_RETENTION_KEEP,
} from './event-pruning.js';
import { eventMutationCursor, eventTextChunks, events } from './sqlite-schema.js';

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
 * The complete set of disposable append-only rows retention may delete:
 * transport log/notification rows with no entity id, plus the two notification
 * channels that key by revision. Everything else — every materialized entity
 * prefix, present or future (`message/`, `part/`, `preparation/`, `status/`,
 * `session/`, `commit/`, `conversation-source/`, `terminal-message/`,
 * `cloud-status`, …) — is protected by construction.
 */
const PRUNABLE_ENTITY_PREFIXES = ['worktree-changes/', 'workspace-artifacts/'] as const;
const PRUNABLE_ENTITY_RANGES = PRUNABLE_ENTITY_PREFIXES.map(prefix => {
  const upper = prefixUpperBound(prefix);
  if (upper === null) throw new Error(`Prunable prefix has no upper bound: ${prefix}`);
  return { prefix, upper };
});

/**
 * The one predicate the retention sweep may delete through. Every cutoff read,
 * overflow recount and delete uses this constant, so they cannot drift.
 *
 * Literal binary range bounds mirror `idx_events_prunable_mutation_cursor` so
 * SQLite proves partial-index implication and serves every retention query
 * from that covering index. `LIKE` is case-insensitive in SQLite and differs
 * from `isPrunableEntityId`.
 */
export const prunableEventPredicate = sql`(
  ${events.entity_id} IS NULL
  OR ${sql.join(
    PRUNABLE_ENTITY_RANGES.map(
      ({ prefix, upper }) =>
        sql`(${events.entity_id} >= ${sql.raw(`'${prefix}'`)} AND ${events.entity_id} < ${sql.raw(`'${upper}'`)})`
    ),
    sql` OR `
  )}
)`;

const prunablePredicate = new SQLiteSyncDialect().sqlToQuery(prunableEventPredicate);
const PRUNABLE_EVENT_PREDICATE_SQL = prunablePredicate.sql;
const PRUNABLE_EVENT_PREDICATE_PARAMS = prunablePredicate.params as SqlStorageValue[];

/** Whether a row written under this entity id may ever be pruned. */
export function isPrunableEntityId(entityId?: string | null): boolean {
  return (
    entityId === null ||
    entityId === undefined ||
    PRUNABLE_ENTITY_PREFIXES.some(prefix => entityId.startsWith(prefix))
  );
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
  /** Called when a prunable write leaves the log above the retention window. */
  onPrunableOverflow?: (() => void) | undefined;
};

/** One buffered text row update, addressed by primary key. */
export type BufferedTextRowUpdate = {
  id: number;
  payload: string;
  timestamp: number;
};

/** One incremental streamed-text chunk, addressed by its event row primary key. */
export type BufferedTextChunk = {
  eventId: number;
  delta: string;
  timestamp: number;
};

/** A durable streamed-text chunk row in `event_text_chunks`. */
export type EventTextChunkRow = {
  id: number;
  event_id: number;
  delta: string;
  timestamp: number;
  mutation_cursor: number;
};

/** DO KV flag set while `event_text_chunks` may hold un-compacted deltas. */
export const EVENT_TEXT_CHUNKS_PRESENT_KEY = 'event_text_chunks_present';

type StoredEventLike = {
  payload: string;
  timestamp: number;
  mutation_cursor?: number;
};

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function applyMessageTextOp(
  content: unknown[],
  operation: { type: string; ordinal: number; delta: string }
): void {
  let index: number | undefined;
  let seen = 0;
  for (let partIndex = 0; partIndex < content.length; partIndex++) {
    const part = content[partIndex];
    if (!isJsonObject(part) || part.type !== operation.type) continue;
    if (seen === operation.ordinal) {
      index = partIndex;
      break;
    }
    seen++;
  }
  const existing = index === undefined ? undefined : content[index];
  const existingText =
    isJsonObject(existing) && typeof existing.text === 'string' ? existing.text : '';
  const nextPart = {
    ...(isJsonObject(existing) ? existing : {}),
    type: operation.type,
    text: existingText + operation.delta,
  };
  if (index === undefined) content.push(nextPart);
  else content[index] = nextPart;
}

/**
 * Applies pending streamed-text chunks in `(event_id, id)` order to one stored
 * event row. Chunk deltas are JSON-encoded so lone UTF-16 surrogates survive
 * the SQLite UTF-8 round-trip unchanged.
 */
export function overlayStoredTextChunks<T extends StoredEventLike>(
  row: T,
  chunks: readonly EventTextChunkRow[]
): T {
  if (chunks.length === 0) return row;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    return row;
  }
  if (!isJsonObject(parsed)) return row;
  const rawProperties = parsed.properties;
  if (!isJsonObject(rawProperties)) return row;
  const properties = rawProperties;
  const event = parsed.event ?? parsed.type;
  if (event === 'message.part.updated') {
    const part = properties.part;
    if (!isJsonObject(part)) return row;
    let text = typeof part.text === 'string' ? part.text : '';
    for (const chunk of chunks) {
      let delta: unknown;
      try {
        delta = JSON.parse(chunk.delta);
      } catch {
        continue;
      }
      if (typeof delta === 'string') text += delta;
    }
    part.text = text;
  } else if (event === 'conversation.message.updated') {
    const message = properties.message;
    if (!isJsonObject(message)) return row;
    const content = isUnknownArray(message.content) ? [...message.content] : [];
    for (const chunk of chunks) {
      let operations: unknown;
      try {
        operations = JSON.parse(chunk.delta);
      } catch {
        continue;
      }
      if (!Array.isArray(operations)) continue;
      for (const rawOperation of operations) {
        if (!isJsonObject(rawOperation)) continue;
        const { type, ordinal, delta } = rawOperation;
        if (
          typeof type !== 'string' ||
          typeof ordinal !== 'number' ||
          !Number.isInteger(ordinal) ||
          ordinal < 0 ||
          typeof delta !== 'string'
        ) {
          continue;
        }
        applyMessageTextOp(content, { type, ordinal, delta });
      }
    }
    message.content = content;
  } else return row;
  const latest = chunks[chunks.length - 1];
  if (latest === undefined) return row;
  return {
    ...row,
    payload: JSON.stringify(parsed),
    timestamp: latest.timestamp,
    mutation_cursor: latest.mutation_cursor,
  };
}

export function createSessionEventQueries(
  db: DrizzleSqliteDODatabase,
  storage: DurableObjectStorage,
  options?: SessionEventQueryOptions
) {
  const costTotals = createSessionCostTotals(db, storage);
  // A unit-test storage may be a bare SQLite shim with no KV namespace.
  const kv: DurableObjectStorage['kv'] | undefined = storage.kv;
  const chunksPresent = (): boolean => kv?.get<unknown>(EVENT_TEXT_CHUNKS_PRESENT_KEY) === true;
  const chunkColumns = {
    id: eventTextChunks.id,
    event_id: eventTextChunks.event_id,
    delta: eventTextChunks.delta,
    timestamp: eventTextChunks.timestamp,
    mutation_cursor: eventTextChunks.mutation_cursor,
  };
  function readChunkMap(): Map<number, EventTextChunkRow[]> {
    const chunks = db
      .select(chunkColumns)
      .from(eventTextChunks)
      .orderBy(asc(eventTextChunks.event_id), asc(eventTextChunks.id))
      .all();
    const map = new Map<number, EventTextChunkRow[]>();
    for (const chunk of chunks) {
      const list = map.get(chunk.event_id);
      if (list === undefined) map.set(chunk.event_id, [chunk]);
      else list.push(chunk);
    }
    return map;
  }
  function overlayOne(row: StoredEvent | null): StoredEvent | null {
    if (row === null || !chunksPresent()) return row;
    const chunks = db
      .select(chunkColumns)
      .from(eventTextChunks)
      .where(eq(eventTextChunks.event_id, row.id))
      .orderBy(asc(eventTextChunks.id))
      .all();
    return overlayStoredTextChunks(row, chunks);
  }
  function overlayMany(rows: StoredEvent[]): StoredEvent[] {
    if (rows.length === 0 || !chunksPresent()) return rows;
    const map = readChunkMap();
    if (map.size === 0) return rows;
    return rows.map(row => {
      const chunks = map.get(row.id);
      return chunks === undefined ? row : overlayStoredTextChunks(row, chunks);
    });
  }
  /**
   * Compact every remaining pending chunk into its event row and delete the
   * chunks inside one transaction. Cursor-filtered reads call this first so
   * their filters and ordering see the overlaid cursor; other reads overlay
   * the same chunks without requiring a write.
   */
  function materializeTextChunks(): void {
    if (!chunksPresent()) return;
    storage.transactionSync(() => {
      const eventIds = [
        ...storage.sql.exec<{ event_id: number } & Record<string, SqlStorageValue>>(
          `SELECT DISTINCT "event_id" FROM "event_text_chunks" ORDER BY "event_id"`
        ),
      ].map(row => row.event_id);
      for (const eventId of eventIds) {
        const row = db.select(columns).from(events).where(eq(events.id, eventId)).get();
        const chunks = db
          .select(chunkColumns)
          .from(eventTextChunks)
          .where(eq(eventTextChunks.event_id, eventId))
          .orderBy(asc(eventTextChunks.id))
          .all();
        if (row !== undefined && chunks.length > 0) {
          const compacted = overlayStoredTextChunks(row, chunks);
          db.update(events)
            .set({
              payload: compacted.payload,
              timestamp: compacted.timestamp,
              mutation_cursor: compacted.mutation_cursor,
            })
            .where(eq(events.id, eventId))
            .run();
        }
        db.delete(eventTextChunks).where(eq(eventTextChunks.event_id, eventId)).run();
      }
      kv?.delete(EVENT_TEXT_CHUNKS_PRESENT_KEY);
    });
  }
  /**
   * Cursor filters and ordering read `events.mutation_cursor`, while pending
   * chunks carry newer cursors for their event row. Compact first so a cursor
   * read sees one authoritative cursor per row.
   */
  function materializeBeforeCursorRead(filters: EventQueryFilters): void {
    if (
      chunksPresent() &&
      (filters.afterCursor !== undefined || filters.throughCursor !== undefined)
    ) {
      materializeTextChunks();
    }
  }
  /** Clear the KV flag as soon as the last pending chunk row is deleted. */
  function clearChunksPresentIfEmpty(): void {
    if (!chunksPresent()) return;
    const remaining = db.select({ id: eventTextChunks.id }).from(eventTextChunks).limit(1).get();
    if (remaining === undefined) kv?.delete(EVENT_TEXT_CHUNKS_PRESENT_KEY);
  }
  const read = (filters: EventQueryFilters) =>
    db
      .select(columns)
      .from(events)
      .where(and(...conditions(filters)))
      .orderBy(filters.afterCursor === undefined ? asc(events.id) : asc(events.mutation_cursor))
      .$dynamic();

  /**
   * The exact number of prunable rows, cached in DO KV together with the event
   * log's high-water mark. KV shares the SQLite transaction of the event rows,
   * so a rolled-back write reverts the count with the row it counted. The
   * high-water mark lets a wake notice that a rolled-back Worker inserted rows
   * without updating the cache and recount once.
   */
  function countPrunableEvents(): number {
    const [row] = [
      ...storage.sql.exec<{ total: number } & Record<string, SqlStorageValue>>(
        `SELECT count(*) AS total FROM "events" INDEXED BY idx_events_prunable_mutation_cursor WHERE ${PRUNABLE_EVENT_PREDICATE_SQL}`,
        ...PRUNABLE_EVENT_PREDICATE_PARAMS
      ),
    ];
    return Number(row?.total ?? 0);
  }

  function latestEventId(): number {
    return (
      db
        .select({ id: max(events.id) })
        .from(events)
        .get()?.id ?? 0
    );
  }

  function isPrunableCountState(value: unknown): value is { count: number; latestEventId: number } {
    return (
      typeof value === 'object' &&
      value !== null &&
      'count' in value &&
      typeof value.count === 'number' &&
      'latestEventId' in value &&
      typeof value.latestEventId === 'number'
    );
  }

  function readPrunableCountState(): { count: number; latestEventId: number } | null {
    const stored = kv?.get<unknown>(EVENT_PRUNABLE_COUNT_KEY);
    return isPrunableCountState(stored) ? stored : null;
  }

  function readPrunedThrough(): number {
    const stored = kv?.get<unknown>(EVENT_PRUNED_THROUGH_KEY);
    return typeof stored === 'number' && Number.isSafeInteger(stored) ? stored : 0;
  }

  /**
   * The cached count in O(1). `revalidate` recounts when the log's high-water
   * mark moved without the cache — a rolled-back Worker, or a raw insert.
   * Missing or legacy (plain-number) state is stale by definition.
   */
  function countPrunable(revalidate = false): number {
    const stored = readPrunableCountState();
    if (stored !== null && !revalidate) return stored.count;
    const currentLatestEventId = latestEventId();
    if (stored !== null && stored.latestEventId === currentLatestEventId) return stored.count;
    const total = countPrunableEvents();
    kv?.put(EVENT_PRUNABLE_COUNT_KEY, { count: total, latestEventId: currentLatestEventId });
    return total;
  }

  /** Pass called once per DO wake, before scheduling a sweep. */
  function revalidatePrunableCount(): number {
    return countPrunable(true);
  }

  function hasPrunableOverflow(keep = EVENT_RETENTION_KEEP): boolean {
    return countPrunable() > keep;
  }

  /**
   * Record one actually inserted row inside the insert's transaction. The
   * high-water mark advances for every row; the prunable count only for a
   * prunable one. Returns true when a prunable row overflowed the window and
   * this call armed the first deadline; an existing numeric deadline (a batch
   * continuation or a failed-sweep retry) is never overwritten or re-armed.
   */
  function noteInsertedRow(id: number, entityId: string | undefined): boolean {
    const prunable = isPrunableEntityId(entityId);
    const stored = readPrunableCountState();
    let count: number;
    if (stored !== null) {
      count = stored.count + (prunable ? 1 : 0);
      kv?.put(EVENT_PRUNABLE_COUNT_KEY, {
        count,
        latestEventId: Math.max(stored.latestEventId, id),
      });
    } else if (id > EVENT_RETENTION_KEEP) {
      // First count: the query already includes the row just written.
      count = countPrunableEvents();
      kv?.put(EVENT_PRUNABLE_COUNT_KEY, { count, latestEventId: id });
    } else {
      return false;
    }
    if (!prunable) return false;
    if (count <= EVENT_RETENTION_KEEP) return false;
    if (typeof kv?.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY) === 'number') return false;
    kv?.put(EVENT_PRUNE_NEXT_AT_KEY, Date.now() + EVENT_PRUNE_BATCH_DELAY_MS);
    return true;
  }

  const advanceCursor = (by = 1): number => {
    const { cursor } = db
      .insert(eventMutationCursor)
      .values({ id: 1, cursor: by })
      .onConflictDoUpdate({
        target: eventMutationCursor.id,
        set: { cursor: sql`${eventMutationCursor.cursor} + ${by}` },
      })
      .returning({ cursor: eventMutationCursor.cursor })
      .get();
    if (!Number.isSafeInteger(cursor)) throw new Error('Session mutation cursor exhausted');
    return cursor;
  };

  const write = (
    params: InsertEventParams & { entityId?: string },
    unique: boolean,
    trackInsertion: boolean
  ): { id: number; cursor: number } | null => {
    let overflow = false;
    const written = storage.transactionSync(() => {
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
        params.entityId !== undefined && params.entityId.startsWith(MESSAGE_ITEM_ID_PREFIX)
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
      if (costEntityId !== null) {
        const after =
          before === null
            ? {
                session_id: params.sessionId,
                stream_event_type: params.streamEventType,
                entity_id: params.entityId ?? null,
                payload: params.payload,
              }
            : {
                session_id: before.session_id,
                stream_event_type: before.stream_event_type,
                entity_id: before.entity_id,
                payload: params.payload,
              };
        costTotals.recordWrite(insertedId, before, after);
      }
      if (chunksPresent()) {
        db.delete(eventTextChunks).where(eq(eventTextChunks.event_id, insertedId)).run();
        clearChunksPresentIfEmpty();
      }
      if (trackInsertion) overflow = noteInsertedRow(insertedId, params.entityId);
      return { id: insertedId, cursor };
    });
    // Arm outside the transaction: the hook reads and writes alarm state.
    if (overflow) queueMicrotask(() => options?.onPrunableOverflow?.());
    return written;
  };

  const requireWritten = (
    written: { id: number; cursor: number } | null,
    message: string
  ): { id: number; cursor: number } => {
    if (written === null) throw new Error(message);
    return written;
  };

  const insertWithCursor = (params: InsertEventParams): { id: number; cursor: number } => {
    return requireWritten(write(params, false, true), 'Event insert failed');
  };

  const upsertWithCursor = (params: UpsertEventParams): { id: number; cursor: number } => {
    // A re-upsert of an existing row adds no row, so it must not move the
    // high-water mark or the count. Read existence once the cache exists (or
    // for a prunable entity, whose rows are rare); a new prunable entity that
    // lands while the cache is absent is counted by lazy initialization.
    const tracked = readPrunableCountState() !== null;
    const existed =
      (tracked || isPrunableEntityId(params.entityId)) &&
      db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.entity_id, params.entityId))
        .get() !== undefined;
    return requireWritten(write(params, false, !existed), 'Event upsert failed');
  };

  return {
    ...createEventQueries(db, storage.sql),
    /** A new revision with no row write, for a live change whose row is written later. */
    advanceCursor,
    insertWithCursor,
    insert(params: InsertEventParams): number {
      return insertWithCursor(params).id;
    },
    upsertWithCursor,
    upsert(params: UpsertEventParams): number {
      return upsertWithCursor(params).id;
    },
    insertUniqueWithCursor(params: UpsertEventParams): { id: number; cursor: number } | null {
      return write(params, true, true);
    },
    insertUnique(params: UpsertEventParams): number | null {
      return write(params, true, true)?.id ?? null;
    },
    /**
     * Rewrite existing buffered rows in one transaction, each by primary key
     * with its own strictly increasing mutation cursor. Streamed text deltas
     * never insert rows, change an entity id, or change cost fields, so this
     * skips cost-accounting payload reads. A missing row rejects the whole
     * transaction so the caller drops the stale buffer instead of committing a
     * cursor no row carries.
     */
    updateBufferedTextRows(rows: readonly BufferedTextRowUpdate[]): void {
      if (rows.length === 0) return;
      storage.transactionSync(() => {
        const lastCursor = advanceCursor(rows.length);
        const firstCursor = lastCursor - rows.length + 1;
        rows.forEach((row, index) => {
          const updated = db
            .update(events)
            .set({
              payload: row.payload,
              timestamp: row.timestamp,
              mutation_cursor: firstCursor + index,
            })
            .where(eq(events.id, row.id))
            .returning({ id: events.id })
            .all();
          if (updated.length !== 1) {
            throw new Error(`Buffered text update found no event row ${row.id}`);
          }
          if (chunksPresent()) {
            db.delete(eventTextChunks).where(eq(eventTextChunks.event_id, row.id)).run();
          }
        });
        clearChunksPresentIfEmpty();
      });
    },
    /**
     * Append incremental streamed-text chunks in one transaction. Each row's
     * target event must still exist, checked by a primary-key-only read so a
     * growing payload is never loaded back into SQLite's pager or index code.
     */
    appendBufferedTextChunks(chunks: readonly BufferedTextChunk[]): void {
      if (chunks.length === 0) return;
      storage.transactionSync(() => {
        const lastCursor = advanceCursor(chunks.length);
        const firstCursor = lastCursor - chunks.length + 1;
        chunks.forEach((chunk, index) => {
          const exists = db
            .select({ id: events.id })
            .from(events)
            .where(eq(events.id, chunk.eventId))
            .get();
          if (exists === undefined) {
            throw new Error(`Buffered text chunk found no event row ${chunk.eventId}`);
          }
          db.insert(eventTextChunks)
            .values({
              event_id: chunk.eventId,
              delta: chunk.delta,
              timestamp: chunk.timestamp,
              mutation_cursor: firstCursor + index,
            })
            .run();
        });
        kv?.put(EVENT_TEXT_CHUNKS_PRESENT_KEY, true);
      });
    },
    materializeTextChunks,
    findById(id: number): StoredEvent | null {
      return overlayOne(db.select(columns).from(events).where(eq(events.id, id)).get() ?? null);
    },
    findByEntityId(entityId: string): StoredEvent | null {
      return overlayOne(
        db.select(columns).from(events).where(eq(events.entity_id, entityId)).get() ?? null
      );
    },
    findByEntityPrefix(prefix: string): StoredEvent[] {
      const upper = prefixUpperBound(prefix);
      return overlayMany(
        db
          .select(columns)
          .from(events)
          .where(
            and(
              gte(events.entity_id, prefix),
              upper === null ? undefined : lt(events.entity_id, upper)
            )
          )
          .orderBy(asc(events.entity_id), asc(events.id))
          .all()
      );
    },
    findByFilters(filters: EventQueryFilters): StoredEvent[] {
      materializeBeforeCursorRead(filters);
      const query = read(filters);
      return overlayMany((filters.limit === undefined ? query : query.limit(filters.limit)).all());
    },
    *iterateByFilters(filters: Omit<EventQueryFilters, 'limit'>): Generator<StoredEvent> {
      materializeBeforeCursorRead(filters);
      const query = read(filters).toSQL();
      const chunkMap = chunksPresent() ? readChunkMap() : undefined;
      for (const row of storage.sql.exec<StoredEvent & Record<string, SqlStorageValue>>(
        query.sql,
        ...query.params
      )) {
        const chunks = chunkMap?.get(row.id);
        yield chunks === undefined ? row : overlayStoredTextChunks(row, chunks);
      }
    },
    /** Whether a retained row still carries this mutation cursor. */
    hasCursor(cursor: number): boolean {
      if (
        db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.mutation_cursor, cursor))
          .get() !== undefined
      ) {
        return true;
      }
      if (!chunksPresent()) return false;
      return (
        db
          .select({ id: eventTextChunks.id })
          .from(eventTextChunks)
          .where(eq(eventTextChunks.mutation_cursor, cursor))
          .get() !== undefined
      );
    },
    /** The highest mutation cursor retention has deleted, or 0. */
    getPrunedThrough: readPrunedThrough,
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
     * Delete at most `batch` prunable rows outside the window, oldest mutation
     * cursor first.
     *
     * The window is ordered by `mutation_cursor` alone — the log's one total
     * order — so it stays exactly `keep` rows even if row ids and cursors ever
     * diverge (a re-upserted row keeps its old id and takes a new cursor).
     * `keep` prunable rows delete nothing, `keep + 1` deletes exactly the
     * oldest, and `keep = 1` keeps the newest.
     *
     * The delete is one SQLite statement with four bound parameters — never an
     * id list, which would hit Cloudflare's 100-parameter cap at a 5,000-row
     * batch.
     */
    pruneBeyondRetention(
      keep = EVENT_RETENTION_KEEP,
      batch = EVENT_RETENTION_BATCH
    ): { deleted: number; hasMore: boolean } {
      if (!Number.isSafeInteger(keep) || keep < 1)
        throw new RangeError('Event retention window must be positive');
      if (!Number.isSafeInteger(batch) || batch < 1)
        throw new RangeError('Event retention batch must be positive');
      const [cutoff] = [
        ...storage.sql.exec<{ cursor: number } & Record<string, SqlStorageValue>>(
          `SELECT "events"."mutation_cursor" AS cursor FROM "events" INDEXED BY idx_events_prunable_mutation_cursor WHERE ${PRUNABLE_EVENT_PREDICATE_SQL} ORDER BY "events"."mutation_cursor" DESC LIMIT 1 OFFSET ?`,
          ...PRUNABLE_EVENT_PREDICATE_PARAMS,
          keep
        ),
      ];
      const cutoffCursor = cutoff?.cursor;
      if (cutoffCursor === undefined) return { deleted: 0, hasMore: false };
      return storage.transactionSync(() => {
        const deleted = [
          ...storage.sql.exec<{ cursor: number | null } & Record<string, SqlStorageValue>>(
            `DELETE FROM "events" WHERE "events"."id" IN (
              SELECT "events"."id" FROM "events" INDEXED BY idx_events_prunable_mutation_cursor
              WHERE (${PRUNABLE_EVENT_PREDICATE_SQL}) AND "events"."mutation_cursor" <= ?
              ORDER BY "events"."mutation_cursor" ASC LIMIT ?
            ) RETURNING "mutation_cursor" AS cursor`,
            ...PRUNABLE_EVENT_PREDICATE_PARAMS,
            cutoffCursor,
            batch
          ),
        ];
        const stored = readPrunableCountState();
        if (stored !== null) {
          kv?.put(EVENT_PRUNABLE_COUNT_KEY, {
            count: Math.max(0, stored.count - deleted.length),
            latestEventId: latestEventId(),
          });
        }
        const prunedThrough = Math.max(0, ...deleted.map(row => row.cursor ?? 0));
        if (prunedThrough > readPrunedThrough()) kv?.put(EVENT_PRUNED_THROUGH_KEY, prunedThrough);
        return { deleted: deleted.length, hasMore: deleted.length >= batch };
      });
    },
    countPrunable,
    revalidatePrunableCount,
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
