import { eq, and, gte, lt, desc, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import * as z from 'zod';
import type { StoredEvent } from '../../websocket/types.js';
import type { EventId } from '../../types/ids.js';
import type { AssistantMessagePart } from '../types.js';
import {
  MESSAGE_ITEM_ID_PREFIX,
  MESSAGE_ITEM_ID_RANGE,
  getMessageItemIdentity,
} from '@kilocode/session-ingest-contracts';
import { events } from '../../control-plane/session/sqlite-schema.js';
import { CALLBACK_ACTIVITY_MESSAGE_LIMIT } from '../../callbacks/recent-activity.js';
import {
  readKilo2Answer,
  readV1Answer,
  type AssistantAnswer,
  type TurnAssistantAnswers,
} from '../../callbacks/assistant-answer.js';
import {
  storedConversationMessagePayloadSchema,
  storedMessageUpdatedPayloadSchema,
  storedPartRemovedPayloadSchema,
  storedPartUpdatedPayloadSchema,
} from '../../control-plane/session/stored-event-payload.js';

type SqlStorage = DurableObjectState['storage']['sql'];

const storedEventRowSchema = z.object({
  id: z.number(),
  execution_id: z.string(),
  session_id: z.string(),
  stream_event_type: z.string(),
  payload: z.string(),
  timestamp: z.number(),
});
const storedMessageRowSchema = storedEventRowSchema.extend({
  entity_id: z.string().nullable(),
});
type StoredMessageRow = z.infer<typeof storedMessageRowSchema>;
const storedTurnAnswerRowSchema = storedMessageRowSchema.extend({
  removed_message_id: z.string().nullable(),
});
type StoredTurnAnswerRow = z.infer<typeof storedTurnAnswerRowSchema>;

// v1 rows store `message.updated` with `info`; native v2 rows store
// `conversation.message.updated` with the native `message` and row-level identity.
// Keep each event shape as a separate literal equality disjunct so SQLite can
// match the partial v1 and native message indexes.
const assistantEventRowSql = (event: string, payload: string) =>
  `json_extract(${payload}, '$.event') = '${event}'
  AND COALESCE(json_extract(${payload}, '$.properties.info.role'), json_extract(${payload}, '$.properties.message.type')) = 'assistant'`;
const assistantRowSql = (payload: string) =>
  `(${assistantEventRowSql('message.updated', payload)}
  OR ${assistantEventRowSql('conversation.message.updated', payload)})`;
const messageFieldSql = (v1: string, v2: string, payload: string) =>
  `COALESCE(
    CASE WHEN json_type(${payload}, '$.properties.info.${v1}') = 'text'
      THEN json_extract(${payload}, '$.properties.info.${v1}') END,
    json_extract(${payload}, '$.properties.${v2}')
  )`;
const messageCreatedAtSql = (payload: string) => `coalesce(
  json_extract(${payload}, '$.properties.info.time.created'),
  json_extract(${payload}, '$.properties.message.time.created')
)`;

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

      const updatedPartPayload = parsePayload(rawPayload, storedPartUpdatedPayloadSchema);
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

      const removedPartPayload = parsePayload(rawPayload, storedPartRemovedPayloadSchema);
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
    const conversation = parsePayload(rawPayload, storedConversationMessagePayloadSchema);
    if (conversation) {
      parsedRows.push({ answer: readKilo2Answer(conversation.properties.message) });
      continue;
    }
    const messagePayload = parsePayload(rawPayload, storedMessageUpdatedPayloadSchema);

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
  type SqlParam = string | number;
  type MessageShapeBranch = {
    from: string;
    where: string;
    params: SqlParam[];
  };

  const messageScopeSql = (alias: string) =>
    `${alias}.session_id = ? AND ${alias}.stream_event_type = 'kilocode' AND ${alias}.entity_id >= '${MESSAGE_ITEM_ID_RANGE.start}' AND ${alias}.entity_id < '${MESSAGE_ITEM_ID_RANGE.end}' AND json_valid(${alias}.payload)`;

  /**
   * Builds one indexed scan per event shape. Each branch keeps the partial
   * index predicate literal and pins the matching message index so SQLite does
   * not fall back to the broad message-range index. Session-ID handling keeps
   * the legacy v1 COALESCE fallback in a single branch to avoid scanning the
   * same shape twice.
   */
  function messageShapeBranches(
    sessionId: string,
    kiloSessionId: string,
    extra?: { sql: string; params: SqlParam[] }
  ): MessageShapeBranch[] {
    const aliasName = 'e';
    const payload = `${aliasName}.payload`;
    const shapes = [
      { event: 'message.updated', index: 'idx_events_v1_messages' },
      { event: 'conversation.message.updated', index: 'idx_events_kilo2_messages' },
    ];
    return shapes.map(shape => ({
      from: `events AS ${aliasName} INDEXED BY ${shape.index}`,
      where: [
        messageScopeSql(aliasName),
        assistantEventRowSql(shape.event, payload),
        `${messageFieldSql('sessionID', 'sessionID', payload)} = ?`,
        ...(extra ? [extra.sql] : []),
      ].join(' AND '),
      params: [sessionId, kiloSessionId, ...(extra ? extra.params : [])],
    }));
  }

  function execRows<T>(query: string, params: readonly SqlParam[], schema: z.ZodType<T>): T[] {
    const rows: T[] = [];
    for (const rawRow of rawSql.exec(query, ...params)) {
      const parsed = schema.safeParse(rawRow);
      if (parsed.success) rows.push(parsed.data);
    }
    return rows;
  }

  /**
   * Root assistant rows of the Cloud turn that `promptMessageId` started. Kilo
   * parents each assistant message to the last user or synthetic message before
   * it, so a mid-turn instruction becomes the parent of later replies, including
   * the final answer. Read at settlement, before another turn starts. Native
   * creation time excludes older history inserted after the first turn row.
   */
  function findTurnStart(
    sessionId: string,
    kiloSessionId: string,
    promptMessageId: string
  ): { id: number; createdAt: number | null } | null {
    const payload = 'e.payload';
    const columns = `e.id AS id, ${messageCreatedAtSql(payload)} AS created_at`;
    // Each shape keeps its own indexed branch so SQLite can seek the prompt
    // entity or a parentID directly instead of scanning every session message
    // and parsing payloads through COALESCE. The legacy branch preserves v1
    // rows whose info.sessionID is missing or non-text.
    const branches = [
      {
        sql: `SELECT ${columns}
          FROM events AS e
          WHERE e.entity_id = ?
            AND ${messageScopeSql('e')}
            AND ${messageFieldSql('sessionID', 'sessionID', payload)} = ?
          ORDER BY e.id ASC
          LIMIT 1`,
        params: [getMessageItemIdentity(promptMessageId), sessionId, kiloSessionId],
      },
      {
        sql: `SELECT ${columns}
          FROM events AS e INDEXED BY idx_events_v1_messages_parent_id
          WHERE ${messageScopeSql('e')}
            AND json_extract(${payload}, '$.event') = 'message.updated'
            AND json_extract(${payload}, '$.properties.info.role') = 'assistant'
            AND json_extract(${payload}, '$.properties.info.parentID') IS NOT NULL
            AND json_type(${payload}, '$.properties.info.sessionID') = 'text'
            AND json_extract(${payload}, '$.properties.info.sessionID') = ?
            AND json_type(${payload}, '$.properties.info.parentID') = 'text'
            AND json_extract(${payload}, '$.properties.info.parentID') = ?
          ORDER BY e.id ASC
          LIMIT 1`,
        params: [sessionId, kiloSessionId, promptMessageId],
      },
      {
        sql: `SELECT ${columns}
          FROM events AS e INDEXED BY idx_events_v1_messages_legacy_parent_id
          WHERE ${messageScopeSql('e')}
            AND json_extract(${payload}, '$.event') = 'message.updated'
            AND json_extract(${payload}, '$.properties.info.role') = 'assistant'
            AND json_extract(${payload}, '$.properties.info.parentID') IS NOT NULL
            AND json_type(${payload}, '$.properties.info.sessionID') IS NOT 'text'
            AND json_extract(${payload}, '$.properties.sessionID') = ?
            AND json_type(${payload}, '$.properties.info.parentID') = 'text'
            AND json_extract(${payload}, '$.properties.info.parentID') = ?
          ORDER BY e.id ASC
          LIMIT 1`,
        params: [sessionId, kiloSessionId, promptMessageId],
      },
      {
        sql: `SELECT ${columns}
          FROM events AS e INDEXED BY idx_events_messages_parent_id
          WHERE ${messageScopeSql('e')}
            AND json_extract(${payload}, '$.event') = 'conversation.message.updated'
            AND json_extract(${payload}, '$.properties.parentID') IS NOT NULL
            AND json_extract(${payload}, '$.properties.sessionID') = ?
            AND json_extract(${payload}, '$.properties.parentID') = ?
            AND (
              json_type(${payload}, '$.properties.info.sessionID') IS NOT 'text'
              OR json_extract(${payload}, '$.properties.info.sessionID') = ?
            )
            AND (
              json_type(${payload}, '$.properties.info.parentID') IS NOT 'text'
              OR json_extract(${payload}, '$.properties.info.parentID') = ?
            )
            AND COALESCE(
              json_extract(${payload}, '$.properties.info.role'),
              json_extract(${payload}, '$.properties.message.type')
            ) = 'assistant'
          ORDER BY e.id ASC
          LIMIT 1`,
        params: [sessionId, kiloSessionId, promptMessageId, kiloSessionId, promptMessageId],
      },
    ];
    const rows = execRows(
      `SELECT id, created_at FROM (
         ${branches.map(branch => `SELECT * FROM (${branch.sql})`).join('\nUNION ALL\n')}
       )
       ORDER BY id ASC
       LIMIT 1`,
      branches.flatMap(branch => branch.params),
      z.object({ id: z.number(), created_at: z.number().nullable() })
    );
    const row = rows[0];
    return row ? { id: row.id, createdAt: row.created_at } : null;
  }

  function turnAnswerUnion(
    sessionId: string,
    kiloSessionId: string,
    turnStart: { id: number; createdAt: number | null }
  ): { sql: string; params: SqlParam[] } {
    const boundaryParams: SqlParam[] = [turnStart.id];
    let boundarySql = 'e.id >= ?';
    if (turnStart.createdAt !== null) {
      const createdAt = messageCreatedAtSql('e.payload');
      boundarySql += ` AND (${createdAt} IS NULL OR ${createdAt} >= ?)`;
      boundaryParams.push(turnStart.createdAt);
    }
    const branches = messageShapeBranches(sessionId, kiloSessionId, {
      sql: boundarySql,
      params: boundaryParams,
    });
    const sqlText = branches
      .map(
        branch =>
          `SELECT e.id AS id, e.execution_id AS execution_id, e.session_id AS session_id, e.stream_event_type AS stream_event_type, e.payload AS payload, e.timestamp AS timestamp, e.entity_id AS entity_id FROM ${branch.from} WHERE ${branch.where}`
      )
      .join(' UNION ALL ');
    return { sql: sqlText, params: branches.flatMap(branch => branch.params) };
  }

  function removalJoinSql() {
    return `LEFT JOIN (
      SELECT json_extract(e.payload, '$.properties.messageID') AS message_id,
             MAX(e.timestamp) AS removed_at
      FROM events AS e
      WHERE e.session_id = ?
        AND e.stream_event_type = 'kilocode'
        AND json_valid(e.payload)
        AND json_extract(e.payload, '$.event') = 'message.removed'
        AND json_extract(e.payload, '$.properties.sessionID') = ?
      GROUP BY json_extract(e.payload, '$.properties.messageID')
    ) AS message_removals
    ON message_removals.message_id = json_extract(turn_rows.payload, '$.properties.info.id')
    AND message_removals.removed_at >= turn_rows.timestamp`;
  }

  function finalTurnAssistantRow(
    sessionId: string,
    kiloSessionId: string,
    promptMessageId: string
  ): StoredMessageRow | null {
    const turnStart = findTurnStart(sessionId, kiloSessionId, promptMessageId);
    if (!turnStart) return null;
    const union = turnAnswerUnion(sessionId, kiloSessionId, turnStart);
    const rows = execRows(
      `WITH turn_rows AS MATERIALIZED (${union.sql})
       SELECT id, execution_id, session_id, stream_event_type, payload, timestamp, entity_id
       FROM turn_rows
       ORDER BY entity_id DESC
       LIMIT 1`,
      union.params,
      storedMessageRowSchema
    );
    return rows[0] ?? null;
  }

  return {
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
      return messageRow?.entity_id?.slice(MESSAGE_ITEM_ID_PREFIX.length) ?? null;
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
            eq(events.entity_id, getMessageItemIdentity(assistantMessageId)),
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
      const turnStart = findTurnStart(sessionId, kiloSessionId, promptMessageId);
      if (!turnStart) return [];
      const union = turnAnswerUnion(sessionId, kiloSessionId, turnStart);
      const rows = execRows(
        `WITH turn_rows AS MATERIALIZED (${union.sql})
         SELECT turn_rows.id AS id, turn_rows.execution_id AS execution_id,
                turn_rows.session_id AS session_id, turn_rows.stream_event_type AS stream_event_type,
                turn_rows.payload AS payload, turn_rows.timestamp AS timestamp,
                turn_rows.entity_id AS entity_id
         FROM turn_rows
         ${removalJoinSql()}
         WHERE message_removals.message_id IS NULL
         ORDER BY turn_rows.entity_id DESC
         LIMIT ?`,
        [...union.params, sessionId, kiloSessionId, CALLBACK_ACTIVITY_MESSAGE_LIMIT],
        storedMessageRowSchema
      );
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
      const turnStart = findTurnStart(sessionId, kiloSessionId, promptMessageId);
      if (!turnStart) return { finalAnswer: null, recentAnswers: [] };
      const union = turnAnswerUnion(sessionId, kiloSessionId, turnStart);
      const rows = execRows(
        `WITH turn_rows AS MATERIALIZED (${union.sql})
         SELECT turn_rows.id AS id, turn_rows.execution_id AS execution_id,
                turn_rows.session_id AS session_id,
                turn_rows.stream_event_type AS stream_event_type,
                turn_rows.payload AS payload, turn_rows.timestamp AS timestamp,
                turn_rows.entity_id AS entity_id,
                message_removals.message_id AS removed_message_id
         FROM turn_rows
         ${removalJoinSql()}
         WHERE message_removals.message_id IS NULL
            OR turn_rows.entity_id = (SELECT max(entity_id) FROM turn_rows)
         ORDER BY turn_rows.entity_id DESC
         LIMIT ?`,
        [...union.params, sessionId, kiloSessionId, CALLBACK_ACTIVITY_MESSAGE_LIMIT + 1],
        storedTurnAnswerRowSchema
      );
      const finalRow = rows.at(0);
      const recentRows = rows
        .filter(row => row.removed_message_id === null)
        .slice(0, CALLBACK_ACTIVITY_MESSAGE_LIMIT)
        .reverse();
      const readRows: StoredTurnAnswerRow[] = [];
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
  };
}
