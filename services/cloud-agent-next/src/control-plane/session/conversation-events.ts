import { z } from 'zod';
import {
  KILO2_IDENTIFIER_MAX_LENGTH,
  getMessageItemIdentity,
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2ConversationSourceSchema,
} from '@kilocode/session-ingest-contracts';
import {
  publicEventProperties,
  type SandboxControlSessionEventInput,
} from '../../sandbox-session/sandbox-control-event.js';
import {
  MAX_INGEST_EVENT_BYTES,
  isWithinIngestEventLimit,
  jsonStringAppendByteLength,
  utf8ByteLength,
} from '../../shared/ingest-frame.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { SessionEventQueries } from './event-queries.js';
import type { BufferedMessageText, PartTextBuffer } from './part-text-buffer.js';
import { storedConversationMessagePayloadSchema } from './stored-event-payload.js';

const textEventSchema = z.object({
  assistantMessageID: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH),
  ordinal: z.number().int().nonnegative(),
  delta: z.string().optional(),
  text: z.string().optional(),
});

/** Native transcript rows use the same cursor and retention as v1 rows. */
export function persistConversationEvent(input: {
  sessionId: string;
  event: SandboxControlSessionEventInput;
  queries: SessionEventQueries;
  partText: PartTextBuffer;
  /** Called when a native text delta only extends the buffer, so the feed coalesces it. */
  onBuffered?: () => void;
}): StoredEvent | null {
  const { event, queries, sessionId } = input;
  const timestamp = Date.now();
  let entityId: string;
  let liveProperties = publicEventProperties(event);
  let properties: Record<string, unknown> = liveProperties;
  let type = event.type;
  let livePayload: string | undefined;
  let storedPayload: string | undefined;
  const stored = (id: number, cursor: number, serialized: string): StoredEvent => ({
    id,
    execution_id: '',
    session_id: sessionId,
    stream_event_type: 'kilocode',
    payload: serialized,
    timestamp,
    // An unpersisted delta has no row revision; borrowing the current cursor would make
    // clients treat later deltas for the same part as duplicates.
    ...(id === 0 ? {} : { mutation_cursor: cursor }),
  });
  if (type === 'conversation.source') {
    const source = kilo2ConversationSourceSchema.safeParse(properties.source);
    if (!source.success || properties.sessionID !== source.data.session.id) return null;
    entityId = `conversation-source/${source.data.session.id}`;
    properties = { sessionID: source.data.session.id, source: source.data };
    liveProperties = properties;
    const serialized = payload(type, properties);
    if (!isWithinIngestEventLimit(serialized)) return null;
    storedPayload = serialized;
    livePayload = serialized;
    input.partText.flush();
  } else if (type === 'conversation.message.updated') {
    const parsed = kilo2ConversationMessageSchema.safeParse(properties);
    if (!parsed.success) return null;
    entityId = getMessageItemIdentity(parsed.data.message.id);
    properties = parsed.data;
    liveProperties = publicEventProperties({ ...event, properties: parsed.data });
    if (!parsed.data.parentID) {
      const prior = readStoredMessage(queries, entityId);
      const parentID =
        prior?.properties.sessionID === parsed.data.sessionID
          ? prior.properties.parentID
          : undefined;
      const resolvedParentID = parentID || undefined;
      properties =
        resolvedParentID === parsed.data.parentID
          ? parsed.data
          : { ...parsed.data, parentID: resolvedParentID };
      if (
        parentID &&
        parsed.data.message.type === 'assistant' &&
        prior?.properties.message.type === 'assistant'
      ) {
        liveProperties = { ...liveProperties, parentID };
      }
    }
    const storedSerialized = payload(type, properties);
    if (!isWithinIngestEventLimit(storedSerialized)) return null;
    storedPayload = storedSerialized;
    if (properties === liveProperties) {
      livePayload = storedSerialized;
    } else {
      const liveSerialized = payload(event.type, liveProperties);
      if (!isWithinIngestEventLimit(liveSerialized)) return null;
      livePayload = liveSerialized;
    }
    input.partText.flush();
  } else if (type === 'conversation.event') {
    const parsed = kilo2ConversationEventSchema.safeParse(properties);
    if (!parsed.success) return null;
    properties = parsed.data;
    liveProperties = publicEventProperties({ ...event, properties: parsed.data });
    const liveSerialized = payload(type, liveProperties);
    if (!isWithinIngestEventLimit(liveSerialized)) return null;
    livePayload = liveSerialized;
    const native = parsed.data.event;
    const kind = native.type.startsWith('session.text.')
      ? 'text'
      : native.type.startsWith('session.reasoning.')
        ? 'reasoning'
        : undefined;
    // Other native events are live only and touch no row.
    if (!kind) return stored(0, 0, liveSerialized);
    const text = textEventSchema.safeParse(native.data);
    if (!text.success) return null;
    const delta = native.type.endsWith('.delta');
    const messageEntityId = getMessageItemIdentity(text.data.assistantMessageID);
    const bufferedEntry = input.partText.get(messageEntityId, 'message');
    if (!delta && bufferedEntry !== undefined) {
      if (bufferedEntry.properties.sessionID !== parsed.data.sessionID) {
        input.partText.flush();
        input.partText.delete(messageEntityId);
        return stored(0, 0, liveSerialized);
      }
    }
    const buffered = bufferedEntry ?? bufferFromRow(queries, messageEntityId, sessionId, timestamp);
    if (buffered === undefined || buffered.properties.sessionID !== parsed.data.sessionID) {
      if (!delta) input.partText.flush();
      return stored(0, 0, liveSerialized);
    }
    const content = [...(buffered.properties.message.content ?? [])];
    let index: number | undefined;
    for (let partIndex = 0, seen = 0; partIndex < content.length; partIndex++) {
      if (content[partIndex]?.type !== kind) continue;
      if (seen === text.data.ordinal) {
        index = partIndex;
        break;
      }
      seen++;
    }
    const existing = index === undefined ? undefined : content[index];
    const part = {
      ...existing,
      type: kind,
      text: delta ? (existing?.text ?? '') + (text.data.delta ?? '') : (text.data.text ?? ''),
    };
    if (index === undefined) content.push(part);
    else content[index] = part;
    const next = {
      ...buffered.properties,
      message: { ...buffered.properties.message, content },
    };
    if (delta) {
      let nextBytes: number;
      if (index !== undefined && typeof existing?.text === 'string') {
        // Extending an existing string value only adds its JSON-encoded contents.
        const addedBytes = jsonStringAppendByteLength(existing.text, text.data.delta ?? '');
        const upperBound = buffered.serializedBytes + addedBytes;
        if (upperBound <= MAX_INGEST_EVENT_BYTES) {
          nextBytes = upperBound;
        } else {
          const serialized = payload('conversation.message.updated', next);
          if (!isWithinIngestEventLimit(serialized)) return null;
          nextBytes = utf8ByteLength(serialized);
        }
      } else {
        const serialized = payload('conversation.message.updated', next);
        if (!isWithinIngestEventLimit(serialized)) return null;
        nextBytes = utf8ByteLength(serialized);
      }
      // Take the cursor before the buffer change: a failed write must not keep the text.
      const cursor = queries.advanceCursor();
      input.partText.set(messageEntityId, {
        ...buffered,
        properties: next,
        timestamp,
        serializedBytes: nextBytes,
      });
      input.onBuffered?.();
      return stored(buffered.rowId, cursor, liveSerialized);
    }
    const nextPayload = payload('conversation.message.updated', next);
    if (!isWithinIngestEventLimit(nextPayload)) return null;
    if (bufferedEntry !== undefined) {
      // Write this row once from the buffered state instead of flushing it
      // and reading the just-written row back.
      input.partText.delete(messageEntityId);
      input.partText.flush();
    } else input.partText.flush();
    entityId = messageEntityId;
    type = 'conversation.message.updated';
    properties = next;
    storedPayload = nextPayload;
  } else return null;
  if (storedPayload === undefined || livePayload === undefined) return null;
  const written = queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: storedPayload,
    timestamp,
    entityId,
  });
  // This full write supersedes any warm pre-flush row for the same entity.
  input.partText.delete(entityId);
  return stored(written.id, written.cursor, livePayload);
}

function payload(name: string, data: Record<string, unknown>) {
  return JSON.stringify({ type: name, event: name, properties: data });
}

function readStoredMessage(queries: SessionEventQueries, entityId: string) {
  const previous = queries.findByEntityId(entityId);
  if (previous === null) return undefined;
  try {
    const parsed = storedConversationMessagePayloadSchema.safeParse(JSON.parse(previous.payload));

    return parsed.success ? { id: previous.id, properties: parsed.data.properties } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The stored message that streamed text extends, as a buffer entry it owns.
 *
 * A database snapshot can overtake its event stream. A completed native message
 * already owns the full text; earlier deltas must not append it again.
 */
function bufferFromRow(
  queries: SessionEventQueries,
  entityId: string,
  sessionId: string,
  timestamp: number
): BufferedMessageText | undefined {
  const previous = readStoredMessage(queries, entityId);
  if (!previous || previous.properties.message.time.completed !== undefined) return undefined;
  return {
    kind: 'message',
    rowId: previous.id,
    sessionId,
    timestamp,
    properties: previous.properties,
    serializedBytes: utf8ByteLength(payload('conversation.message.updated', previous.properties)),
  };
}
