import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import {
  kilo2ConversationMessageSchema,
  type Kilo2Message,
} from '@kilocode/session-ingest-contracts';
import { utf8Preview } from '../../shared/tool-display-projection.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { SessionEventQueries } from './event-queries.js';
import type { SessionMessage } from './messages.js';
import { readNativeEventPayload } from './native-events.js';
import { events } from './sqlite-schema.js';
import { buildTurnDigest, decodeToolRef, toolOutputText } from './turn-digest.js';

/** The most bytes one tool-ref read returns. A longer output is cut and marked. */
export const TOOL_REF_MAX_BYTES = 1024 * 1024;

const encoder = new TextEncoder();

type EntityReader = Pick<SessionEventQueries, 'findByEntityId'>;
type Scope = { sessionId: string; kiloSessionId: string };
type NativeMessage = { message: Kilo2Message; parentID: string | undefined };

/** A stored native v2 message of this chat's root session, or null. */
function parseRootMessage(row: StoredEvent | null, scope: Scope): NativeMessage | null {
  if (row === null || row.session_id !== scope.sessionId) return null;
  const payload = readNativeEventPayload(row.payload);
  if (payload?.type !== 'conversation.message.updated') return null;
  const parsed = kilo2ConversationMessageSchema.safeParse(payload.properties);
  if (!parsed.success || parsed.data.sessionID !== scope.kiloSessionId) return null;
  return { message: parsed.data.message, parentID: parsed.data.parentID };
}

function readRootMessage(queries: EntityReader, scope: Scope, messageId: string) {
  const parsed = parseRootMessage(queries.findByEntityId(`message/${messageId}`), scope);
  return parsed?.message.id === messageId ? parsed : null;
}

const messageRows = and(gte(events.entity_id, 'message/'), lt(events.entity_id, 'message0'));
const rootSession = (kiloSessionId: string) =>
  sql`json_extract(${events.payload}, '$.properties.sessionID') = ${kiloSessionId}`;

/**
 * The first row of the turn that a control-plane message started: its native user row, or,
 * when that row is not stored, the first answer parented to it.
 */
function turnStartRow(
  db: DrizzleSqliteDODatabase,
  queries: EntityReader,
  scope: Scope,
  messageId: string
): number | null {
  const user = queries.findByEntityId(`message/${messageId}`);
  if (user !== null && user.session_id === scope.sessionId) return user.id;
  const answer = db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.session_id, scope.sessionId),
        messageRows,
        rootSession(scope.kiloSessionId),
        sql`json_extract(${events.payload}, '$.properties.parentID') = ${messageId}`
      )
    )
    .orderBy(asc(events.id))
    .limit(1)
    .get();
  return answer?.id ?? null;
}

/**
 * The root answers of one turn, newest first, read lazily. Kilo parents each answer to the last
 * user or synthetic message before it, so a mid-turn message becomes the parent of later answers.
 * The turn is therefore the row range from its start to the next control-plane message's user
 * row. An upsert keeps the row id, so the range stays stable while answers stream.
 */
function* turnAnswersNewestFirst(
  db: DrizzleSqliteDODatabase,
  storage: Pick<DurableObjectStorage, 'sql'>,
  scope: Scope & { fromId: number; beforeId: number | null; createdFrom: number | null }
): Generator<Kilo2Message> {
  const query = db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        gte(events.id, scope.fromId),
        scope.beforeId === null ? undefined : lt(events.id, scope.beforeId),
        eq(events.session_id, scope.sessionId),
        messageRows,
        rootSession(scope.kiloSessionId),
        sql`json_extract(${events.payload}, '$.properties.message.type') = 'assistant'`
      )
    )
    .orderBy(desc(events.id))
    .toSQL();
  for (const row of storage.sql.exec<{ payload: string }>(query.sql, ...query.params)) {
    const payload = readNativeEventPayload(row.payload);
    if (payload?.type !== 'conversation.message.updated') continue;
    const parsed = kilo2ConversationMessageSchema.safeParse(payload.properties);
    if (!parsed.success) continue;
    // Imported history can land after the turn start with an older creation time.
    if (scope.createdFrom !== null && parsed.data.message.time.created < scope.createdFrom)
      continue;
    yield parsed.data.message;
  }
}

/** The first item, and an iterable that yields every item once. */
function peek<T>(items: Iterator<T>): { first: T | undefined; all: Iterable<T> } {
  const head = items.next();
  if (head.done === true) return { first: undefined, all: [] };
  return {
    first: head.value,
    all: {
      *[Symbol.iterator]() {
        yield head.value;
        for (let next = items.next(); next.done !== true; next = items.next()) yield next.value;
      },
    },
  };
}

function promptText(message: SessionMessage): string {
  const turn = message.intent.turn;
  return turn.type === 'prompt' ? turn.prompt : `/${turn.command} ${turn.arguments}`.trim();
}

/** The digest of one control-plane message. The caller flushes buffered text first. */
export function readTurnDigest(input: {
  db: DrizzleSqliteDODatabase;
  storage: Pick<DurableObjectStorage, 'sql'>;
  queries: EntityReader;
  sessionId: string;
  kiloSessionId: string;
  message: SessionMessage;
  /** The control-plane messages after this one, in order. */
  laterMessageIds: Iterable<string>;
  max: number;
}): { text: string; truncated: boolean } {
  const scope = { sessionId: input.sessionId, kiloSessionId: input.kiloSessionId };
  const { messageId } = input.message;
  const user = readRootMessage(input.queries, scope, messageId);
  const fromId = turnStartRow(input.db, input.queries, scope, messageId);
  let beforeId: number | null = null;
  if (fromId !== null) {
    for (const laterId of input.laterMessageIds) {
      const row = input.queries.findByEntityId(`message/${laterId}`);
      if (row !== null && row.session_id === scope.sessionId && row.id > fromId) {
        beforeId = row.id;
        break;
      }
    }
  }
  const answers = peek(
    fromId === null
      ? ([] as Kilo2Message[])[Symbol.iterator]()
      : turnAnswersNewestFirst(input.db, input.storage, {
          ...scope,
          fromId,
          beforeId,
          createdFrom: user?.message.time.created ?? null,
        })
  );
  let source = answers.all;
  let answeredWithLaterMessage = false;
  // A batch delivers several queued messages before one answer, whose turn starts at the last
  // message of the batch. An earlier message of the batch names it only through its settlement.
  const settled = input.message.settlement?.assistantMessageId;
  if (answers.first === undefined && settled !== undefined) {
    const shared = readRootMessage(input.queries, scope, settled);
    if (shared !== null && shared.message.type === 'assistant') {
      source = [shared.message];
      answeredWithLaterMessage = shared.parentID !== messageId;
    }
  }
  const state = input.message.state;
  return buildTurnDigest({
    userText: user?.message.text ?? promptText(input.message),
    answersNewestFirst: source,
    failure:
      state === 'failed'
        ? (input.message.reason ?? 'failed')
        : state === 'cancelled'
          ? 'cancelled'
          : null,
    answeredWithLaterMessage,
    max: input.max,
  });
}

export type ToolRefRead =
  | {
      kind: 'found';
      name: string;
      status: 'streaming' | 'running' | 'completed' | 'error';
      content: string;
      truncated: boolean;
      totalBytes: number;
      unavailableReason?: 'running' | 'not_stored';
    }
  | { kind: 'not_found' };

/**
 * The complete stored output of one tool call of this chat's root session. Native v2 rows are
 * stored whole (only the ingest bound applies), so `truncated` is set only when this read cuts the
 * output. A call that never stored its final state says so in `unavailableReason`.
 */
export function readToolRef(input: {
  queries: EntityReader;
  sessionId: string;
  kiloSessionId: string;
  ref: string;
}): ToolRefRead {
  const decoded = decodeToolRef(input.ref);
  if (decoded === null) return { kind: 'not_found' };
  const stored = readRootMessage(input.queries, input, decoded.assistantMessageId);
  if (stored === null || stored.message.type !== 'assistant') return { kind: 'not_found' };
  const tool = (stored.message.content ?? []).find(
    item => item.type === 'tool' && item.id === decoded.callId
  );
  if (tool === undefined) return { kind: 'not_found' };
  const status = tool.state?.status ?? 'running';
  const output =
    status === 'error'
      ? (tool.state?.error?.message ?? toolOutputText(tool))
      : toolOutputText(tool);
  const preview = utf8Preview(output, TOOL_REF_MAX_BYTES);
  const finished = status === 'completed' || status === 'error';
  const unavailableReason: 'running' | 'not_stored' | undefined = finished
    ? undefined
    : // A finished answer whose tool still looks open lost its final update at ingest.
      stored.message.time.completed === undefined
      ? 'running'
      : 'not_stored';
  return {
    kind: 'found',
    name: tool.name ?? 'unknown',
    status,
    content: preview ?? output,
    truncated: preview !== undefined,
    totalBytes: encoder.encode(output).byteLength,
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
  };
}
