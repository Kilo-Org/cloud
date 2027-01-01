import { utf8ByteLength } from '@kilocode/app-shared/cloud-agent';
import { autoCommitRecordSchema } from '@kilocode/worker-utils/cloud-agent-commits';
import { getMessageItemIdentity } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import {
  autocommitEntityId,
  publicEventProperties,
  type SandboxControlSessionEventInput,
} from '../../sandbox-session/sandbox-control-event.js';
import {
  isWithinIngestEventLimit,
  jsonStringAppendByteLength,
  MAX_INGEST_EVENT_BYTES,
  slimPersistedKilocodeEvent,
} from '../../shared/ingest-frame.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { SessionEventQueries } from './event-queries.js';
import { persistConversationEvent } from './conversation-events.js';
import type { PartTextBuffer } from './part-text-buffer.js';
import {
  storedEventEnvelopeSchema,
  storedEventSessionId,
  storedMessageInfoWriteSchema as infoSchema,
  storedPartWriteSchema as partSchema,
  storedRemovalWriteSchema as removalSchema,
} from './stored-event-payload.js';

const record = z.record(z.string(), z.unknown());
const deltaSchema = z.object({
  messageID: z.string(),
  sessionID: z.string(),
  partID: z.string(),
  field: z.literal('text'),
  delta: z.string(),
});
const sessionSchema = z.object({ id: z.string().min(1) }).passthrough();
const createdSchema = z.object({ time: z.object({ created: z.number().finite() }) });
const persistedNames = new Set([
  'session.error',
  'session.idle',
  'session.turn.close',
  'question.asked',
  'question.replied',
  'question.rejected',
  'permission.asked',
  'permission.replied',
]);

function hasOwner(owner: unknown): boolean {
  return typeof owner === 'string' && owner.length > 0;
}

function conflictsWithOwner(owner: unknown, sessionId: string): boolean {
  return hasOwner(owner) && owner !== sessionId;
}

function partSessionId(part: Record<string, unknown>): unknown {
  return part.sessionID;
}

function hasConflictingMessagePartOwner(
  queries: SessionEventQueries,
  partText: PartTextBuffer,
  messageId: string,
  sessionId: string
): boolean {
  if (partText.partSessionIds(messageId).some(owner => conflictsWithOwner(owner, sessionId))) {
    return true;
  }
  return queries
    .findPayloadsByEntityPrefix(`part/${messageId}/`)
    .some(payload => conflictsWithOwner(storedEventSessionId(payload), sessionId));
}

export const nativeEventPayloadSchema = storedEventEnvelopeSchema;

function slimPartUpdatedPayloadBytes(part: Record<string, unknown>, text: string): number {
  return utf8ByteLength(
    JSON.stringify(
      slimPersistedKilocodeEvent({
        type: 'message.part.updated',
        event: 'message.part.updated',
        properties: { part: { ...part, text } },
      })
    )
  );
}

export function readNativeEventPayload(payload: string) {
  try {
    return nativeEventPayloadSchema.safeParse(JSON.parse(payload)).data;
  } catch {
    return undefined;
  }
}

export function persistSessionEvent(input: {
  sessionId: string;
  event: SandboxControlSessionEventInput;
  queries: SessionEventQueries;
  partText: PartTextBuffer;
  rootKiloSessionId?: string;
  seed?: boolean;
  /**
   * Called when the event only extends the in-memory text buffer: the returned row id names
   * the stored part, but its text is not durable yet, so a feed waiter must coalesce it.
   */
  onBuffered?: () => void;
}): StoredEvent | null {
  if (input.event.type.startsWith('conversation.')) return persistConversationEvent(input);
  const { queries, seed = false } = input;
  let type = input.event.type;
  let liveProperties = publicEventProperties(input.event);
  let properties = liveProperties;
  let entityId: string | undefined;
  let unique = seed;
  let timestamp =
    input.event.timestamp === undefined ? Date.now() : Date.parse(input.event.timestamp);
  if (!Number.isFinite(timestamp)) timestamp = Date.now();
  const serializeLive = () =>
    JSON.stringify({
      type: input.event.type,
      event: input.event.type,
      properties: liveProperties,
    });
  const serializeSlim = (eventType: string, eventProperties: Record<string, unknown>) =>
    JSON.stringify(
      slimPersistedKilocodeEvent({
        type: eventType,
        event: eventType,
        properties: eventProperties,
      })
    );
  let liveSource = liveProperties;
  let liveSerialized = serializeLive();
  let liveFits = isWithinIngestEventLimit(liveSerialized);
  let slimCache:
    | { type: string; source: Record<string, unknown>; payload: string; fits: boolean }
    | undefined;
  const slimPayload = () => {
    if (slimCache?.type !== type || slimCache.source !== properties) {
      const payload = serializeSlim(type, properties);
      slimCache = { type, source: properties, payload, fits: isWithinIngestEventLimit(payload) };
    }
    return slimCache;
  };
  if (!liveFits && !slimPayload().fits) return null;
  const flushIfNotDelta = () => {
    // Every other event sees, and is ordered after, the text streamed before it.
    if (input.event.type !== 'message.part.delta') input.partText.flush();
  };
  const livePayload = (): string | null => {
    if (liveSource !== liveProperties) {
      liveSerialized = serializeLive();
      liveFits = isWithinIngestEventLimit(liveSerialized);
      liveSource = liveProperties;
    }
    if (liveFits) return liveSerialized;
    const slimmed = slimPayload();
    return slimmed.fits ? slimmed.payload : null;
  };
  const stored = (
    id: number,
    cursor: number,
    payload: string | null = livePayload()
  ): StoredEvent | null => {
    if (payload === null) return null;
    return {
      id,
      execution_id: '',
      session_id: input.sessionId,
      stream_event_type: 'kilocode',
      payload,
      timestamp,
      ...(id === 0 ? {} : { mutation_cursor: cursor }),
    };
  };
  // A payload this store cannot key is still a valid live event; deliver it unpersisted.
  const liveOnly = () => {
    flushIfNotDelta();
    return stored(0, 0);
  };

  if (type === 'message.updated') {
    const parsed = infoSchema.safeParse(properties.info);
    if (!parsed.success) return liveOnly();
    entityId = getMessageItemIdentity(parsed.data.id);
    const previous = queries.findByEntityId(entityId);
    const previousOwner = previous === null ? undefined : storedEventSessionId(previous.payload);
    if (conflictsWithOwner(previousOwner, parsed.data.sessionID)) {
      return null;
    }
    const bufferedMessage = input.partText.get(entityId, 'message');
    const bufferedMessageOwner = bufferedMessage?.properties.sessionID;
    if (conflictsWithOwner(bufferedMessageOwner, parsed.data.sessionID)) {
      return null;
    }
    if (
      !hasOwner(previousOwner) &&
      !hasOwner(bufferedMessageOwner) &&
      hasConflictingMessagePartOwner(queries, input.partText, parsed.data.id, parsed.data.sessionID)
    ) {
      return null;
    }
    const created = createdSchema.safeParse(parsed.data);
    if (!created.success && previous !== null) {
      const prior = createdSchema.safeParse(
        readNativeEventPayload(previous.payload)?.properties.info
      );
      const time = record.safeParse(parsed.data.time);
      if (prior.success)
        properties = {
          ...properties,
          info: {
            ...parsed.data,
            time: { ...(time.success ? time.data : {}), created: prior.data.time.created },
          },
        };
    }
  } else if (type === 'message.part.updated') {
    const parsed = partSchema.safeParse(properties.part);
    if (!parsed.success) return liveOnly();
    entityId = `part/${parsed.data.messageID}/${parsed.data.id}`;
    const parentEntityId = getMessageItemIdentity(parsed.data.messageID);
    const bufferedParent = input.partText.get(parentEntityId, 'message');
    const bufferedParentOwner = bufferedParent?.properties.sessionID;
    if (conflictsWithOwner(bufferedParentOwner, parsed.data.sessionID)) {
      return null;
    }
    const parent = queries.findByEntityId(parentEntityId);
    const parentOwner = parent === null ? undefined : storedEventSessionId(parent.payload);
    if (conflictsWithOwner(parentOwner, parsed.data.sessionID)) {
      return null;
    }
    const bufferedPart = input.partText.get(entityId, 'part');
    const bufferedPartOwner =
      bufferedPart === undefined ? undefined : partSessionId(bufferedPart.part);
    if (conflictsWithOwner(bufferedPartOwner, parsed.data.sessionID)) {
      return null;
    }
    const previous = queries.findByEntityId(entityId);
    const previousOwner = previous === null ? undefined : storedEventSessionId(previous.payload);
    if (conflictsWithOwner(previousOwner, parsed.data.sessionID)) {
      return null;
    }
    if (
      !hasOwner(bufferedParentOwner) &&
      !hasOwner(parentOwner) &&
      !hasOwner(bufferedPartOwner) &&
      !hasOwner(previousOwner) &&
      hasConflictingMessagePartOwner(
        queries,
        input.partText,
        parsed.data.messageID,
        parsed.data.sessionID
      )
    ) {
      return null;
    }
    if (
      (parsed.data.type === 'text' || parsed.data.type === 'reasoning') &&
      parsed.data.text === undefined
    ) {
      if (
        bufferedPart !== undefined &&
        typeof bufferedPart.text === 'string' &&
        partSessionId(bufferedPart.part) === parsed.data.sessionID
      ) {
        properties = { ...properties, part: { ...parsed.data, text: bufferedPart.text } };
      } else if (previous !== null) {
        const prior = partSchema.safeParse(
          readNativeEventPayload(previous.payload)?.properties.part
        );
        if (
          prior.success &&
          prior.data.sessionID === parsed.data.sessionID &&
          typeof prior.data.text === 'string'
        ) {
          properties = { ...properties, part: { ...parsed.data, text: prior.data.text } };
        }
      }
    }
  } else if (type === 'message.part.delta') {
    const parsed = deltaSchema.safeParse(properties);
    if (!parsed.success) return liveOnly();
    entityId = `part/${parsed.data.messageID}/${parsed.data.partID}`;
    let buffered = input.partText.get(entityId, 'part');
    if (buffered === undefined) {
      const parentEntityId = getMessageItemIdentity(parsed.data.messageID);
      const bufferedParent = input.partText.get(parentEntityId, 'message');
      const bufferedParentOwner = bufferedParent?.properties.sessionID;
      if (conflictsWithOwner(bufferedParentOwner, parsed.data.sessionID)) {
        return null;
      }
      const parent = queries.findByEntityId(parentEntityId);
      const parentOwner = parent === null ? undefined : storedEventSessionId(parent.payload);
      if (conflictsWithOwner(parentOwner, parsed.data.sessionID)) {
        return null;
      }
      const previous = queries.findByEntityId(entityId);
      const previousOwner = previous === null ? undefined : storedEventSessionId(previous.payload);
      if (conflictsWithOwner(previousOwner, parsed.data.sessionID)) {
        return null;
      }
      const priorPayload = previous === null ? undefined : readNativeEventPayload(previous.payload);
      if (priorPayload?.type === 'message.part.removed') return null;
      const prior = partSchema.safeParse(priorPayload?.properties.part);
      if (previous !== null && prior.success) {
        const text = typeof prior.data.text === 'string' ? prior.data.text : '';
        buffered = {
          kind: 'part',
          rowId: previous.id,
          sessionId: input.sessionId,
          part: prior.data,
          text,
          serializedBytes: slimPartUpdatedPayloadBytes(prior.data, text),
          timestamp,
        };
      }
      if (
        buffered === undefined &&
        !hasOwner(bufferedParentOwner) &&
        !hasOwner(parentOwner) &&
        !hasOwner(previousOwner) &&
        hasConflictingMessagePartOwner(
          queries,
          input.partText,
          parsed.data.messageID,
          parsed.data.sessionID
        )
      ) {
        return null;
      }
    }
    if (buffered !== undefined) {
      if (buffered.part.sessionID !== parsed.data.sessionID) return null;
      const nextText = buffered.text + parsed.data.delta;
      const nextBytes =
        (buffered.serializedBytes ?? slimPartUpdatedPayloadBytes(buffered.part, buffered.text)) +
        jsonStringAppendByteLength(buffered.text, parsed.data.delta);
      if (nextBytes > MAX_INGEST_EVENT_BYTES || livePayload() === null) return null;
      // Take the cursor before the in-memory append: a failed write must not keep the text.
      const cursor = queries.advanceCursor();
      input.partText.set(entityId, {
        ...buffered,
        text: nextText,
        serializedBytes: nextBytes,
        timestamp,
      });
      input.onBuffered?.();
      // The delta live payload was already validated above and is unchanged by buffering.
      return stored(buffered.rowId, cursor);
    }
    // No stored part to extend: store this text now so the delta has a row.
    type = 'message.part.updated';
    properties = {
      part: {
        id: parsed.data.partID,
        sessionID: parsed.data.sessionID,
        messageID: parsed.data.messageID,
        type: 'text',
        text: parsed.data.delta,
      },
    };
  } else if (type === 'message.removed' || type === 'message.part.removed') {
    const parsed = removalSchema.safeParse(properties);
    if (!parsed.success || (type === 'message.part.removed' && parsed.data.partID === undefined))
      return liveOnly();
    entityId =
      type === 'message.removed'
        ? getMessageItemIdentity(parsed.data.messageID)
        : `part/${parsed.data.messageID}/${parsed.data.partID}`;
    const previous = queries.findByEntityId(entityId);
    const previousOwner = previous === null ? undefined : storedEventSessionId(previous.payload);
    if (conflictsWithOwner(previousOwner, parsed.data.sessionID)) {
      return null;
    }
    if (type === 'message.part.removed') {
      const parentEntityId = getMessageItemIdentity(parsed.data.messageID);
      const bufferedParent = input.partText.get(parentEntityId, 'message');
      const bufferedParentOwner = bufferedParent?.properties.sessionID;
      if (conflictsWithOwner(bufferedParentOwner, parsed.data.sessionID)) {
        return null;
      }
      const parent = queries.findByEntityId(parentEntityId);
      const parentOwner = parent === null ? undefined : storedEventSessionId(parent.payload);
      if (conflictsWithOwner(parentOwner, parsed.data.sessionID)) {
        return null;
      }
      const bufferedPart = input.partText.get(entityId, 'part');
      const bufferedPartOwner =
        bufferedPart === undefined ? undefined : partSessionId(bufferedPart.part);
      if (conflictsWithOwner(bufferedPartOwner, parsed.data.sessionID)) {
        return null;
      }
      if (
        !hasOwner(previousOwner) &&
        !hasOwner(bufferedParentOwner) &&
        !hasOwner(parentOwner) &&
        !hasOwner(bufferedPartOwner) &&
        hasConflictingMessagePartOwner(
          queries,
          input.partText,
          parsed.data.messageID,
          parsed.data.sessionID
        )
      ) {
        return null;
      }
    } else {
      const bufferedMessage = input.partText.get(entityId, 'message');
      const bufferedMessageOwner = bufferedMessage?.properties.sessionID;
      if (conflictsWithOwner(bufferedMessageOwner, parsed.data.sessionID)) {
        return null;
      }
      if (
        !hasOwner(previousOwner) &&
        !hasOwner(bufferedMessageOwner) &&
        hasConflictingMessagePartOwner(
          queries,
          input.partText,
          parsed.data.messageID,
          parsed.data.sessionID
        )
      ) {
        return null;
      }
    }
  } else if (type === 'session.created' || type === 'session.updated') {
    const parsed = sessionSchema.safeParse(properties.info);
    if (!parsed.success) return liveOnly();
    entityId = `session/${parsed.data.id}`;
    const info: Record<string, unknown> = { ...parsed.data };
    const previous = queries.findByEntityId(entityId);
    if (previous !== null) {
      const priorInfo = record.safeParse(readNativeEventPayload(previous.payload)?.properties.info);
      const priorParentID = priorInfo.success ? priorInfo.data.parentID : undefined;
      if (typeof priorParentID === 'string' && priorParentID.length > 0) {
        info.parentID = priorParentID;
      } else if (seed || type !== 'session.created') {
        delete info.parentID;
      }
    }
    if (
      parsed.data.id === input.rootKiloSessionId ||
      (typeof info.parentID === 'string' && info.parentID === parsed.data.id)
    ) {
      delete info.parentID;
    }
    properties = { ...properties, info };
    liveProperties = properties;
  } else if (type === 'session.status') {
    const parsed = z
      .object({ sessionID: z.string(), status: z.object({ type: z.string() }).passthrough() })
      .safeParse(properties);
    if (!parsed.success) return liveOnly();
    entityId = `status/${parsed.data.sessionID}`;
  } else if (type === 'autocommit_completed') {
    const commit =
      properties.skipped === true ? undefined : autoCommitRecordSchema.safeParse(properties);
    if (commit?.success) {
      entityId = `commit/${commit.data.commitHash}`;
      properties = { ...properties, ...commit.data };
      timestamp = Date.parse(commit.data.committedAt);
      unique = true;
    } else if (typeof properties.messageId === 'string') {
      entityId = autocommitEntityId(properties.messageId, properties.repository);
    }
  }

  flushIfNotDelta();
  if (entityId === undefined && !persistedNames.has(type)) return stored(0, 0);
  const persisted = slimPayload();
  if (!persisted.fits) return null;
  if (livePayload() === null) return null;
  const params = {
    executionId: '',
    sessionId: input.sessionId,
    streamEventType: 'kilocode',
    payload: persisted.payload,
    timestamp,
  };
  const written =
    entityId === undefined
      ? queries.insertWithCursor(params)
      : unique
        ? queries.insertUniqueWithCursor({ ...params, entityId })
        : queries.upsertWithCursor({ ...params, entityId });
  if (entityId !== undefined) {
    // Full, replacement, or removal writes supersede any warm buffered row.
    input.partText.delete(entityId);
  }
  return written === null ? null : stored(written.id, written.cursor);
}
