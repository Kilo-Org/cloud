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
import { isWithinIngestEventLimit } from '../../shared/ingest-frame.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { SessionEventQueries } from './event-queries.js';
import type { BufferedMessageText, PartTextBuffer } from './part-text-buffer.js';
import {
  storedConversationMessagePayloadSchema,
  storedEventSessionId,
} from './stored-event-payload.js';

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
  const stored = (id: number, cursor: number): StoredEvent => ({
    id,
    execution_id: '',
    session_id: sessionId,
    stream_event_type: 'kilocode',
    payload: payload(event.type, liveProperties),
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
    if (!isWithinIngestEventLimit(payload(type, properties))) return null;
    input.partText.flush();
  } else if (type === 'conversation.message.updated') {
    const parsed = kilo2ConversationMessageSchema.safeParse(properties);
    if (!parsed.success) return null;
    entityId = getMessageItemIdentity(parsed.data.message.id);
    const buffered = input.partText.get(entityId, 'message');
    if (buffered && conflictsWithOwner(buffered.properties.sessionID, parsed.data.sessionID)) {
      return null;
    }
    const previous = queries.findByEntityId(entityId);
    if (
      previous !== null &&
      conflictsWithOwner(storedEventSessionId(previous.payload), parsed.data.sessionID)
    ) {
      return null;
    }
    properties = parsed.data;
    liveProperties = publicEventProperties({ ...event, properties: parsed.data });
    if (!parsed.data.parentID) {
      const priorProperties = previous === null ? undefined : parseStoredMessage(previous.payload);
      const parentID =
        priorProperties?.sessionID === parsed.data.sessionID ? priorProperties.parentID : undefined;
      properties = { ...parsed.data, parentID: parentID || undefined };
      if (
        parentID &&
        parsed.data.message.type === 'assistant' &&
        priorProperties?.message.type === 'assistant'
      ) {
        liveProperties = { ...liveProperties, parentID };
      }
    }
    if (
      !isWithinIngestEventLimit(payload(type, properties)) ||
      !isWithinIngestEventLimit(payload(event.type, liveProperties))
    )
      return null;
    input.partText.flush();
  } else if (type === 'conversation.event') {
    const parsed = kilo2ConversationEventSchema.safeParse(properties);
    if (!parsed.success) return null;
    properties = parsed.data;
    liveProperties = publicEventProperties({ ...event, properties: parsed.data });
    if (!isWithinIngestEventLimit(payload(type, liveProperties))) return null;
    const native = parsed.data.event;
    const kind = native.type.startsWith('session.text.')
      ? 'text'
      : native.type.startsWith('session.reasoning.')
        ? 'reasoning'
        : undefined;
    // Other native events are live only and touch no row.
    if (!kind) return stored(0, 0);
    const text = textEventSchema.safeParse(native.data);
    if (!text.success) return null;
    const delta = native.type.endsWith('.delta');
    const messageEntityId = getMessageItemIdentity(text.data.assistantMessageID);
    const bufferedEntry = input.partText.get(messageEntityId, 'message');
    if (!delta && bufferedEntry !== undefined) {
      if (bufferedEntry.properties.sessionID !== parsed.data.sessionID) {
        input.partText.flush();
        input.partText.delete(messageEntityId);
        return stored(0, 0);
      }
    }
    const buffered = bufferedEntry ?? bufferFromRow(queries, messageEntityId, sessionId, timestamp);
    if (buffered === undefined || buffered.properties.sessionID !== parsed.data.sessionID) {
      if (!delta) input.partText.flush();
      return stored(0, 0);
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
    if (!isWithinIngestEventLimit(payload('conversation.message.updated', next))) return null;
    if (delta) {
      // Take the cursor before the buffer change: a failed write must not keep the text.
      const cursor = queries.advanceCursor();
      input.partText.set(messageEntityId, { ...buffered, properties: next, timestamp });
      input.onBuffered?.();
      return stored(buffered.rowId, cursor);
    }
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
  const written = queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: payload(type, properties),
    timestamp,
    entityId,
  });
  // This full write supersedes any warm pre-flush row for the same entity.
  input.partText.delete(entityId);
  return stored(written.id, written.cursor);
}

function payload(name: string, data: Record<string, unknown>) {
  return JSON.stringify({ type: name, event: name, properties: data });
}

function conflictsWithOwner(owner: unknown, sessionId: string): boolean {
  return typeof owner === 'string' && owner.length > 0 && owner !== sessionId;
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
