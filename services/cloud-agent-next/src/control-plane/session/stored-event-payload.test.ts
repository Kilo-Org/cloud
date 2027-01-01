import { describe, expect, it } from 'vitest';
import {
  kilo2ConversationMessageSchema,
  kilo2EventSchema,
  kilo2PermissionSchema,
} from '@kilocode/session-ingest-contracts';
import {
  storedConversationMessagePayloadSchema,
  storedConversationMessageSchema,
  storedEventEnvelopeSchema,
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
  it('preserves opaque conversation object references instead of cloning them', () => {
    const input = { command: 'pwd', nested: { flag: true } };
    const metadata = { key: 'value' };
    const parsedMessage = kilo2ConversationMessageSchema.parse({
      ...messageProperties,
      message: {
        ...messageProperties.message,
        content: [
          {
            type: 'tool',
            id: 'call_1',
            name: 'shell',
            state: { status: 'completed', input, metadata },
          },
        ],
      },
    });
    const state = parsedMessage.message.content?.[0]?.state;
    expect(state?.input).toBe(input);
    expect(state?.metadata).toBe(metadata);

    const permissionMetadata = { scope: 'read' };
    expect(
      kilo2PermissionSchema.parse({
        id: 'perm_1',
        sessionID: kiloSessionId,
        action: 'read',
        resources: ['/workspace/app'],
        metadata: permissionMetadata,
      }).metadata
    ).toBe(permissionMetadata);

    const eventData = { sessionID: kiloSessionId, value: { nested: true } };
    expect(
      kilo2EventSchema.parse({ id: 'evt_1', type: 'session.tool.called', data: eventData }).data
    ).toBe(eventData);

    const properties = { sessionID: kiloSessionId, custom: { nested: true } };
    const envelope = storedEventEnvelopeSchema.parse({
      type: 'conversation.message.updated',
      event: 'conversation.message.updated',
      properties,
    });
    expect(envelope.properties).toBe(properties);
  });

  it('rejects non-object values in opaque conversation fields', () => {
    const withState = (state: Record<string, unknown>) => ({
      ...messageProperties,
      message: {
        ...messageProperties.message,
        content: [
          {
            type: 'tool',
            id: 'call_1',
            name: 'shell',
            state: { status: 'completed', ...state },
          },
        ],
      },
    });
    expect(
      kilo2ConversationMessageSchema.safeParse(withState({ input: 'plain text' })).success
    ).toBe(true);
    for (const value of [null, [], 42, true]) {
      expect(
        kilo2ConversationMessageSchema.safeParse(withState({ input: value })).success,
        `input ${String(value)}`
      ).toBe(false);
    }
    for (const value of [null, [], 'text', 42, true]) {
      expect(
        kilo2ConversationMessageSchema.safeParse(withState({ input: {}, metadata: value })).success,
        `metadata ${String(value)}`
      ).toBe(false);
      expect(
        kilo2PermissionSchema.safeParse({
          id: 'perm_1',
          sessionID: kiloSessionId,
          action: 'read',
          resources: [],
          metadata: value,
        }).success,
        `permission metadata ${String(value)}`
      ).toBe(false);
      expect(
        kilo2EventSchema.safeParse({ id: 'evt_1', type: 'test', data: value }).success,
        `event data ${String(value)}`
      ).toBe(false);
      expect(
        storedEventEnvelopeSchema.safeParse({ type: 'test', event: 'test', properties: value })
          .success,
        `envelope properties ${String(value)}`
      ).toBe(false);
    }
  });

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
});
