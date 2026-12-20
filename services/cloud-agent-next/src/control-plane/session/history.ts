import { and, desc, eq, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { sessionIdSchema, toolDisplayModeSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import { isKilocodeRow, type SessionEventQueries } from './event-queries.js';
import { events } from './sqlite-schema.js';
import {
  projectToolPartForDisplay,
  TOOL_OUTPUT_PREVIEW_BYTES,
  type ToolDisplayMode,
} from '../../shared/tool-display-projection.js';
import {
  readConversationSource,
  readKilo2MessagesPage,
  type Kilo2MessagesPage,
} from './conversation-history.js';
import type { PreparationAttempt } from '../../shared/protocol.js';
import type { QueuedMessageSnapshot } from '../../websocket/stream.js';

export const MAX_SESSION_PAGE_BYTES = 4 * 1024 * 1024;
/**
 * Soft budget for preview pages. A page stops adding messages past it and
 * returns a continuation cursor; one message alone may still use the hard cap.
 */
export const MAX_SESSION_PREVIEW_PAGE_BYTES = 1024 * 1024;
/** Room reserved for a tool's detail marker when estimating a projected part. */
const TOOL_DETAIL_MARKER_ALLOWANCE_BYTES = 16 * 1024;
const MAX_CURSOR_LENGTH = 2048;
/** Stay far below Durable Object SQLite's 100 bound-parameter limit. */
const QUERY_BATCH_SIZE = 64;
// JSON escaping can expand a preview byte to a six-byte `\u` sequence.
const OUTPUT_PREVIEW_MAX_BYTES = TOOL_OUTPUT_PREVIEW_BYTES * 6 + 2;
const encoder = new TextEncoder();
const sqliteDialect = new SQLiteSyncDialect();
const nativeInfoSchema = z.object({ id: z.string().min(1).max(256) }).passthrough();
const messageInfoSchema = nativeInfoSchema.extend({
  sessionID: z.string(),
  role: z.enum(['user', 'assistant']),
});
const partSchema = nativeInfoSchema.extend({
  messageID: z.string(),
  sessionID: z.string(),
  type: z.string(),
});

export const sessionHistoryPageInputSchema = z
  .object({
    cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    kiloSessionId: sessionIdSchema.optional(),
    expectedRootKiloSessionId: sessionIdSchema.optional(),
    /** `preview` bounds completed tool bodies; the tool-detail read returns them whole. */
    toolDisplay: toolDisplayModeSchema.default('full'),
  })
  .strict();

const cursorSchema = z
  .object({
    version: z.literal(1),
    sessionId: z.string().min(1).max(256),
    rootKiloSessionId: sessionIdSchema,
    kiloSessionId: sessionIdSchema,
    createdAt: z.number().finite(),
    messageId: z.string().max(256),
    rowId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type HistoryCursor = z.infer<typeof cursorSchema>;

export function encodeCursor(cursor: HistoryCursor): string {
  let binary = '';
  for (const byte of encoder.encode(JSON.stringify(cursor))) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decodeSessionHistoryCursor(cursor: string): HistoryCursor {
  try {
    if (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
    const binary = atob(
      cursor.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (cursor.length % 4)) % 4)
    );
    return cursorSchema.parse(
      JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0))))
    );
  } catch {
    throw new Error('Invalid session history cursor');
  }
}
type CursorOwner = Pick<HistoryCursor, 'sessionId' | 'rootKiloSessionId' | 'kiloSessionId'>;

export const resolveHistoryCursor = (cursor: string | undefined, owner: CursorOwner) => {
  if (cursor === undefined) return undefined;
  const decoded = decodeSessionHistoryCursor(cursor);
  if (
    decoded.sessionId !== owner.sessionId ||
    decoded.rootKiloSessionId !== owner.rootKiloSessionId ||
    decoded.kiloSessionId !== owner.kiloSessionId
  )
    throw new Error('Session history cursor belongs to another session');
  return decoded;
};
type CursorRow = { id: number; createdAt: number; messageId: string };
export const createHistoryCursor = (owner: CursorOwner, row: CursorRow): HistoryCursor => ({
  version: 1,
  ...owner,
  createdAt: row.createdAt,
  messageId: row.messageId,
  rowId: row.id,
});
export function sessionPageBudget(input: {
  toolDisplay?: ToolDisplayMode;
  reservedBytes?: number;
  limit?: number;
}) {
  const preview = input.toolDisplay === 'preview';
  return {
    preview,
    pageLimit: MAX_SESSION_PAGE_BYTES - (input.reservedBytes ?? 0),
    softBudget: preview ? MAX_SESSION_PREVIEW_PAGE_BYTES : MAX_SESSION_PAGE_BYTES,
    limit: input.limit ?? 50,
    size: (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength,
  };
}

export type TurnBoundary = { messageCount: number; cursor: HistoryCursor; omittedCount: number };

export function finalizeHistoryPage<
  T extends { messages: unknown[]; nextCursor: string | null; omittedItemCount: number },
>(page: T, more: boolean, consumed: HistoryCursor | undefined, boundary?: TurnBoundary): T {
  if (more && boundary) {
    page.messages.length = boundary.messageCount;
    page.omittedItemCount = boundary.omittedCount;
    consumed = boundary.cursor;
  }
  if (more && consumed) page.nextCursor = encodeCursor(consumed);
  page.messages.reverse();
  return page;
}

function parseItem<T>(raw: string | null | undefined, schema: z.ZodType<T>): T | undefined {
  if (raw == null) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rows the WebSocket `connected` event replays on connect. The first history
 * page carries them so a client that opens without a socket still shows the
 * run's preparation rows and its queued or failed turns. Older pages must not
 * repeat them.
 */
export type SessionSnapshotRows = {
  preparationAttempts?: PreparationAttempt[];
  queuedMessages?: QueuedMessageSnapshot[];
};

type PartMetadataRow = {
  messageId: string;
  id: number;
  entityId: string;
  mutationCursor: number;
  partId: string | null;
  bytes: number | null;
};

type V1SessionMessagesPage = {
  kind: 'success';
  source: { version: 'v1' };
  info: z.infer<typeof nativeInfoSchema>;
  messages: Array<{ info: z.infer<typeof messageInfoSchema>; parts: z.infer<typeof partSchema>[] }>;
  nextCursor: string | null;
  omittedItemCount: number;
  updateCursor: number;
  totalCostMicrodollars: number;
} & SessionSnapshotRows;

export type SessionMessagesPage = V1SessionMessagesPage | Kilo2MessagesPage;

/**
 * Reads one stored history page under `MAX_SESSION_PAGE_BYTES`. `reservedBytes`
 * is the size the caller appends to the page after it is built (the first
 * page's stream rows), so the readers' hard limits leave that room free and
 * the whole response stays inside the bound.
 */
export function readSessionMessagesPage(input: {
  db: DrizzleSqliteDODatabase;
  storage: DurableObjectStorage;
  queries: SessionEventQueries;
  sessionId: string;
  rootKiloSessionId: string;
  kiloSessionId: string;
  cursor?: string;
  limit?: number;
  metadata: SessionMetadata | null;
  parentID?: string;
  omittedItemCount?: number;
  toolDisplay?: ToolDisplayMode;
  /** Size the caller appends after the page is built; the page keeps it free. */
  reservedBytes?: number;
}): SessionMessagesPage {
  const source = readConversationSource(input);
  if (source) return readKilo2MessagesPage(input, source);
  const { db, storage, sessionId, rootKiloSessionId, kiloSessionId } = input;
  const ownership = { sessionId, rootKiloSessionId, kiloSessionId };
  const cursor = resolveHistoryCursor(input.cursor, ownership);
  const page: V1SessionMessagesPage = {
    kind: 'success',
    source: { version: 'v1' },
    info: {
      id: kiloSessionId,
      ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
    },
    messages: [],
    nextCursor: null,
    omittedItemCount: cursor === undefined ? (input.omittedItemCount ?? 0) : 0,
    updateCursor: input.queries.getUpdateCursor(),
    totalCostMicrodollars: input.queries.getTotalCostMicrodollars(sessionId, kiloSessionId),
  };
  const { preview, pageLimit, softBudget, limit, size } = sessionPageBudget(input);
  const envelopeBytes = () =>
    size({
      ...page,
      messages: [],
      nextCursor: 'x'.repeat(MAX_CURSOR_LENGTH),
      omittedItemCount: Number.MAX_SAFE_INTEGER,
    });
  const sessionWhere = and(
    eq(events.session_id, sessionId),
    eq(events.entity_id, `session/${kiloSessionId}`)
  );
  const sessionBytes = db
    .select({
      bytes: sql<number>`length(cast(json_extract(${events.payload}, '$.properties.info') as blob))`,
    })
    .from(events)
    .where(sessionWhere)
    .get()?.bytes;
  if (sessionBytes !== undefined && sessionBytes < pageLimit - envelopeBytes()) {
    const info = parseItem(
      db
        .select({ value: sql<string>`json_extract(${events.payload}, '$.properties.info')` })
        .from(events)
        .where(sessionWhere)
        .get()?.value,
      nativeInfoSchema
    );
    if (info?.id === kiloSessionId)
      page.info = {
        ...info,
        ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
      };
    else page.omittedItemCount += 1;
  } else if (sessionBytes !== undefined) {
    page.omittedItemCount += 1;
  }
  if (envelopeBytes() > pageLimit) {
    page.info = {
      id: kiloSessionId,
      ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
    };
    page.omittedItemCount += 1;
  }
  let bytes = envelopeBytes();
  const createdAt = sql<number>`case when json_type(${events.payload}, '$.properties.info.time.created') in ('integer', 'real') then json_extract(${events.payload}, '$.properties.info.time.created') else 0 end`;
  const messageId = sql<string>`case when json_type(${events.payload}, '$.properties.info.id') = 'text' and length(cast(json_extract(${events.payload}, '$.properties.info.id') as blob)) between 1 and 256 then json_extract(${events.payload}, '$.properties.info.id') else '' end`;
  const removalRows = db
    .select({
      event: sql<string>`json_extract(${events.payload}, '$.event')`,
      messageId: sql<string | null>`json_extract(${events.payload}, '$.properties.messageID')`,
      partId: sql<string | null>`json_extract(${events.payload}, '$.properties.partID')`,
      mutationCursor: events.mutation_cursor,
    })
    .from(events)
    .where(
      and(
        eq(events.session_id, sessionId),
        // Unary `+` keeps SQLite on the partial removal index instead of the null entity_id range.
        sql`+${events.entity_id} is null`,
        // Literal SQL lets SQLite match idx_events_kilocode_removals.
        sql`${events.stream_event_type} = 'kilocode'`,
        sql`json_valid(${events.payload})`,
        sql`(json_extract(${events.payload}, '$.event') = 'message.removed' or json_extract(${events.payload}, '$.event') = 'message.part.removed')`,
        eq(sql<string>`json_extract(${events.payload}, '$.properties.sessionID')`, kiloSessionId)
      )
    )
    .all();
  const removedMessages = new Map<string, number>();
  const removedParts = new Map<string, Map<string, number>>();
  for (const removal of removalRows) {
    if (typeof removal.messageId !== 'string') continue;
    if (removal.event === 'message.removed') {
      const current = removedMessages.get(removal.messageId);
      if (current === undefined || removal.mutationCursor > current)
        removedMessages.set(removal.messageId, removal.mutationCursor);
      continue;
    }
    if (typeof removal.partId !== 'string') continue;
    const parts = removedParts.get(removal.messageId) ?? new Map<string, number>();
    const current = parts.get(removal.partId);
    if (current === undefined || removal.mutationCursor > current)
      parts.set(removal.partId, removal.mutationCursor);
    removedParts.set(removal.messageId, parts);
  }
  const beforeTuple = (tuple: { createdAt: number; messageId: string; rowId: number }) =>
    or(
      lt(createdAt, tuple.createdAt),
      and(eq(createdAt, tuple.createdAt), lt(messageId, tuple.messageId)),
      and(
        eq(createdAt, tuple.createdAt),
        eq(messageId, tuple.messageId),
        lt(events.id, tuple.rowId)
      )
    );
  const candidateWhere = and(
    eq(events.session_id, sessionId),
    isKilocodeRow,
    gte(events.entity_id, 'message/'),
    lt(events.entity_id, 'message0'),
    eq(sql<string>`json_extract(${events.payload}, '$.event')`, 'message.updated'),
    eq(sql<string>`json_extract(${events.payload}, '$.properties.info.sessionID')`, kiloSessionId)
  );
  const candidateQuery = (
    beforeClause: ReturnType<typeof beforeTuple> | undefined,
    batchLimit: number
  ) =>
    db
      .select({
        id: events.id,
        createdAt,
        messageId,
        mutationCursor: events.mutation_cursor,
        bytes: sql<number>`length(cast(json_extract(${events.payload}, '$.properties.info') as blob))`,
      })
      .from(events)
      .where(beforeClause === undefined ? candidateWhere : and(candidateWhere, beforeClause))
      .orderBy(desc(createdAt), desc(messageId), desc(events.id))
      .limit(batchLimit)
      .all();
  type Candidate = ReturnType<typeof candidateQuery>[number];
  const isRemovedMessage = (candidate: Candidate) => {
    const removedAt = removedMessages.get(candidate.messageId);
    return removedAt !== undefined && removedAt > candidate.mutationCursor;
  };
  const initialBefore = cursor === undefined ? undefined : beforeTuple(cursor);
  let candidates: Candidate[] = [];
  if (removedMessages.size === 0) {
    candidates = candidateQuery(initialBefore, limit + 1);
  } else {
    let beforeClause = initialBefore;
    while (candidates.length <= limit) {
      const remaining = limit + 1 - candidates.length;
      const batch = candidateQuery(beforeClause, remaining);
      if (batch.length === 0) break;
      for (const candidate of batch) {
        if (!isRemovedMessage(candidate)) candidates.push(candidate);
      }
      const last = batch[batch.length - 1];
      if (last === undefined) break;
      beforeClause = beforeTuple({
        createdAt: last.createdAt,
        messageId: last.messageId,
        rowId: last.id,
      });
      if (batch.length < remaining) break;
    }
  }
  let consumed: HistoryCursor | undefined;
  let turnBoundary: TurnBoundary | undefined;
  let hasMore = candidates.length > limit;
  const infoPayloads = new Map<number, string | null>();
  const partPayloads = new Map<number, { value: string | null; revision: number | null }>();
  const loadInfoPayloads = (ids: number[]) => {
    for (let start = 0; start < ids.length; start += QUERY_BATCH_SIZE) {
      const chunk = ids.slice(start, start + QUERY_BATCH_SIZE);
      const rows = db
        .select({
          id: events.id,
          value: sql<string | null>`json_extract(${events.payload}, '$.properties.info')`,
        })
        .from(events)
        .where(inArray(events.id, chunk))
        .all();
      for (const row of rows) infoPayloads.set(row.id, row.value);
    }
  };
  const loadPartPayloads = (ids: number[]) => {
    for (let start = 0; start < ids.length; start += QUERY_BATCH_SIZE) {
      const chunk = ids.slice(start, start + QUERY_BATCH_SIZE);
      const rows = db
        .select({
          id: events.id,
          value: sql<string | null>`json_extract(${events.payload}, '$.properties.part')`,
          revision: events.mutation_cursor,
        })
        .from(events)
        .where(inArray(events.id, chunk))
        .all();
      for (const row of rows) partPayloads.set(row.id, row);
    }
  };
  const pageCandidates = candidates.slice(0, limit);
  let stopped = false;
  let metadataCursor: Iterator<PartMetadataRow> | undefined;
  let peekedMetadataRow: PartMetadataRow | undefined;
  if (pageCandidates.length > 0) {
    const uniqueMessageIds = [...new Set(pageCandidates.map(candidate => candidate.messageId))];
    const partColumn = sql`meta.part`;
    const partWithoutOutputColumn = sql`meta.partWithoutOutput`;
    const outputBytesColumn = sql`meta.outputBytes`;
    const partBytesExpression = preview
      ? previewPartBytes(partColumn, partWithoutOutputColumn, outputBytesColumn)
      : storedPartBytes(partColumn);
    // Stream rows in page order without sorting so a page that stops at its byte
    // budget does not parse the parts of later candidates.
    const metadataStatement = sql`
      SELECT
        meta.messageId AS messageId,
        meta.id AS id,
        meta.entityId AS entityId,
        meta.mutationCursor AS mutationCursor,
        jsonb_extract(${partColumn}, '$.id') AS partId,
        ${partBytesExpression} AS bytes
      FROM (
        SELECT
          parts.messageId AS messageId,
          parts.id AS id,
          parts.entityId AS entityId,
          parts.mutationCursor AS mutationCursor,
          parts.part AS part,
          ${
            preview
              ? sql`CASE
                  WHEN jsonb_extract(parts.part, '$.type') = 'tool'
                    AND jsonb_extract(parts.part, '$.state.status') = 'completed'
                    AND json_type(parts.part, '$.state.output') = 'text'
                  THEN jsonb_remove(parts.part, '$.state.output')
                  ELSE NULL
                END AS partWithoutOutput,
                octet_length(jsonb_extract(parts.part, '$.state.output')) AS outputBytes`
              : sql`NULL AS partWithoutOutput,
                NULL AS outputBytes`
          }
        FROM (
          SELECT
            parsed.messageId AS messageId,
            parsed.id AS id,
            parsed.entityId AS entityId,
            parsed.mutationCursor AS mutationCursor,
            jsonb_extract(parsed.data, '$.properties.part') AS part
          FROM (
            SELECT
              m.value AS messageId,
              e.id AS id,
              e.entity_id AS entityId,
              e.mutation_cursor AS mutationCursor,
              jsonb(e.payload) AS data
            FROM json_each(${JSON.stringify(uniqueMessageIds)}) AS m
            CROSS JOIN "events" AS e
            WHERE e.entity_id >= ('part/' || m.value || '/')
              AND e.entity_id < ('part/' || m.value || '0')
              AND e.session_id = ${sessionId}
            LIMIT -1
          ) AS parsed
          WHERE jsonb_extract(parsed.data, '$.event') = 'message.part.updated'
            AND jsonb_extract(parsed.data, '$.properties.part.sessionID') = ${kiloSessionId}
            AND jsonb_extract(parsed.data, '$.properties.part.messageID') = parsed.messageId
          LIMIT -1
        ) AS parts
        LIMIT -1
      ) AS meta
    `;
    const metadataQuery = sqliteDialect.sqlToQuery(metadataStatement);
    const cursor = storage.sql.exec<PartMetadataRow>(metadataQuery.sql, ...metadataQuery.params);
    metadataCursor = cursor[Symbol.iterator]();
  }
  const nextMetadataRow = () => {
    if (metadataCursor === undefined) return undefined;
    if (peekedMetadataRow !== undefined) {
      const row = peekedMetadataRow;
      peekedMetadataRow = undefined;
      return row;
    }
    const next = metadataCursor.next();
    return next.done ? undefined : next.value;
  };
  type MessageRecord = {
    candidate: Candidate;
    parts: PartMetadataRow[];
    totalPartBytes: number;
    partCount: number;
    messageBytes: number;
    done: boolean;
  };
  const recordMessageBytes = (record: MessageRecord) =>
    record.candidate.bytes + record.totalPartBytes + Math.max(0, record.parts.length - 1) + 22;
  const scanParts = (record: MessageRecord, allowedMessageBytes?: number) => {
    if (record.done) return;
    const removedForMessage = removedParts.get(record.candidate.messageId);
    for (;;) {
      if (allowedMessageBytes !== undefined && record.messageBytes > allowedMessageBytes) return;
      const row = nextMetadataRow();
      if (row === undefined) break;
      if (row.messageId !== record.candidate.messageId) {
        peekedMetadataRow = row;
        break;
      }
      if (row.partId !== null && removedForMessage !== undefined) {
        const removedAt = removedForMessage.get(row.partId);
        if (removedAt !== undefined && removedAt > row.mutationCursor) continue;
      }
      record.parts.push(row);
      record.totalPartBytes += row.bytes ?? 0;
      record.partCount = record.parts.length;
      record.messageBytes = recordMessageBytes(record);
    }
    record.done = true;
  };
  let nextCandidateIndex = 0;
  let pendingRecord: MessageRecord | undefined;
  const nextRecord = (allowedMessageBytes?: number): MessageRecord | undefined => {
    if (pendingRecord !== undefined) {
      const record = pendingRecord;
      pendingRecord = undefined;
      scanParts(record, allowedMessageBytes);
      return record;
    }
    const candidate = pageCandidates[nextCandidateIndex];
    if (candidate === undefined) return undefined;
    nextCandidateIndex += 1;
    const record: MessageRecord = {
      candidate,
      parts: [],
      totalPartBytes: 0,
      partCount: 0,
      messageBytes: candidate.bytes + 22,
      done: false,
    };
    scanParts(record, allowedMessageBytes);
    return record;
  };
  while (!stopped) {
    const records: MessageRecord[] = [];
    let projectedBatchBytes = 0;
    while (records.length < QUERY_BATCH_SIZE) {
      const hasPrior = page.messages.length + records.length > 0;
      const allowedMessageBytes = hasPrior
        ? softBudget - bytes - projectedBatchBytes - 1
        : undefined;
      const record = nextRecord(allowedMessageBytes);
      if (record === undefined) break;
      if (hasPrior && bytes + projectedBatchBytes + record.messageBytes + 1 > softBudget) {
        if (records.length === 0) {
          hasMore = true;
          stopped = true;
        } else {
          pendingRecord = record;
        }
        break;
      }
      records.push(record);
      projectedBatchBytes += record.messageBytes + 1;
      if (bytes + projectedBatchBytes >= softBudget) break;
    }
    if (records.length === 0) break;
    const prefetchInfoPayloads = (startIndex: number) => {
      const ids: number[] = [];
      let projectedBytes = bytes;
      let projectedHasMessages = page.messages.length > 0;
      for (
        let index = startIndex;
        index < records.length && ids.length < QUERY_BATCH_SIZE;
        index++
      ) {
        const record = records[index];
        if (projectedHasMessages && projectedBytes + record.messageBytes + 1 > softBudget) {
          break;
        }
        if (record.candidate.bytes + projectedBytes + 22 > pageLimit) continue;
        if (!infoPayloads.has(record.candidate.id)) ids.push(record.candidate.id);
        projectedBytes += record.messageBytes + 1;
        projectedHasMessages = true;
      }
      if (ids.length > 0) loadInfoPayloads(ids);
    };
    const prefetchPartPayloads = (
      startRecordIndex: number,
      startPartIndex: number,
      currentMessageSize: number
    ) => {
      const ids: number[] = [];
      let projectedBytes = bytes;
      let projectedHasMessages = page.messages.length > 0;
      for (
        let recordIndex = startRecordIndex;
        recordIndex < records.length && ids.length < QUERY_BATCH_SIZE;
        recordIndex++
      ) {
        const record = records[recordIndex];
        if (recordIndex === startRecordIndex) {
          let projectedMessageSize = currentMessageSize;
          for (
            let partIndex = startPartIndex;
            partIndex < record.parts.length && ids.length < QUERY_BATCH_SIZE;
            partIndex++
          ) {
            const row = record.parts[partIndex];
            if (projectedBytes + projectedMessageSize + (row.bytes ?? 0) + 2 > pageLimit) {
              break;
            }
            if (!partPayloads.has(row.id)) ids.push(row.id);
            projectedMessageSize += (row.bytes ?? 0) + 1;
          }
          projectedBytes += projectedMessageSize + 1;
          projectedHasMessages = true;
          continue;
        }
        if (projectedHasMessages && projectedBytes + record.messageBytes + 1 > softBudget) {
          break;
        }
        if (record.candidate.bytes + projectedBytes + 22 > pageLimit) continue;
        let projectedMessageSize = record.candidate.bytes + 20;
        if (projectedBytes + projectedMessageSize + 1 > pageLimit) continue;
        for (
          let partIndex = 0;
          partIndex < record.parts.length && ids.length < QUERY_BATCH_SIZE;
          partIndex++
        ) {
          const row = record.parts[partIndex];
          if (projectedBytes + projectedMessageSize + (row.bytes ?? 0) + 2 > pageLimit) {
            break;
          }
          if (!partPayloads.has(row.id)) ids.push(row.id);
          projectedMessageSize += (row.bytes ?? 0) + 1;
        }
        projectedBytes += projectedMessageSize + 1;
        projectedHasMessages = true;
      }
      if (ids.length > 0) loadPartPayloads(ids);
    };
    for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
      const record = records[recordIndex];
      const { candidate, parts, partCount, messageBytes } = record;
      const key = createHistoryCursor(ownership, candidate);
      if (page.messages.length > 0 && bytes + messageBytes + 1 > softBudget) {
        hasMore = true;
        stopped = true;
        break;
      }
      consumed = key;
      if (candidate.bytes + bytes + 22 > pageLimit) {
        page.omittedItemCount += 1 + partCount;
        continue;
      }
      if (!infoPayloads.has(candidate.id)) prefetchInfoPayloads(recordIndex);
      const infoValue = infoPayloads.get(candidate.id);
      infoPayloads.delete(candidate.id);
      const info = parseItem(infoValue, messageInfoSchema);
      if (
        info === undefined ||
        info.sessionID !== kiloSessionId ||
        info.id !== candidate.messageId
      ) {
        page.omittedItemCount += 1 + partCount;
        continue;
      }
      const message: V1SessionMessagesPage['messages'][number] = { info, parts: [] };
      let messageSize = size(message);
      if (bytes + messageSize + 1 > pageLimit) {
        page.omittedItemCount += 1 + partCount;
        continue;
      }
      let readParts = 0;
      let full = false;
      for (let partIndex = 0; partIndex < parts.length && !full; partIndex++) {
        const row = parts[partIndex];
        if (bytes + messageSize + (row.bytes ?? 0) + 2 > pageLimit) {
          page.omittedItemCount += partCount - readParts;
          full = true;
          break;
        }
        if (!partPayloads.has(row.id)) prefetchPartPayloads(recordIndex, partIndex, messageSize);
        const value = partPayloads.get(row.id);
        partPayloads.delete(row.id);
        readParts += 1;
        const stored = parseItem(value?.value, partSchema);
        if (
          stored === undefined ||
          stored.messageID !== info.id ||
          stored.sessionID !== kiloSessionId
        ) {
          page.omittedItemCount += 1;
          continue;
        }
        const part =
          preview && value?.revision != null
            ? (projectToolPartForDisplay(stored, value.revision) as typeof stored)
            : stored;
        const partBytes = size(part) + (message.parts.length === 0 ? 0 : 1);
        if (bytes + messageSize + partBytes + 1 > pageLimit) {
          page.omittedItemCount += partCount - readParts + 1;
          full = true;
          break;
        }
        message.parts.push(part);
        messageSize += partBytes;
      }
      page.messages.push(message);
      bytes += messageSize + 1;
      if (preview && info.role === 'user') {
        turnBoundary = {
          messageCount: page.messages.length,
          cursor: key,
          omittedCount: page.omittedItemCount,
        };
      }
    }
  }
  return finalizeHistoryPage(page, hasMore, consumed, turnBoundary);
}

/** Stored part size in the JSON-text representation written to the response. */
function storedPartBytes(part: SQL) {
  return sql<number>`octet_length(json(${part}))`;
}

/**
 * Estimate of a part's projected JSON-text size from its parsed JSONB value.
 * Reserve a detail marker only when the output needs shortening. Parts whose
 * output fits the preview keep their stored JSON-text size; larger outputs are
 * sized from the part without output so the full output is never quoted. Input
 * and metadata can also change, so the page checks the actual projected size.
 */
function previewPartBytes(part: SQL, partWithoutOutput: SQL, outputBytes: SQL) {
  return sql<number>`case
    when ${partWithoutOutput} is not null and ${outputBytes} > ${TOOL_OUTPUT_PREVIEW_BYTES}
      then octet_length(json(${partWithoutOutput}))
        + ${OUTPUT_PREVIEW_MAX_BYTES}
        + ${TOOL_DETAIL_MARKER_ALLOWANCE_BYTES}
    else ${storedPartBytes(part)}
  end`;
}
