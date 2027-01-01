import { expect, it, vi } from 'vitest';
import {
  cloudToolPartDetailInputSchema as sdkToolPartDetailInputSchema,
  cloudToolPartDetailWireSchema as sdkToolPartDetailWireSchema,
} from '@kilocode/cloud-agent-sdk/tool-part-detail';
import {
  cloudToolPartDetailWireSchema,
  toolPartDetailRequestSchema,
} from '@kilocode/session-ingest-contracts';
import type { SessionEventQueries } from './event-queries.js';
import {
  storedConversationMessagePayloadSchema,
  storedEventEnvelopeSchema,
} from './stored-event-payload.js';
import {
  MAX_TOOL_DETAIL_BYTES,
  readToolPartDetail,
  toolPartDetailInputSchema,
} from './tool-detail.js';

it('shares the tool-part detail request and response contracts with clients', () => {
  const request = {
    kiloSessionId: 'ses_12345678901234567890123456',
    messageId: 'msg_1',
    partId: 'prt_1',
    callId: 'call_1',
  };
  expect(toolPartDetailRequestSchema.parse(request)).toEqual(request);
  expect(toolPartDetailInputSchema.safeParse(request).success).toBe(true);
  const sdkRequest = {
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    ...request,
  };
  expect(sdkToolPartDetailInputSchema.parse(sdkRequest)).toEqual(sdkRequest);
  expect(
    sdkToolPartDetailInputSchema.safeParse({ ...sdkRequest, sessionId: 'legacy-session' }).success
  ).toBe(false);
  expect(
    toolPartDetailInputSchema.safeParse({
      ...request,
      expectedRootKiloSessionId: request.kiloSessionId,
    }).success
  ).toBe(true);
  expect(toolPartDetailInputSchema.safeParse({ ...request, unexpected: true }).success).toBe(false);
  for (const detail of [
    {
      kind: 'found',
      source: { version: 'v1' },
      revision: 1,
      part: {},
    },
    {
      kind: 'found',
      source: {
        version: 'v2',
        session: {
          id: request.kiloSessionId,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        },
      },
      revision: 1,
      message: {},
    },
    { kind: 'not_found' },
    { kind: 'too_large', bytes: 0 },
  ]) {
    expect(cloudToolPartDetailWireSchema.safeParse(detail).success).toBe(true);
    expect(sdkToolPartDetailWireSchema.safeParse(detail).success).toBe(true);
  }
  expect(
    sdkToolPartDetailWireSchema.safeParse({
      kind: 'found',
      source: { version: 'v1' },
      revision: 1,
    }).success
  ).toBe(false);
  expect(
    sdkToolPartDetailWireSchema.safeParse({
      kind: 'found',
      source: {
        version: 'v2',
        session: {
          id: request.kiloSessionId,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        },
      },
      revision: 1,
    }).success
  ).toBe(false);
  expect(cloudToolPartDetailWireSchema.safeParse({ kind: 'too_large', bytes: -1 }).success).toBe(
    false
  );
});

it('decodes a native tool detail payload once and rejects another event literal', () => {
  const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const kiloSessionId = 'ses_12345678901234567890123456';
  const source = {
    version: 'v2',
    session: {
      id: kiloSessionId,
      location: { directory: '/workspace/app' },
      time: { created: 1, updated: 2 },
    },
  };
  const payload = (event: string, properties: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'conversation.message.updated',
      event,
      properties: {
        sessionID: kiloSessionId,
        source,
        message: {
          id: 'msg_tools',
          type: 'assistant',
          time: { created: 1 },
          content: [
            {
              type: 'tool',
              id: 'call_1',
              name: 'shell',
              state: {
                status: 'completed',
                input: { command: 'ls' },
                content: [{ type: 'text', text: 'ok' }],
              },
            },
          ],
        },
        ...properties,
      },
    });
  const queries = (rawPayload: string) =>
    ({
      findByEntityId: (entityId: string) => ({
        session_id: sessionId,
        mutation_cursor: 3,
        payload: entityId.startsWith('conversation-source/')
          ? JSON.stringify({ properties: { source } })
          : rawPayload,
      }),
    }) as SessionEventQueries;
  const read = (rawPayload: string) =>
    readToolPartDetail({
      queries: queries(rawPayload),
      sessionId,
      kiloSessionId,
      messageId: 'msg_tools',
      partId: 'unused',
      callId: 'call_1',
    });

  const payloadParse = vi.spyOn(storedConversationMessagePayloadSchema, 'safeParse');
  const envelopeParse = vi.spyOn(storedEventEnvelopeSchema, 'safeParse');
  try {
    const detail = read(payload('conversation.message.updated'));
    expect(detail).toMatchObject({
      kind: 'found',
      revision: 3,
      message: { content: [{ type: 'tool', id: 'call_1' }] },
    });
    expect(payloadParse).toHaveBeenCalledTimes(1);
    expect(envelopeParse).not.toHaveBeenCalled();

    payloadParse.mockClear();
    expect(read(payload('message.updated'))).toEqual({ kind: 'not_found' });
    expect(payloadParse).toHaveBeenCalledTimes(1);
    expect(envelopeParse).not.toHaveBeenCalled();

    payloadParse.mockClear();
    const otherSource = { ...source, session: { ...source.session, id: 'ses_other' } };
    expect(
      read(
        payload('conversation.message.updated', {
          sessionID: 'ses_other',
          source: otherSource,
        })
      )
    ).toEqual({ kind: 'not_found' });
    expect(payloadParse).toHaveBeenCalledTimes(1);
    expect(envelopeParse).not.toHaveBeenCalled();
  } finally {
    payloadParse.mockRestore();
    envelopeParse.mockRestore();
  }
});

it('accepts native details that fit after projecting sibling tools in a larger stored message', () => {
  const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const kiloSessionId = 'ses_12345678901234567890123456';
  const source = {
    version: 'v2',
    session: {
      id: kiloSessionId,
      location: { directory: '/workspace/app' },
      time: { created: 1, updated: 2 },
    },
  };
  const tool = (id: string, text: string) => ({
    type: 'tool',
    id,
    name: 'shell',
    state: {
      status: 'completed',
      input: { command: 'cat file' },
      content: [{ type: 'text', text }],
    },
    time: { created: 1, completed: 2 },
  });
  const payload = JSON.stringify({
    type: 'conversation.message.updated',
    event: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source,
      message: {
        id: 'msg_tools',
        type: 'assistant',
        time: { created: 1 },
        content: [
          { type: 'text', text: 'a'.repeat(3_900_000) },
          tool('call_sibling', 'b'.repeat(450_000)),
          tool('call_requested', 'complete output'),
        ],
      },
    },
  });
  const queries = {
    findByEntityId: (entityId: string) => ({
      session_id: sessionId,
      mutation_cursor: 7,
      payload: entityId.startsWith('conversation-source/')
        ? JSON.stringify({ properties: { source } })
        : payload,
    }),
  } as SessionEventQueries;

  expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(MAX_TOOL_DETAIL_BYTES);
  const detail = readToolPartDetail({
    queries,
    sessionId,
    kiloSessionId,
    messageId: 'msg_tools',
    partId: 'unused',
    callId: 'call_requested',
  });
  expect(detail.kind).toBe('found');
  expect(new TextEncoder().encode(JSON.stringify(detail)).byteLength).toBeLessThan(
    MAX_TOOL_DETAIL_BYTES
  );
  expect(detail).toMatchObject({
    kind: 'found',
    message: {
      content: [
        { type: 'text' },
        { id: 'call_sibling', cloudDetail: { revision: 7 } },
        tool('call_requested', 'complete output'),
      ],
    },
  });
});
