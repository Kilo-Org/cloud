import { describe, expect, it, vi } from 'vitest';
import {
  clearVerifiedSessionCache,
  forwardedAuthFromProps,
  invalidateVerifiedSessionToken,
  ORGANIZATION_ID_HEADER,
  VerifiedSessionTokenCache,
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

  function authorityScope(expiresAt: number) {
    return {
      version: 1 as const,
      ownerId: 'user-7',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt,
    };
  }

  it('caches a verified identity and reuses it without another /api/user request', async () => {
    const cache = new VerifiedSessionTokenCache();
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'cache-token',
      fetchImpl,
      cache,
    };
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
    expect(cache.size).toBe(1);

    const entries = (cache as unknown as { entries: Map<string, unknown> }).entries;
    const keys = [...entries.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[0]).not.toContain('cache-token');
  });

  it('expires cached identities after the cache TTL', async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const cache = new VerifiedSessionTokenCache({ ttlMs: 100 });
      const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
      const options = {
        webBaseUrl: 'https://app.kilo.ai',
        token: 'ttl-token',
        fetchImpl,
        cache,
      };
      expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
      expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
      expect(calls).toHaveLength(1);
      now += 100;
      expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
      expect(calls).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('caps a cached authority entry at the authority expiresAt', async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const cache = new VerifiedSessionTokenCache({ ttlMs: 30_000 });
      const scope = authorityScope(Math.floor(now / 1000) + 5);
      let calls = 0;
      const fetchImpl = vi.fn(async () => {
        calls += 1;
        return calls === 1
          ? Response.json({ id: scope.ownerId, cloudAgentAuthority: scope })
          : new Response('expired', { status: 401 });
      }) as unknown as typeof fetch;
      const options = {
        webBaseUrl: 'https://app.kilo.ai',
        token: 'authority-token',
        fetchImpl,
        cache,
      };
      expect(await verifyKiloSessionToken(options)).toEqual({
        kiloUserId: scope.ownerId,
        cloudAgentAuthority: scope,
      });
      now += 5_000;
      expect(await verifyKiloSessionToken(options)).toBeNull();
      expect(calls).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the least recently used identity at the max entry count', async () => {
    const cache = new VerifiedSessionTokenCache({ maxEntries: 2, ttlMs: 30_000 });
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const verify = (token: string) =>
      verifyKiloSessionToken({ webBaseUrl: 'https://app.kilo.ai', token, fetchImpl, cache });

    await verify('a');
    await verify('b');
    await verify('a');
    expect(calls).toHaveLength(2);
    await verify('c');
    expect(calls).toHaveLength(3);
    await verify('a');
    await verify('c');
    expect(calls).toHaveLength(3);
    await verify('b');
    expect(calls).toHaveLength(4);
    expect(cache.size).toBe(2);
  });

  it('never caches negative verification results', async () => {
    const failureHandlers: Array<() => Promise<Response>> = [
      async () => new Response('unauthorized', { status: 401 }),
      async () => new Response('not json', { status: 200 }),
      async () => Response.json({ id: '' }),
      async () => {
        throw new Error('network down');
      },
      async () => Response.json({ id: 'user-7', cloudAgentAuthority: authorityScope(1) }),
    ];
    for (const handler of failureHandlers) {
      const cache = new VerifiedSessionTokenCache();
      const { calls, fetchImpl } = fetchStub(handler);
      const options = { webBaseUrl: 'https://app.kilo.ai', token: 'bad-token', fetchImpl, cache };
      expect(await verifyKiloSessionToken(options)).toBeNull();
      expect(cache.size).toBe(0);
      expect(await verifyKiloSessionToken(options)).toBeNull();
      expect(calls).toHaveLength(2);
    }
  });

  it('supports explicit single-token invalidation and full cache clearing', async () => {
    const cache = new VerifiedSessionTokenCache();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return Response.json({ id: 'user-7' });
    }) as unknown as typeof fetch;
    const base = { webBaseUrl: 'https://app.kilo.ai', fetchImpl, cache };

    await verifyKiloSessionToken({ ...base, token: 'tok-a' });
    await verifyKiloSessionToken({ ...base, token: 'tok-b' });
    expect(calls).toBe(2);

    await invalidateVerifiedSessionToken({
      webBaseUrl: base.webBaseUrl,
      token: 'tok-a',
      cache,
    });
    await verifyKiloSessionToken({ ...base, token: 'tok-a' });
    expect(calls).toBe(3);
    await verifyKiloSessionToken({ ...base, token: 'tok-b' });
    expect(calls).toBe(3);

    clearVerifiedSessionCache(cache);
    expect(cache.size).toBe(0);
    await verifyKiloSessionToken({ ...base, token: 'tok-a' });
    await verifyKiloSessionToken({ ...base, token: 'tok-b' });
    expect(calls).toBe(5);
  });

  it('bypasses the isolate cache for an injected fetchImpl without an explicit cache', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'bypass-token',
      fetchImpl,
    };
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(2);
  });

  it('uses the isolate cache with the runtime fetch and invalidates explicitly', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ id: 'user-7' }));
    vi.stubGlobal('fetch', fetchImpl);
    clearVerifiedSessionCache();
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'isolate-token' };
    try {
      expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
      expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await invalidateVerifiedSessionToken(options);
      expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      clearVerifiedSessionCache();
      vi.unstubAllGlobals();
    }
  });
});
