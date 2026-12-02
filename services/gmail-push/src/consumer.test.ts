import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleQueue } from './consumer';
import { resetStsReadMarkerForTest, STS_SOURCE_READ_EVENT } from './secrets';
import type { AppEnv, GmailPushQueueMessage } from './types';

const TEST_USER = 'user123';
const TEST_MESSAGE_ID = 'pubsub-msg-1';
const TEST_PUBSUB_BODY = JSON.stringify({ message: { data: 'dGVzdA==' } });
const TEST_HISTORY_ID = '3525';
const TEST_PUBSUB_DATA = btoa(
  JSON.stringify({ emailAddress: 'user@gmail.com', historyId: TEST_HISTORY_ID })
);
const TEST_PUBSUB_BODY_WITH_HISTORY = JSON.stringify({
  message: { data: TEST_PUBSUB_DATA, messageId: '123' },
  subscription: 'projects/test/subscriptions/test-sub',
});

function createMockMessage(body: GmailPushQueueMessage): {
  body: GmailPushQueueMessage;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
} {
  return {
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function createMockIdempotencyStub(isDuplicate = false) {
  return {
    checkAndMark: vi.fn().mockResolvedValue(isDuplicate),
  };
}

function createMockEnv(
  kiloclawFetch: ReturnType<typeof vi.fn>,
  idempotencyStub = createMockIdempotencyStub()
) {
  const queueSend = vi.fn().mockResolvedValue(undefined);
  const idFromName = vi.fn().mockReturnValue('do-id');
  const env = {
    KILOCLAW: { fetch: kiloclawFetch } as unknown as Fetcher,
    OIDC_AUDIENCE_BASE: 'https://kiloclaw-gmail.kiloapps.io',
    INTERNAL_API_SECRET: { get: () => Promise.resolve('test-internal-secret') },
    GMAIL_PUSH_QUEUE: { send: queueSend } as unknown as Queue<GmailPushQueueMessage>,
    IDEMPOTENCY: {
      idFromName,
      get: vi.fn().mockReturnValue(idempotencyStub),
    },
    // Local development reads the Secrets Store binding above.
    WORKER_ENV: 'development',
  } as unknown as AppEnv;
  return { env, queueSend, idFromName };
}

function createBatch(
  messages: ReturnType<typeof createMockMessage>[]
): MessageBatch<GmailPushQueueMessage> {
  return {
    messages,
    queue: 'gmail-push-notifications',
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<GmailPushQueueMessage>;
}

function mockKiloclawResponses(
  status: {
    flyAppName: string | null;
    flyMachineId: string | null;
    status: string | null;
    gmailNotificationsEnabled?: boolean;
  },
  gatewayToken?: string
) {
  return vi.fn((req: Request) => {
    const url = new URL(req.url);
    if (url.pathname.includes('status')) {
      return Promise.resolve(new Response(JSON.stringify(status)));
    }
    if (url.pathname.includes('gateway-token') && gatewayToken) {
      return Promise.resolve(new Response(JSON.stringify({ gatewayToken })));
    }
    if (url.pathname.includes('gmail-history-id')) {
      return Promise.resolve(new Response('ok', { status: 200 }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  });
}

describe('handleQueue', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('re-enqueues with backoff when machine is not running', async () => {
    const kiloclawFetch = mockKiloclawResponses({
      flyAppName: null,
      flyMachineId: null,
      status: 'stopped',
    });
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1 }),
      expect.objectContaining({ delaySeconds: 60 })
    );
  });

  it('acks without forwarding when gmail notifications are disabled', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: false,
      },
      'gw-token-xyz'
    );
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn();
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();
    // Should NOT forward to controller
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('re-enqueues with backoff when kiloclaw status lookup fails', async () => {
    const kiloclawFetch = vi.fn().mockResolvedValue(new Response('error', { status: 500 }));
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledOnce();
  });

  it('re-enqueues with backoff when gateway token lookup fails', async () => {
    const kiloclawFetch = vi.fn((req: Request) => {
      const url = new URL(req.url);
      if (url.pathname.includes('status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flyAppName: 'test-app',
              flyMachineId: 'machine-abc',
              status: 'running',
              gmailNotificationsEnabled: true,
            })
          )
        );
      }
      // gateway-token returns error
      return Promise.resolve(new Response('error', { status: 500 }));
    });
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledOnce();
  });

  it('acks on successful controller delivery', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();

    // Verify correct headers on controller request
    const fetchCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
    const [url, init] = fetchCalls[0] as [string, RequestInit];
    expect(url).toBe('https://test-app.fly.dev/_kilo/gmail-pubsub');
    const headers = init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['authorization']).toBe('Bearer gw-token-xyz');
    expect(headers['fly-force-instance-id']).toBe('machine-abc');
    expect(init.body).toBe(TEST_PUBSUB_BODY);
  });

  it('acks on controller 400 (permanent error)', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('bad request', { status: 400 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();
  });

  it('retries on controller 401 (transient auth error)', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(queueSend).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1 }),
      expect.objectContaining({ delaySeconds: 60 })
    );
  });

  it('re-enqueues with backoff on controller 5xx', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('error', { status: 500 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1 }),
      expect.objectContaining({ delaySeconds: 60 })
    );
  });

  it('re-enqueues with backoff on controller network error', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network error for user@gmail.com'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledOnce();
    expect(consoleError.mock.calls).toEqual([
      [`[gmail-push] Error delivering to user ${TEST_USER}`],
    ]);
  });

  it('updates gmail history id on DO after successful delivery', async () => {
    const kiloclawFetch = vi.fn((req: Request) => {
      const url = new URL(req.url);
      if (url.pathname.includes('status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flyAppName: 'test-app',
              flyMachineId: 'machine-abc',
              status: 'running',
              gmailNotificationsEnabled: true,
            })
          )
        );
      }
      if (url.pathname.includes('gateway-token')) {
        return Promise.resolve(new Response(JSON.stringify({ gatewayToken: 'gw-token-xyz' })));
      }
      if (url.pathname.includes('gmail-history-id')) {
        return Promise.resolve(new Response('ok', { status: 200 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    const { env } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();

    const historyIdCall = kiloclawFetch.mock.calls.find((call: [Request]) =>
      new URL(call[0].url).pathname.includes('gmail-history-id')
    );
    expect(historyIdCall).toBeDefined();
    const historyIdReq = historyIdCall![0];
    const body = JSON.parse(await historyIdReq.text()) as { userId: string; historyId: string };
    expect(body.userId).toBe(TEST_USER);
    expect(body.historyId).toBe(TEST_HISTORY_ID);
  });

  it('still acks if gmail-history-id update fails', async () => {
    const kiloclawFetch = vi.fn((req: Request) => {
      const url = new URL(req.url);
      if (url.pathname.includes('status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flyAppName: 'test-app',
              flyMachineId: 'machine-abc',
              status: 'running',
              gmailNotificationsEnabled: true,
            })
          )
        );
      }
      if (url.pathname.includes('gateway-token')) {
        return Promise.resolve(new Response(JSON.stringify({ gatewayToken: 'gw-token-xyz' })));
      }
      if (url.pathname.includes('gmail-history-id')) {
        return Promise.resolve(new Response('server error', { status: 500 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    const { env } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('still acks if pubsub data cannot be decoded', async () => {
    const invalidBody = JSON.stringify({ message: { data: '!!!invalid!!!' } });
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: invalidBody,
      messageId: TEST_MESSAGE_ID,
    });
    const batch = createBatch([msg]);

    await handleQueue(batch, env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('logs a fixed label when decoded pubsub data is not JSON', async () => {
    const nonJsonBody = JSON.stringify({ message: { data: btoa('user@gmail.com is not JSON') } });
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: nonJsonBody,
      messageId: TEST_MESSAGE_ID,
    });

    await handleQueue(createBatch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(consoleWarn.mock.calls).toEqual([
      [`[gmail-push] Failed to report historyId for user ${TEST_USER}`],
    ]);
  });

  it('handles multiple messages independently', async () => {
    const kiloclawFetch = vi.fn((req: Request) => {
      const url = new URL(req.url);
      const userId = url.searchParams.get('userId');
      if (url.pathname.includes('status')) {
        if (userId === 'user-ok') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                flyAppName: 'app-ok',
                flyMachineId: 'machine-ok',
                status: 'running',
                gmailNotificationsEnabled: true,
              })
            )
          );
        }
        // user-stopped has no machine
        return Promise.resolve(
          new Response(JSON.stringify({ flyAppName: null, flyMachineId: null, status: 'stopped' }))
        );
      }
      if (url.pathname.includes('gateway-token')) {
        return Promise.resolve(new Response(JSON.stringify({ gatewayToken: 'gw-ok' })));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });

    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));

    const msgOk = createMockMessage({
      userId: 'user-ok',
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: 'msg-ok',
    });
    const msgStopped = createMockMessage({
      userId: 'user-stopped',
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: 'msg-stopped',
    });
    const batch = createBatch([msgOk, msgStopped]);

    await handleQueue(batch, env);

    expect(msgOk.ack).toHaveBeenCalledOnce();
    expect(msgOk.retry).not.toHaveBeenCalled();
    expect(msgStopped.ack).toHaveBeenCalledOnce();
    expect(msgStopped.retry).not.toHaveBeenCalled();
    // msgStopped should have triggered a re-enqueue
    expect(queueSend).toHaveBeenCalled();
  });

  describe('exponential backoff', () => {
    it('doubles delay on each retry attempt', async () => {
      const kiloclawFetch = vi.fn().mockResolvedValue(new Response('error', { status: 500 }));
      const { env, queueSend } = createMockEnv(kiloclawFetch);

      // Attempt 2 → delay = 60 * 2^2 = 240s
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        attempt: 2,
      });
      const batch = createBatch([msg]);

      await handleQueue(batch, env);

      expect(queueSend).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 3 }),
        expect.objectContaining({ delaySeconds: 240 })
      );
    });

    it('drops message after max retries exceeded', async () => {
      const kiloclawFetch = vi.fn().mockResolvedValue(new Response('error', { status: 500 }));
      const { env, queueSend } = createMockEnv(kiloclawFetch);

      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        attempt: 6,
      });
      const batch = createBatch([msg]);

      await handleQueue(batch, env);

      expect(msg.ack).toHaveBeenCalledOnce();
      expect(queueSend).not.toHaveBeenCalled();
    });
  });

  describe('idempotency', () => {
    it('skips duplicate messages on first delivery (attempt 0)', async () => {
      const kiloclawFetch = vi.fn();
      const idempotencyStub = createMockIdempotencyStub(true);
      const { env } = createMockEnv(kiloclawFetch, idempotencyStub);
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });
      const batch = createBatch([msg]);

      await handleQueue(batch, env);

      expect(msg.ack).toHaveBeenCalledOnce();
      expect(kiloclawFetch).not.toHaveBeenCalled();
    });

    it('skips idempotency check on retry attempts (attempt > 0)', async () => {
      const kiloclawFetch = mockKiloclawResponses(
        {
          flyAppName: 'test-app',
          flyMachineId: 'machine-abc',
          status: 'running',
          gmailNotificationsEnabled: true,
        },
        'gw-token-xyz'
      );
      const idempotencyStub = createMockIdempotencyStub(true); // would block if called
      const { env } = createMockEnv(kiloclawFetch, idempotencyStub);
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        attempt: 1,
      });
      const batch = createBatch([msg]);

      await handleQueue(batch, env);

      expect(idempotencyStub.checkAndMark).not.toHaveBeenCalled();
      expect(msg.ack).toHaveBeenCalledOnce();
    });

    it('keys idempotency DO by userId', async () => {
      const kiloclawFetch = mockKiloclawResponses(
        {
          flyAppName: 'test-app',
          flyMachineId: 'machine-abc',
          status: 'running',
          gmailNotificationsEnabled: true,
        },
        'gw-token-xyz'
      );
      const { env, idFromName } = createMockEnv(kiloclawFetch);
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });
      const batch = createBatch([msg]);

      await handleQueue(batch, env);

      expect(idFromName).toHaveBeenCalledWith(TEST_USER);
    });
  });

  describe('in production', () => {
    /**
     * Production's `WORKER_ENV` on `env`, a broker answering `served` (or refusing the name), and
     * a legacy binding that must stay unread. The removed source switch and comparison flag are
     * left set towards the Secrets Store and on, to show neither is read any more.
     */
    function useSts(env: AppEnv, served: string | null) {
      const secrets: Record<string, { value: string; version: number }> =
        served === null ? {} : { INTERNAL_API_SECRET: { value: served, version: 1 } };
      const getBundle = vi.fn(async () => ({
        status: 'ok' as const,
        workload: 'cloudflare-gmail-push',
        environment: 'production' as const,
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-11-28T00:00:00.000Z',
        secrets,
        missing: served === null ? ['INTERNAL_API_SECRET'] : [],
      }));
      const legacyGet = vi.fn(() => Promise.resolve('legacy-internal-secret'));
      Object.assign(env, {
        WORKER_ENV: 'production',
        SECRETS_SOURCE: 'secrets-store',
        SECRETS_COMPARE_ENABLED: 'true',
        STS: { getBundle },
        INTERNAL_API_SECRET: { get: legacyGet },
      });
      return { getBundle, legacyGet };
    }

    function markerLines(log: { mock: { calls: unknown[][] } }) {
      return log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT);
    }

    beforeEach(() => {
      resetStsReadMarkerForTest();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('uses the Gmail service token on KiloClaw calls but not on the instance request', async () => {
      const kiloclawFetch = mockKiloclawResponses(
        {
          flyAppName: 'test-app',
          flyMachineId: 'machine-abc',
          status: 'running',
          gmailNotificationsEnabled: true,
        },
        'instance-token'
      );
      const { env } = createMockEnv(kiloclawFetch);
      const { getBundle, legacyGet } = useSts(env, 'unused-bundle-key');
      const mintTokens = vi.fn<NonNullable<AppEnv['STS']>['mintTokens']>(async ({ tokens }) => ({
        status: 'ok',
        tokens: tokens.map(target => ({
          ...target,
          status: 'issued',
          token: 'service-token',
          jti: 'gmail-token',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      }));
      env.KILOCLAW_SENDER_AUTH = 'sts';
      env.STS = { getBundle, mintTokens };
      const controllerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
      globalThis.fetch = controllerFetch;
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
        messageId: TEST_MESSAGE_ID,
      });

      await handleQueue(createBatch([msg]), env);

      expect(mintTokens).toHaveBeenCalledExactlyOnceWith({
        tokens: [{ audience: 'kiloclaw', scope: 'kiloclaw:gmail.push' }],
      });
      expect(getBundle).not.toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
      expect(
        kiloclawFetch.mock.calls.map(([req]) => [
          req.method,
          new URL(req.url).pathname,
          req.headers.get('authorization'),
          req.headers.get('x-internal-api-key'),
          req.redirect,
        ])
      ).toEqual([
        ['GET', '/api/platform/status', 'Bearer service-token', null, 'manual'],
        ['GET', '/api/platform/gateway-token', 'Bearer service-token', null, 'manual'],
        ['POST', '/api/platform/gmail-history-id', 'Bearer service-token', null, 'manual'],
      ]);
      expect(controllerFetch).toHaveBeenCalledExactlyOnceWith(
        'https://test-app.fly.dev/_kilo/gmail-pubsub',
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: 'Bearer instance-token' }),
        })
      );
      expect(msg.ack).toHaveBeenCalledOnce();
    });

    it('requeues a push without using the bundle key when the token mint is denied', async () => {
      const kiloclawFetch = vi.fn();
      const { env, queueSend } = createMockEnv(kiloclawFetch);
      const { getBundle, legacyGet } = useSts(env, 'unused-bundle-key');
      const mintTokens = vi.fn<NonNullable<AppEnv['STS']>['mintTokens']>(async ({ tokens }) => ({
        status: 'ok',
        tokens: tokens.map(target => ({
          ...target,
          status: 'denied',
          reason: 'scope_not_allowed',
        })),
      }));
      env.KILOCLAW_SENDER_AUTH = 'sts';
      env.STS = { getBundle, mintTokens };
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });

      await handleQueue(createBatch([msg]), env);

      expect(kiloclawFetch).not.toHaveBeenCalled();
      expect(getBundle).not.toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
      expect(queueSend).toHaveBeenCalledExactlyOnceWith(
        { ...msg.body, attempt: 1 },
        { delaySeconds: 60 }
      );
      expect(msg.ack).toHaveBeenCalledOnce();
    });

    it('sends the bundle key on every KiloClaw call and acks the delivered message', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const kiloclawFetch = mockKiloclawResponses(
        {
          flyAppName: 'test-app',
          flyMachineId: 'machine-abc',
          status: 'running',
          gmailNotificationsEnabled: true,
        },
        'gw-token-xyz'
      );
      const { env, queueSend } = createMockEnv(kiloclawFetch);
      const sts = useSts(env, 'bundle-internal-secret');
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
        messageId: TEST_MESSAGE_ID,
      });
      const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

      await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);

      const calls = kiloclawFetch.mock.calls as unknown as [Request][];
      expect(calls.map(([req]) => new URL(req.url).pathname)).toEqual([
        '/api/platform/status',
        '/api/platform/gateway-token',
        '/api/platform/gmail-history-id',
      ]);
      for (const [req] of calls) {
        expect(req.headers.get('x-internal-api-key')).toBe('bundle-internal-secret');
        expect(req.headers.get('x-kilo-caller')).toBe('cloudflare-gmail-push');
      }
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(queueSend).not.toHaveBeenCalled();
      expect(sts.getBundle).toHaveBeenCalledOnce();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      // The production marker, and no background comparison despite the leftover flag.
      expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-internal-secret');
    });

    it('keeps the backoff retry without a legacy read when the broker refuses', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const kiloclawFetch = vi.fn();
      const { env, queueSend } = createMockEnv(kiloclawFetch);
      const sts = useSts(env, null);
      globalThis.fetch = vi.fn();
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });

      await handleQueue(createBatch([msg]), env);

      expect(queueSend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ attempt: 1, messageId: TEST_MESSAGE_ID }),
        { delaySeconds: 60 }
      );
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(sts.getBundle).toHaveBeenCalledOnce();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(kiloclawFetch).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(markerLines(log)).toEqual([]);
    });

    it.each([403, 500])(
      'keeps the backoff retry when the status lookup answers %i to the bundle key',
      async status => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const kiloclawFetch = vi.fn((_req: Request) =>
          Promise.resolve(new Response('refused', { status }))
        );
        const { env, queueSend } = createMockEnv(kiloclawFetch);
        const sts = useSts(env, 'bundle-internal-secret');
        globalThis.fetch = vi.fn();
        const msg = createMockMessage({
          userId: TEST_USER,
          pubSubBody: TEST_PUBSUB_BODY,
          messageId: TEST_MESSAGE_ID,
        });
        const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

        await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);

        expect(kiloclawFetch).toHaveBeenCalledOnce();
        expect(kiloclawFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBe(
          'bundle-internal-secret'
        );
        expect(queueSend).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ attempt: 1, messageId: TEST_MESSAGE_ID }),
          { delaySeconds: 60 }
        );
        expect(msg.ack).toHaveBeenCalledOnce();
        expect(msg.retry).not.toHaveBeenCalled();
        expect(sts.legacyGet).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(ctx.waitUntil).not.toHaveBeenCalled();
      }
    );

    it.each([undefined, 'staging', 'sts'])(
      'keeps the backoff retry without any read or lookup under WORKER_ENV %j',
      async environment => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const kiloclawFetch = vi.fn();
        const { env, queueSend } = createMockEnv(kiloclawFetch);
        const sts = useSts(env, 'bundle-internal-secret');
        Object.assign(env, { WORKER_ENV: environment });
        globalThis.fetch = vi.fn();
        const msg = createMockMessage({
          userId: TEST_USER,
          pubSubBody: TEST_PUBSUB_BODY,
          messageId: TEST_MESSAGE_ID,
        });

        await handleQueue(createBatch([msg]), env);

        expect(queueSend).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ attempt: 1, messageId: TEST_MESSAGE_ID }),
          { delaySeconds: 60 }
        );
        expect(msg.ack).toHaveBeenCalledOnce();
        expect(msg.retry).not.toHaveBeenCalled();
        expect(sts.getBundle).not.toHaveBeenCalled();
        expect(sts.legacyGet).not.toHaveBeenCalled();
        expect(kiloclawFetch).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
      }
    );
  });
});
