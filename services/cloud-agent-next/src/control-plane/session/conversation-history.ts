import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  kilo2ConversationMessageSchema,
  kilo2ConversationSourceSchema,
  type Kilo2Message,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import {
  decodeSessionHistoryCursor,
  encodeCursor,
  MAX_SESSION_PAGE_BYTES,
  MAX_SESSION_PREVIEW_PAGE_BYTES,
  type readSessionMessagesPage,
  type HistoryCursor,
  type SessionSnapshotRows,
} from './history.js';
import { events } from './sqlite-schema.js';
import { projectKilo2MessageForDisplay } from '../../shared/tool-display-projection.js';

export type Kilo2MessagesPage = {
  kind: 'success';
  source: z.infer<typeof kilo2ConversationSourceSchema>;
  info: {
    id: string;
    parentID?: string;
    title?: string;
    model?: Kilo2MessagesPage['source']['session']['model'];
  };
  messages: Array<{ message: Kilo2Message; parentID?: string }>;
  nextCursor: string | null;
  omittedItemCount: number;
  updateCursor: number;
  totalCostMicrodollars: number;
} & SessionSnapshotRows;

type Input = Parameters<typeof readSessionMessagesPage>[0];

export function readConversationSource(input: Pick<Input, 'queries' | 'kiloSessionId'>) {
  const row = input.queries.findByEntityId(`conversation-source/${input.kiloSessionId}`);
  if (row === null) return undefined;
  const value = z
    .object({ properties: z.object({ source: kilo2ConversationSourceSchema }) })
    .parse(JSON.parse(row.payload));
  return value.properties.source;
}

/** The source owns its native message shape; pagination and ownership stay in Cloud. */
export function readKilo2MessagesPage(
  input: Input,
  source: Kilo2MessagesPage['source']
): Kilo2MessagesPage {
  const { db, sessionId, rootKiloSessionId, kiloSessionId } = input;
  const cursor = input.cursor === undefined ? undefined : decodeSessionHistoryCursor(input.cursor);
  if (
    cursor &&
    (cursor.sessionId !== sessionId ||
      cursor.rootKiloSessionId !== rootKiloSessionId ||
      cursor.kiloSessionId !== kiloSessionId)
  )
    throw new Error('Session history cursor belongs to another session');
  if (source.session.id !== kiloSessionId)
    throw new Error('Conversation source belongs to another session');
  // Keep malformed payloads a read failure instead of silently dropping the row
  // the partial index excludes.
  const malformed = db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.session_id, sessionId),
        sql`${events.stream_event_type} = 'kilocode'`,
        sql`${events.entity_id} >= 'message/'`,
        sql`${events.entity_id} < 'message0'`,
        sql`json_valid(${events.payload}) = 0`
      )
    )
    .limit(1)
    .get();
  if (malformed !== undefined) throw new Error('malformed JSON');
  const createdAt = sql<number>`json_extract(${events.payload}, '$.properties.message.time.created')`;
  const messageId = sql<string>`json_extract(${events.payload}, '$.properties.message.id')`;
  // Keep the read on the message entity range, as the v1 history reader does, and
  // render the predicates literally so SQLite can use idx_events_kilo2_messages.
  const scope = and(
    eq(events.session_id, sessionId),
    sql`${events.stream_event_type} = 'kilocode'`,
    sql`${events.entity_id} >= 'message/'`,
    sql`${events.entity_id} < 'message0'`,
    sql`json_valid(${events.payload})`,
    sql`json_extract(${events.payload}, '$.event') = 'conversation.message.updated'`,
    eq(sql<string>`json_extract(${events.payload}, '$.properties.sessionID')`, kiloSessionId)
  );
  const before =
    cursor === undefined
      ? undefined
      : sql`(${createdAt}, ${messageId}, ${events.id}) < (${cursor.createdAt}, ${cursor.messageId}, ${cursor.rowId})`;
  const page: Kilo2MessagesPage = {
    kind: 'success',
    source,
    info: {
      id: kiloSessionId,
      ...(source.session.model ? { model: source.session.model } : {}),
      ...(input.parentID ? { parentID: input.parentID } : {}),
      ...(source.session.title ? { title: source.session.title } : {}),
    },
    messages: [],
    nextCursor: null,
    omittedItemCount: cursor ? 0 : (input.omittedItemCount ?? 0),
    updateCursor: input.queries.getUpdateCursor(),
    totalCostMicrodollars: input.queries.getTotalCostMicrodollars(sessionId, kiloSessionId),
  };
  const size = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  const preview = input.toolDisplay === 'preview';
  // The caller's appended rows stay outside the hard cap; the soft budget still
  // decides when a page stops early.
  const pageLimit = MAX_SESSION_PAGE_BYTES - (input.reservedBytes ?? 0);
  const softBudget = preview ? MAX_SESSION_PREVIEW_PAGE_BYTES : MAX_SESSION_PAGE_BYTES;
  // Reserve the maximum cursor before accepting a native message. Read payloads
  // only after checking their stored size, as in the v1 history reader.
  let bytes = size({ ...page, nextCursor: 'x'.repeat(2048) });
  const limit = input.limit ?? 50;
  const rows = db
    .select({
      id: events.id,
      createdAt,
      messageId,
      revision: events.mutation_cursor,
      bytes: sql<number>`octet_length(${events.payload})`,
    })
    .from(events)
    .where(and(scope, before))
    .orderBy(desc(createdAt), desc(messageId), desc(events.id))
    .limit(limit + 1)
    .all();
  let consumed: HistoryCursor | undefined;
  let turnBoundary:
    | { messageCount: number; cursor: HistoryCursor; omittedItemCount: number }
    | undefined;
  let more = rows.length > limit;
  const candidates = rows.slice(0, limit);
  const payloads = new Map<number, string>();
  const readPayloads = (ids: number[]) => {
    // Durable Object SQLite allows 100 bound parameters per query; stay well below it.
    for (let start = 0; start < ids.length; start += 64) {
      const chunk = ids.slice(start, start + 64);
      const loaded = db
        .select({ id: events.id, payload: events.payload })
        .from(events)
        .where(inArray(events.id, chunk))
        .all();
      for (const entry of loaded) payloads.set(entry.id, entry.payload);
    }
  };
  const prefetch = (startIndex: number) => {
    const remaining = Math.min(softBudget, pageLimit) - bytes;
    const ids: number[] = [];
    let requested = 0;
    for (let index = startIndex; index < candidates.length; index++) {
      const candidate = candidates[index];
      if (!candidate) break;
      // Oversized preview rows are checked alone, and rows past either budget are never read.
      if (preview && bytes + candidate.bytes > softBudget) break;
      if (page.messages.length && bytes + candidate.bytes > softBudget) break;
      if (bytes + candidate.bytes > pageLimit) break;
      const cost = candidate.bytes + 1;
      if (ids.length > 0 && requested + cost > remaining) break;
      ids.push(candidate.id);
      requested += cost;
    }
    if (ids.length > 0) readPayloads(ids);
  };
  for (const [index, row] of candidates.entries()) {
    const key: HistoryCursor = {
      version: 1,
      sessionId,
      rootKiloSessionId,
      kiloSessionId,
      createdAt: row.createdAt,
      messageId: row.messageId,
      rowId: row.id,
    };
    // Once the page is past the soft budget, no further row can fit; stop before reading it.
    if (page.messages.length && bytes > softBudget) {
      more = true;
      break;
    }
    // A stored row above the budget is read only when its projection may fit.
    const oversizedPreview = preview && bytes + row.bytes > softBudget;
    let parsed: ReturnType<typeof parseMessage> | undefined;
    let item: ReturnType<typeof displayItem> | undefined;
    let itemBytes: number | undefined;
    if (oversizedPreview) {
      const stored = db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.id, row.id))
        .get();
      parsed = stored ? parseMessage(stored.payload, preview, row) : undefined;
      if (parsed?.success) {
        item = displayItem(parsed.data.properties);
        itemBytes = size(item);
      }
    }
    const rowBytes = itemBytes ?? row.bytes;
    if (page.messages.length && bytes + rowBytes > softBudget) {
      more = true;
      break;
    }
    consumed = key;
    if (bytes + rowBytes > pageLimit) {
      page.omittedItemCount++;
      continue;
    }
    if (!oversizedPreview) {
      if (!payloads.has(row.id)) prefetch(index);
      const payload = payloads.get(row.id);
      payloads.delete(row.id);
      parsed = payload === undefined ? undefined : parseMessage(payload, preview, row);
    }
    if (
      !parsed?.success ||
      parsed.data.properties.sessionID !== kiloSessionId ||
      parsed.data.properties.message.id !== row.messageId
    ) {
      page.omittedItemCount++;
      continue;
    }
    item ??= displayItem(parsed.data.properties);
    itemBytes ??= size(item);
    page.messages.push(item);
    bytes += itemBytes + 1;
    if (preview && (item.message.type === 'user' || item.message.type === 'synthetic')) {
      turnBoundary = {
        messageCount: page.messages.length,
        cursor: key,
        omittedItemCount: page.omittedItemCount,
      };
    }
  }
  if (more && turnBoundary) {
    page.messages.length = turnBoundary.messageCount;
    consumed = turnBoundary.cursor;
    page.omittedItemCount = turnBoundary.omittedItemCount;
  }
  if (more && consumed) page.nextCursor = encodeCursor(consumed);
  page.messages.reverse();
  return page;
}

const encoder = new TextEncoder();
const storedMessageSchema = z.object({ properties: kilo2ConversationMessageSchema });

function parseMessage(
  payload: string,
  preview: boolean,
  row: { revision: number | null | undefined }
) {
  const parsed = storedMessageSchema.safeParse(JSON.parse(payload));
  if (!parsed.success || !preview || row.revision == null) return parsed;
  const properties = parsed.data.properties;
  return {
    ...parsed,
    data: {
      properties: {
        ...properties,
        message: projectKilo2MessageForDisplay(properties.message, row.revision) as Kilo2Message,
      },
    },
  };
}

function displayItem(properties: z.infer<typeof kilo2ConversationMessageSchema>) {
  return {
    message: properties.message,
    ...(properties.parentID ? { parentID: properties.parentID } : {}),
  };
}
