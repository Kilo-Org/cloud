import { z } from 'zod';
import { jsonStringUtf8ByteLength, utf8ByteLength } from '@kilocode/app-shared/cloud-agent';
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
  isWithinIngestEventLimit,
  jsonStringAppendByteLength,
  MAX_INGEST_EVENT_BYTES,
} from '../../shared/ingest-frame.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { SessionEventQueries } from './event-queries.js';
import type { BufferedMessageText, PartTextBuffer } from './part-text-buffer.js';
import {
  storedConversationMessagePayloadSchema,
  storedEventSessionId,
} from './stored-event-payload.js';
import { conflictsWithOwner, hasConflictingMessagePartOwner, hasOwner } from './session-owner.js';

const textEventSchema = z.object({
  assistantMessageID: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH),
  ordinal: z.number().int().nonnegative(),
  delta: z.string().optional(),
  text: z.string().optional(),
});

type SerializedEnvelope = {
  name: string;
  data: Record<string, unknown>;
  serialized: string;
  fits: boolean;
};

type ConversationMessage = BufferedMessageText['properties']['message'];
type ConversationPart = NonNullable<ConversationMessage['content']>[number];

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * Exact UTF-8 JSON growth of appending `delta` to the streamed part of a
 * `conversation.message.updated` envelope, including adding the part, its text
 * field, or the message content array when initially absent.
 */
function incrementalMessageDeltaBytes(
  message: ConversationMessage,
  kind: 'text' | 'reasoning',
  ordinal: number,
  delta: string
): { bytes: number; index: number | undefined; existing: ConversationPart | undefined } {
  const content = message.content;
  let index: number | undefined;
  if (Array.isArray(content)) {
    for (let partIndex = 0, seen = 0; partIndex < content.length; partIndex++) {
      if (content[partIndex]?.type !== kind) continue;
      if (seen === ordinal) {
        index = partIndex;
        break;
      }
      seen++;
    }
  }
  const existing = Array.isArray(content) && index !== undefined ? content[index] : undefined;
  if (existing !== undefined) {
    if (typeof existing.text === 'string') {
      return { bytes: jsonStringAppendByteLength(existing.text, delta), index, existing };
    }
    const record = existing as Record<string, unknown>;
    const hasOtherSerializableProperty = Object.keys(record).some(
      key => key !== 'text' && !isJsonOmitted(record[key])
    );
    return {
      bytes: (hasOtherSerializableProperty ? 1 : 0) + 7 + jsonStringUtf8ByteLength(delta),
      index,
      existing,
    };
  }
  // A new part is `{"type":<kind>,"text":<delta>}`.
  const partBytes = 17 + jsonStringUtf8ByteLength(kind) + jsonStringUtf8ByteLength(delta);
  if (Array.isArray(content)) {
    return {
      bytes: (content.length > 0 ? 1 : 0) + partBytes,
      index,
      existing,
    };
  }
  const record = message as Record<string, unknown>;
  const hasOtherSerializableProperty = Object.keys(record).some(
    key => key !== 'content' && !isJsonOmitted(record[key])
  );
  // Insert `"content":[<part>]` into the message object.
  return {
    bytes: (hasOtherSerializableProperty ? 1 : 0) + 10 + 2 + partBytes,
    index,
    existing,
  };
}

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
  const envelopes: SerializedEnvelope[] = [];
  const envelope = (name: string, data: Record<string, unknown>): SerializedEnvelope => {
    const cached = envelopes.find(entry => entry.name === name && entry.data === data);
    if (cached !== undefined) return cached;
    const serialized = payload(name, data);
    const entry = {
      name,
      data,
      serialized,
      fits: isWithinIngestEventLimit(serialized),
    };
    envelopes.push(entry);
    return entry;
  };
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
    if (!envelope(type, properties).fits) return null;
    input.partText.flush();
  } else if (type === 'conversation.message.updated') {
    const parsed = kilo2ConversationMessageSchema.safeParse(properties);
    if (!parsed.success) return null;
    entityId = getMessageItemIdentity(parsed.data.message.id);
    const buffered = input.partText.get(entityId, 'message');
    const bufferedOwner = buffered?.properties.sessionID;
    if (buffered && conflictsWithOwner(bufferedOwner, parsed.data.sessionID)) {
      return null;
    }
    const previous = queries.findByEntityId(entityId);
    const previousOwner = previous === null ? undefined : storedEventSessionId(previous.payload);
    if (previous !== null && conflictsWithOwner(previousOwner, parsed.data.sessionID)) {
      return null;
    }
    if (
      !hasOwner(bufferedOwner) &&
      !hasOwner(previousOwner) &&
      hasConflictingMessagePartOwner(
        queries,
        input.partText,
        parsed.data.message.id,
        parsed.data.sessionID
      )
    ) {
      return null;
    }
    properties = parsed.data;
    liveProperties = publicEventProperties({ ...event, properties: parsed.data });
    if (!parsed.data.parentID) {
      const priorProperties = previous === null ? undefined : parseStoredMessage(previous.payload);
      const parentID =
        priorProperties?.sessionID === parsed.data.sessionID ? priorProperties.parentID : undefined;
      if (parentID) properties = { ...parsed.data, parentID };
      else if (parsed.data.parentID !== undefined) {
        properties = { ...parsed.data, parentID: undefined };
      }
      if (
        parentID &&
        parsed.data.message.type === 'assistant' &&
        priorProperties?.message.type === 'assistant'
      ) {
        liveProperties =
          liveProperties === parsed.data ? properties : { ...liveProperties, parentID };
      }
    }
    if (!envelope(type, properties).fits) return null;
    if (!envelope(event.type, liveProperties).fits) return null;
    input.partText.flush();
  } else if (type === 'conversation.event') {
    const parsed = kilo2ConversationEventSchema.safeParse(properties);
    if (!parsed.success) return null;
    properties = parsed.data;
    liveProperties = publicEventProperties({ ...event, properties: parsed.data });
    const live = envelope(type, liveProperties);
    if (!live.fits) return null;
    const native = parsed.data.event;
    const kind = native.type.startsWith('session.text.')
      ? 'text'
      : native.type.startsWith('session.reasoning.')
        ? 'reasoning'
        : undefined;
    // Other native events are live only and touch no row.
    if (!kind) return stored(0, 0, live.serialized);
    const text = textEventSchema.safeParse(native.data);
    if (!text.success) return null;
    const delta = native.type.endsWith('.delta');
    const messageEntityId = getMessageItemIdentity(text.data.assistantMessageID);
    const bufferedEntry = input.partText.get(messageEntityId, 'message');
    if (!delta && bufferedEntry !== undefined) {
      if (bufferedEntry.properties.sessionID !== parsed.data.sessionID) {
        input.partText.flush();
        input.partText.delete(messageEntityId);
        return stored(0, 0, live.serialized);
      }
    }
    const buffered = bufferedEntry ?? bufferFromRow(queries, messageEntityId, sessionId, timestamp);
    if (buffered === undefined || buffered.properties.sessionID !== parsed.data.sessionID) {
      if (!delta) input.partText.flush();
      return stored(0, 0, live.serialized);
    }
    if (delta) {
      const deltaText = text.data.delta ?? '';
      const growth = incrementalMessageDeltaBytes(
        buffered.properties.message,
        kind,
        text.data.ordinal,
        deltaText
      );
      const baseBytes =
        buffered.serializedBytes ??
        utf8ByteLength(payload('conversation.message.updated', buffered.properties));
      const nextBytes = baseBytes + growth.bytes;
      if (nextBytes > MAX_INGEST_EVENT_BYTES) return null;
      const content = [...(buffered.properties.message.content ?? [])];
      const part = {
        ...growth.existing,
        type: kind,
        text: (growth.existing?.text ?? '') + deltaText,
      };
      if (growth.index === undefined) content.push(part);
      else content[growth.index] = part;
      const next = {
        ...buffered.properties,
        message: { ...buffered.properties.message, content },
      };
      // Take the cursor before the buffer change: a failed write must not keep the text.
      const cursor = queries.advanceCursor();
      input.partText.set(messageEntityId, {
        ...buffered,
        properties: next,
        serializedBytes: nextBytes,
        timestamp,
      });
      input.onBuffered?.();
      return stored(buffered.rowId, cursor, live.serialized);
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
      text: text.data.text ?? '',
    };
    if (index === undefined) content.push(part);
    else content[index] = part;
    const next = {
      ...buffered.properties,
      message: { ...buffered.properties.message, content },
    };
    if (!envelope('conversation.message.updated', next).fits) return null;
    if (bufferedEntry !== undefined) {
      // Write this row once from the buffered state instead of flushing it
      // and reading the just-written row back.
      input.partText.delete(messageEntityId);
      input.partText.flush();
    } else input.partText.flush();
    entityId = messageEntityId;
    type = 'conversation.message.updated';
    properties = next;
  } else return null;
  const persisted = envelope(type, properties);
  if (!persisted.fits) return null;
  const written = queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: persisted.serialized,
    timestamp,
    entityId,
  });
  // This full write supersedes any warm pre-flush row for the same entity.
  input.partText.delete(entityId);
  return stored(written.id, written.cursor, envelope(event.type, liveProperties).serialized);
}

function payload(name: string, data: Record<string, unknown>) {
  return JSON.stringify({ type: name, event: name, properties: data });
}

function parseStoredMessage(payload: string) {
  try {
    const parsed = storedConversationMessagePayloadSchema.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data.properties : undefined;
  } catch {
    return undefined;
  }
}

function readStoredMessage(queries: SessionEventQueries, entityId: string) {
  const previous = queries.findByEntityId(entityId);
  if (previous === null) return undefined;
  const properties = parseStoredMessage(previous.payload);
  return properties ? { id: previous.id, properties } : undefined;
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
  };
}
