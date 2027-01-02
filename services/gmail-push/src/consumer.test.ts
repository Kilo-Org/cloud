import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleQueue } from './consumer';
import { createMockStsBinding } from './test-utils';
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
  const sts = createMockStsBinding();
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    KILOCLAW: { fetch: kiloclawFetch } as unknown as Fetcher,
    OIDC_AUDIENCE_BASE: 'https://kiloclaw-gmail.kiloapps.io',
    STS: sts,
    GMAIL_PUSH_QUEUE: { send: queueSend } as unknown as Queue<GmailPushQueueMessage>,
    IDEMPOTENCY: {
      idFromName,
      get: vi.fn().mockReturnValue(idempotencyStub),
    },
    WORKER_ENV: 'production',
  } as unknown as AppEnv;
  return { env, queueSend, idFromName, sts };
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
    gmailNotificationsEnabled: boolean;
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
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('re-enqueues with backoff when machine is not running', async () => {
    const kiloclawFetch = mockKiloclawResponses({
      flyAppName: null,
      flyMachineId: null,
      status: 'stopped',
      gmailNotificationsEnabled: false,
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

  it.each(['reject', '500'] as const)(
    'drops disabled notifications without retrying when the concurrent gateway-token lookup %s',
    async failure => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const kiloclawFetch = vi.fn((req: Request) => {
        const url = new URL(req.url);
        if (url.pathname.includes('status')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                flyAppName: 'test-app',
                flyMachineId: 'machine-abc',
                status: 'running',
                gmailNotificationsEnabled: false,
              })
            )
          );
        }
        if (url.pathname.includes('gateway-token')) {
          return failure === 'reject'
            ? Promise.reject(new Error('gateway token unavailable'))
            : Promise.resolve(new Response('error', { status: 500 }));
        }
        return Promise.resolve(new Response('not found', { status: 404 }));
      });
      const { env, queueSend } = createMockEnv(kiloclawFetch);
      globalThis.fetch = vi.fn();
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });

      await handleQueue(createBatch([msg]), env);

      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(queueSend).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  );

  it('dispatches the gateway-token lookup while the status lookup is still pending', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let resolveStatus!: (response: Response) => void;
    const pendingStatus = new Promise<Response>(resolve => {
      resolveStatus = resolve;
    });
    let statusRequested!: () => void;
    const statusDispatched = new Promise<void>(resolve => {
      statusRequested = resolve;
    });
    let gatewayRequested!: () => void;
    const gatewayDispatched = new Promise<void>(resolve => {
      gatewayRequested = resolve;
    });
    const paths: string[] = [];
    const kiloclawFetch = vi.fn((req: Request) => {
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path.includes('status')) {
        statusRequested();
        return pendingStatus;
      }
      if (path.includes('gateway-token')) {
        gatewayRequested();
        return Promise.resolve(new Response(JSON.stringify({ gatewayToken: 'gw-token-xyz' })));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    const { env } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    const running = handleQueue(createBatch([msg]), env);

    try {
      await statusDispatched;
      await gatewayDispatched;
      expect(paths).toContain('/api/platform/gateway-token');
    } finally {
      resolveStatus(
        new Response(
          JSON.stringify({
            flyAppName: 'test-app',
            flyMachineId: 'machine-abc',
            status: 'running',
            gmailNotificationsEnabled: true,
          })
        )
      );
      await running;
    }

    expect(msg.ack).toHaveBeenCalledOnce();
  });

  it('re-enqueues with backoff when kiloclaw status lookup fails', async () => {
    const statusResponse = new Response('error', { status: 500 });
    const statusCancelSpy = vi.spyOn(statusResponse.body!, 'cancel');
    const kiloclawFetch = vi.fn((req: Request) => {
      const url = new URL(req.url);
      if (url.pathname.includes('status')) {
        return Promise.resolve(statusResponse);
      }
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
    expect(statusCancelSpy).toHaveBeenCalledOnce();
  });

  it('re-enqueues with backoff when gateway token lookup fails', async () => {
    const tokenResponse = new Response('error', { status: 500 });
    const tokenCancelSpy = vi.spyOn(tokenResponse.body!, 'cancel');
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
      return Promise.resolve(tokenResponse);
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
    expect(tokenCancelSpy).toHaveBeenCalledOnce();
  });

  it('re-enqueues with backoff when the status response exceeds the bounded read limit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const oversizedStatus = JSON.stringify({
      flyAppName: 'test-app',
      flyMachineId: 'machine-abc',
      status: 'running',
      gmailNotificationsEnabled: true,
      padding: 'x'.repeat(64 * 1024),
    });
    const kiloclawFetch = vi.fn((req: Request) => {
      if (new URL(req.url).pathname.includes('status')) {
        return Promise.resolve(new Response(oversizedStatus));
      }
      return Promise.resolve(new Response(JSON.stringify({ gatewayToken: 'gw-token-xyz' })));
    });
    const { env, queueSend } = createMockEnv(kiloclawFetch);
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
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('re-enqueues with backoff when the gateway token response exceeds the bounded read limit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const oversizedToken = JSON.stringify({
      gatewayToken: 'gw-token-xyz',
      padding: 'x'.repeat(64 * 1024),
    });
    const kiloclawFetch = vi.fn((req: Request) => {
      if (new URL(req.url).pathname.includes('status')) {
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
      return Promise.resolve(new Response(oversizedToken));
    });
    const { env, queueSend } = createMockEnv(kiloclawFetch);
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
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'non-string flyAppName',
      {
        flyAppName: 123,
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
    ],
    [
      'non-boolean gmailNotificationsEnabled',
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: 'yes',
      },
    ],
  ])('re-enqueues with backoff when the status response has %s', async (_label, statusBody) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kiloclawFetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify(statusBody))));
    const { env, queueSend } = createMockEnv(kiloclawFetch);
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
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', {}],
    ['empty', { gatewayToken: '' }],
  ])('re-enqueues with backoff when the gateway token is %s', async (_label, tokenBody) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kiloclawFetch = vi.fn((req: Request) => {
      if (new URL(req.url).pathname.includes('status')) {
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
      return Promise.resolve(new Response(JSON.stringify(tokenBody)));
    });
    const { env, queueSend } = createMockEnv(kiloclawFetch);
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
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('accepts additive fields on platform status and gateway token responses', async () => {
    const kiloclawFetch = vi.fn((req: Request) => {
      if (new URL(req.url).pathname.includes('status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              flyAppName: 'test-app',
              flyMachineId: 'machine-abc',
              status: 'running',
              gmailNotificationsEnabled: true,
              provider: 'fly',
            })
          )
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ gatewayToken: 'gw-token-xyz', expiresAt: 123 }))
      );
    });
    const { env, queueSend } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });

    await handleQueue(createBatch([msg]), env);

    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(queueSend).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalledOnce();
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
    expect(init.redirect).toBe('manual');
  });

  it('rejects controller redirect responses without following them', async () => {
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
    const response = new Response('', {
      status: 302,
      headers: { location: 'https://evil.example/redirected' },
    });
    const cancelSpy = vi.spyOn(response.body!, 'cancel');
    globalThis.fetch = vi.fn().mockResolvedValue(response);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });

    await handleQueue(createBatch([msg]), env);

    const [, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(init.redirect).toBe('manual');
    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();
    expect(consoleWarn.mock.calls).toEqual([
      [`[gmail-push] Controller returned redirect 302 for user ${TEST_USER}, dropping`, {}],
    ]);
  });

  it('aborts a stalled controller request after the timeout and retries with backoff', async () => {
    const kiloclawFetch = mockKiloclawResponses(
      {
        flyAppName: 'test-app',
        flyMachineId: 'machine-abc',
        status: 'running',
        gmailNotificationsEnabled: true,
      },
      'gw-token-xyz'
    );
    const { env, queueSend, sts } = createMockEnv(kiloclawFetch);
    // Prime the STS token cache for this binding under real timers. The first delivery pays
    // the mint batch window and the WebCrypto broker proof; with those held in cache, the
    // stalled delivery below reaches the controller fetch on microtasks alone, so no step
    // before the abort depends on how fast the runner schedules real work.
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const priming = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });
    await handleQueue(createBatch([priming]), env);
    // The priming delivery must have succeeded through issued tokens, not the
    // retry path (which also acks): one token request per platform scope, no
    // re-enqueue. Count token requests, not transport calls: the two
    // concurrent lookups join the mint batch in whichever order their broker
    // proofs settle, and the client may carry both in one call.
    expect(priming.ack).toHaveBeenCalledOnce();
    expect(queueSend).not.toHaveBeenCalled();
    const primedScopes = sts.mintTokens.mock.calls
      .flatMap(([request]) => request.tokens.map(token => token.scope))
      .sort();
    expect(primedScopes).toEqual([
      'kiloclaw:platform.gateway-token.read',
      'kiloclaw:platform.status.read',
    ]);
    sts.mintTokens.mockClear();

    // Fake Date with the timers so the STS client's attempt-age checks use the same clock
    // as the batch and deadline timers; a wall-clock stall cannot restart its attempts.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fetchStarted = Promise.withResolvers<void>();
    globalThis.fetch = vi.fn(
      (_url: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          fetchStarted.resolve();
          if (!init?.signal) {
            reject(new Error('missing abort signal'));
            return;
          }
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          );
        })
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY,
      messageId: TEST_MESSAGE_ID,
    });

    const pending = handleQueue(createBatch([msg]), env);
    await fetchStarted.promise;
    // The held tokens served both lookups: no mint (and so no batch-window
    // timer or broker-proof crypto) stood between this delivery and the fetch.
    expect(sts.mintTokens).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;

    const [, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(true);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1 }),
      expect.objectContaining({ delaySeconds: 60 })
    );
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
      [`[gmail-push] Error delivering to user ${TEST_USER}`, {}],
    ]);
  });

  it('updates gmail history id on DO after successful delivery', async () => {
    const historyResponse = new Response('ok', { status: 200 });
    const historyCancelSpy = vi.spyOn(historyResponse.body!, 'cancel');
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
        return Promise.resolve(historyResponse);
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
    expect(historyCancelSpy).toHaveBeenCalledOnce();
  });

  it('still acks if gmail-history-id update fails', async () => {
    const historyResponse = new Response('server error', { status: 500 });
    const historyCancelSpy = vi.spyOn(historyResponse.body!, 'cancel');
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
        return Promise.resolve(historyResponse);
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
    expect(historyCancelSpy).toHaveBeenCalledOnce();
  });

  it('schedules historyId reporting via waitUntil without blocking handleQueue', async () => {
    let resolveHistory!: (response: Response) => void;
    const pendingHistory = new Promise<Response>(resolve => {
      resolveHistory = resolve;
    });
    let markHistoryStarted!: () => void;
    const historyStarted = new Promise<void>(resolve => {
      markHistoryStarted = resolve;
    });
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
        markHistoryStarted();
        return pendingHistory;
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
    const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

    await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(ctx.waitUntil).toHaveBeenCalled();
    const scheduled = (ctx.waitUntil.mock.calls as [Promise<void>][]).map(([p]) => p);
    await historyStarted;
    const historyIdCall = kiloclawFetch.mock.calls.find((call: [Request]) =>
      new URL(call[0].url).pathname.includes('gmail-history-id')
    );
    expect(historyIdCall).toBeDefined();
    // Prove reportHistoryId itself is among the waitUntil promises (stays unsettled until resolveHistory).
    let scheduledSettled = false;
    const allScheduled = Promise.all(scheduled).then(() => {
      scheduledSettled = true;
    });
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
    expect(scheduledSettled).toBe(false);

    resolveHistory(new Response('ok', { status: 200 }));
    await allScheduled;
    expect(scheduledSettled).toBe(true);

    const body = JSON.parse(await historyIdCall![0].text()) as {
      userId: string;
      historyId: string;
    };
    expect(body).toEqual({ userId: TEST_USER, historyId: TEST_HISTORY_ID });
  });

  it('waitUntil reporting catches historyId failures and logs a warning', async () => {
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
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    const { env } = createMockEnv(kiloclawFetch);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const msg = createMockMessage({
      userId: TEST_USER,
      pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
      messageId: TEST_MESSAGE_ID,
    });
    const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

    await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);

    expect(ctx.waitUntil).toHaveBeenCalled();
    await Promise.all((ctx.waitUntil.mock.calls as [Promise<void>][]).map(([p]) => p));

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledWith(
      `[gmail-push] Failed to report historyId for user ${TEST_USER}`,
      {}
    );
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
      [`[gmail-push] Failed to report historyId for user ${TEST_USER}`, {}],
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
          new Response(
            JSON.stringify({
              flyAppName: null,
              flyMachineId: null,
              status: 'stopped',
              gmailNotificationsEnabled: false,
            })
          )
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

  describe('trace context propagation', () => {
    const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const TRACESTATE = 'rojo=00f067aa0ba902b7,us=1';

    it('forwards valid trace context to KILOCLAW hops, controller, and history-id', async () => {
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
        pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
        messageId: TEST_MESSAGE_ID,
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      });

      await handleQueue(createBatch([msg]), env);

      expect(msg.ack).toHaveBeenCalledOnce();
      const kiloRequests = kiloclawFetch.mock.calls.map(([req]) => req as Request);
      const paths = kiloRequests.map(req => new URL(req.url).pathname);
      expect(paths).toContain('/api/platform/status');
      expect(paths).toContain('/api/platform/gateway-token');
      expect(paths).toContain('/api/platform/gmail-history-id');
      for (const req of kiloRequests) {
        expect(req.headers.get('traceparent')).toBe(TRACEPARENT);
        expect(req.headers.get('tracestate')).toBe(TRACESTATE);
      }
      const [, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        RequestInit,
      ];
      const headers = init.headers as Record<string, string>;
      expect(headers.traceparent).toBe(TRACEPARENT);
      expect(headers.tracestate).toBe(TRACESTATE);
    });

    it.each([
      {
        name: 'malformed traceparent drops both headers',
        traceContext: { traceparent: 'bad-traceparent', tracestate: TRACESTATE },
        expectedParent: null,
        expectedState: null,
      },
      {
        name: 'malformed tracestate drops only tracestate',
        traceContext: { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) },
        expectedParent: TRACEPARENT,
        expectedState: null,
      },
      {
        name: 'untraced message emits no trace headers',
        traceContext: undefined,
        expectedParent: null,
        expectedState: null,
      },
    ])('$name', async ({ traceContext, expectedParent, expectedState }) => {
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
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        ...(traceContext ? { trace_context: traceContext } : {}),
      });

      await handleQueue(createBatch([msg]), env);

      expect(msg.ack).toHaveBeenCalledOnce();
      for (const [req] of kiloclawFetch.mock.calls as unknown as [Request][]) {
        expect(req.headers.get('traceparent')).toBe(expectedParent);
        expect(req.headers.get('tracestate')).toBe(expectedState);
      }
      const [, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        RequestInit,
      ];
      const headers = init.headers as Record<string, string>;
      expect(headers.traceparent ?? null).toBe(expectedParent);
      expect(headers.tracestate ?? null).toBe(expectedState);
    });

    it('preserves trace_context when re-enqueuing a retry', async () => {
      const kiloclawFetch = mockKiloclawResponses({
        flyAppName: null,
        flyMachineId: null,
        status: 'stopped',
        gmailNotificationsEnabled: false,
      });
      const { env, queueSend } = createMockEnv(kiloclawFetch);
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      });

      await handleQueue(createBatch([msg]), env);

      expect(msg.ack).toHaveBeenCalledOnce();
      expect(queueSend).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt: 1,
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        }),
        expect.objectContaining({ delaySeconds: 60 })
      );
    });

    it('emits the validated traceId on controller delivery failure and retry exhaustion logs', async () => {
      const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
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
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      });

      await handleQueue(createBatch([msg]), env);

      expect(consoleError).toHaveBeenCalledWith(
        `[gmail-push] Controller returned 500 for user ${TEST_USER}`,
        { traceId: TRACE_ID }
      );
      const logged = JSON.stringify(consoleError.mock.calls);
      expect(logged).not.toContain(TRACEPARENT);
      expect(logged).not.toContain(TRACESTATE);
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(queueSend).toHaveBeenCalledOnce();

      consoleError.mockClear();
      const dropped = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        attempt: 6,
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      });

      await handleQueue(createBatch([dropped]), env);

      expect(consoleError).toHaveBeenCalledWith(
        `[gmail-push] Max retries (6) exceeded for message ${TEST_MESSAGE_ID}, dropping`,
        { traceId: TRACE_ID }
      );
      expect(dropped.ack).toHaveBeenCalledOnce();
    });

    it('emits the validated traceId on queue processing and retry failure logs', async () => {
      const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
      const retryError = new Error('queue unavailable');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const idempotencyStub = {
        checkAndMark: vi.fn().mockRejectedValue(new Error('DO unavailable')),
      };
      const { env, queueSend } = createMockEnv(vi.fn(), idempotencyStub);
      queueSend.mockRejectedValue(retryError);
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      });

      await handleQueue(createBatch([msg]), env);

      expect(consoleError).toHaveBeenCalledWith(
        `[gmail-push] Idempotency check failed for user ${TEST_USER}`,
        expect.any(Error),
        { traceId: TRACE_ID }
      );
      expect(consoleError).toHaveBeenCalledWith(
        '[gmail-push] Queue message processing failed, retrying message',
        retryError,
        { traceId: TRACE_ID }
      );
      expect(consoleError).toHaveBeenCalledWith(
        '[gmail-push] Failed to retry queue message',
        retryError,
        { traceId: TRACE_ID }
      );
      expect(msg.ack).not.toHaveBeenCalled();
    });

    it('emits no traceId and logs no raw trace headers when queue trace context is malformed', async () => {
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
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('error', { status: 500 }));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
        trace_context: { traceparent: 'bad-traceparent', tracestate: TRACESTATE },
      });

      await handleQueue(createBatch([msg]), env);

      expect(consoleError.mock.calls[0]).toEqual([
        `[gmail-push] Controller returned 500 for user ${TEST_USER}`,
        {},
      ]);
      const logged = JSON.stringify(consoleError.mock.calls);
      expect(logged).not.toContain('bad-traceparent');
      expect(logged).not.toContain(TRACESTATE);
    });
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

    it('re-enqueues with backoff and acks when the idempotency lookup fails', async () => {
      const idempotencyError = new Error('DO unavailable');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const kiloclawFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const idempotencyStub = {
        checkAndMark: vi.fn().mockRejectedValue(idempotencyError),
      };
      const { env, queueSend } = createMockEnv(kiloclawFetch, idempotencyStub);
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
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
      expect(kiloclawFetch).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Idempotency check failed'),
        idempotencyError,
        {}
      );
    });
  });

  describe('queue failure handling', () => {
    it('re-enqueues a rejected message with the next attempt and logs the reason', async () => {
      const processingError = new Error('queue unavailable');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const idempotencyStub = {
        checkAndMark: vi.fn().mockRejectedValue(new Error('DO unavailable')),
      };
      const { env, queueSend } = createMockEnv(vi.fn(), idempotencyStub);
      queueSend.mockRejectedValueOnce(processingError).mockResolvedValue(undefined);
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });

      await handleQueue(createBatch([msg]), env);

      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Queue message processing failed'),
        processingError,
        {}
      );
      expect(queueSend).toHaveBeenCalledTimes(2);
      expect(queueSend).toHaveBeenLastCalledWith(
        expect.objectContaining({ attempt: 1, messageId: TEST_MESSAGE_ID }),
        { delaySeconds: 60 }
      );
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
    });

    it('does not reject handleQueue when re-enqueuing the failed message throws', async () => {
      const retryError = new Error('queue unavailable');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const idempotencyStub = {
        checkAndMark: vi.fn().mockRejectedValue(new Error('DO unavailable')),
      };
      const { env, queueSend } = createMockEnv(vi.fn(), idempotencyStub);
      queueSend.mockRejectedValue(retryError);
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });

      await expect(handleQueue(createBatch([msg]), env)).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to retry queue message'),
        retryError,
        {}
      );
      expect(msg.ack).not.toHaveBeenCalled();
    });
  });

  describe('in production', () => {
    /**
     * Production's `WORKER_ENV` on `env`, a broker whose bundle refuses `INTERNAL_API_SECRET`
     * (any secret read rejects, so a delivered call proves the sender minted), a minter that
     * issues or denies, and a legacy binding that must stay unread. A fresh binding per env
     * keeps the token client's per-binding cache from leaking between cases.
     */
    function useSts(env: AppEnv, answer: 'issue' | 'deny' | 'unavailable' = 'issue') {
      const getBundle = vi.fn(async () => ({
        status: 'ok' as const,
        workload: 'cloudflare-gmail-push',
        environment: 'production' as const,
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-11-28T00:00:00.000Z',
        secrets: {},
        missing: ['INTERNAL_API_SECRET'],
      }));
      const mintTokens = vi.fn(
        async (request: { tokens: Array<{ audience: string; scope: string }> }) =>
          answer === 'unavailable'
            ? { status: 'unavailable' as const, retryAfterSeconds: 5 }
            : {
                status: 'ok' as const,
                tokens: request.tokens.map(({ audience, scope }) =>
                  answer === 'issue'
                    ? {
                        status: 'issued' as const,
                        audience,
                        scope,
                        token: `minted-${scope}`,
                        jti: 'jti-gmail-push',
                        expiresAt: Math.floor(Date.now() / 1000) + 300,
                      }
                    : {
                        status: 'denied' as const,
                        audience,
                        scope,
                        reason: 'scope_not_allowed' as const,
                      }
                ),
              }
      );
      const legacyGet = vi.fn(() => Promise.resolve('legacy-internal-secret'));
      Object.assign(env, {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: 'production',
        STS: { getBundle, mintTokens },
        INTERNAL_API_SECRET: { get: legacyGet },
      });
      return { getBundle, mintTokens, legacyGet };
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('sends a per-route STS bearer on every KiloClaw call and acks the delivered message', async () => {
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
      const sts = useSts(env);
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
        messageId: TEST_MESSAGE_ID,
      });
      const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

      await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);
      await Promise.all((ctx.waitUntil.mock.calls as Array<[Promise<void>]>).map(([task]) => task));

      const calls = kiloclawFetch.mock.calls as unknown as [Request][];
      expect(calls.map(([req]) => new URL(req.url).pathname)).toEqual([
        '/api/platform/status',
        '/api/platform/gateway-token',
        '/api/platform/gmail-history-id',
      ]);
      // Each route carries a bearer minted for its own scope, never the shared secret.
      expect(calls.map(([req]) => req.headers.get('authorization'))).toEqual([
        'Bearer minted-kiloclaw:platform.status.read',
        'Bearer minted-kiloclaw:platform.gateway-token.read',
        'Bearer minted-kiloclaw:platform.gmail-history.write',
      ]);
      for (const [req] of calls) {
        expect(req.headers.get('x-internal-api-key')).toBeNull();
      }
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(queueSend).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('minted-kiloclaw');
    });

    it.each([
      ['deny', 'token_denied'],
      ['unavailable', 'token_unavailable'],
    ] as const)(
      'keeps the bounded backoff retry, logs the reason and takes no legacy read when STS %s gives no token',
      async (answer, reason) => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const kiloclawFetch = vi.fn();
        const { env, queueSend } = createMockEnv(kiloclawFetch);
        const sts = useSts(env, answer);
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
        expect(error).toHaveBeenCalledWith(expect.stringContaining(reason), {});
        expect(msg.ack).toHaveBeenCalledOnce();
        expect(msg.retry).not.toHaveBeenCalled();
        expect(sts.getBundle).not.toHaveBeenCalled();
        expect(sts.legacyGet).not.toHaveBeenCalled();
        expect(kiloclawFetch).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
      }
    );

    it('logs the credential reason and keeps the delivered message acked when reporting historyId is denied', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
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
      const sts = useSts(env);
      sts.mintTokens.mockImplementation(
        async (request: { tokens: Array<{ audience: string; scope: string }> }) => ({
          status: 'ok' as const,
          tokens: request.tokens.map(({ audience, scope }) =>
            scope.includes('gmail-history')
              ? {
                  status: 'denied' as const,
                  audience,
                  scope,
                  reason: 'scope_not_allowed' as const,
                }
              : {
                  status: 'issued' as const,
                  audience,
                  scope,
                  token: `minted-${scope}`,
                  jti: 'jti-gmail-push',
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                }
          ),
        })
      );
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY_WITH_HISTORY,
        messageId: TEST_MESSAGE_ID,
      });
      const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

      await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);
      await Promise.all((ctx.waitUntil.mock.calls as Array<[Promise<void>]>).map(([task]) => task));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('token_denied'), {});
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(queueSend).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
    });

    it.each([403, 500])(
      'keeps the backoff retry when the status lookup answers %i to the STS bearer',
      async status => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const kiloclawFetch = vi.fn((_req: Request) =>
          Promise.resolve(new Response('refused', { status }))
        );
        const { env, queueSend } = createMockEnv(kiloclawFetch);
        const sts = useSts(env);
        globalThis.fetch = vi.fn();
        const msg = createMockMessage({
          userId: TEST_USER,
          pubSubBody: TEST_PUBSUB_BODY,
          messageId: TEST_MESSAGE_ID,
        });
        const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

        await handleQueue(createBatch([msg]), env, ctx as unknown as ExecutionContext);

        expect(kiloclawFetch).toHaveBeenCalledTimes(2);
        expect(kiloclawFetch.mock.calls[0][0].headers.get('authorization')).toBe(
          'Bearer minted-kiloclaw:platform.status.read'
        );
        expect(kiloclawFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBeNull();
        expect(queueSend).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ attempt: 1, messageId: TEST_MESSAGE_ID }),
          { delaySeconds: 60 }
        );
        expect(msg.ack).toHaveBeenCalledOnce();
        expect(msg.retry).not.toHaveBeenCalled();
        expect(sts.legacyGet).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
      }
    );

    it('also sends per-route STS bearers in development without reading the internal secret', async () => {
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
      const sts = useSts(env);
      Object.assign(env, { WORKER_ENV: 'development' });
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      const msg = createMockMessage({
        userId: TEST_USER,
        pubSubBody: TEST_PUBSUB_BODY,
        messageId: TEST_MESSAGE_ID,
      });

      await handleQueue(createBatch([msg]), env);

      const calls = kiloclawFetch.mock.calls as unknown as [Request][];
      expect(calls.map(([req]) => req.headers.get('authorization'))).toEqual([
        'Bearer minted-kiloclaw:platform.status.read',
        'Bearer minted-kiloclaw:platform.gateway-token.read',
      ]);
      for (const [req] of calls) {
        expect(req.headers.get('x-internal-api-key')).toBeNull();
      }
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
    });

    it.each([undefined, '', 'staging', 'sts', 'Production'])(
      'keeps the backoff retry without any read or lookup under WORKER_ENV %j',
      async environment => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const kiloclawFetch = vi.fn();
        const { env, queueSend } = createMockEnv(kiloclawFetch);
        const sts = useSts(env);
        Object.assign(env, {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: environment,
        });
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
        expect(sts.mintTokens).not.toHaveBeenCalled();
        expect(sts.getBundle).not.toHaveBeenCalled();
        expect(sts.legacyGet).not.toHaveBeenCalled();
        expect(kiloclawFetch).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
      }
    );
  });
});
