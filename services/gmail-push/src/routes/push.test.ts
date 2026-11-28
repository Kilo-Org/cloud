import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv, HonoContext } from '../types';
import { secretsComparison } from '../secrets-compare';
import { resetStsReadMarkerForTest, STS_SOURCE_READ_EVENT } from '../secrets';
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
  envOverrides: Partial<AppEnv> = {}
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
    mockValidateOidc.mockResolvedValue({
      valid: false,
      error: 'Unexpected email: attacker-sa@evil-project.iam.gserviceaccount.com',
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

describe('POST /push/user/:userId source comparison cue', () => {
  const PUSH_BODY = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'msg-1' } });

  /** Comparison on, with a broker that would answer: only the route's own guards can stop it. */
  function comparingEnv() {
    const getBundle = vi.fn();
    const env = {
      SECRETS_COMPARE_ENABLED: 'true',
      SECRETS_SOURCE: 'secrets-store',
      STS: { getBundle },
    } as unknown as Partial<AppEnv>;
    return { env, getBundle };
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

  it('hands over the key the lookup sent only after the OIDC token verifies', async () => {
    const accepted = vi.spyOn(secretsComparison, 'accepted');
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), { status: 200 })
      )
    );
    const { app, mockQueue } = createApp(kiloFetch);
    const ctx = executionContext();

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      ctx
    );

    expect(accepted).toHaveBeenCalledOnce();
    const [, lifetime, key] = accepted.mock.calls[0];
    expect(lifetime()).toBe(ctx);
    // The exact value the successful lookup sent.
    const lookup = kiloFetch.mock.calls[0] as unknown as [Request];
    expect(key).toEqual({
      route: 'push',
      selected: lookup[0].headers.get('x-internal-api-key'),
    });
    expect(key.selected).toBe('test-internal-secret');
    expect(mockValidateOidc.mock.invocationCallOrder[0]).toBeLessThan(
      accepted.mock.invocationCallOrder[0]
    );
    // Comparison is off without SECRETS_COMPARE_ENABLED: nothing scheduled, response unchanged.
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockQueue.send).toHaveBeenCalledOnce();
  });

  it('keeps an accepted push unchanged when waitUntil refuses the comparison', async () => {
    const accepted = vi.spyOn(secretsComparison, 'accepted');
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const comparing = comparingEnv();
    const { app, mockQueue } = createApp(undefined, comparing.env);
    const waitUntil = vi.fn(() => {
      throw new Error('waitUntil is not available');
    });
    const ctx = { ...executionContext(), waitUntil };

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      ctx
    );

    expect(accepted).toHaveBeenCalledOnce();
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(comparing.getBundle).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockQueue.send).toHaveBeenCalledOnce();
  });

  it.each([
    ['an invalid OIDC token', 'Bearer bad-token', { valid: false, error: 'bad token' } as const],
    ['no authorization header', undefined, { valid: false, error: 'Missing header' } as const],
  ])(
    'starts no comparison for %s even though the lookup returned 2xx',
    async (_case, authorization, oidcResult) => {
      const accepted = vi.spyOn(secretsComparison, 'accepted');
      mockValidateOidc.mockResolvedValue(oidcResult);
      const kiloFetch = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), { status: 200 })
        )
      );
      const comparing = comparingEnv();
      const { app, mockQueue } = createApp(kiloFetch, comparing.env);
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

      expect(kiloFetch).toHaveBeenCalledOnce();
      expect(mockValidateOidc).toHaveBeenCalledOnce();
      expect(accepted).not.toHaveBeenCalled();
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      expect(comparing.getBundle).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(mockQueue.send).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a refused lookup (403)', new Response('Forbidden', { status: 403 })],
    ['a failed lookup (500)', new Response('Internal error', { status: 500 })],
    [
      'a lookup with no OIDC email',
      new Response(JSON.stringify({ gmailPushOidcEmail: null }), { status: 200 }),
    ],
  ])('starts no comparison after %s', async (_case, response) => {
    const accepted = vi.spyOn(secretsComparison, 'accepted');
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const comparing = comparingEnv();
    const { app, mockQueue } = createApp(() => Promise.resolve(response), comparing.env);
    const ctx = executionContext();

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      ctx
    );

    expect(accepted).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(comparing.getBundle).not.toHaveBeenCalled();
    expect(mockValidateOidc).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockQueue.send).not.toHaveBeenCalled();
  });
});

describe('POST /push/user/:userId under the production sts source', () => {
  const PUSH_BODY = JSON.stringify({ message: { data: 'dGVzdA==', messageId: 'msg-sts' } });

  /**
   * The production source settings, a broker answering `served` (or refusing the name), and a
   * legacy binding that must stay unread.
   */
  function stsEnv(served: string | null) {
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'cloudflare-gmail-push',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-28T00:00:00.000Z',
      secrets: served === null ? {} : { INTERNAL_API_SECRET: { value: served, version: 1 } },
      missing: served === null ? ['INTERNAL_API_SECRET'] : [],
    }));
    const legacyGet = vi.fn(() => Promise.resolve('legacy-internal-secret'));
    const env = {
      SECRETS_SOURCE: 'sts',
      SECRETS_COMPARE_ENABLED: 'false',
      STS: { getBundle },
      INTERNAL_API_SECRET: { get: legacyGet },
    } as unknown as Partial<AppEnv>;
    return { env, getBundle, legacyGet };
  }

  function executionContext() {
    return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetStsReadMarkerForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the bundle key to KiloClaw, keeps the OIDC check and enqueues once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const accepted = vi.spyOn(secretsComparison, 'accepted');
    mockValidateOidc.mockResolvedValue({ valid: true, email: TEST_SA_EMAIL });
    const kiloFetch = vi.fn((_req: Request) =>
      Promise.resolve(
        new Response(JSON.stringify({ gmailPushOidcEmail: TEST_SA_EMAIL }), { status: 200 })
      )
    );
    const sts = stsEnv('bundle-internal-secret');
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
    expect(kiloFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBe(
      'bundle-internal-secret'
    );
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
    expect(sts.getBundle).toHaveBeenCalledOnce();
    expect(sts.legacyGet).not.toHaveBeenCalled();
    // The selected-source marker, not a comparison: the switch turns the comparison off.
    expect(log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT)).toEqual([
      [STS_SOURCE_READ_EVENT, { source: 'sts' }],
    ]);
    expect(accepted).toHaveBeenCalledOnce();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-internal-secret');
  });

  it('fails the push without a legacy read when the broker refuses the name', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kiloFetch = vi.fn();
    const sts = stsEnv(null);
    const { app, mockQueue } = createApp(kiloFetch, sts.env);

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      executionContext()
    );

    // As with a failed Secrets Store read: Hono's default handler answers 500, so Pub/Sub
    // redelivers the push.
    expect(res.status).toBe(500);
    expect(console.error).toHaveBeenCalledOnce();
    expect(sts.getBundle).toHaveBeenCalledOnce();
    expect(sts.legacyGet).not.toHaveBeenCalled();
    expect(kiloFetch).not.toHaveBeenCalled();
    expect(mockValidateOidc).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT)).toEqual([]);
  });

  it('answers 503 so Pub/Sub redelivers when KiloClaw refuses the bundle key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kiloFetch = vi.fn((_req: Request) =>
      Promise.resolve(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))
    );
    const sts = stsEnv('bundle-internal-secret');
    const { app, mockQueue } = createApp(kiloFetch, sts.env);

    const res = await app.request(
      `/push/user/${TEST_USER}`,
      { method: 'POST', headers: { authorization: 'Bearer valid-token' }, body: PUSH_BODY },
      undefined,
      executionContext()
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
    expect(kiloFetch).toHaveBeenCalledOnce();
    expect(kiloFetch.mock.calls[0][0].headers.get('x-internal-api-key')).toBe(
      'bundle-internal-secret'
    );
    expect(sts.getBundle).toHaveBeenCalledOnce();
    expect(sts.legacyGet).not.toHaveBeenCalled();
    expect(mockValidateOidc).not.toHaveBeenCalled();
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it.each([400, 401, 404, 500, 503])(
    'still acknowledges a lookup answering %i, as under the Secrets Store source',
    async status => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const sts = stsEnv('bundle-internal-secret');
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

  it('still acknowledges a 403 lookup under the Secrets Store source', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app, mockQueue } = createApp(
      () => Promise.resolve(new Response('Forbidden', { status: 403 })),
      { SECRETS_SOURCE: 'secrets-store' }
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
});
