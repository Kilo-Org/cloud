import {
  count,
  max,
  eq,
  or,
  and,
  gt,
  getTableColumns,
  gte,
  lte,
  lt,
  inArray,
  asc,
  desc,
  isNull,
  sql,
} from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { alias } from 'drizzle-orm/sqlite-core';
import * as z from 'zod';
import type { StoredEvent } from '../../websocket/types.js';
import type { EventId } from '../../types/ids.js';
import type { AssistantMessagePart } from '../types.js';
import { events } from '../../control-plane/session/sqlite-schema.js';
import type { SQL } from 'drizzle-orm';
import { CALLBACK_ACTIVITY_MESSAGE_LIMIT } from '../../callbacks/recent-activity.js';
import {
  readKilo2Answer,
  readV1Answer,
  type AssistantAnswer,
  type TurnAssistantAnswers,
} from '../../callbacks/assistant-answer.js';
import { kilo2ConversationMessageSchema } from '../../shared/kilo2-conversation.js';

type SqlStorage = DurableObjectState['storage']['sql'];

const storedEventRowSchema = z.object({
  id: z.number(),
  execution_id: z.string(),
  session_id: z.string(),
  stream_event_type: z.string(),
  payload: z.string(),
  timestamp: z.number(),
});

// v1 rows store `message.updated` with `info`; native v2 rows store
// `conversation.message.updated` with the native `message` and row-level identity.
const assistantRowSql = (payload: string) =>
  `json_extract(${payload}, '$.event') IN ('message.updated', 'conversation.message.updated')
  AND COALESCE(json_extract(${payload}, '$.properties.info.role'), json_extract(${payload}, '$.properties.message.type')) = 'assistant'`;
const messageFieldSql = (v1: string, v2: string, payload: string) =>
  `COALESCE(json_extract(${payload}, '$.properties.info.${v1}'), json_extract(${payload}, '$.properties.${v2}'))`;
const messageCreatedAt = (payload: typeof events.payload | SQL) => sql<number | null>`coalesce(
  json_extract(${payload}, '$.properties.info.time.created'),
  json_extract(${payload}, '$.properties.message.time.created')
)`;

const conversationMessagePayloadSchema = z.object({
  event: z.literal('conversation.message.updated'),
  properties: kilo2ConversationMessageSchema,
});

const assistantMessageInfoSchema = z
  .object({
    id: z.string(),
    role: z.literal('assistant'),
  })
  .passthrough();

const assistantMessageUpdatedPayloadSchema = z
  .object({
    event: z.literal('message.updated'),
    properties: z
      .object({
        info: assistantMessageInfoSchema,
      })
      .passthrough(),
  })
  .passthrough();

const assistantMessagePartSchema = z
  .object({
    id: z.string(),
    messageID: z.string(),
  })
  .passthrough();

const assistantMessagePartUpdatedPayloadSchema = z
  .object({
    event: z.literal('message.part.updated'),
    properties: z
      .object({
        part: assistantMessagePartSchema,
      })
      .passthrough(),
  })
  .passthrough();

const assistantMessagePartRemovedPayloadSchema = z
  .object({
    event: z.literal('message.part.removed'),
    properties: z
      .object({
        messageID: z.string(),
        partID: z.string(),
      })
      .passthrough(),
  })
  .passthrough();

export type InsertEventParams = {
  executionId: string;
  sessionId: string;
  streamEventType: string;
  payload: string;
  timestamp: number;
};

export type UpsertEventParams = InsertEventParams & {
  entityId: string;
};

export type EventQueryFilters = {
  /** Exclusive: id > fromId */
  fromId?: EventId;
  toId?: EventId;
  afterCursor?: number;
  throughCursor?: number;
  /** Only return events for these execution IDs */
  executionIds?: string[];
  /** Only return events of these types */
  eventTypes?: string[];
  /** Inclusive: timestamp >= startTime */
  startTime?: number;
  /** Inclusive: timestamp <= endTime */
  endTime?: number;
  /** Maximum number of events to return */
  limit?: number;
  materialized?: 'updates' | 'removals';
};

function buildConditions(filters: Omit<EventQueryFilters, 'limit'>): SQL[] {
  const conditions: SQL[] = [];

  if (filters.fromId !== undefined) {
    conditions.push(gt(events.id, filters.fromId));
  }
  if (filters.toId !== undefined) conditions.push(lte(events.id, filters.toId));
  if (filters.executionIds?.length) {
    conditions.push(inArray(events.execution_id, filters.executionIds));
  }
  if (filters.eventTypes?.length) {
    conditions.push(inArray(events.stream_event_type, filters.eventTypes));
  }
  if (filters.startTime !== undefined) {
    conditions.push(gte(events.timestamp, filters.startTime));
  }
  if (filters.endTime !== undefined) {
    conditions.push(lte(events.timestamp, filters.endTime));
  }
  if (filters.materialized) {
    conditions.push(
      eq(events.stream_event_type, 'kilocode'),
      sql`json_valid(${events.payload})`,
      inArray(
        sql<string>`json_extract(${events.payload}, '$.event')`,
        filters.materialized === 'updates'
          ? ['message.updated', 'message.part.updated', 'autocommit_completed']
          : ['message.removed', 'message.part.removed']
      )
    );
  }

  return conditions;
}

function parseJsonValue(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function parsePayload<T>(raw: unknown, schema: z.ZodType<T>): T | null {
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const storedPartEventRowSchema = storedEventRowSchema.extend({
  entity_id: z.string().nullable(),
});

// Each message contributes five bound parameters (session id, prefix bounds, and
// removal message id); keep every UNION ALL well below SQLite's 100-parameter cap.
const V1_PART_QUERY_MESSAGE_LIMIT = 16;
const partRowColumns =
  'id, execution_id, session_id, stream_event_type, payload, timestamp, entity_id';

/**
 * Reads the current parts for a batch of v1 assistant messages in one query per
 * chunk. Updated parts use the entity_id prefix range, and removals use the
 * partial removal index; both branches are replayed in event order.
 */
function readV1AssistantPartsByMessageIds(
  sessionId: string,
  rawSql: SqlStorage,
  messageIds: readonly string[]
): Map<string, AssistantMessagePart[]> {
  const partsByMessageId = new Map<string, Map<string, AssistantMessagePart>>();
  for (const messageId of messageIds) {
    if (!partsByMessageId.has(messageId)) partsByMessageId.set(messageId, new Map());
  }
  const requestedMessageIds = [...partsByMessageId.keys()];

  for (let start = 0; start < requestedMessageIds.length; start += V1_PART_QUERY_MESSAGE_LIMIT) {
    const chunk = requestedMessageIds.slice(start, start + V1_PART_QUERY_MESSAGE_LIMIT);
    const selects: string[] = [];
    const params: string[] = [];

    for (const messageId of chunk) {
      const partPrefix = `part/${messageId}/`;
      const upperBound = prefixUpperBound(partPrefix);
      selects.push(
        `SELECT ${partRowColumns} FROM events
         WHERE session_id = ?
           AND +stream_event_type = 'kilocode'
           AND entity_id >= ?
           ${upperBound === null ? '' : 'AND entity_id < ?'}
           AND json_valid(payload)
           AND json_extract(payload, '$.event') = 'message.part.updated'`
      );
      params.push(sessionId, partPrefix);
      if (upperBound !== null) params.push(upperBound);

      selects.push(
        `SELECT ${partRowColumns} FROM events
         WHERE session_id = ?
           AND stream_event_type = 'kilocode'
           AND json_valid(payload)
           AND json_extract(payload, '$.event') = 'message.part.removed'
           AND json_extract(payload, '$.properties.messageID') = ?`
      );
      params.push(sessionId, messageId);
    }

    const query = `${selects.join(' UNION ALL ')} ORDER BY timestamp ASC, id ASC`;
    for (const rawPartRow of rawSql.exec(query, ...params)) {
      const parsedRow = storedPartEventRowSchema.safeParse(rawPartRow);
      if (!parsedRow.success) continue;
      const partRow = parsedRow.data;
      const rawPayload = parseJsonValue(partRow.payload);

      const updatedPartPayload = parsePayload(rawPayload, assistantMessagePartUpdatedPayloadSchema);
      if (updatedPartPayload) {
        const part = updatedPartPayload.properties.part;
        if (!partsByMessageId.has(part.messageID)) continue;
        if (
          partRow.entity_id === null ||
          !partRow.entity_id.startsWith(`part/${part.messageID}/`)
        ) {
          continue;
        }
        partsByMessageId.get(part.messageID)?.set(part.id, part);
        continue;
      }

      const removedPartPayload = parsePayload(rawPayload, assistantMessagePartRemovedPayloadSchema);
      if (removedPartPayload) {
        partsByMessageId
          .get(removedPartPayload.properties.messageID)
          ?.delete(removedPartPayload.properties.partID);
      }
    }
  }

  return new Map(
    [...partsByMessageId.entries()].map(([messageId, partsById]) => [
      messageId,
      [...partsById.values()].sort((a, b) => a.id.localeCompare(b.id)),
    ])
  );
}

/** Reconstructs callback answers, fetching v1 parts for the whole batch once. */
function readAssistantAnswerRows(
  sessionId: string,
  rawSql: SqlStorage,
  messageRows: readonly StoredEvent[]
): Array<AssistantAnswer | null> {
  const parsedRows: Array<{ answer: AssistantAnswer } | { messageId: string } | null> = [];
  const messageIds: string[] = [];
  const seenMessageIds = new Set<string>();

  for (const messageRow of messageRows) {
    const rawPayload = parseJsonValue(messageRow.payload);
    const conversation = parsePayload(rawPayload, conversationMessagePayloadSchema);
    if (conversation) {
      parsedRows.push({ answer: readKilo2Answer(conversation.properties.message) });
      continue;
    }
    const messagePayload = parsePayload(rawPayload, assistantMessageUpdatedPayloadSchema);
    if (!messagePayload) {
      parsedRows.push(null);
      continue;
    }
    const messageId = messagePayload.properties.info.id;
    parsedRows.push({ messageId });
    if (!seenMessageIds.has(messageId)) {
      seenMessageIds.add(messageId);
      messageIds.push(messageId);
    }
  }

  const partsByMessageId =
    messageIds.length === 0
      ? new Map<string, AssistantMessagePart[]>()
      : readV1AssistantPartsByMessageIds(sessionId, rawSql, messageIds);

  return parsedRows.map(parsedRow => {
    if (parsedRow === null) return null;
    if ('answer' in parsedRow) return parsedRow.answer;
    const parts = partsByMessageId.get(parsedRow.messageId);
    return parts ? readV1Answer(parts) : null;
  });
}

function readAssistantAnswers(
  sessionId: string,
  rawSql: SqlStorage,
  messageRows: readonly StoredEvent[]
): AssistantAnswer[] {
  return readAssistantAnswerRows(sessionId, rawSql, messageRows).filter(
    (answer): answer is AssistantAnswer => answer !== null
  );
}

/** Reads a callback answer from the native message, without a display projection. */
function readAssistantAnswer(
  sessionId: string,
  rawSql: SqlStorage,
  messageRow: StoredEvent
): AssistantAnswer | null {
  return readAssistantAnswers(sessionId, rawSql, [messageRow])[0] ?? null;
}

/**
 * Exclusive upper bound for a prefix scan under SQLite's default BINARY
 * collation: the prefix with its final UTF-16 code unit incremented. Returns
 * null when no finite bound exists (an empty prefix, or one that is entirely
 * U+FFFF), in which case callers fall back to a lower-bound-only scan.
 *
 * The bound is exact only when the prefix's final character is not a UTF-16
 * surrogate: the JS-side increment must agree with SQLite's UTF-8 byte-order
 * comparison, which holds for BMP-non-surrogate characters. Every caller here
 * passes an `entity_id` prefix that ends in ASCII ('/'), and preparation ids are
 * held to ASCII at ingest, so this holds. A future caller with a prefix ending
 * in a non-BMP character must not reuse this without revisiting the bound. (The
 * lower bound is an exact string comparison, so non-ASCII within a prefix is
 * fine; only the trailing character matters here.)
 */
export function prefixUpperBound(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return null;
}

export function createEventQueries(db: DrizzleSqliteDODatabase, rawSql: SqlStorage) {
  /**
   * Root assistant rows of the Cloud turn that `promptMessageId` started. Kilo
   * parents each assistant message to the last user or synthetic message before
   * it, so a mid-turn instruction becomes the parent of later replies, including
   * the final answer. Read at settlement, before another turn starts. Native
   * creation time excludes older history inserted after the first turn row.
   */
  function turnAssistantRows(sessionId: string, kiloSessionId: string, promptMessageId: string) {
    const starts = alias(events, 'turn_starts');
    const startPayload = '"turn_starts"."payload"';
    const turnStart = db
      .select({ id: starts.id, createdAt: messageCreatedAt(sql`${starts.payload}`) })
      .from(starts)
      .where(
        and(
          eq(starts.session_id, sessionId),
          sql`+${starts.stream_event_type} = 'kilocode'`,
          gte(starts.entity_id, 'message/'),
          lt(starts.entity_id, 'message0'),
          sql`json_valid(${starts.payload})`,
          eq(sql.raw(messageFieldSql('sessionID', 'sessionID', startPayload)), kiloSessionId),
          or(
            eq(starts.entity_id, `message/${promptMessageId}`),
            and(
              sql.raw(assistantRowSql(startPayload)),
              eq(sql.raw(messageFieldSql('parentID', 'parentID', startPayload)), promptMessageId)
            )
          )
        )
      )
      .orderBy(asc(starts.id))
      .limit(1)
      .get();
    if (!turnStart) return sql`false`;
    const createdAt = messageCreatedAt(events.payload);
    return and(
      eq(events.session_id, sessionId),
      sql`+${events.stream_event_type} = 'kilocode'`,
      gte(events.entity_id, 'message/'),
      lt(events.entity_id, 'message0'),
      sql`json_valid(${events.payload})`,
      sql.raw(assistantRowSql('"events"."payload"')),
      eq(sql.raw(messageFieldSql('sessionID', 'sessionID', '"events"."payload"')), kiloSessionId),
      gte(events.id, turnStart.id),
      turnStart.createdAt === null
        ? undefined
        : or(isNull(createdAt), gte(createdAt, turnStart.createdAt))
    );
  }

  function finalTurnAssistantRow(
    sessionId: string,
    kiloSessionId: string,
    promptMessageId: string
  ) {
    return db
      .select()
      .from(events)
      .where(turnAssistantRows(sessionId, kiloSessionId, promptMessageId))
      .orderBy(desc(events.entity_id))
      .limit(1)
      .get();
  }

  function turnMessageRemovals(sessionId: string, kiloSessionId: string) {
    const removedMessageId = sql<
      string | null
    >`json_extract(${events.payload}, '$.properties.messageID')`;
    return db
      .select({
        messageId: removedMessageId.as('message_id'),
        timestamp: max(events.timestamp).as('removed_at'),
      })
      .from(events)
      .where(
        and(
          eq(events.session_id, sessionId),
          // Literal SQL lets SQLite match the partial idx_events_kilocode_removals index.
          sql`${events.stream_event_type} = 'kilocode'`,
          sql`json_valid(${events.payload})`,
          sql`json_extract(${events.payload}, '$.event') = 'message.removed'`,
          eq(sql<string>`json_extract(${events.payload}, '$.properties.sessionID')`, kiloSessionId)
        )
      )
      .groupBy(removedMessageId)
      .as('message_removals');
  }

  return {
    insert(params: InsertEventParams): EventId {
      const row = db
        .insert(events)
        .values({
          execution_id: params.executionId,
          session_id: params.sessionId,
          stream_event_type: params.streamEventType,
          payload: params.payload,
          timestamp: params.timestamp,
        })
        .returning({ id: events.id })
        .get();

      return row.id;
    },

    upsert(params: UpsertEventParams): EventId {
      const row = db
        .insert(events)
        .values({
          execution_id: params.executionId,
          session_id: params.sessionId,
          stream_event_type: params.streamEventType,
          payload: params.payload,
          timestamp: params.timestamp,
          entity_id: params.entityId,
        })
        .onConflictDoUpdate({
          target: events.entity_id,
          set: {
            payload: params.payload,
            timestamp: params.timestamp,
          },
        })
        .returning({ id: events.id })
        .get();

      return row.id;
    },

    insertUnique(params: UpsertEventParams): EventId | null {
      const row = db
        .insert(events)
        .values({
          execution_id: params.executionId,
          session_id: params.sessionId,
          stream_event_type: params.streamEventType,
          payload: params.payload,
          timestamp: params.timestamp,
          entity_id: params.entityId,
        })
        .onConflictDoNothing({ target: events.entity_id })
        .returning({ id: events.id })
        .get();
      return row?.id ?? null;
    },

    findByFilters(filters: EventQueryFilters): StoredEvent[] {
      const conditions = buildConditions(filters);
      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const columns = {
        id: events.id,
        execution_id: events.execution_id,
        session_id: events.session_id,
        stream_event_type: events.stream_event_type,
        payload: events.payload,
        timestamp: events.timestamp,
      };
      let query = db.select(columns).from(events).where(where).orderBy(asc(events.id)).$dynamic();

      if (filters.limit !== undefined) {
        query = query.limit(filters.limit);
      }

      return query.all() satisfies StoredEvent[];
    },

    findByEntityId(entityId: string): StoredEvent | null {
      const row = db
        .select({
          id: events.id,
          execution_id: events.execution_id,
          session_id: events.session_id,
          stream_event_type: events.stream_event_type,
          payload: events.payload,
          timestamp: events.timestamp,
        })
        .from(events)
        .where(eq(events.entity_id, entityId))
        .get();
      return row ?? null;
    },

    findByEntityPrefix(prefix: string): StoredEvent[] {
      // Prefix-match via a half-open range scan rather than LIKE. SQLite raises
      // "LIKE or GLOB pattern too complex" once a LIKE pattern exceeds
      // SQLITE_MAX_LIKE_PATTERN_LENGTH (50 KB) — which throws, and keeps
      // re-throwing on every reconnect, for any session whose stored
      // preparation attemptId is pathologically large. A range over the
      // entity_id B-tree has no such limit and also avoids treating '%'/'_' in
      // the prefix as LIKE wildcards.
      const upperBound = prefixUpperBound(prefix);
      const prefixCondition =
        upperBound === null
          ? gte(events.entity_id, prefix)
          : and(gte(events.entity_id, prefix), lt(events.entity_id, upperBound));
      return db
        .select({
          id: events.id,
          execution_id: events.execution_id,
          session_id: events.session_id,
          stream_event_type: events.stream_event_type,
          payload: events.payload,
          timestamp: events.timestamp,
        })
        .from(events)
        .where(prefixCondition)
        .orderBy(asc(events.timestamp), asc(events.id))
        .all() satisfies StoredEvent[];
    },

    findLatestAttemptSnapshotForMessage(
      prefix: string,
      triggerMessageId: string
    ): StoredEvent | null {
      const upperBound = prefixUpperBound(prefix);
      const row = db
        .select()
        .from(events)
        .where(
          and(
            gte(events.entity_id, prefix),
            upperBound === null ? undefined : lt(events.entity_id, upperBound),
            sql`+${events.stream_event_type} = 'preparing'`,
            sql`instr(${events.entity_id}, '/step/') = 0`,
            eq(sql<string>`json_extract(${events.payload}, '$.action')`, 'attempt_snapshot'),
            eq(sql<string>`json_extract(${events.payload}, '$.triggerMessageId')`, triggerMessageId)
          )
        )
        .orderBy(desc(sql`json_extract(${events.payload}, '$.attempt.startedAt')`), desc(events.id))
        .limit(1)
        .get();
      return row ?? null;
    },

    /** The last root assistant message of the turn, its final answer. */
    getAssistantAnswerForUserMessage(
      sessionId: string,
      kiloSessionId: string,
      promptMessageId: string
    ): AssistantAnswer | null {
      const messageRow = finalTurnAssistantRow(sessionId, kiloSessionId, promptMessageId);
      return messageRow ? readAssistantAnswer(sessionId, rawSql, messageRow) : null;
    },

    getAssistantAnswerMessageIdForUserMessage(
      sessionId: string,
      kiloSessionId: string,
      promptMessageId: string
    ): string | null {
      const messageRow = finalTurnAssistantRow(sessionId, kiloSessionId, promptMessageId);
      return messageRow?.entity_id?.slice('message/'.length) ?? null;
    },

    getAssistantAnswerByMessageId(
      sessionId: string,
      assistantMessageId: string
    ): AssistantAnswer | null {
      const messageRow = db
        .select()
        .from(events)
        .where(
          and(
            eq(events.entity_id, `message/${assistantMessageId}`),
            eq(events.session_id, sessionId),
            eq(events.stream_event_type, 'kilocode'),
            sql`json_valid(${events.payload})`,
            sql.raw(assistantRowSql('"events"."payload"'))
          )
        )
        .get();
      return messageRow ? readAssistantAnswer(sessionId, rawSql, messageRow) : null;
    },

    getRecentAssistantAnswersForUserMessage(
      sessionId: string,
      kiloSessionId: string,
      promptMessageId: string
    ): AssistantAnswer[] {
      const removals = turnMessageRemovals(sessionId, kiloSessionId);
      const rows = db
        .select(getTableColumns(events))
        .from(events)
        .leftJoin(
          removals,
          and(
            eq(
              removals.messageId,
              sql<string>`json_extract(${events.payload}, '$.properties.info.id')`
            ),
            // Upserts preserve row IDs, so ambiguous timestamp ties favor removal.
            gte(removals.timestamp, events.timestamp)
          )
        )
        .where(
          and(
            turnAssistantRows(sessionId, kiloSessionId, promptMessageId),
            isNull(removals.messageId)
          )
        )
        .orderBy(desc(events.entity_id))
        .limit(CALLBACK_ACTIVITY_MESSAGE_LIMIT)
        .all();
      return readAssistantAnswers(sessionId, rawSql, rows.reverse());
    },

    /**
     * Reads the final turn answer (even when removed) and the recent
     * non-removed answers in one turn-answer query.
     */
    getTurnAssistantAnswersForUserMessage(
      sessionId: string,
      kiloSessionId: string,
      promptMessageId: string
    ): TurnAssistantAnswers {
      const removals = turnMessageRemovals(sessionId, kiloSessionId);
      const turnRows = turnAssistantRows(sessionId, kiloSessionId, promptMessageId);
      const finalEntityId = db
        .select({ entityId: events.entity_id })
        .from(events)
        .where(turnRows)
        .orderBy(desc(events.entity_id))
        .limit(1);
      const rows = db
        .select({
          ...getTableColumns(events),
          removedMessageId: removals.messageId,
        })
        .from(events)
        .leftJoin(
          removals,
          and(
            eq(
              removals.messageId,
              sql<string>`json_extract(${events.payload}, '$.properties.info.id')`
            ),
            // Upserts preserve row IDs, so ambiguous timestamp ties favor removal.
            gte(removals.timestamp, events.timestamp)
          )
        )
        .where(
          and(turnRows, or(isNull(removals.messageId), inArray(events.entity_id, finalEntityId)))
        )
        .orderBy(desc(events.entity_id))
        .limit(CALLBACK_ACTIVITY_MESSAGE_LIMIT + 1)
        .all();
      const finalRow = rows.at(0);
      const recentRows = rows
        .filter(row => row.removedMessageId === null)
        .slice(0, CALLBACK_ACTIVITY_MESSAGE_LIMIT)
        .reverse();
      const readRows: typeof rows = [];
      if (finalRow !== undefined) readRows.push(finalRow);
      for (const row of recentRows) {
        if (row.id !== finalRow?.id) readRows.push(row);
      }
      const answers = readAssistantAnswerRows(sessionId, rawSql, readRows);
      const answerByRowId = new Map<number, AssistantAnswer | null>();
      for (const [index, row] of readRows.entries()) {
        answerByRowId.set(row.id, answers[index] ?? null);
      }
      return {
        finalAnswer: finalRow === undefined ? null : (answerByRowId.get(finalRow.id) ?? null),
        recentAnswers: recentRows
          .map(row => answerByRowId.get(row.id))
          .filter((answer): answer is AssistantAnswer => answer !== null && answer !== undefined),
      };
    },

    // Uses toSQL() + raw exec() for true lazy cursor-based iteration.
    // Drizzle's durable-sqlite .all() materializes everything; the raw
    // SqlStorageCursor lets callers break early without loading all rows.
    *iterateByFilters(filters: Omit<EventQueryFilters, 'limit'>): Generator<StoredEvent> {
      const conditions = buildConditions(filters);
      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const columns = {
        id: events.id,
        execution_id: events.execution_id,
        session_id: events.session_id,
        stream_event_type: events.stream_event_type,
        payload: events.payload,
        timestamp: events.timestamp,
      };
      const { sql: query, params } = db
        .select(columns)
        .from(events)
        .where(where)
        .orderBy(asc(events.id))
        .toSQL();
      const cursor = rawSql.exec(query, ...params);
      for (const row of cursor) {
        // rawSql.exec yields Record<string, SqlStorageValue>; narrow each field
        // explicitly rather than a blanket `as` cast on the whole row object.
        yield {
          id: row.id as number,
          execution_id: row.execution_id as string,
          session_id: row.session_id as string,
          stream_event_type: row.stream_event_type as string,
          payload: row.payload as string,
          timestamp: row.timestamp as number,
        } satisfies StoredEvent;
      }
    },

    deleteOlderThan(timestamp: number): number {
      const { sql: query, params } = db
        .delete(events)
        .where(lt(events.timestamp, timestamp))
        .toSQL();
      return rawSql.exec(query, ...params).rowsWritten;
    },

    countByExecutionId(executionId: string): number {
      const row = db
        .select({ count: count() })
        .from(events)
        .where(eq(events.execution_id, executionId))
        .get();

      return row?.count ?? 0;
    },

    getLatestEventId(): EventId | null {
      const row = db
        .select({ maxId: max(events.id) })
        .from(events)
        .get();
      return row?.maxId ?? null;
    },
  };
}

export type EventQueries = ReturnType<typeof createEventQueries>;
