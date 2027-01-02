import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv, HonoContext } from '../types';
import { createMockStsBinding } from '../test-utils';
import { pushRoute } from './push';
import {
  GmailOidcEmailCache,
  gmailOidcEmailCacheKey,
  resetGmailOidcEmailCacheForTest,
} from './gmail-oidc-email-cache';

vi.mock('../auth/oidc', () => ({
  verifyOidcToken: vi.fn(),
}));

import { verifyOidcToken } from '../auth/oidc';

const mockValidateOidc = vi.mocked(verifyOidcToken);

const TEST_USER = 'user123';
const TEST_SA_EMAIL = 'gmail-push@my-project.iam.gserviceaccount.com';

function createApp(
  kiloFetch?: (req: Request) => Promise<Response>,
  envOverrides: Partial<Omit<AppEnv, 'WORKER_ENV' | 'OIDC_AUDIENCE_BASE'>> & {
    WORKER_ENV?: string;
    OIDC_AUDIENCE_BASE?: string;
  } = {}
) {
  const app = new Hono<HonoContext>();
  const mockQueue = {
    send: vi.fn(),
  };

  const defaultKiloFetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

  app.use('*', async (c, next) => {
    c.env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      KILOCLAW: { fetch: kiloFetch ?? defaultKiloFetch } as unknown as Fetcher,
      OIDC_AUDIENCE_BASE: 'https://example.test',
      STS: createMockStsBinding(),
      GMAIL_PUSH_QUEUE: mockQueue as unknown as Queue,
      IDEMPOTENCY: {} as unknown as DurableObjectNamespace,
      WORKER_ENV: 'production',
      ...envOverrides,
    } as unknown as AppEnv;
    await next();
  });

  app.route('/push', pushRoute);
  return { app, mockQueue };
}

function streamedRequest(
  stream: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {}
): Request {
  return new Request(`https://example.test/push/user/${TEST_USER}`, {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

describe('POST /push/user/:userId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGmailOidcEmailCacheForTest();
  });

  it.each([
    'a%0AHost:%20evil',
    'a%3FuserId=victim',
    'a..b',
    '..%2F..%2Fhealth',
    'a%20b',
    'a%09b',
    'a%0Db',
    'a%00b',
    'a%23b',
    'a%26b',
    'a%3Db',
    'a%5Cb',
    'a%25b',
    '%2Fa',
    'a%2F',
    'a%2F%2Fb',
    'x'.repeat(256),
  ])(
    'acks malformed userId %s without lookup, verification, enqueue, or logging it',
    async rawUserId => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const kiloFetch = vi.fn(() => Promise.resolve(new Response('{}')));
      const { app, mockQueue } = createApp(kiloFetch);

      const res = await app.request(`/push/user/${rawUserId}`, {
        method: 'POST',
        headers: { authorization: 'Bearer valid-token' },
        body: JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'm' } }),
      });

      expect(res.status).toBe(200);
      expect(kiloFetch).not.toHaveBeenCalled();
      expect(mockValidateOidc).not.toHaveBeenCalled();
      expect(mockQueue.send).not.toHaveBeenCalled();
      const logged = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
      expect(logged).not.toContain(decodeURIComponent(rawUserId));
      warn.mockRestore();
      error.mockRestore();
    }
  );

  it.each([
    '3f2b8c1e-9d4a-4e6b-8f7a-1c2d3e4f5a6b',
    'user123',
    'user@example.com',
    'user+tag@example.com',
    'oauth/google:118234567890',
    'oauth/apple:001.abc',
    'oauth/github|123',
    'oauth/github/123',
  ])('enqueues delivery for valid userId %s', async userId => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
    );
    const { app, mockQueue } = createApp(kiloFetch);

    const res = await app.request(`/push/user/${encodeURIComponent(userId)}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'm' } }),
    });

    expect(res.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(mockQueue.send).toHaveBeenCalledWith(expect.objectContaining({ userId }));
  });

  it('acks request without authorization header without platform lookup or enqueue', async () => {
    mockValidateOidc.mockResolvedValue({ valid: false, error: 'Missing authorization header' });
    const kiloFetch = vi.fn();
    const { app, mockQueue } = createApp(kiloFetch);

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
    expect(kiloFetch).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it('acks invalid OIDC token without platform lookup or enqueue', async () => {
    mockValidateOidc.mockResolvedValue({ valid: false, error: 'bad token' });
    const kiloFetch = vi.fn();
    const { app, mockQueue } = createApp(kiloFetch);

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer bad-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
    expect(kiloFetch).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it('passes authorization and per-user audience to OIDC verifier', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const { app } = createApp();

    await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(mockValidateOidc).toHaveBeenCalledWith(
      'Bearer valid-token',
      `https://example.test/push/user/${TEST_USER}`
    );
  });

  it('verifies the OIDC token before the platform email lookup', async () => {
    let resolveVerify!: (result: { valid: true; email: string }) => void;
    const verifyPromise = new Promise<{ valid: true; email: string }>(resolve => {
      resolveVerify = resolve;
    });
    let verifyStarted!: () => void;
    const verifyCalled = new Promise<void>(resolve => {
      verifyStarted = resolve;
    });
    mockValidateOidc.mockImplementation(() => {
      verifyStarted();
      return verifyPromise;
    });
    const kiloFetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
    );
    const { app, mockQueue } = createApp(kiloFetch);

    const requestPromise = app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'ordered' } }),
    });

    await verifyCalled;
    expect(mockValidateOidc).toHaveBeenCalledOnce();
    expect(kiloFetch).not.toHaveBeenCalled();

    resolveVerify({ valid: true, email: TEST_SA_EMAIL });
    const res = await requestPromise;

    expect(res.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(mockQueue.send).toHaveBeenCalledOnce();
  });

  it('enqueues message and returns 200 for valid OIDC with matching email', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const { app, mockQueue } = createApp();
    const pubSubBody = JSON.stringify({ message: { data: 'dGVzdA==', messageId: '123' } });

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-token',
        'content-type': 'application/json',
      },
      body: pubSubBody,
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).toHaveBeenCalledOnce();
    expect(mockQueue.send).toHaveBeenCalledWith({
      userId: TEST_USER,
      pubSubBody,
      messageId: '123',
    });
  });

  it('acks when OIDC email does not match stored email', async () => {
    mockValidateOidc.mockResolvedValue({
      valid: true,
      email: 'attacker@evil-project.iam.gserviceaccount.com',
    });
    const { app, mockQueue } = createApp();

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it('acks stale delivery when no OIDC email is stored (null)', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ gmailPushOidcEmail: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
    const { app, mockQueue } = createApp(kiloFetch);

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).not.toHaveBeenCalled();
    expect(mockValidateOidc).toHaveBeenCalledOnce();
  });

  it('acks when OIDC email lookup fails', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = () => Promise.resolve(new Response('Internal error', { status: 500 }));
    const { app, mockQueue } = createApp(kiloFetch);

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).not.toHaveBeenCalled();
    expect(mockValidateOidc).toHaveBeenCalledOnce();
  });

  it('acks oversized body without enqueuing', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const { app, mockQueue } = createApp();

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: 'x'.repeat(65_537),
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it('enqueues an authenticated body at the exact 65_536-byte boundary', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const { app, mockQueue } = createApp();
    const json = JSON.stringify({ message: { data: 'dGVzdA==', messageId: '123' } });
    const pubSubBody = json + ' '.repeat(65_536 - json.length);

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: pubSubBody,
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).toHaveBeenCalledExactlyOnceWith({
      userId: TEST_USER,
      pubSubBody,
      messageId: '123',
    });
  });

  it('acks a declared oversized body without reading the stream', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    });
    const { app, mockQueue } = createApp();

    const stream = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
    const res = await app.fetch(
      streamedRequest(stream, {
        'content-length': String(65_536 + 1),
      })
    );

    expect(res.status).toBe(200);
    expect(pull).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it('cancels an oversized streamed body without reading trailing chunks', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const pulled: number[] = [];
    let cancelled = false;
    let markCancelled!: () => void;
    const cancelCalled = new Promise<void>(resolve => {
      markCancelled = resolve;
    });
    const chunks = [new Uint8Array(40_000), new Uint8Array(40_000), new Uint8Array([0x78])];
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const index = pulled.length;
          pulled.push(index);
          const chunk = chunks[index];
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() {
          cancelled = true;
          markCancelled();
        },
      },
      { highWaterMark: 0 }
    );
    const { app, mockQueue } = createApp();

    const res = await app.fetch(streamedRequest(stream));

    expect(res.status).toBe(200);
    await cancelCalled;
    expect(cancelled).toBe(true);
    expect(pulled).toEqual([0, 1]);
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  describe('trace context propagation', () => {
    const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const TRACESTATE = 'rojo=00f067aa0ba902b7,us=1';
    const pubSubBody = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'trace-msg' } });

    it('forwards valid traceparent and tracestate to KILOCLAW and the queue', async () => {
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const kiloFetch = vi.fn((_req: Request) =>
        Promise.resolve(
          new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      );
      const { app, mockQueue } = createApp(kiloFetch);

      const res = await app.request(`/push/user/${TEST_USER}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-token',
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
        },
        body: pubSubBody,
      });

      expect(res.status).toBe(200);
      const request = kiloFetch.mock.calls[0][0];
      expect(request.headers.get('traceparent')).toBe(TRACEPARENT);
      expect(request.headers.get('tracestate')).toBe(TRACESTATE);
      expect(mockQueue.send).toHaveBeenCalledWith({
        userId: TEST_USER,
        pubSubBody,
        messageId: 'trace-msg',
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      });
    });

    it('drops both traceparent and tracestate when traceparent is malformed', async () => {
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const kiloFetch = vi.fn((_req: Request) =>
        Promise.resolve(
          new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      );
      const { app, mockQueue } = createApp(kiloFetch);

      const res = await app.request(`/push/user/${TEST_USER}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-token',
          traceparent: 'bad-traceparent',
          tracestate: TRACESTATE,
        },
        body: pubSubBody,
      });

      expect(res.status).toBe(200);
      const request = kiloFetch.mock.calls[0][0];
      expect(request.headers.get('traceparent')).toBeNull();
      expect(request.headers.get('tracestate')).toBeNull();
      expect(mockQueue.send).toHaveBeenCalledWith({
        userId: TEST_USER,
        pubSubBody,
        messageId: 'trace-msg',
      });
    });

    it('drops only tracestate when tracestate is malformed', async () => {
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const kiloFetch = vi.fn((_req: Request) =>
        Promise.resolve(
          new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      );
      const { app, mockQueue } = createApp(kiloFetch);

      const res = await app.request(`/push/user/${TEST_USER}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-token',
          traceparent: TRACEPARENT,
          tracestate: 'k'.repeat(513),
        },
        body: pubSubBody,
      });

      expect(res.status).toBe(200);
      const request = kiloFetch.mock.calls[0][0];
      expect(request.headers.get('traceparent')).toBe(TRACEPARENT);
      expect(request.headers.get('tracestate')).toBeNull();
      expect(mockQueue.send).toHaveBeenCalledWith({
        userId: TEST_USER,
        pubSubBody,
        messageId: 'trace-msg',
        trace_context: { traceparent: TRACEPARENT },
      });
    });

    it('emits no trace headers or trace_context for untraced requests', async () => {
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const kiloFetch = vi.fn((_req: Request) =>
        Promise.resolve(
          new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      );
      const { app, mockQueue } = createApp(kiloFetch);

      const res = await app.request(`/push/user/${TEST_USER}`, {
        method: 'POST',
        headers: { authorization: 'Bearer valid-token' },
        body: pubSubBody,
      });

      expect(res.status).toBe(200);
      const request = kiloFetch.mock.calls[0][0];
      expect(request.headers.get('traceparent')).toBeNull();
      expect(request.headers.get('tracestate')).toBeNull();
      expect(mockQueue.send).toHaveBeenCalledWith({
        userId: TEST_USER,
        pubSubBody,
        messageId: 'trace-msg',
      });
    });
  });

  describe('trace context logging', () => {
    const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
    const TRACESTATE = 'rojo=00f067aa0ba902b7,us=1';
    const PUB_SUB_BODY = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'm' } });

    it('emits the validated traceId on OIDC failure logs without raw trace headers', async () => {
      mockValidateOidc.mockResolvedValue({ valid: false, error: 'bad token' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app, mockQueue } = createApp(vi.fn());

      try {
        const res = await app.request(`/push/user/${TEST_USER}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer bad-token',
            traceparent: TRACEPARENT,
            tracestate: TRACESTATE,
          },
          body: PUB_SUB_BODY,
        });

        expect(res.status).toBe(200);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          `[gmail-push] OIDC validation failed for user ${TEST_USER}: bad token`,
          { traceId: TRACE_ID }
        );
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain(TRACEPARENT);
        expect(logged).not.toContain(TRACESTATE);
        expect(mockQueue.send).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('emits the validated traceId on the invalid userId log', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const kiloFetch = vi.fn();
      const { app, mockQueue } = createApp(kiloFetch);

      try {
        const res = await app.request('/push/user/a%20b', {
          method: 'POST',
          headers: { authorization: 'Bearer valid-token', traceparent: TRACEPARENT },
          body: PUB_SUB_BODY,
        });

        expect(res.status).toBe(200);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          '[gmail-push] Invalid userId parameter, ignoring delivery',
          { traceId: TRACE_ID }
        );
        expect(kiloFetch).not.toHaveBeenCalled();
        expect(mockQueue.send).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('emits the validated traceId on OIDC email lookup failure logs', async () => {
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { app, mockQueue } = createApp(() =>
        Promise.resolve(new Response('Internal error', { status: 500 }))
      );

      try {
        const res = await app.request(`/push/user/${TEST_USER}`, {
          method: 'POST',
          headers: { authorization: 'Bearer valid-token', traceparent: TRACEPARENT },
          body: PUB_SUB_BODY,
        });

        expect(res.status).toBe(200);
        expect(error).toHaveBeenCalledExactlyOnceWith(
          `[gmail-push] OIDC email lookup failed for user ${TEST_USER}: 500`,
          { traceId: TRACE_ID }
        );
        expect(mockQueue.send).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    it('emits no traceId and logs no raw trace headers for malformed traceparent', async () => {
      mockValidateOidc.mockResolvedValue({ valid: false, error: 'bad token' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createApp(vi.fn());

      try {
        const res = await app.request(`/push/user/${TEST_USER}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer bad-token',
            traceparent: 'bad-traceparent',
            tracestate: TRACESTATE,
          },
          body: PUB_SUB_BODY,
        });

        expect(res.status).toBe(200);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          `[gmail-push] OIDC validation failed for user ${TEST_USER}: bad token`,
          {}
        );
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain('bad-traceparent');
        expect(logged).not.toContain(TRACESTATE);
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe('POST /push/user/:userId in production', () => {
  const PUSH_BODY = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'msg-sts' } });

  /**
   * Production's `WORKER_ENV`, a broker whose bundle refuses `INTERNAL_API_SECRET` (any secret
   * read rejects, so a lookup proves the sender minted), a minter that issues or denies, and a
   * legacy binding that must stay unread. A fresh binding per env keeps the token client's
   * per-binding cache from leaking between cases.
   */
  function stsEnv(answer: 'issue' | 'deny' | 'unavailable' = 'issue') {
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
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
      STS: { getBundle, mintTokens },
      INTERNAL_API_SECRET: { get: legacyGet },
    } as unknown as Partial<AppEnv>;
    return { env, getBundle, mintTokens, legacyGet };
  }

  function executionContext() {
    return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetGmailOidcEmailCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends an STS bearer to KiloClaw, keeps the OIDC check and enqueues once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn((_req: Request) =>
      Promise.resolve(
        new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), { status: 200 })
      )
    );
    const sts = stsEnv();
    const { app, mockQueue } = createApp(kiloFetch, sts.env);
    const ctx = executionContext();

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      ctx
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(kiloFetch.mock.calls[0][0].headers.get('authorization')).toBe(
      'Bearer minted-kiloclaw:platform.gmail-oidc.read'
    );
    expect(kiloFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBeNull();
    expect(mockValidateOidc).toHaveBeenCalledWith(
      'Bearer valid-token',
      `https://example.test/push/user/${TEST_USER}`
    );
    expect(mockQueue.send).toHaveBeenCalledExactlyOnceWith({
      userId: TEST_USER,
      pubSubBody: PUSH_BODY,
      messageId: 'msg-sts',
    });
    expect(sts.getBundle).not.toHaveBeenCalled();
    expect(sts.legacyGet).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('minted-kiloclaw');
  });

  it.each([
    ['an invalid OIDC token', 'Bearer bad-token', { valid: false, error: 'bad token' } as const],
    ['no authorization header', undefined, { valid: false, error: 'Missing header' } as const],
  ])(
    'acks without minting, lookup, or enqueuing for %s',
    async (_case, authorization, oidcResult) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockValidateOidc.mockResolvedValue(oidcResult);
      const kiloFetch = vi.fn();
      const sts = stsEnv();
      const { app, mockQueue } = createApp(kiloFetch, sts.env);
      const ctx = executionContext();

      const res = await app.request(
        `/push/user/${TEST_USER}`,
        {
          method: 'POST',
          headers: authorization === undefined ? {} : { authorization },
          body: PUSH_BODY,
        },
        undefined,
        ctx
      );

      expect(mockValidateOidc).toHaveBeenCalledExactlyOnceWith(
        authorization,
        `https://example.test/push/user/${TEST_USER}`
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(sts.mintTokens).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(kiloFetch).not.toHaveBeenCalled();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['deny', 'token_denied'],
    ['unavailable', 'token_unavailable'],
  ] as const)(
    'answers 503 without a legacy read, lookup or enqueue when STS %s gives no token',
    async (answer, reason) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const kiloFetch = vi.fn();
      const sts = stsEnv(answer);
      const { app, mockQueue } = createApp(kiloFetch, sts.env);

      const res = await app.request(
        `/push/user/${TEST_USER}`,
        { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
        undefined,
        executionContext()
      );

      // Pub/Sub redelivers on 503, so a grant or deployment fix inside its bounded retry
      // window still delivers the push instead of dropping it.
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false });
      expect(error).toHaveBeenCalledWith(expect.stringContaining(reason), {});
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(kiloFetch).not.toHaveBeenCalled();
      expect(mockValidateOidc).toHaveBeenCalledOnce();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );

  it('acknowledges a 403 lookup like every other lookup failure', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn((_req: Request) =>
      Promise.resolve(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))
    );
    const sts = stsEnv();
    const { app, mockQueue } = createApp(kiloFetch, sts.env);

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      executionContext()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(kiloFetch.mock.calls[0][0].headers.get('authorization')).toBe(
      'Bearer minted-kiloclaw:platform.gmail-oidc.read'
    );
    expect(kiloFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBeNull();
    expect(sts.getBundle).not.toHaveBeenCalled();
    expect(sts.legacyGet).not.toHaveBeenCalled();
    expect(mockValidateOidc).toHaveBeenCalledOnce();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it.each([400, 401, 404, 500, 503])(
    'still acknowledges a lookup answering %i, as under the Secrets Store source',
    async status => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const sts = stsEnv();
      const { app, mockQueue } = createApp(
        () => Promise.resolve(new Response('failed', { status })),
        sts.env
      );

      const res = await app.request(
        `/push/user/${TEST_USER}`,
        { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
        undefined,
        executionContext()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(mockValidateOidc).toHaveBeenCalledOnce();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );

  it('sends an STS bearer and acknowledges a 403 lookup in local development', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn((_req: Request) =>
      Promise.resolve(new Response('Forbidden', { status: 403 }))
    );
    const sts = stsEnv();
    const { app, mockQueue } = createApp(kiloFetch, { ...sts.env, WORKER_ENV: 'development' });

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: PUSH_BODY,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(kiloFetch.mock.calls[0][0].headers.get('authorization')).toBe(
      'Bearer minted-kiloclaw:platform.gmail-oidc.read'
    );
    expect(kiloFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBeNull();
    expect(sts.getBundle).not.toHaveBeenCalled();
    expect(sts.legacyGet).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'staging', 'sts', 'Production'])(
    'fails closed before minting or lookup under WORKER_ENV %j',
    async environment => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
      const kiloFetch = vi.fn();
      const sts = stsEnv();
      const { app, mockQueue } = createApp(kiloFetch, { ...sts.env, WORKER_ENV: environment });

      const res = await app.request(
        `/push/user/${TEST_USER}`,
        { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
        undefined,
        executionContext()
      );

      // Hono's default handler answers 500, so Pub/Sub redelivers the push.
      expect(res.status).toBe(500);
      expect(sts.mintTokens).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(kiloFetch).not.toHaveBeenCalled();
      expect(mockValidateOidc).toHaveBeenCalledOnce();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );
});

describe('Gmail OIDC email cache on push route', () => {
  const PUB_SUB_BODY = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'cached-msg' } });
  const ROTATED_SA_EMAIL = 'rotated@example.test';

  function emailResponse(email: string | null) {
    return new Response(JSON.stringify({ gmailPushOidcEmail: email }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  function postPush(app: Hono<HonoContext>, token = 'Bearer valid-token') {
    return app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: token },
      body: PUB_SUB_BODY,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetGmailOidcEmailCacheForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips credential and platform lookup on repeated matching deliveries', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const sts = createMockStsBinding();
    const { app, mockQueue } = createApp(kiloFetch, {
      STS: sts as unknown as NonNullable<AppEnv['STS']>,
    });

    const first = await postPush(app);
    const second = await postPush(app);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockValidateOidc).toHaveBeenCalledTimes(2);
    expect(sts.mintTokens).toHaveBeenCalledOnce();
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(mockQueue.send).toHaveBeenCalledTimes(2);
  });

  it('refreshes a cached email when the authoritative email rotates', async () => {
    let storedEmail: string | null = TEST_SA_EMAIL;
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(storedEmail)));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    expect(kiloFetch).toHaveBeenCalledOnce();

    storedEmail = ROTATED_SA_EMAIL;
    mockValidateOidc.mockResolvedValue({ valid: true, email: ROTATED_SA_EMAIL });
    const rotated = await postPush(app);
    const rotatedAgain = await postPush(app);

    expect(rotated.status).toBe(200);
    expect(rotatedAgain.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledTimes(2);
    expect(mockQueue.send).toHaveBeenCalledTimes(3);
  });

  it('does not evict a cached email when a mismatched token is rejected', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    expect(kiloFetch).toHaveBeenCalledOnce();

    mockValidateOidc.mockResolvedValue({ valid: true, email: ROTATED_SA_EMAIL });
    const mismatched = await postPush(app, 'Bearer mismatched-token');
    expect(mismatched.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledTimes(2);
    expect(mockQueue.send).toHaveBeenCalledOnce();

    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const matching = await postPush(app);
    expect(matching.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledTimes(2);
    expect(mockQueue.send).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not cache a refreshed lookup that still mismatches the verified token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    mockValidateOidc.mockResolvedValue({ valid: true, email: ROTATED_SA_EMAIL });
    await postPush(app);
    await postPush(app);

    expect(kiloFetch).toHaveBeenCalledTimes(3);
    expect(mockQueue.send).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not cache lookup failures', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(new Response('failed', { status: 500 })));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    await postPush(app);

    expect(kiloFetch).toHaveBeenCalledTimes(2);
    expect(mockQueue.send).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('does not cache disconnected null emails and rechecks after reconnect', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve(emailResponse(null)))
      .mockImplementationOnce(() => Promise.resolve(emailResponse(null)))
      .mockImplementationOnce(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    await postPush(app);
    await postPush(app);

    expect(kiloFetch).toHaveBeenCalledTimes(3);
    expect(mockQueue.send).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('verifies the OIDC token on every request even after caching an email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    mockValidateOidc.mockResolvedValue({ valid: false, error: 'bad token' });
    await postPush(app, 'Bearer bad-token');
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    await postPush(app);

    expect(mockValidateOidc).toHaveBeenCalledTimes(3);
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(mockQueue.send).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('expires a cached email five seconds after lookup start without sliding', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const { app, mockQueue } = createApp(kiloFetch);

    await postPush(app);
    now += 4_000;
    await postPush(app);
    expect(kiloFetch).toHaveBeenCalledOnce();

    now += 1_001;
    await postPush(app);
    expect(kiloFetch).toHaveBeenCalledTimes(2);
    expect(mockQueue.send).toHaveBeenCalledTimes(3);
  });

  it('validates WORKER_ENV even when a matching cached entry exists', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const { app, mockQueue } = createApp(kiloFetch);
    await postPush(app);

    const invalidEnvSts = createMockStsBinding();
    const invalid = createApp(kiloFetch, {
      STS: invalidEnvSts as unknown as NonNullable<AppEnv['STS']>,
      WORKER_ENV: 'staging',
    });
    const res = await postPush(invalid.app);

    expect(res.status).toBe(500);
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(invalidEnvSts.mintTokens).not.toHaveBeenCalled();
    expect(mockQueue.send).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it('scopes cached entries by audience base and worker environment', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() => Promise.resolve(emailResponse(TEST_SA_EMAIL)));
    const production = createApp(kiloFetch);
    await postPush(production.app);

    const development = createApp(kiloFetch, { WORKER_ENV: 'development' });
    await postPush(development.app);
    expect(kiloFetch).toHaveBeenCalledTimes(2);

    const otherAudience = createApp(kiloFetch, {
      OIDC_AUDIENCE_BASE: 'https://other.example.test',
    });
    await postPush(otherAudience.app);
    expect(kiloFetch).toHaveBeenCalledTimes(3);

    await postPush(development.app);
    expect(kiloFetch).toHaveBeenCalledTimes(3);
  });

  it('prevents an older in-flight lookup from replacing a newer cached entry', async () => {
    mockValidateOidc.mockImplementation(async authHeader => {
      if (authHeader === 'Bearer token-a') {
        return { valid: true, email: TEST_SA_EMAIL };
      }
      return { valid: true, email: ROTATED_SA_EMAIL };
    });
    const resolvers: Array<(response: Response) => void> = [];
    const kiloFetch = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          resolvers.push(resolve);
        })
    );
    const { app, mockQueue } = createApp(kiloFetch);

    async function waitForFetchCount(count: number) {
      for (let attempt = 0; attempt < 100 && kiloFetch.mock.calls.length < count; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(kiloFetch).toHaveBeenCalledTimes(count);
    }

    const olderRequest = postPush(app, 'Bearer token-a');
    await waitForFetchCount(1);
    const newerRequest = postPush(app, 'Bearer token-b');
    await waitForFetchCount(2);

    resolvers[1](emailResponse(ROTATED_SA_EMAIL));
    expect((await newerRequest).status).toBe(200);
    expect(mockQueue.send).toHaveBeenCalledOnce();

    resolvers[0](emailResponse(TEST_SA_EMAIL));
    expect((await olderRequest).status).toBe(200);
    expect(mockQueue.send).toHaveBeenCalledTimes(2);

    const cachedNewer = await postPush(app, 'Bearer token-b');
    expect(cachedNewer.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledTimes(2);
    expect(mockQueue.send).toHaveBeenCalledTimes(3);

    const freshRequest = postPush(app, 'Bearer token-a');
    await waitForFetchCount(3);
    resolvers[2](emailResponse(TEST_SA_EMAIL));
    expect((await freshRequest).status).toBe(200);

    const cachedOlder = await postPush(app, 'Bearer token-a');
    expect(cachedOlder.status).toBe(200);
    expect(kiloFetch).toHaveBeenCalledTimes(3);
    expect(mockQueue.send).toHaveBeenCalledTimes(5);
  });
});

describe('GmailOidcEmailCache', () => {
  function store(cache: GmailOidcEmailCache, key: string, email: string) {
    const lookup = cache.beginLookup(key);
    cache.commitLookup(key, lookup, email);
  }

  it('expires entries at the TTL from lookup start without extending on reads', () => {
    let now = 0;
    const cache = new GmailOidcEmailCache({ ttlMs: 5_000, now: () => now });
    const key = gmailOidcEmailCacheKey('user', 'https://example.test', 'production');

    const lookup = cache.beginLookup(key);
    now = 4_000;
    cache.commitLookup(key, lookup, TEST_SA_EMAIL);
    now = 4_999;
    expect(cache.get(key)).toBe(TEST_SA_EMAIL);
    now = 5_000;
    expect(cache.get(key)).toBeUndefined();
  });

  it('evicts the least recently used entry at capacity', () => {
    const cache = new GmailOidcEmailCache({ maxEntries: 2 });
    store(cache, 'a', 'a@example.test');
    store(cache, 'b', 'b@example.test');
    expect(cache.get('a')).toBe('a@example.test');
    store(cache, 'c', 'c@example.test');

    expect(cache.get('a')).toBe('a@example.test');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBe('c@example.test');
  });

  it('bounds pending lookups to the cache capacity and rejects evicted commits', () => {
    const cache = new GmailOidcEmailCache({ maxEntries: 2 });
    const first = cache.beginLookup('a');
    const second = cache.beginLookup('b');
    const third = cache.beginLookup('c');

    cache.commitLookup('a', first, 'a@example.test');
    expect(cache.get('a')).toBeUndefined();

    cache.commitLookup('c', third, 'c@example.test');
    cache.commitLookup('b', second, 'b@example.test');
    expect(cache.get('c')).toBe('c@example.test');
    expect(cache.get('b')).toBe('b@example.test');
  });

  it('rejects stale in-flight commits after invalidation or a newer lookup', () => {
    const cache = new GmailOidcEmailCache();
    store(cache, 'a', 'old@example.test');
    const oldLookup = cache.beginLookup('a');
    cache.invalidate('a');
    cache.commitLookup('a', oldLookup, 'stale@example.test');
    expect(cache.get('a')).toBeUndefined();

    const firstLookup = cache.beginLookup('b');
    const secondLookup = cache.beginLookup('b');
    cache.commitLookup('b', firstLookup, 'older@example.test');
    expect(cache.get('b')).toBeUndefined();
    cache.commitLookup('b', secondLookup, 'newer@example.test');
    expect(cache.get('b')).toBe('newer@example.test');
  });
});
