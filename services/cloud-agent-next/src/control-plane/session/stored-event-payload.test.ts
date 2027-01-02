import { describe, expect, it } from 'vitest';
import {
  storedConversationMessagePayloadSchema,
  storedConversationMessageSchema,
  storedEventEnvelopeSchema,
  storedEventSessionId,
  storedMessageInfoSchema,
  storedMessageInfoWriteSchema,
  storedMessageUpdatedPayloadSchema,
  storedPartRemovedPayloadSchema,
  storedPartSchema,
  storedPartUpdatedPayloadSchema,
  storedPartWriteSchema,
  storedRemovalWriteSchema,
} from './stored-event-payload.js';

const kiloSessionId = 'ses_contracts';
const source = {
  version: 'v2',
  session: {
    id: kiloSessionId,
    location: { directory: '/workspace/app' },
    time: { created: 1, updated: 2 },
  },
};

const messageProperties = {
  sessionID: kiloSessionId,
  source,
  message: {
    id: 'msg_1',
    type: 'assistant',
    time: { created: 2, completed: 3 },
    content: [{ type: 'text', text: 'hello' }],
  },
};

describe('stored session event payload schemas', () => {
  it('accepts the conversation envelope written by the native event writer', () => {
    const payload = {
      type: 'conversation.message.updated',
      event: 'conversation.message.updated',
      properties: messageProperties,
    };
    expect(storedEventEnvelopeSchema.safeParse(payload).success).toBe(true);
    expect(storedConversationMessagePayloadSchema.safeParse(payload).success).toBe(true);
    // History reads the stored row without requiring the envelope event name.
    expect(
      storedConversationMessageSchema.safeParse({ properties: messageProperties }).success
    ).toBe(true);
  });

  it('keeps readers tolerant of legacy partial message and part payloads', () => {
    expect(
      storedMessageUpdatedPayloadSchema.safeParse({
        event: 'message.updated',
        properties: { info: { id: 'msg_1', role: 'assistant' } },
      }).success
    ).toBe(true);
    expect(
      storedMessageUpdatedPayloadSchema.safeParse({
        event: 'message.updated',
        properties: { info: { id: 'msg_1', role: 'assistant', sessionID: null } },
      }).success
    ).toBe(true);
    expect(
      storedPartUpdatedPayloadSchema.safeParse({
        event: 'message.part.updated',
        properties: { part: { id: 'part_1', messageID: 'msg_1' } },
      }).success
    ).toBe(true);
    expect(
      storedPartRemovedPayloadSchema.safeParse({
        event: 'message.part.removed',
        properties: { messageID: 'msg_1', partID: 'part_1' },
      }).success
    ).toBe(true);
  });

  it('rejects stored part payloads whose event literal does not match the schema', () => {
    const updatedProperties = { part: { id: 'part_1', messageID: 'msg_1' } };
    const removedProperties = { messageID: 'msg_1', partID: 'part_1' };

    expect(
      storedPartUpdatedPayloadSchema.safeParse({
        event: 'message.part.removed',
        properties: updatedProperties,
      }).success
    ).toBe(false);
    expect(
      storedPartUpdatedPayloadSchema.safeParse({
        event: 'message.updated',
        properties: updatedProperties,
      }).success
    ).toBe(false);
    expect(
      storedPartUpdatedPayloadSchema.safeParse({ properties: updatedProperties }).success
    ).toBe(false);

    expect(
      storedPartRemovedPayloadSchema.safeParse({
        event: 'message.part.updated',
        properties: removedProperties,
      }).success
    ).toBe(false);
    expect(
      storedPartRemovedPayloadSchema.safeParse({
        event: 'message.updated',
        properties: removedProperties,
      }).success
    ).toBe(false);
    expect(
      storedPartRemovedPayloadSchema.safeParse({ properties: removedProperties }).success
    ).toBe(false);
  });

  it('keeps writer validation constraints separate from reader tolerance', () => {
    expect(
      storedMessageInfoWriteSchema.safeParse({ id: 'msg_1', sessionID: kiloSessionId }).success
    ).toBe(true);
    expect(
      storedMessageInfoWriteSchema.safeParse({ id: '', sessionID: kiloSessionId }).success
    ).toBe(false);
    expect(storedMessageInfoWriteSchema.safeParse({ id: 'msg_1' }).success).toBe(false);
    expect(
      storedMessageInfoSchema.safeParse({
        id: 'msg_1',
        sessionID: kiloSessionId,
        role: 'assistant',
      }).success
    ).toBe(true);

    expect(
      storedPartWriteSchema.safeParse({
        id: 'part_1',
        messageID: 'msg_1',
        sessionID: kiloSessionId,
        type: 'text',
      }).success
    ).toBe(true);
    expect(
      storedPartWriteSchema.safeParse({
        id: 'part_1',
        messageID: '',
        sessionID: kiloSessionId,
        type: 'text',
      }).success
    ).toBe(false);
    expect(
      storedPartSchema.safeParse({
        id: 'part_1',
        messageID: 'msg_1',
        sessionID: kiloSessionId,
        type: 'text',
      }).success
    ).toBe(true);

    expect(
      storedRemovalWriteSchema.safeParse({ messageID: 'msg_1', sessionID: kiloSessionId }).success
    ).toBe(true);
    expect(
      storedRemovalWriteSchema.safeParse({
        messageID: 'msg_1',
        sessionID: kiloSessionId,
        partID: 'part_1',
      }).success
    ).toBe(true);
    expect(
      storedRemovalWriteSchema.safeParse({ messageID: '', sessionID: kiloSessionId }).success
    ).toBe(false);
    expect(storedRemovalWriteSchema.safeParse({ messageID: 'msg_1', sessionID: '' }).success).toBe(
      false
    );
    expect(storedRemovalWriteSchema.safeParse({ messageID: 'msg_1' }).success).toBe(false);
    expect(
      storedRemovalWriteSchema.safeParse({
        messageID: 'msg_1',
        sessionID: kiloSessionId,
        partID: null,
      }).success
    ).toBe(false);
    expect(
      storedRemovalWriteSchema.safeParse({
        messageID: 'msg_1',
        sessionID: kiloSessionId,
        partID: 42,
      }).success
    ).toBe(false);
  });

  it('extracts non-empty owning session ids from stored event data', () => {
    const envelope = (event: string, properties: Record<string, unknown>) =>
      JSON.stringify({ type: event, event, properties });
    expect(
      storedEventSessionId(envelope('conversation.message.updated', { sessionID: kiloSessionId }))
    ).toBe(kiloSessionId);
    expect(storedEventSessionId(envelope('message.removed', { sessionID: kiloSessionId }))).toBe(
      kiloSessionId
    );
    expect(
      storedEventSessionId(envelope('message.part.removed', { sessionID: kiloSessionId }))
    ).toBe(kiloSessionId);
    expect(
      storedEventSessionId(envelope('message.updated', { info: { sessionID: kiloSessionId } }))
    ).toBe(kiloSessionId);
    expect(
      storedEventSessionId(envelope('message.part.updated', { part: { sessionID: kiloSessionId } }))
    ).toBe(kiloSessionId);
    expect(storedEventSessionId(envelope('message.removed', { sessionID: '' }))).toBeUndefined();
    expect(
      storedEventSessionId(envelope('message.updated', { info: { sessionID: 42 } }))
    ).toBeUndefined();
    expect(storedEventSessionId('not json')).toBeUndefined();
  });
});
