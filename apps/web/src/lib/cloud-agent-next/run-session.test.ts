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

import {
  resolveStreamUrl,
  runSessionToCompletion,
  INSUFFICIENT_CREDITS_RESPONSE,
} from './run-session';
import { STATUS_LOG_MAX_ENTRIES, STATUS_LOG_MAX_TOTAL_LENGTH } from './bounded-status-log';
import { createWebSocketManager } from './websocket-manager';
import { issueDiscordRunStreamTicket, DiscordRunStreamError } from './discord-run-stream';
import { signStreamTicket } from '@/lib/cloud-agent/stream-ticket';
import { CloudAgentNextClient as SessionClient } from './cloud-agent-client';

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('resolveStreamUrl', () => {
  it('accepts relative and absolute URLs on the configured origin', () => {
    expect(resolveStreamUrl('/stream?id=1')).toBe('wss://worker.example.com/stream?id=1');
    expect(resolveStreamUrl('https://worker.example.com/stream')).toBe(
      'wss://worker.example.com/stream'
    );
  });

  it.each([
    'wss://evil.example/stream',
    '//evil.example/stream',
    'https://worker.example.com.evil.example/stream',
    'https://worker.example.com:8443/stream',
    'ws://worker.example.com/stream',
  ])('refuses %s, which would receive the stream ticket', streamUrl => {
    expect(() => resolveStreamUrl(streamUrl)).toThrow('configured Cloud Agent origin');
  });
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
});
