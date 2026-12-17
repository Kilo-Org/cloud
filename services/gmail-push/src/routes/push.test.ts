import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv, HonoContext } from '../types';
import { pushRoute } from './push';

vi.mock('../auth/oidc', () => ({
  validateOidcToken: vi.fn(),
}));

import { validateOidcToken } from '../auth/oidc';

const mockValidateOidc = vi.mocked(validateOidcToken);

const TEST_USER = 'user123';
const TEST_SA_EMAIL = 'gmail-push@my-project.iam.gserviceaccount.com';

function createApp(
  kiloFetch?: (req: Request) => Promise<Response>,
  envOverrides: Partial<Omit<AppEnv, 'WORKER_ENV'>> & { WORKER_ENV?: string } = {}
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
      KILOCLAW: { fetch: kiloFetch ?? defaultKiloFetch } as unknown as Fetcher,
      OIDC_AUDIENCE_BASE: 'https://kiloclaw-gmail.kiloapps.io',
      INTERNAL_API_SECRET: { get: () => Promise.resolve('test-internal-secret') },
      GMAIL_PUSH_QUEUE: mockQueue as unknown as Queue,
      IDEMPOTENCY: {} as unknown as DurableObjectNamespace,
      // Local development reads the Secrets Store binding above.
      WORKER_ENV: 'development',
      ...envOverrides,
    } as unknown as AppEnv;
    await next();
  });

  app.route('/push', pushRoute);
  return { app, mockQueue };
}

describe('POST /push/user/:userId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('acks request without authorization header', async () => {
    mockValidateOidc.mockResolvedValue({ valid: false, error: 'Missing authorization header' });
    const { app } = createApp();

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
  });

  it('acks invalid OIDC token', async () => {
    mockValidateOidc.mockResolvedValue({ valid: false, error: 'bad token' });
    const { app } = createApp();

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer bad-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
  });

  it('passes audience and allowedEmail to OIDC validator', async () => {
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const { app } = createApp();

    await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(mockValidateOidc).toHaveBeenCalledWith(
      'Bearer valid-token',
      `https://kiloclaw-gmail.kiloapps.io/push/user/${TEST_USER}`,
      TEST_SA_EMAIL
    );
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
    mockValidateOidc.mockResolvedValue({ valid: false, error: 'Unexpected email' });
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
    expect(mockValidateOidc).not.toHaveBeenCalled();
  });

  it('acks when OIDC email lookup fails', async () => {
    const kiloFetch = () => Promise.resolve(new Response('Internal error', { status: 500 }));
    const { app, mockQueue } = createApp(kiloFetch);

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: JSON.stringify({ message: { data: 'dGVzdA==' } }),
    });

    expect(res.status).toBe(200);
    expect(mockQueue.send).not.toHaveBeenCalled();
    expect(mockValidateOidc).not.toHaveBeenCalled();
  });

  it('acks oversized payload without enqueuing', async () => {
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
});

describe('POST /push/user/:userId in production', () => {
  const PUSH_BODY = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'msg-sts' } });

  /**
   * Production's `WORKER_ENV`, a broker whose bundle refuses `INTERNAL_API_SECRET` (any secret
   * read rejects, so a lookup proves the sender minted), a minter that issues or denies, and a
   * legacy binding that must stay unread. The leftover sender switch points at the shared
   * secret, to show production ignores it. A fresh binding per env keeps the token client's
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
      KILOCLAW_PLATFORM_AUTH: 'legacy',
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
      `https://kiloclaw-gmail.kiloapps.io/push/user/${TEST_USER}`,
      TEST_SA_EMAIL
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
    'acks without enqueuing for %s after the STS bearer lookup',
    async (_case, authorization, oidcResult) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockValidateOidc.mockResolvedValue(oidcResult);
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
        {
          method: 'POST',
          headers: authorization === undefined ? {} : { authorization },
          body: PUSH_BODY,
        },
        undefined,
        ctx
      );

      expect(kiloFetch.mock.calls[0][0].headers.get('authorization')).toBe(
        'Bearer minted-kiloclaw:platform.gmail-oidc.read'
      );
      expect(kiloFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBeNull();
      expect(mockValidateOidc).toHaveBeenCalledExactlyOnceWith(
        authorization,
        `https://kiloclaw-gmail.kiloapps.io/push/user/${TEST_USER}`,
        TEST_SA_EMAIL
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(mockQueue.send).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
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
      expect(error).toHaveBeenCalledWith(expect.stringContaining(reason));
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(kiloFetch).not.toHaveBeenCalled();
      expect(mockValidateOidc).not.toHaveBeenCalled();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );

  it('acknowledges a 403 lookup like every other lookup failure', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
    expect(mockValidateOidc).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it.each([400, 401, 404, 500, 503])(
    'still acknowledges a lookup answering %i, as under the Secrets Store source',
    async status => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
      expect(mockValidateOidc).not.toHaveBeenCalled();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );

  it('still acknowledges a 403 lookup in local development', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app, mockQueue } = createApp(
      () => Promise.resolve(new Response('Forbidden', { status: 403 })),
      { WORKER_ENV: 'development' }
    );

    const res = await app.request(`/push/user/${TEST_USER}`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: PUSH_BODY,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it.each([undefined, 'staging', 'sts'])(
    'fails the push before any lookup or read under WORKER_ENV %j',
    async environment => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(sts.legacyGet).not.toHaveBeenCalled();
      expect(kiloFetch).not.toHaveBeenCalled();
      expect(mockValidateOidc).not.toHaveBeenCalled();
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );
});
