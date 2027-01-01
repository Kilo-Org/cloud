import { z } from 'zod';
import {
  kilo2ConversationMessageSchema,
  type Kilo2ConversationMessage,
} from '@kilocode/session-ingest-contracts';

const record = z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value)
);

/**
 * Envelope written to every persisted `events.payload` row. Readers parse the
 * stored shape through this single definition so a key cannot drift from the
 * rows writers produce.
 */
export const storedEventEnvelopeSchema = z.object({
  type: z.string(),
  event: z.string(),
  properties: record,
});

// Native v2 conversation messages (`conversation.message.updated`). The message
// body is owned by the ingest contract; the stored envelope key is shared by
// writers and readers.
const conversationMessageFields = {
  properties: kilo2ConversationMessageSchema,
};

/** Stored native conversation message row, as read by session history. */
export const storedConversationMessageSchema = z.object(conversationMessageFields);

/** Stored `conversation.message.updated` payload, as written and read by id lookups. */
export const storedConversationMessagePayloadSchema = z.object({
  event: z.literal('conversation.message.updated'),
  ...conversationMessageFields,
});

/**
 * Parse one stored `conversation.message.updated` row payload. Readers call this
 * once per row: the envelope and the conversation message share one schema pass.
 */
export function parseStoredConversationMessagePayload(
  payload: string
): Kilo2ConversationMessage | undefined {
  try {
    const parsed = storedConversationMessagePayloadSchema.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data.properties : undefined;
  } catch {
    return undefined;
  }
}

// v1 `message.updated` info. Readers stay tolerant of partial legacy payloads;
// writers apply the stricter id/session constraints through the write schema.
const storedMessageInfoFields = {
  id: z.string(),
  sessionID: z.string(),
  // Writers do not validate role; readers narrow it to the roles they accept.
  role: z.unknown(),
};

/** Reader-tolerant v1 assistant `message.updated` info, used for callback answers. */
export const storedAssistantMessageInfoSchema = z
  .object({
    id: storedMessageInfoFields.id,
    // Legacy rows may carry a stale or non-string `sessionID`; answer readers
    // never consume it, so leave it unvalidated.
    sessionID: z.unknown().optional(),
    role: z.literal('assistant'),
  })
  .passthrough();

/** Full v1 `message.updated` info, as read by session history. */
export const storedMessageInfoSchema = z
  .object({
    ...storedMessageInfoFields,
    id: storedMessageInfoFields.id.min(1).max(256),
    role: z.enum(['user', 'assistant']),
  })
  .passthrough();

/** Validation applied when persisting native `message.updated` events. */
export const storedMessageInfoWriteSchema = z
  .object({
    ...storedMessageInfoFields,
    id: storedMessageInfoFields.id.min(1).max(256),
    sessionID: storedMessageInfoFields.sessionID.min(1),
    role: storedMessageInfoFields.role.optional(),
  })
  .passthrough();

/** Stored v1 `message.updated` payload, as read for assistant answers. */
export const storedMessageUpdatedPayloadSchema = z
  .object({
    event: z.literal('message.updated'),
    properties: z.object({ info: storedAssistantMessageInfoSchema }).passthrough(),
  })
  .passthrough();

// v1 `message.part.updated` part property. Answer readers only need the part
// identity, while history and persistence validate the full stored shape.
const storedPartFields = {
  id: z.string(),
  messageID: z.string(),
  sessionID: z.string(),
  type: z.string(),
};

/** Identity fields of a stored v1 part, tolerant of partial legacy rows. */
export const storedPartIdentitySchema = z
  .object({
    id: storedPartFields.id,
    messageID: storedPartFields.messageID,
  })
  .passthrough();

/** Full stored v1 part, as read by session history. */
export const storedPartSchema = z
  .object({
    ...storedPartFields,
    id: storedPartFields.id.min(1).max(256),
  })
  .passthrough();

/** Validation applied when persisting native `message.part.updated` events. */
export const storedPartWriteSchema = z
  .object({
    ...storedPartFields,
    id: storedPartFields.id.min(1).max(256),
    messageID: storedPartFields.messageID.min(1).max(256),
    sessionID: storedPartFields.sessionID.min(1),
  })
  .passthrough();

/** Stored v1 `message.part.updated` payload, as read for assistant answers. */
export const storedPartUpdatedPayloadSchema = z
  .object({
    event: z.literal('message.part.updated'),
    properties: z.object({ part: storedPartIdentitySchema }).passthrough(),
  })
  .passthrough();

// v1 `message.part.removed` properties.
const storedPartRemovedFields = {
  messageID: z.string(),
  sessionID: z.string(),
  partID: z.string(),
};

/** Stored v1 `message.part.removed` payload, tolerant of partial legacy rows. */
export const storedPartRemovedPayloadSchema = z
  .object({
    event: z.literal('message.part.removed'),
    properties: z
      .object({
        messageID: storedPartRemovedFields.messageID,
        partID: storedPartRemovedFields.partID,
      })
      .passthrough(),
  })
  .passthrough();

/** Validation applied when persisting native removal events. */
export const storedRemovalWriteSchema = z.object({
  messageID: storedPartRemovedFields.messageID.min(1),
  sessionID: storedPartRemovedFields.sessionID.min(1),
  partID: storedPartRemovedFields.partID.optional(),
});
