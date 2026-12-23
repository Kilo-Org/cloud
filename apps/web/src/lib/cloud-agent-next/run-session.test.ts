import { randomUUID } from 'node:crypto';
import type { CloudAgentEvent } from './event-types';
import type { CloudAgentNextClient } from './cloud-agent-client';

const mockDisconnect = jest.fn();
let mockEventToEmit: CloudAgentEvent | undefined;
let mockEventsToEmit: CloudAgentEvent[] | undefined;

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) =>
    name === 'NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL'
      ? 'https://worker.example.com'
      : process.env[name],
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/stream-ticket', () => ({
  signStreamTicket: jest.fn(async () => ({ ticket: 'stream-ticket' })),
}));

jest.mock('./discord-run-stream', () => {
  class DiscordRunStreamError extends Error {
    readonly retryable: boolean;

    constructor(retryable: boolean) {
      super('Discord session stream authorization is unavailable.');
      this.retryable = retryable;
    }
  }
  return {
    DiscordRunStreamError,
    issueDiscordRunStreamTicket: jest.fn(async () => 'discord-run-ticket'),
  };
});

jest.mock('./websocket-manager', () => ({
  createWebSocketManager: jest.fn((config: { onEvent: (event: CloudAgentEvent) => void }) => ({
    connect: () => {
      for (const event of mockEventsToEmit ?? (mockEventToEmit ? [mockEventToEmit] : [])) {
        config.onEvent(event);
      }
    },
    disconnect: mockDisconnect,
  })),
}));

import { runSessionToCompletion, INSUFFICIENT_CREDITS_RESPONSE } from './run-session';
import { STATUS_LOG_MAX_ENTRIES, STATUS_LOG_MAX_TOTAL_LENGTH } from './bounded-status-log';
import { createWebSocketManager } from './websocket-manager';
import { issueDiscordRunStreamTicket, DiscordRunStreamError } from './discord-run-stream';
import { signStreamTicket } from '@/lib/cloud-agent/stream-ticket';
import { CloudAgentNextClient as SessionClient } from './cloud-agent-client';

function createEvent(
  streamEventType: string,
  data: unknown,
  sessionId = 'agent-test'
): CloudAgentEvent {
  return {
    eventId: 1,
    sessionId,
    streamEventType,
    timestamp: new Date().toISOString(),
    data,
  };
}

function createAssistantInfo(
  id: string,
  sessionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { id, sessionID: sessionId, role: 'assistant', time: { created: 1 }, ...extra };
}

function createTestClient(sessionId: string, kiloSessionId: string): CloudAgentNextClient {
  return {
    prepareSession: jest.fn().mockResolvedValue({
      cloudAgentSessionId: sessionId,
      kiloSessionId,
    }),
    initiateFromPreparedSession: jest.fn().mockResolvedValue({
      streamUrl: `/sessions/user/${sessionId}/stream`,
      discordRunStreamReference: randomUUID(),
    }),
  } as unknown as CloudAgentNextClient;
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('runSessionToCompletion', () => {
  beforeEach(() => {
    mockDisconnect.mockClear();
    mockEventToEmit = undefined;
    mockEventsToEmit = undefined;
  });

  it('uses the same admitted reference for start and renewal without downgrading', async () => {
    const settings = jest.replaceProperty(process, 'env', {
      ...process.env,
      DISCORD_RUN_STREAM_TICKET_ISSUER: 'uts',
    });
    const issue = jest.mocked(issueDiscordRunStreamTicket);
    const socket = jest.mocked(createWebSocketManager);
    const legacy = jest.mocked(signStreamTicket);
    legacy.mockClear();
    socket.mockClear();
    const reference = '11111111-1111-4111-8111-111111111111';
    const client = new SessionClient('synthetic-fixture');
    const prepare = jest.spyOn(client, 'prepareSession').mockImplementation(async () => ({
      cloudAgentSessionId: 'agent-discord',
      kiloSessionId: 'ses_discord',
    }));
    const initiate = jest.spyOn(client, 'initiateFromPreparedSession').mockResolvedValue({
      cloudAgentSessionId: 'agent-discord',
      status: 'started',
      streamUrl: '/stream',
      messageId: 'msg_discord',
      executionId: 'msg_discord',
      delivery: 'queued',
      discordRunStreamReference: reference,
    });
    issue
      .mockResolvedValueOnce('first-ticket')
      .mockResolvedValueOnce('renewed-ticket')
      .mockRejectedValue(new DiscordRunStreamError(false));
    mockEventToEmit = {
      eventId: 1,
      sessionId: 'agent-discord',
      streamEventType: 'error',
      timestamp: new Date().toISOString(),
      data: { error: 'Fixture completed' },
    };
    try {
      await runSessionToCompletion({
        client,
        prepareInput: { prompt: 'Fixture', mode: 'code', model: 'fixture/model' },
      });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(initiate).toHaveBeenCalledWith({
        cloudAgentSessionId: 'agent-discord',
        discordRunStream: true,
      });
      const subscription = socket.mock.calls[0]?.[0];
      expect(subscription).toMatchObject({ ticket: 'first-ticket' });
      await expect(subscription?.onRefreshTicket?.()).resolves.toBe('renewed-ticket');
      await expect(subscription?.onRefreshTicket?.()).rejects.toThrow(
        'Discord session stream authorization is unavailable.'
      );
      expect(issue.mock.calls).toEqual([[reference], [reference], [reference]]);
      expect(legacy).not.toHaveBeenCalled();
      socket.mockClear();
      const refused = await runSessionToCompletion({
        client,
        prepareInput: { prompt: 'Fixture', mode: 'code', model: 'fixture/model' },
      });
      expect(refused).toMatchObject({ hasError: true, sessionId: 'agent-discord' });
      expect(refused.response).toContain('agent-discord');
      expect(socket).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
      expect(issue.mock.calls).toHaveLength(4);
    } finally {
      issue.mockReset();
      settings.restore();
    }
  });

  it('retries a transient Discord stream ticket issuance before connecting', async () => {
    const settings = jest.replaceProperty(process, 'env', {
      ...process.env,
      DISCORD_RUN_STREAM_TICKET_ISSUER: 'uts',
    });
    const issue = jest.mocked(issueDiscordRunStreamTicket);
    const socket = jest.mocked(createWebSocketManager);
    socket.mockClear();
    const reference = '22222222-2222-4222-8222-222222222222';
    const client = new SessionClient('synthetic-fixture');
    jest.spyOn(client, 'prepareSession').mockResolvedValue({
      cloudAgentSessionId: 'agent-retry',
      kiloSessionId: 'ses_retry',
    });
    jest.spyOn(client, 'initiateFromPreparedSession').mockResolvedValue({
      cloudAgentSessionId: 'agent-retry',
      status: 'started',
      streamUrl: '/stream',
      messageId: 'msg_retry',
      executionId: 'msg_retry',
      delivery: 'queued',
      discordRunStreamReference: reference,
    });
    issue
      .mockRejectedValueOnce(new DiscordRunStreamError(true))
      .mockResolvedValueOnce('recovered-ticket');
    mockEventToEmit = {
      eventId: 1,
      sessionId: 'agent-retry',
      streamEventType: 'error',
      timestamp: new Date().toISOString(),
      data: { error: 'Fixture completed' },
    };
    try {
      await runSessionToCompletion({
        client,
        prepareInput: { prompt: 'Fixture', mode: 'code', model: 'fixture/model' },
      });
      expect(issue.mock.calls).toEqual([[reference], [reference]]);
      expect(socket.mock.calls[0]?.[0]).toMatchObject({
        ticket: 'recovered-ticket',
      });
    } finally {
      issue.mockReset();
      settings.restore();
    }
  });

  it('fails a permanent Discord stream ticket refusal without retrying', async () => {
    const settings = jest.replaceProperty(process, 'env', {
      ...process.env,
      DISCORD_RUN_STREAM_TICKET_ISSUER: 'uts',
    });
    const issue = jest.mocked(issueDiscordRunStreamTicket);
    const socket = jest.mocked(createWebSocketManager);
    socket.mockClear();
    const reference = '33333333-3333-4333-8333-333333333333';
    const client = new SessionClient('synthetic-fixture');
    jest.spyOn(client, 'prepareSession').mockResolvedValue({
      cloudAgentSessionId: 'agent-refused',
      kiloSessionId: 'ses_refused',
    });
    jest.spyOn(client, 'initiateFromPreparedSession').mockResolvedValue({
      cloudAgentSessionId: 'agent-refused',
      status: 'started',
      streamUrl: '/stream',
      messageId: 'msg_refused',
      executionId: 'msg_refused',
      delivery: 'queued',
      discordRunStreamReference: reference,
    });
    issue.mockRejectedValue(new DiscordRunStreamError(false));
    try {
      const result = await runSessionToCompletion({
        client,
        prepareInput: { prompt: 'Fixture', mode: 'code', model: 'fixture/model' },
      });
      expect(result).toMatchObject({ hasError: true, sessionId: 'agent-refused' });
      expect(result.response).toContain('agent-refused');
      expect(issue).toHaveBeenCalledTimes(1);
      expect(socket).not.toHaveBeenCalled();
    } finally {
      issue.mockReset();
      settings.restore();
    }
  });

  it('clears the stream timeout and disconnects when connect throws synchronously', async () => {
    const socket = jest.mocked(createWebSocketManager);
    socket.mockImplementationOnce(() => ({
      connect: () => {
        throw new Error('invalid websocket url');
      },
      disconnect: mockDisconnect,
      getState: () => ({ status: 'disconnected' }),
    }));
    jest.useFakeTimers();
    try {
      const client = createTestClient('agent-connect-throw', 'kilo-connect-throw');
      await expect(
        runSessionToCompletion({ client, prepareInput: {} as never, streamTimeoutMs: 60_000 })
      ).rejects.toThrow('invalid websocket url');
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('resolves queued-delivery failures without waiting for the stream timeout', async () => {
    mockEventToEmit = {
      eventId: 1,
      sessionId: 'agent-headless-failed',
      streamEventType: 'cloud.message.failed',
      timestamp: new Date().toISOString(),
      data: {
        messageId: 'msg_018f1e2d3c4bHeadlessFailure1',
        delivery: 'queued',
        reason: 'exhausted',
        error: 'Pending message delivery failed',
      },
    };

    const client = {
      prepareSession: jest.fn().mockResolvedValue({
        cloudAgentSessionId: 'agent-headless-failed',
        kiloSessionId: 'kilo-headless-failed',
      }),
      initiateFromPreparedSession: jest.fn().mockResolvedValue({
        streamUrl: '/sessions/user/agent-headless-failed/stream',
        discordRunStreamReference: randomUUID(),
      }),
    } as unknown as CloudAgentNextClient;

    const result = await runSessionToCompletion({
      client,
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(true);
    expect(result.response).toContain('Pending message delivery failed');
    expect(result.statusMessages).toContain(
      'Message failed before execution: Pending message delivery failed'
    );
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
  });

  it('returns the credits response when prepareSession rejects with InsufficientCreditsError', async () => {
    const { InsufficientCreditsError } = await import('./cloud-agent-client');
    const client = {
      prepareSession: jest.fn().mockRejectedValue(new InsufficientCreditsError()),
      initiateFromPreparedSession: jest.fn(),
    } as unknown as CloudAgentNextClient;

    const result = await runSessionToCompletion({
      client,
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(true);
    expect(result.response).toBe(INSUFFICIENT_CREDITS_RESPONSE);
    expect(result.sessionId).toBeUndefined();
    expect(client.initiateFromPreparedSession).not.toHaveBeenCalled();
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it('returns the credits response when initiateFromPreparedSession rejects with InsufficientCreditsError', async () => {
    const { InsufficientCreditsError } = await import('./cloud-agent-client');
    const cleanupSession = jest.fn<() => Promise<{ success: boolean }>, []>();
    const client = {
      prepareSession: jest.fn().mockResolvedValue({
        cloudAgentSessionId: 'agent-credits',
        kiloSessionId: 'kilo-credits',
      }),
      initiateFromPreparedSession: jest.fn().mockRejectedValue(new InsufficientCreditsError()),
      cleanupSession,
    } as unknown as CloudAgentNextClient;

    const result = await runSessionToCompletion({
      client,
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(true);
    expect(result.response).toBe(INSUFFICIENT_CREDITS_RESPONSE);
    expect(result.sessionId).toBe('agent-credits');
    expect(cleanupSession).toHaveBeenCalledWith('agent-credits');
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it('caps retained diagnostics and names the omitted count on a long stream', async () => {
    const eventCount = STATUS_LOG_MAX_ENTRIES * 3;
    const events: CloudAgentEvent[] = [];

    for (let i = 0; i < eventCount; i++) {
      events.push({
        eventId: i,
        sessionId: 'agent-long-stream',
        streamEventType: 'status',
        timestamp: new Date().toISOString(),
        data: { message: `status line ${i}` },
      });
      events.push({
        eventId: eventCount + i,
        sessionId: 'agent-long-stream',
        streamEventType: 'output',
        timestamp: new Date().toISOString(),
        data: { source: 'stderr', content: `stderr line ${i}` },
      });
    }
    events.push({
      eventId: eventCount * 2,
      sessionId: 'agent-long-stream',
      streamEventType: 'complete',
      timestamp: new Date().toISOString(),
      data: { exitCode: 0 },
    });
    mockEventsToEmit = events;

    const client = {
      prepareSession: jest.fn().mockResolvedValue({
        cloudAgentSessionId: 'agent-long-stream',
        kiloSessionId: 'kilo-long-stream',
      }),
      initiateFromPreparedSession: jest.fn().mockResolvedValue({
        streamUrl: '/sessions/user/agent-long-stream/stream',
        discordRunStreamReference: randomUUID(),
      }),
    } as unknown as CloudAgentNextClient;

    const result = await runSessionToCompletion({
      client,
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.statusMessages.length).toBeLessThanOrEqual(STATUS_LOG_MAX_ENTRIES);
    const retainedLength = result.statusMessages.reduce((sum, line) => sum + line.length, 0);
    expect(retainedLength).toBeLessThanOrEqual(STATUS_LOG_MAX_TOTAL_LENGTH);

    // The posted reply keeps the first part only, so it must carry the newest
    // lines rather than spend that space on the oldest ones.
    const posted = result.response.slice(0, 2000);
    expect(posted).toContain('[stderr] stderr line 599');
    expect(posted).not.toContain('[stderr] stderr line 1\n');

    // The note must account for every streamed line the reply does not show:
    // the ones the log let go plus the retained ones too old to fit the reply
    // budget. The completion line is also shown but is not a streamed status or
    // stderr line, so it appears in neither term.
    const shown = posted
      .split('\n')
      .filter(line => /^(?:status line|\[stderr\])/.test(line)).length;
    const noteMatch = /\(\+(\d+) earlier lines omitted\)/.exec(result.response);
    expect(noteMatch).not.toBeNull();
    expect(Number(noteMatch?.[1])).toBe(eventCount * 2 - shown);
  });

  it('derives assistant output from incrementally streamed part deltas', async () => {
    const sessionId = 'agent-delta';
    const kiloSessionId = 'kilo-delta';
    mockEventsToEmit = [
      createEvent(
        'message.updated',
        { info: createAssistantInfo('msg-delta', kiloSessionId) },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-delta',
            sessionID: kiloSessionId,
            messageID: 'msg-delta',
            type: 'text',
            text: '',
          },
        },
        sessionId
      ),
      createEvent(
        'message.part.delta',
        {
          sessionID: kiloSessionId,
          messageID: 'msg-delta',
          partID: 'part-delta',
          field: 'text',
          delta: 'Hello',
        },
        sessionId
      ),
      createEvent(
        'message.part.delta',
        {
          sessionID: kiloSessionId,
          messageID: 'msg-delta',
          partID: 'part-delta',
          field: 'text',
          delta: ' world',
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const result = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(false);
    expect(result.response).toContain('Hello world');
  });

  it('keeps assistant text through empty-text updates and part/message removals', async () => {
    const sessionId = 'agent-clobber';
    const kiloSessionId = 'kilo-clobber';
    mockEventsToEmit = [
      createEvent(
        'message.updated',
        { info: createAssistantInfo('msg-clobber', kiloSessionId) },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-keep',
            sessionID: kiloSessionId,
            messageID: 'msg-clobber',
            type: 'text',
            text: 'keep me',
          },
        },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-drop',
            sessionID: kiloSessionId,
            messageID: 'msg-clobber',
            type: 'text',
            text: 'drop me',
          },
        },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-keep',
            sessionID: kiloSessionId,
            messageID: 'msg-clobber',
            type: 'text',
            text: '',
          },
        },
        sessionId
      ),
      createEvent(
        'message.part.removed',
        { sessionID: kiloSessionId, messageID: 'msg-clobber', partID: 'part-drop' },
        sessionId
      ),
      createEvent(
        'message.updated',
        { info: createAssistantInfo('msg-removed', kiloSessionId) },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-removed',
            sessionID: kiloSessionId,
            messageID: 'msg-removed',
            type: 'text',
            text: 'deleted message',
          },
        },
        sessionId
      ),
      createEvent(
        'message.removed',
        { sessionID: kiloSessionId, messageID: 'msg-removed' },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const result = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(false);
    expect(result.response).toContain('keep me');
    expect(result.response).not.toContain('drop me');
    expect(result.response).not.toContain('deleted message');
  });

  it('applies parts and deltas that arrive before or after message completion', async () => {
    const sessionId = 'agent-out-of-order';
    const kiloSessionId = 'kilo-out-of-order';
    mockEventsToEmit = [
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-late',
            sessionID: kiloSessionId,
            messageID: 'msg-late',
            type: 'text',
            text: 'Hello',
          },
        },
        sessionId
      ),
      createEvent(
        'message.updated',
        {
          info: createAssistantInfo('msg-late', kiloSessionId, {
            time: { created: 1, completed: 2 },
          }),
        },
        sessionId
      ),
      createEvent(
        'message.part.delta',
        {
          sessionID: kiloSessionId,
          messageID: 'msg-late',
          partID: 'part-late',
          field: 'text',
          delta: ' world',
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const result = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(false);
    expect(result.response).toContain('Hello world');
  });

  it('tracks root identity and isolates child-session events', async () => {
    const sessionId = 'agent-child';
    const kiloSessionId = 'kilo-child';
    const rootSessionId = 'ses_root_actual';
    const childSessionId = 'ses_child';
    mockEventsToEmit = [
      createEvent('session.created', { info: { id: rootSessionId } }, sessionId),
      createEvent(
        'session.created',
        { info: { id: childSessionId, parentID: rootSessionId } },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: childSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'message.updated',
        { info: createAssistantInfo('msg-child', childSessionId, { error: 'child failure' }) },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-child',
            sessionID: childSessionId,
            messageID: 'msg-child',
            type: 'text',
            text: 'child response',
          },
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: childSessionId, status: { type: 'idle' } },
        sessionId
      ),
      createEvent('session.error', { sessionID: childSessionId, error: 'child error' }, sessionId),
      createEvent(
        'session.status',
        { sessionID: rootSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'message.updated',
        { info: createAssistantInfo('msg-root', rootSessionId) },
        sessionId
      ),
      createEvent(
        'message.part.updated',
        {
          part: {
            id: 'part-root',
            sessionID: rootSessionId,
            messageID: 'msg-root',
            type: 'text',
            text: 'root response',
          },
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: rootSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const result = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(false);
    expect(result.response).toContain('root response');
    expect(result.response).not.toContain('child response');
    expect(result.response).not.toContain('child failure');
  });

  it('sets busy from a connected snapshot and resolves on a root idle transition', async () => {
    const sessionId = 'agent-connected';
    const kiloSessionId = 'kilo-connected';
    mockEventsToEmit = [
      createEvent('connected', { sessionStatus: { type: 'busy' } }, sessionId),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const result = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(false);
    expect(result.response).toContain(`Cloud Agent session ${sessionId} completed successfully.`);
  });

  it('normalizes session.error payloads and suppresses aftershocks', async () => {
    const sessionId = 'agent-session-error';
    const kiloSessionId = 'kilo-session-error';
    mockEventsToEmit = [
      createEvent(
        'session.error',
        { sessionID: kiloSessionId, error: { data: { message: 'structured boom' } } },
        sessionId
      ),
    ];

    const structured = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(structured.hasError).toBe(true);
    expect(structured.response).toContain('structured boom');

    mockEventsToEmit = [
      createEvent('interrupted', { reason: 'Stopped by user' }, sessionId),
      createEvent('session.error', { sessionID: kiloSessionId, error: 'aftershock' }, sessionId),
    ];

    const interrupted = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(interrupted.hasError).toBe(true);
    expect(interrupted.response).toContain('Stopped by user');
    expect(interrupted.response).not.toContain('aftershock');
  });

  it('marks assistant message errors as failed and defaults a missing detail message', async () => {
    const sessionId = 'agent-assistant-error';
    const kiloSessionId = 'kilo-assistant-error';
    mockEventsToEmit = [
      createEvent(
        'message.updated',
        {
          info: createAssistantInfo('msg-error', kiloSessionId, {
            error: 'assistant failed badly',
          }),
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const stringError = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(stringError.hasError).toBe(true);
    expect(stringError.response).toContain('assistant failed badly');

    mockEventsToEmit = [
      createEvent(
        'message.updated',
        {
          info: createAssistantInfo('msg-default-error', kiloSessionId, {
            error: { name: 'MessageOutputLengthError', data: {} },
          }),
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'idle' } },
        sessionId
      ),
    ];

    const defaultError = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(defaultError.hasError).toBe(true);
    expect(defaultError.response).toContain('Assistant message failed.');
  });

  it('keeps a wrapper error over an assistant message error', async () => {
    const sessionId = 'agent-wrapper-error';
    const kiloSessionId = 'kilo-wrapper-error';
    mockEventsToEmit = [
      createEvent(
        'message.updated',
        {
          info: createAssistantInfo('msg-assistant-error', kiloSessionId, {
            error: 'assistant detail',
          }),
        },
        sessionId
      ),
      createEvent(
        'session.status',
        { sessionID: kiloSessionId, status: { type: 'busy' } },
        sessionId
      ),
      createEvent('error', { error: 'wrapper failure' }, sessionId),
    ];

    const result = await runSessionToCompletion({
      client: createTestClient(sessionId, kiloSessionId),
      prepareInput: {} as never,
      streamTimeoutMs: 60_000,
    });

    expect(result.hasError).toBe(true);
    expect(result.response).toContain('wrapper failure');
    expect(result.response).not.toContain('assistant detail');
  });
});
