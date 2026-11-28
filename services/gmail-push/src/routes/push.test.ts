import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv, HonoContext } from '../types';
import { secretsComparison } from '../secrets-compare';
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
