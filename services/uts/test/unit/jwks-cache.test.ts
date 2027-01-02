import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  currentJwksCommitSeq,
  invalidateJwks,
  loadBackchannelJwks,
  loadIssuerJwks,
  loadProviderJwks,
  peekJwks,
  peekJwksCommitSeq,
  type JwkKey,
  type JwksFetchOutcome,
} from '../../src/jwks-cache';
import { clearOidcJwksCache, fetchIssuerJwksWithStatus } from '../../src/oidc-exchange/ssrf-jwks';
import {
  clearBackchannelJwksCache,
  readConfiguredJwks,
} from '../../src/signin/providers/backchannel-logout';
import { verifyIdToken } from '../../src/signin/providers/exchange';
import { PROVIDER_SPECS, type OidcSpec } from '../../src/signin/providers/specs';

const ISSUER = 'https://idp.test';
const CLIENT_ID = 'client-1';
const JWKS_URL = 'https://idp.test/.well-known/jwks.json';

const base = PROVIDER_SPECS.google;
if (base.protocol !== 'oidc') throw new Error('expected OpenID Connect provider');

const spec: OidcSpec = {
  ...base,
  endpoints: { ...base.endpoints, issuers: [ISSUER], jwks: JWKS_URL },
};

async function signingKey(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  return { privateKey, jwk };
}

async function idToken(key: CryptoKey, kid: string): Promise<string> {
  return await new SignJWT({ sub: 'u', nonce: 'n-1' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(ISSUER)
    .setAudience(CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

function jsonKeys(keys: readonly JWK[]): Response {
  return Response.json({ keys });
}

afterEach(() => {
  clearOidcJwksCache();
  clearBackchannelJwksCache();
  vi.restoreAllMocks();
});

describe('canonical isolate JWKS cache', () => {
  it('shares a refreshed key set between sign-in verification and backchannel logout', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonKeys([first.jwk]));

    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'))
    ).resolves.toMatchObject({ sub: 'u' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Backchannel logout reads the same canonical entry without its own fetch.
    const unexpected = vi.fn(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    const shared = await readConfiguredJwks(JWKS_URL, false, unexpected);
    expect(shared).toEqual({ keys: [first.jwk], refreshed: false });
    expect(unexpected).not.toHaveBeenCalled();

    // A forced refresh through backchannel logout updates canonical keys for sign-in.
    const rotated = await readConfiguredJwks(JWKS_URL, true, async () =>
      jsonKeys([first.jwk, second.jwk])
    );
    expect(rotated).toEqual({ keys: [first.jwk, second.jwk], refreshed: true });
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(second.privateKey, 'k2'))
    ).resolves.toMatchObject({ sub: 'u' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    clearOidcJwksCache();
    let refetched = 0;
    const afterClear = await readConfiguredJwks(JWKS_URL, false, async () => {
      refetched += 1;
      return jsonKeys([first.jwk]);
    });
    expect(refetched).toBe(1);
    expect(afterClear).toEqual({ keys: [first.jwk], refreshed: true });
  });

  it('makes an invalidation from sign-in verification visible to backchannel logout', async () => {
    const first = await signingKey('k1');
    const spare = await signingKey('spare');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonKeys([first.jwk, spare.jwk]));
    await verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'));

    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new TypeError('unusable key material'));
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(spare.privateKey, 'spare'))
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'jwks_invalid' } });
    importKey.mockRestore();

    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => {
        throw new Error('unexpected JWKS fetch');
      })
    ).rejects.toThrow('jwks_negative_cache');
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'))
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'jwks_invalid' } });
  });

  it('rejects a stale consumer fetch overwriting newer keys', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const providerFetch = Promise.withResolvers<Response>();
    const providerStarted = Promise.withResolvers<void>();
    const backchannelFetch = Promise.withResolvers<Response>();
    const backchannelStarted = Promise.withResolvers<void>();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      providerStarted.resolve();
      return await providerFetch.promise;
    });

    const signIn = verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'));
    await providerStarted.promise;

    const backchannel = readConfiguredJwks(JWKS_URL, false, async () => {
      backchannelStarted.resolve();
      return await backchannelFetch.promise;
    });
    await backchannelStarted.promise;

    // The newer backchannel fetch settles first with the rotated key set.
    backchannelFetch.resolve(jsonKeys([first.jwk, second.jwk]));
    expect(await backchannel).toEqual({ keys: [first.jwk, second.jwk], refreshed: true });

    // The older provider fetch settles later with stale keys and must not overwrite the rotation.
    providerFetch.resolve(jsonKeys([first.jwk]));
    await expect(signIn).resolves.toMatchObject({ sub: 'u' });
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(second.privateKey, 'k2'))
    ).resolves.toMatchObject({ sub: 'u' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const observedByBackchannel = await readConfiguredJwks(JWKS_URL, false, async () => {
      throw new Error('unexpected JWKS fetch');
    });
    expect(observedByBackchannel.keys).toEqual([first.jwk, second.jwk]);
  });

  it('honors an invalidation that lands while a backchannel fetch is in flight', async () => {
    const first = await signingKey('k1');
    const spare = await signingKey('spare');
    const deferred = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonKeys([first.jwk, spare.jwk]));

    await verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'));

    const pending = readConfiguredJwks(JWKS_URL, true, async () => {
      started.resolve();
      return await deferred.promise;
    });
    await started.promise;

    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new TypeError('unusable key material'));
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(spare.privateKey, 'spare'))
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'jwks_invalid' } });
    importKey.mockRestore();

    deferred.resolve(jsonKeys([first.jwk, spare.jwk]));
    await expect(pending).rejects.toThrow('jwks_negative_cache');
    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => {
        throw new Error('unexpected JWKS fetch');
      })
    ).rejects.toThrow('jwks_negative_cache');
  });

  it('honors an invalidation that lands while an issuer fetch is in flight', async () => {
    const first = await signingKey('k1');
    const spare = await signingKey('spare');
    const deferred = Promise.withResolvers<Response>();
    const jwksStarted = Promise.withResolvers<void>();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let deferJwks = false;

    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      if (url !== JWKS_URL) throw new Error(`unexpected URL ${url}`);
      if (!deferJwks) return jsonKeys([first.jwk, spare.jwk]);
      jwksStarted.resolve();
      return await deferred.promise;
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    await verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'));

    deferJwks = true;
    const pending = fetchIssuerJwksWithStatus(ISSUER, {
      fetcher,
      forceRefresh: true,
      now: () => now,
    });
    await jwksStarted.promise;

    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new TypeError('unusable key material'));
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(spare.privateKey, 'spare'))
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'jwks_invalid' } });
    importKey.mockRestore();

    deferred.resolve(jsonKeys([first.jwk, spare.jwk]));
    await expect(pending).rejects.toThrow('cached failure');
  });

  it('shares issuer keys and invalidations before refetching expired discovery metadata', async () => {
    const first = await signingKey('k1');
    const spare = await signingKey('spare');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const discoveryCalls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      discoveryCalls.push(url);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      if (url === JWKS_URL) return jsonKeys([first.jwk, spare.jwk]);
      throw new Error(`unexpected URL ${url}`);
    }) as typeof fetch;

    const seeded = await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(seeded.jwks.keys).toEqual([first.jwk, spare.jwk]);
    expect(discoveryCalls).toHaveLength(2);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'))
    ).resolves.toMatchObject({ sub: 'u' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Expire the issuer metadata, then invalidate the shared canonical entry through sign-in.
    now += 5 * 60 * 1000 + 1_000;
    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new TypeError('unusable key material'));
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(spare.privateKey, 'spare'))
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'jwks_invalid' } });
    importKey.mockRestore();

    const callsBefore = discoveryCalls.length;
    await expect(fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now })).rejects.toThrow(
      'cached failure'
    );
    await expect(
      fetchIssuerJwksWithStatus(ISSUER, { fetcher, forceRefresh: true, now: () => now })
    ).rejects.toThrow('cached failure');
    expect(discoveryCalls).toHaveLength(callsBefore);
  });

  it('keeps the issuer five-minute key TTL while discovery metadata stays cached for an hour', async () => {
    const first = await signingKey('k1');
    const startedAt = Date.now();
    let now = startedAt;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      return url.endsWith('/.well-known/openid-configuration')
        ? Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL })
        : jsonKeys([first.jwk]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(calls).toHaveLength(2);

    // Five-minute key refresh uses a single JWKS hop; discovery metadata remains cached.
    now += 5 * 60 * 1000 + 1_000;
    const refreshed = await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(refreshed.refreshed).toBe(true);
    expect(calls).toHaveLength(3);

    // Once the one-hour discovery TTL expires, both discovery and JWKS are fetched again.
    now = startedAt + 60 * 60 * 1000 + 1_000;
    const rediscovered = await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(rediscovered.refreshed).toBe(true);
    expect(calls).toHaveLength(5);
  });

  it('emits only bounded fields on oidc_jwks_cache logs across tenant issuers', async () => {
    clearOidcJwksCache();
    const key = await signingKey('k1');
    const tenantA = 'https://tenant-alpha.example/oidc/alpha';
    const tenantB = 'https://tenant-beta.example/oidc/beta';
    const tenantC = 'https://tenant-gamma.example/oidc/gamma';
    const jwksA = 'https://tenant-alpha.example/jwks/alpha';
    const jwksB = 'https://tenant-beta.example/jwks/beta';
    const now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const captured: Record<string, unknown>[] = [];
    vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      const [line] = args;
      if (typeof line !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as Record<string, unknown>).event === 'oidc_jwks_cache'
      ) {
        captured.push(parsed as Record<string, unknown>);
      }
    });

    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === `${tenantA}/.well-known/openid-configuration`) {
        return Response.json({ issuer: tenantA, jwks_uri: jwksA });
      }
      if (url === jwksA) return jsonKeys([key.jwk]);
      if (url === `${tenantB}/.well-known/openid-configuration`) {
        return Response.json({ issuer: tenantB, jwks_uri: jwksB });
      }
      if (url === jwksB) return jsonKeys([key.jwk]);
      if (url === `${tenantC}/.well-known/openid-configuration`) {
        return new Response('down', { status: 503 });
      }
      throw new Error(`unexpected URL ${url}`);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(tenantA, { fetcher, now: () => now });
    await fetchIssuerJwksWithStatus(tenantB, { fetcher, now: () => now });
    await fetchIssuerJwksWithStatus(tenantA, { fetcher, now: () => now });
    await fetchIssuerJwksWithStatus(tenantB, { fetcher, now: () => now });
    await expect(
      fetchIssuerJwksWithStatus(tenantC, { fetcher, forceRefresh: true, now: () => now })
    ).rejects.toThrow();
    await expect(fetchIssuerJwksWithStatus(tenantC, { fetcher, now: () => now })).rejects.toThrow(
      'cached failure'
    );

    expect(captured.map(entry => entry.outcome)).toEqual([
      'miss',
      'miss',
      'hit',
      'hit',
      'force_refresh',
      'negative_hit',
    ]);
    for (const entry of captured) {
      expect(Object.keys(entry).sort()).toEqual(['event', 'outcome']);
      expect(entry.event).toBe('oidc_jwks_cache');
      expect(['hit', 'negative_hit', 'miss', 'force_refresh']).toContain(entry.outcome);
    }

    const serialized = JSON.stringify(captured);
    for (const issuer of [tenantA, tenantB, tenantC]) {
      const { host, hostname, pathname } = new URL(issuer);
      expect(serialized).not.toContain(host);
      expect(serialized).not.toContain(hostname);
      expect(serialized).not.toContain(pathname);
    }
    expect(new Set(captured.map(entry => JSON.stringify(entry))).size).toBe(4);
  });

  it('refetches OIDC discovery on a permitted forced refresh after issuer keys expire', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const rotatedJwksUrl = 'https://idp.test/.well-known/jwks-rotated.json';
    let now = 1_000;
    let rotated = false;
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISSUER, jwks_uri: rotated ? rotatedJwksUrl : JWKS_URL });
      }
      if (url === rotatedJwksUrl) return jsonKeys([second.jwk]);
      if (url === JWKS_URL) return jsonKeys([first.jwk]);
      throw new Error(`unexpected URL ${url}`);
    }) as typeof fetch;

    const seeded = await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(seeded.jwks.keys).toEqual([first.jwk]);
    expect(calls).toEqual([`${ISSUER}/.well-known/openid-configuration`, JWKS_URL]);

    // Keys expire after five minutes while discovery metadata remains cached for an hour.
    now += 5 * 60 * 1000 + 1_000;
    rotated = true;
    calls.length = 0;

    const forced = await fetchIssuerJwksWithStatus(ISSUER, {
      fetcher,
      forceRefresh: true,
      now: () => now,
    });
    expect(forced.jwks.keys).toEqual([second.jwk]);
    expect(forced.refreshed).toBe(true);
    expect(calls).toEqual([`${ISSUER}/.well-known/openid-configuration`, rotatedJwksUrl]);
  });

  it('reuses cached discovery for a cooldown-suppressed forced refresh after issuer keys expire', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const rotatedJwksUrl = 'https://idp.test/.well-known/jwks-rotated.json';
    let now = 1_000;
    let rotated = false;
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISSUER, jwks_uri: rotated ? rotatedJwksUrl : JWKS_URL });
      }
      if (url === rotatedJwksUrl) return jsonKeys([second.jwk]);
      if (url === JWKS_URL) return jsonKeys([first.jwk]);
      throw new Error(`unexpected URL ${url}`);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    now += 5 * 60 * 1000 + 1_000;
    rotated = true;
    calls.length = 0;

    // A concurrent forced refresh engages the shared cooldown before its JWKS fetch settles.
    const forcedOutcome = Promise.withResolvers<JwksFetchOutcome>();
    const forcedStarted = Promise.withResolvers<void>();
    const inFlight = loadIssuerJwks(JWKS_URL, {
      now: () => now,
      ttlMs: 5 * 60 * 1000,
      forceRefresh: true,
      fetch: async () => {
        forcedStarted.resolve();
        return await forcedOutcome.promise;
      },
    });
    await forcedStarted.promise;

    try {
      const result = await fetchIssuerJwksWithStatus(ISSUER, {
        fetcher,
        forceRefresh: true,
        now: () => now,
      });
      expect(result.jwks.keys).toEqual([first.jwk]);
      expect(result.refreshed).toBe(true);
      expect(calls).toEqual([JWKS_URL]);
    } finally {
      forcedOutcome.resolve({ ok: true, keys: [first.jwk as JwkKey] });
      await inFlight;
    }
  });

  it('evicts least-recently-used canonical entries without extending freshness', async () => {
    const now = 1_000;
    const ttlMs = 10 * 60 * 1000;
    const hotUrl = 'https://lru.example.com/jwks-hot.json';
    const seeded = await loadIssuerJwks(hotUrl, {
      now: () => now,
      ttlMs,
      fetch: async () => ({ ok: true, keys: [{ kty: 'RSA', kid: 'hot' }] }),
    });
    expect(seeded).toMatchObject({ ok: true, refreshed: true });
    const before = peekJwks(hotUrl);

    for (let index = 1; index <= 255; index++) {
      await loadIssuerJwks(`https://lru.example.com/jwks-${index}.json`, {
        now: () => now,
        ttlMs,
        fetch: async () => ({ ok: true, keys: [{ kty: 'RSA', kid: `k${index}` }] }),
      });
    }

    const hit = await loadIssuerJwks(hotUrl, {
      now: () => now,
      ttlMs,
      fetch: async () => {
        throw new Error('unexpected JWKS fetch');
      },
    });
    expect(hit).toMatchObject({ ok: true, refreshed: false });
    const afterHit = peekJwks(hotUrl);
    expect(afterHit.fetchedAt).toBe(before.fetchedAt);
    expect(afterHit.expiresAt).toBe(before.expiresAt);

    await loadIssuerJwks('https://lru.example.com/jwks-256.json', {
      now: () => now,
      ttlMs,
      fetch: async () => ({ ok: true, keys: [{ kty: 'RSA', kid: 'k256' }] }),
    });
    expect(peekJwks(hotUrl).keys).toEqual([{ kty: 'RSA', kid: 'hot' }]);
    expect(peekJwks('https://lru.example.com/jwks-1.json')).toEqual({
      keys: null,
      generation: 0,
      fetchedAt: 0,
      expiresAt: 0,
    });
  });

  it('records issuer keys with the completion time of the fetch', async () => {
    const first = await signingKey('k1');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let calls = 0;
    let advanceDuringJwks = true;
    const fetcher = (async (input: string | URL | Request) => {
      calls += 1;
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      if (advanceDuringJwks) {
        advanceDuringJwks = false;
        now += 4 * 60 * 1000;
      }
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(calls).toBe(2);
    now += 2 * 60 * 1000;
    const cached = await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(cached.refreshed).toBe(false);
    expect(calls).toBe(2);
  });

  it('does not mark joined followers refreshed when the leader only fetched discovery metadata', async () => {
    const first = await signingKey('k1');
    const now = 1_000;
    const seeded = await loadIssuerJwks(JWKS_URL, {
      now: () => now,
      ttlMs: 5 * 60 * 1000,
      fetch: async () => ({ ok: true, keys: [first.jwk as JwkKey] }),
    });
    expect(seeded).toMatchObject({ ok: true, refreshed: true });

    const discoveryStarted = Promise.withResolvers<void>();
    const releaseDiscovery = Promise.withResolvers<void>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        discoveryStarted.resolve();
        await releaseDiscovery.promise;
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      jwksCalls += 1;
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    await discoveryStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    releaseDiscovery.resolve();

    const results = await Promise.all([leader, follower]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual([first.jwk]);
      expect(result.refreshed).toBe(false);
    }
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(0);
  });

  it('keeps a joined follower unrefreshed when an unrelated JWKS URL commits keys during the wait', async () => {
    const first = await signingKey('k1');
    const now = 1_000;
    const seeded = await loadIssuerJwks(JWKS_URL, {
      now: () => now,
      ttlMs: 5 * 60 * 1000,
      fetch: async () => ({ ok: true, keys: [first.jwk as JwkKey] }),
    });
    expect(seeded).toMatchObject({ ok: true, refreshed: true });

    const discoveryStarted = Promise.withResolvers<void>();
    const releaseDiscovery = Promise.withResolvers<void>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        discoveryStarted.resolve();
        await releaseDiscovery.promise;
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      jwksCalls += 1;
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    await discoveryStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });

    // The follower captured its join sequence synchronously and is now waiting on the leader.
    const unrelated = await loadIssuerJwks('https://idp.test/.well-known/jwks-unrelated.json', {
      now: () => now,
      ttlMs: 5 * 60 * 1000,
      fetch: async () => ({ ok: true, keys: [{ kty: 'RSA', kid: 'unrelated' }] }),
    });
    expect(unrelated).toMatchObject({ ok: true, refreshed: true });
    expect(currentJwksCommitSeq()).toBeGreaterThan(peekJwksCommitSeq(JWKS_URL));
    releaseDiscovery.resolve();

    const results = await Promise.all([leader, follower]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual([first.jwk]);
      expect(result.refreshed).toBe(false);
    }
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(0);
  });

  it('does not mark joined followers refreshed when the leader switches to already-fresh keys', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const secondJwksUrl = 'https://idp.test/.well-known/jwks-2.json';
    let now = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    let secondDiscovery = false;
    const secondDiscoveryStarted = Promise.withResolvers<void>();
    const releaseSecondDiscovery = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (secondDiscovery) {
          secondDiscoveryStarted.resolve();
          await releaseSecondDiscovery.promise;
          return Response.json({ issuer: ISSUER, jwks_uri: secondJwksUrl });
        }
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      jwksCalls += 1;
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);

    now += 60 * 60 * 1000 + 1_000;
    const seeded = await loadIssuerJwks(secondJwksUrl, {
      now: () => now,
      ttlMs: 5 * 60 * 1000,
      fetch: async () => ({ ok: true, keys: [second.jwk as JwkKey] }),
    });
    expect(seeded).toMatchObject({ ok: true, refreshed: true });

    secondDiscovery = true;
    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    await secondDiscoveryStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    releaseSecondDiscovery.resolve();

    const [leaderResult, followerResult] = await Promise.all([leader, follower]);
    for (const result of [leaderResult, followerResult]) {
      expect(result.jwks.keys).toEqual([second.jwk]);
      expect(result.refreshed).toBe(false);
    }
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(1);
  });

  it('retries cold discovery after a joined leader failure once the negative cache expires', async () => {
    const first = await signingKey('k1');
    const logicalNow = 1_000;
    let nowCalls = 0;
    const now = () => {
      nowCalls += 1;
      return nowCalls >= 4 ? logicalNow + 30_001 : logicalNow;
    };
    const leaderStarted = Promise.withResolvers<void>();
    const releaseLeader = Promise.withResolvers<Response>();
    let discoveryCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          leaderStarted.resolve();
          return await releaseLeader.promise;
        }
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now });
    await leaderStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now });
    releaseLeader.reject(new Error('discovery unavailable'));

    await expect(leader).rejects.toThrow('discovery unavailable');
    const followerResult = await follower;
    expect(followerResult.jwks.keys).toEqual([first.jwk]);
    expect(discoveryCalls).toBe(2);
  });

  it('retries expired warm discovery after a joined leader failure once the negative cache expires', async () => {
    const first = await signingKey('k1');
    let logicalNow = 1_000;
    let nowCalls = 0;
    let advanceAfterLeaderFailure = false;
    const now = () => {
      nowCalls += 1;
      return advanceAfterLeaderFailure && nowCalls >= 4 ? logicalNow + 30_001 : logicalNow;
    };
    const leaderStarted = Promise.withResolvers<void>();
    const releaseLeader = Promise.withResolvers<Response>();
    let discoveryCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
        }
        if (discoveryCalls === 2) {
          leaderStarted.resolve();
          return await releaseLeader.promise;
        }
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now });
    expect(discoveryCalls).toBe(1);

    // Expire both discovery metadata and the cached issuer key set.
    logicalNow += 60 * 60 * 1000 + 1_000;
    nowCalls = 0;
    advanceAfterLeaderFailure = true;

    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now });
    await leaderStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now });
    releaseLeader.reject(new Error('discovery unavailable'));

    await expect(leader).rejects.toThrow('discovery unavailable');
    const followerResult = await follower;
    expect(followerResult.jwks.keys).toEqual([first.jwk]);
    expect(discoveryCalls).toBe(3);
  });

  it('reports a timed-out joined follower refreshed after hitting leader keys in full discovery', async () => {
    const first = await signingKey('k1');
    const logicalNow = 1_000;
    let wallNow = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => wallNow);

    let discoveryCalls = 0;
    let jwksCalls = 0;
    const leaderDiscoveryStarted = Promise.withResolvers<void>();
    const releaseLeaderDiscovery = Promise.withResolvers<void>();
    const followerDiscoveryStarted = Promise.withResolvers<void>();
    const releaseFollowerDiscovery = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          leaderDiscoveryStarted.resolve();
          await releaseLeaderDiscovery.promise;
        } else {
          followerDiscoveryStarted.resolve();
          await releaseFollowerDiscovery.promise;
        }
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      jwksCalls += 1;
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => logicalNow });
    await leaderDiscoveryStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => logicalNow });

    // Let the follower leave the join wait loop and start its own full discovery fetch.
    wallNow += 11_001;
    await followerDiscoveryStarted.promise;

    releaseLeaderDiscovery.resolve();
    const leaderResult = await leader;
    expect(leaderResult.refreshed).toBe(true);

    releaseFollowerDiscovery.resolve();
    const followerResult = await follower;
    expect(followerResult.jwks.keys).toEqual([first.jwk]);
    expect(followerResult.refreshed).toBe(true);
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(1);
  });

  it('reports a timed-out joined follower refreshed after cooldown-suppressed forced refresh', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    let logicalNow = 1_000;
    let wallNow = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => wallNow);

    let phase: 'seed' | 'race' = 'seed';
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const leaderDiscoveryStarted = Promise.withResolvers<void>();
    const releaseLeaderDiscovery = Promise.withResolvers<void>();
    const followerDiscoveryStarted = Promise.withResolvers<void>();
    const releaseFollowerDiscovery = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        if (phase === 'race') {
          discoveryCalls += 1;
          if (discoveryCalls === 1) {
            leaderDiscoveryStarted.resolve();
            await releaseLeaderDiscovery.promise;
          } else {
            followerDiscoveryStarted.resolve();
            await releaseFollowerDiscovery.promise;
          }
        }
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      if (phase === 'race') jwksCalls += 1;
      return jsonKeys([phase === 'seed' ? first.jwk : second.jwk]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => logicalNow });
    // Expire both discovery metadata and issuer keys.
    logicalNow += 60 * 60 * 1000 + 1_000;
    phase = 'race';

    const leader = fetchIssuerJwksWithStatus(ISSUER, {
      fetcher,
      forceRefresh: true,
      now: () => logicalNow,
    });
    await leaderDiscoveryStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, {
      fetcher,
      forceRefresh: true,
      now: () => logicalNow,
    });

    wallNow += 11_001;
    await followerDiscoveryStarted.promise;

    releaseLeaderDiscovery.resolve();
    const leaderResult = await leader;
    expect(leaderResult.jwks.keys).toEqual([second.jwk]);
    expect(leaderResult.refreshed).toBe(true);

    releaseFollowerDiscovery.resolve();
    const followerResult = await follower;
    expect(followerResult.jwks.keys).toEqual([second.jwk]);
    expect(followerResult.refreshed).toBe(true);
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(1);
  });

  it('keeps a timed-out joined follower unrefreshed for keys committed before it joined', async () => {
    const first = await signingKey('k1');
    const logicalNow = 1_000;
    let wallNow = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => wallNow);
    const seeded = await loadIssuerJwks(JWKS_URL, {
      now: () => logicalNow,
      ttlMs: 5 * 60 * 1000,
      fetch: async () => ({ ok: true, keys: [first.jwk as JwkKey] }),
    });
    expect(seeded).toMatchObject({ ok: true, refreshed: true });

    let discoveryCalls = 0;
    let jwksCalls = 0;
    const leaderDiscoveryStarted = Promise.withResolvers<void>();
    const releaseLeaderDiscovery = Promise.withResolvers<void>();
    const followerDiscoveryStarted = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          leaderDiscoveryStarted.resolve();
          await releaseLeaderDiscovery.promise;
        } else {
          followerDiscoveryStarted.resolve();
        }
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      jwksCalls += 1;
      return jsonKeys([first.jwk]);
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => logicalNow });
    await leaderDiscoveryStarted.promise;
    const follower = fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => logicalNow });

    wallNow += 11_001;
    await followerDiscoveryStarted.promise;
    const followerResult = await follower;
    expect(followerResult.jwks.keys).toEqual([first.jwk]);
    expect(followerResult.refreshed).toBe(false);

    releaseLeaderDiscovery.resolve();
    const leaderResult = await leader;
    expect(leaderResult.jwks.keys).toEqual([first.jwk]);
    expect(leaderResult.refreshed).toBe(false);
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(0);
  });

  it('suppresses an issuer forced refresh when another consumer just refreshed the same JWKS', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const discoveryCalls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      discoveryCalls.push(url);
      return url.endsWith('/.well-known/openid-configuration')
        ? Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL })
        : jsonKeys([first.jwk, second.jwk]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    const forced = await readConfiguredJwks(JWKS_URL, true, async () =>
      jsonKeys([first.jwk, second.jwk])
    );
    expect(forced).toEqual({ keys: [first.jwk, second.jwk], refreshed: true });

    const callsBefore = discoveryCalls.length;
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const result = await fetchIssuerJwksWithStatus(ISSUER, {
      fetcher,
      forceRefresh: true,
      now: () => now,
    });
    expect(result.refreshed).toBe(false);
    expect(discoveryCalls).toHaveLength(callsBefore);
    const outcomes = info.mock.calls.map(([line]) => {
      const parsed = JSON.parse(String(line)) as { outcome?: string };
      return parsed.outcome;
    });
    expect(outcomes).not.toContain('force_refresh');
    expect(outcomes).toContain('hit');
  });

  it('shares a sign-in forced refresh cooldown with backchannel logout', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonKeys([first.jwk]))
      .mockResolvedValueOnce(jsonKeys([first.jwk, second.jwk]));

    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'))
    ).resolves.toMatchObject({ sub: 'u' });
    now += 31_000;
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(second.privateKey, 'k2'))
    ).resolves.toMatchObject({ sub: 'u' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const unexpected = vi.fn(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    const result = await readConfiguredJwks(JWKS_URL, true, unexpected);
    expect(result).toEqual({
      keys: [first.jwk, second.jwk],
      refreshed: false,
      retryAfterSeconds: 30,
    });
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('invalidates keys cached by another consumer when sign-in validation fails', async () => {
    const first = await signingKey('k1');
    const privateJwk = { ...first.jwk, kid: 'private-key', d: 'private-material' };
    const backchannel = await readConfiguredJwks(JWKS_URL, false, async () =>
      jsonKeys([first.jwk, privateJwk as JWK])
    );
    expect(backchannel).toEqual({ keys: [first.jwk, privateJwk], refreshed: true });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'))
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'jwks_invalid' } });
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => {
        throw new Error('unexpected JWKS fetch');
      })
    ).rejects.toThrow('jwks_negative_cache');
  });

  it('keeps algorithm-specific derived key sets separate for one JWKS URL', async () => {
    const rsa = await signingKey('rsa-1');
    const ecPair = await generateKeyPair('ES256', { extractable: true });
    const ecJwk: JWK = {
      ...(await exportJWK(ecPair.publicKey)),
      kid: 'ec-1',
      alg: 'ES256',
      use: 'sig',
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonKeys([rsa.jwk, ecJwk]));

    const rsaSpec: OidcSpec = { ...spec, idTokenAlgorithms: ['RS256'] };
    const ecSpec: OidcSpec = { ...spec, idTokenAlgorithms: ['ES256'] };
    await expect(
      verifyIdToken(rsaSpec, CLIENT_ID, await idToken(rsa.privateKey, 'rsa-1'))
    ).resolves.toMatchObject({ sub: 'u' });

    const ecToken = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'ES256', kid: 'ec-1' })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(ecPair.privateKey);
    await expect(verifyIdToken(ecSpec, CLIENT_ID, ecToken)).resolves.toMatchObject({ sub: 'u' });
  });

  it('does not invalidate newer keys when a stale cache-hit validation fails', async () => {
    const oldKeys: JwkKey[] = [{ kty: 'RSA', kid: 'old' }];
    const newKeys: JwkKey[] = [{ kty: 'RSA', kid: 'new' }];
    const seeded = await loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => ({ ok: true, keys: oldKeys }),
      validate: () => 'seed-view',
    });
    if (!seeded.ok) throw new Error('expected seeded keys');
    const staleStarted = Promise.withResolvers<void>();
    const staleDecision = Promise.withResolvers<void>();
    const pending = loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => {
        throw new Error('unexpected JWKS fetch');
      },
      validate: async (_keys, meta) => {
        if (meta !== null && meta.generation === seeded.generation) {
          staleStarted.resolve();
          await staleDecision.promise;
          return null;
        }
        return 'fresh-view';
      },
    });
    await staleStarted.promise;

    const refreshed = await loadProviderJwks<string>(JWKS_URL, {
      forceRefresh: true,
      fetch: async () => ({ ok: true, keys: newKeys }),
      validate: () => 'fresh-view',
    });
    expect(refreshed).toMatchObject({ ok: true, keys: newKeys });

    staleDecision.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true, keys: newKeys, view: 'fresh-view' });
    expect(peekJwks(JWKS_URL).keys).toEqual(newKeys);
  });

  it('does not return a superseded cache-hit validation after the entry changes', async () => {
    const oldKeys: JwkKey[] = [{ kty: 'RSA', kid: 'old' }];
    const newKeys: JwkKey[] = [{ kty: 'RSA', kid: 'new' }];
    const seeded = await loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => ({ ok: true, keys: oldKeys }),
      validate: () => 'seed-view',
    });
    if (!seeded.ok) throw new Error('expected seeded keys');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => {
        throw new Error('unexpected JWKS fetch');
      },
      validate: async (_keys, meta) => {
        if (meta !== null && meta.generation === seeded.generation) {
          started.resolve();
          await release.promise;
          return 'stale-view';
        }
        return 'fresh-view';
      },
    });
    await started.promise;
    const refreshed = await loadProviderJwks<string>(JWKS_URL, {
      forceRefresh: true,
      fetch: async () => ({ ok: true, keys: newKeys }),
      validate: () => 'fresh-view',
    });
    expect(refreshed).toMatchObject({ ok: true, keys: newKeys });
    release.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true, keys: newKeys, view: 'fresh-view' });
  });

  it('does not return cache-hit keys invalidated while validation was yielding', async () => {
    const oldKeys: JwkKey[] = [{ kty: 'RSA', kid: 'old' }];
    const seeded = await loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => ({ ok: true, keys: oldKeys }),
      validate: () => 'seed-view',
    });
    if (!seeded.ok) throw new Error('expected seeded keys');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => {
        throw new Error('unexpected JWKS fetch');
      },
      validate: async (_keys, meta) => {
        if (meta !== null && meta.generation === seeded.generation) {
          started.resolve();
          await release.promise;
        }
        return 'stale-view';
      },
    });
    await started.promise;
    invalidateJwks(JWKS_URL, 'jwks_invalid');
    release.resolve();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      kind: 'refused',
      reason: 'jwks_invalid',
    });
    expect(peekJwks(JWKS_URL).keys).toBeNull();
  });

  it('reports a newer concurrent backchannel key set as refreshed', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const olderFetch = Promise.withResolvers<Response>();
    const newerFetch = Promise.withResolvers<Response>();
    const olderStarted = Promise.withResolvers<void>();
    const newerStarted = Promise.withResolvers<void>();
    const older = readConfiguredJwks(JWKS_URL, false, async () => {
      olderStarted.resolve();
      return await olderFetch.promise;
    });
    await olderStarted.promise;
    const newer = readConfiguredJwks(JWKS_URL, false, async () => {
      newerStarted.resolve();
      return await newerFetch.promise;
    });
    await newerStarted.promise;
    newerFetch.resolve(jsonKeys([second.jwk]));
    await expect(newer).resolves.toEqual({ keys: [second.jwk], refreshed: true });
    olderFetch.resolve(jsonKeys([first.jwk]));
    await expect(older).resolves.toEqual({ keys: [second.jwk], refreshed: true });
  });

  it('reports a newer concurrent issuer key set as refreshed', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    const olderFetch = Promise.withResolvers<JwksFetchOutcome>();
    const olderStarted = Promise.withResolvers<void>();
    const older = loadIssuerJwks(JWKS_URL, {
      now: () => 5_000,
      fetch: async () => {
        olderStarted.resolve();
        return await olderFetch.promise;
      },
    });
    await olderStarted.promise;
    const newer = loadIssuerJwks(JWKS_URL, {
      now: () => 5_000,
      fetch: async () => ({ ok: true, keys: [second.jwk as JwkKey] }),
    });
    await expect(newer).resolves.toMatchObject({
      ok: true,
      keys: [second.jwk],
      refreshed: true,
    });
    olderFetch.resolve({ ok: true, keys: [first.jwk as JwkKey] });
    await expect(older).resolves.toMatchObject({
      ok: true,
      keys: [second.jwk],
      refreshed: true,
    });
  });

  it('commits fresh backchannel keys instead of returning expired newer-keys', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await readConfiguredJwks(JWKS_URL, false, async () => jsonKeys([first.jwk]));
    now += 10 * 60 * 1000 + 1_000;
    const olderFetch = Promise.withResolvers<Response>();
    const olderStarted = Promise.withResolvers<void>();
    const older = readConfiguredJwks(JWKS_URL, false, async () => {
      olderStarted.resolve();
      return await olderFetch.promise;
    });
    await olderStarted.promise;
    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => new Response('down', { status: 503 }))
    ).rejects.toThrow('jwks_status_503');
    now += 30_000 + 1_000;
    olderFetch.resolve(jsonKeys([second.jwk]));
    await expect(older).resolves.toEqual({ keys: [second.jwk], refreshed: true });
  });

  it('commits fresh issuer keys when a newer failure left keys past the issuer TTL', async () => {
    const first = await signingKey('k1');
    const second = await signingKey('k2');
    let now = 1_000;
    const ttlMs = 5 * 60 * 1000;
    const seeded = await loadIssuerJwks(JWKS_URL, {
      now: () => now,
      ttlMs,
      fetch: async () => ({ ok: true, keys: [first.jwk as JwkKey] }),
    });
    expect(seeded).toMatchObject({ ok: true, refreshed: true });
    now += ttlMs + 1_000;
    const olderFetch = Promise.withResolvers<JwksFetchOutcome>();
    const olderStarted = Promise.withResolvers<void>();
    const older = loadIssuerJwks(JWKS_URL, {
      now: () => now,
      ttlMs,
      fetch: async () => {
        olderStarted.resolve();
        return await olderFetch.promise;
      },
    });
    await olderStarted.promise;
    await expect(
      loadIssuerJwks(JWKS_URL, {
        now: () => now,
        ttlMs,
        fetch: async () => ({ ok: false, kind: 'retryable', reason: 'down' }),
      })
    ).resolves.toMatchObject({ ok: false, cachedFailure: false });
    now += 30_000 + 1_000;
    olderFetch.resolve({ ok: true, keys: [second.jwk as JwkKey] });
    await expect(older).resolves.toMatchObject({
      ok: true,
      keys: [second.jwk],
      refreshed: true,
    });
  });

  it('treats oversized and malformed backchannel JWKS answers as retryable on the shared cache', async () => {
    const first = await signingKey('k1');
    const token = await idToken(first.privateKey, 'k1');
    for (const [body, reason] of [
      ['{bad', 'jwks_invalid_json'],
      ['x'.repeat(1024 * 1024 + 1), 'jwks_too_large'],
    ] as const) {
      clearOidcJwksCache();
      await expect(
        readConfiguredJwks(JWKS_URL, false, async () => new Response(body, { status: 200 }))
      ).rejects.toThrow(reason);
      const unexpected = vi.fn(async () => {
        throw new Error('unexpected JWKS fetch');
      });
      vi.spyOn(globalThis, 'fetch').mockImplementation(unexpected);
      await expect(verifyIdToken(spec, CLIENT_ID, token)).rejects.toMatchObject({
        failure: { kind: 'retryable', reason },
      });
      expect(unexpected).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it('clears cached keys on a refused refresh and blocks non-forced consumers until expiry', async () => {
    const oldKeys: JwkKey[] = [{ kty: 'RSA', kid: 'old' }];
    const newKeys: JwkKey[] = [{ kty: 'RSA', kid: 'new' }];
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let jwksCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URL });
      }
      jwksCalls += 1;
      return jsonKeys([oldKeys[0] as JWK]);
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus(ISSUER, { fetcher, now: () => now });
    expect(jwksCalls).toBe(1);
    const before = peekJwks(JWKS_URL);
    expect(before.keys).toEqual(oldKeys);

    now += 1_000;
    const refused = await loadProviderJwks(JWKS_URL, {
      forceRefresh: true,
      fetch: async () => ({ ok: false, kind: 'refused', reason: 'jwks_invalid' }),
    });
    expect(refused).toEqual({ ok: false, kind: 'refused', reason: 'jwks_invalid' });
    const after = peekJwks(JWKS_URL);
    expect(after.keys).toBeNull();
    expect(after.expiresAt).toBe(0);
    expect(after.fetchedAt).toBe(0);
    expect(after.generation).toBeGreaterThan(before.generation);

    const unexpected = vi.fn(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    await expect(
      loadProviderJwks(JWKS_URL, {
        fetch: async () => {
          await unexpected();
          return { ok: true, keys: newKeys };
        },
      })
    ).resolves.toEqual({ ok: false, kind: 'refused', reason: 'jwks_invalid' });
    await expect(loadBackchannelJwks(JWKS_URL, false, unexpected)).resolves.toEqual({
      ok: false,
      reason: 'jwks_negative_cache',
      cachedFailure: true,
    });
    await expect(
      loadIssuerJwks(JWKS_URL, { now: () => now, fetch: unexpected })
    ).resolves.toMatchObject({ ok: false, cachedFailure: true });
    await expect(
      fetchIssuerJwksWithStatus(ISSUER, {
        fetcher: (async () => {
          await unexpected();
          throw new Error('unreachable');
        }) as typeof fetch,
        now: () => now,
      })
    ).rejects.toThrow('cached failure');
    expect(unexpected).not.toHaveBeenCalled();

    now += 30_000 + 1;
    const refreshed = await loadProviderJwks(JWKS_URL, {
      fetch: async () => ({ ok: true, keys: newKeys }),
    });
    expect(refreshed).toMatchObject({ ok: true, keys: newKeys });
  });

  it('returns a refusal to a yielding cache-hit validation after a refused refresh', async () => {
    const oldKeys: JwkKey[] = [{ kty: 'RSA', kid: 'old' }];
    const seeded = await loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => ({ ok: true, keys: oldKeys }),
      validate: () => 'seed-view',
    });
    if (!seeded.ok) throw new Error('expected seeded keys');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => {
        throw new Error('unexpected JWKS fetch');
      },
      validate: async (_keys, meta) => {
        if (meta !== null && meta.generation === seeded.generation) {
          started.resolve();
          await release.promise;
        }
        return 'stale-view';
      },
    });
    await started.promise;
    await expect(
      loadProviderJwks(JWKS_URL, {
        forceRefresh: true,
        fetch: async () => ({ ok: false, kind: 'refused', reason: 'jwks_invalid' }),
      })
    ).resolves.toEqual({ ok: false, kind: 'refused', reason: 'jwks_invalid' });
    release.resolve();
    await expect(pending).resolves.toEqual({
      ok: false,
      kind: 'refused',
      reason: 'jwks_invalid',
    });
    expect(peekJwks(JWKS_URL).keys).toBeNull();
  });

  it('keeps cached keys serving non-forced reads during a retryable backoff', async () => {
    const oldKeys: JwkKey[] = [{ kty: 'RSA', kid: 'old' }];
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const seeded = await loadProviderJwks<string>(JWKS_URL, {
      fetch: async () => ({ ok: true, keys: oldKeys }),
      validate: () => 'seed-view',
    });
    if (!seeded.ok) throw new Error('expected seeded keys');
    const before = peekJwks(JWKS_URL);

    now += 1_000;
    const failed = await loadProviderJwks(JWKS_URL, {
      forceRefresh: true,
      fetch: async () => ({ ok: false, kind: 'retryable', reason: 'jwks_503' }),
    });
    expect(failed).toMatchObject({ ok: false, kind: 'retryable' });
    expect(peekJwks(JWKS_URL)).toEqual(before);

    const unexpected = vi.fn(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    await expect(
      loadProviderJwks(JWKS_URL, {
        fetch: unexpected,
        validate: (_keys, meta) => (meta === null ? null : 'cached-view'),
      })
    ).resolves.toMatchObject({ ok: true, keys: oldKeys, view: 'cached-view' });
    await expect(loadBackchannelJwks(JWKS_URL, false, unexpected)).resolves.toEqual({
      ok: true,
      keys: oldKeys,
      refreshed: false,
    });
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('signals a retryable cooldown when a forced provider refresh is suppressed', async () => {
    const first = await signingKey('k1');
    const rotated = await signingKey('k2');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonKeys([first.jwk]))
      .mockResolvedValueOnce(new Response('down', { status: 503 }));
    await verifyIdToken(spec, CLIENT_ID, await idToken(first.privateKey, 'k1'));
    now += 31_000;
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(rotated.privateKey, 'k2'))
    ).rejects.toMatchObject({ failure: { kind: 'retryable', reason: 'jwks_503' } });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    now += 1_000;
    await expect(
      verifyIdToken(spec, CLIENT_ID, await idToken(rotated.privateKey, 'k2'))
    ).rejects.toMatchObject({
      failure: { kind: 'retryable', reason: 'jwks_refresh_cooldown', retryAfterSeconds: 29 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
