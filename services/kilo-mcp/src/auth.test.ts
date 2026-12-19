import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearKiloSessionTokenCache,
  forwardedAuthFromProps,
  invalidateKiloSessionTokenCache,
  ORGANIZATION_ID_HEADER,
  verifyKiloSessionToken,
} from './auth';
import type { GrantProps } from './types';

describe('auth (props-derived identity)', () => {
  it('names the organization header apps/web reads', () => {
    expect(ORGANIZATION_ID_HEADER).toBe('x-kilocode-organizationid');
  });

  it('forwards the grant Kilo token and organization as a bearer + org header value', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: 'org-uuid-1',
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
    });
    expect(auth).toEqual({
      authorization: 'Bearer kilo-tok',
      organizationId: 'org-uuid-1',
      kiloUserId: 'user-1',
      clientId: 'client-1',
      adminEnabled: false,
      adminEligible: false,
    });
  });

  it('omits the organization for a personal grant (a caller header is never consulted)', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
    });
    expect(auth.organizationId).toBeUndefined();
    expect(auth.authorization).toBe('Bearer kilo-tok');
  });

  it('forwards the admin opt-in when the grant props carry it', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      adminEnabled: true,
    });
    expect(auth.adminEnabled).toBe(true);
  });

  it('fails closed for a grant issued before the admin opt-in existed', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
    });
    expect(auth.adminEnabled).toBe(false);
  });

  it('fails closed when the grant opted out', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      adminEnabled: false,
    });
    expect(auth.adminEnabled).toBe(false);
  });

  it('forwards the admin eligibility the grant carries', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      adminEligible: true,
    });
    expect(auth.adminEligible).toBe(true);
  });

  it('fails closed for admin eligibility: absent and non-true stay false', () => {
    for (const props of [
      { adminEligible: undefined },
      { adminEligible: false },
      // A pre-feature grant carries no adminEligible key at all.
      {},
    ] as Array<Pick<GrantProps, 'adminEligible'>>) {
      const auth = forwardedAuthFromProps({
        kiloUserId: 'user-1',
        organizationId: null,
        kiloToken: 'kilo-tok',
        clientId: 'client-1',
        ...props,
      });
      expect(auth.adminEligible).toBe(false);
    }
  });

  it('forwards the grant connection id the protected tools bind a request to', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      sessionId: 'sess-1',
    });
    expect(auth.sessionId).toBe('sess-1');
  });

  it('omits the connection id when the grant carries none or an empty one', () => {
    for (const sessionId of [undefined, '']) {
      const auth = forwardedAuthFromProps({
        kiloUserId: 'user-1',
        organizationId: null,
        kiloToken: 'kilo-tok',
        clientId: 'client-1',
        sessionId,
      });
      expect(auth.sessionId).toBeUndefined();
      expect('sessionId' in auth).toBe(false);
    }
  });
});

/**
 * The session-token verifier: apps/web's `GET /api/user` is the only trust
 * anchor. The fake fetch records the outgoing request; no live network runs.
 */
describe('verifyKiloSessionToken (apps/web is the trust anchor)', () => {
  afterEach(() => {
    clearKiloSessionTokenCache();
    vi.restoreAllMocks();
  });

  function fetchStub(handler: (url: string, init: RequestInit) => Promise<Response>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const request: RequestInit = init ?? {};
      calls.push({ url: String(url), init: request });
      return handler(String(url), request);
    });
    return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
  }

  it('a 200 /api/user yields the identity and the request carried the bearer', async () => {
    const { calls, fetchImpl } = fetchStub(async () =>
      Response.json({ id: 'user-7', email: 'someone@example.com' })
    );
    const identity = await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'kilo-session-token',
      fetchImpl,
    });

    expect(identity).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://app.kilo.ai/api/user');
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.redirect).toBe('manual');
    expect((calls[0]!.init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer kilo-session-token'
    );
  });

  it('reuses a positive verification for the same base URL and token', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'cache-token',
      fetchImpl,
    };
    const first = await verifyKiloSessionToken(options);
    const second = await verifyKiloSessionToken(options);
    expect(first).toEqual({ kiloUserId: 'user-7' });
    expect(second).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
  });

  it('does not cache failures and revalidates on the next call', async () => {
    const responses = [
      new Response('unauthorized', { status: 401 }),
      Response.json({ id: 'user-7' }),
    ];
    const { calls, fetchImpl } = fetchStub(async () => responses.shift()!);
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'retry-token', fetchImpl };
    expect(await verifyKiloSessionToken(options)).toBeNull();
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(2);
  });

  it('reuses within the 5s TTL and refreshes right after it expires', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'ttl-token', fetchImpl };
    await verifyKiloSessionToken(options);
    nowMs += 4_999;
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
    nowMs += 2;
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(2);
  });

  it('clamps the cache lifetime to cloudAgentAuthority.expiresAt', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const authority = {
      version: 1 as const,
      ownerId: 'user-7',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(nowMs / 1000) + 2,
    };
    const { calls, fetchImpl } = fetchStub(async () =>
      Response.json({ id: 'user-7', cloudAgentAuthority: authority })
    );
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'authority-token', fetchImpl };
    expect(await verifyKiloSessionToken(options)).toEqual({
      kiloUserId: 'user-7',
      cloudAgentAuthority: authority,
    });
    nowMs = authority.expiresAt * 1000;
    expect(await verifyKiloSessionToken(options)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('bounds the cache with LRU eviction', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    for (let index = 0; index < 300; index++) {
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: `lru-${index}`,
        fetchImpl,
      });
    }
    expect(calls).toHaveLength(300);
    await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'lru-299',
      fetchImpl,
    });
    expect(calls).toHaveLength(300);
    await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'lru-0',
      fetchImpl,
    });
    expect(calls).toHaveLength(301);
  });

  it('supports explicit invalidation and clearing', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'invalidate-token', fetchImpl };
    await verifyKiloSessionToken(options);
    await invalidateKiloSessionTokenCache(options);
    await verifyKiloSessionToken(options);
    clearKiloSessionTokenCache();
    await verifyKiloSessionToken(options);
    expect(calls).toHaveLength(3);
  });

  it('a non-2xx response yields null', async () => {
    const { fetchImpl } = fetchStub(async () => new Response('unauthorized', { status: 401 }));
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'bad-token',
        fetchImpl,
      })
    ).toBeNull();
  });

  it('a rejected fetch yields null (transport error or timeout)', async () => {
    const network = fetchStub(async () => {
      throw new Error('network down');
    });
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: network.fetchImpl,
      })
    ).toBeNull();

    const timedOut = fetchStub(async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    });
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: timedOut.fetchImpl,
      })
    ).toBeNull();
  });

  it('a malformed or id-less body yields null', async () => {
    const bodies = [
      new Response('not json', { status: 200 }),
      Response.json({}),
      Response.json({ id: '' }),
      Response.json({ id: 42 }),
      Response.json([{ id: 'user-1' }]),
    ];
    for (const response of bodies) {
      const { fetchImpl } = fetchStub(async () => response);
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl,
        })
      ).toBeNull();
    }
  });

  it('never logs the token', async () => {
    const spies = ['log', 'warn', 'error'].map(level =>
      vi.spyOn(console, level as 'log').mockImplementation(() => {})
    );
    try {
      const { fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl,
      });
      for (const spy of spies) {
        expect(spy.mock.calls.flat().join(' ')).not.toContain('kilo-session-token');
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
