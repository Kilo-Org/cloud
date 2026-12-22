import { SignJWT, errors, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearOidcJwksCache, fetchIssuerJwks } from '../../src/oidc-exchange/ssrf-jwks';
import {
  PROVIDER_JWKS_DISCOVERY_CACHE_TTL_MS,
  PROVIDER_JWKS_NEGATIVE_CACHE_TTL_MS,
  providerJwksKeyResolver,
} from '../../src/provider-jwks-cache';
import {
  clearBackchannelJwksCache,
  readConfiguredJwks,
} from '../../src/signin/providers/backchannel-logout';
import { verifyIdToken } from '../../src/signin/providers/exchange';
import { PROVIDER_SPECS, type OidcSpec } from '../../src/signin/providers/specs';

const JWKS_URL = 'https://issuer.example.com/jwks.json';
const DISCOVERY_URL = 'https://issuer.example.com/.well-known/openid-configuration';
const ISSUER = 'https://issuer.example.com';

function key(kid: string) {
  return { kty: 'RSA', kid, n: 'AQAB', e: 'AQAB' };
}

function jwksResponse(keys: readonly ReturnType<typeof key>[]): Response {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  clearBackchannelJwksCache();
  vi.restoreAllMocks();
});

describe('shared provider JWKS cache', () => {
  it('makes a key rotation from a forced back-channel refresh visible to issuer JWKS readers', async () => {
    const oldKey = key('old-kid');
    const rotatedKey = key('new-kid');
    let jwksFetches = 0;
    const backchannelFetcher = async () => {
      jwksFetches++;
      return jwksResponse(jwksFetches === 1 ? [oldKey] : [rotatedKey]);
    };

    const initial = await readConfiguredJwks(JWKS_URL, false, backchannelFetcher);
    expect(initial).toEqual({ keys: [oldKey], refreshed: true });

    const rotated = await readConfiguredJwks(JWKS_URL, true, backchannelFetcher);
    expect(rotated).toEqual({ keys: [rotatedKey], refreshed: true });

    const issuerCalls: string[] = [];
    const issuerFetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      issuerCalls.push(url);
      if (url === DISCOVERY_URL) {
        return new Response(JSON.stringify({ jwks_uri: JWKS_URL }), { status: 200 });
      }
      throw new Error(`unexpected JWKS fetch: ${url}`);
    }) as typeof fetch;

    const document = await fetchIssuerJwks(ISSUER, { fetcher: issuerFetcher });
    expect(document.keys).toEqual([rotatedKey]);
    expect(issuerCalls).toEqual([DISCOVERY_URL]);
  });

  it('shares a sign-in key-rotation refresh with back-channel logout and issuer readers', async () => {
    const oldPair = await generateKeyPair('RS256', { extractable: true });
    const newPair = await generateKeyPair('RS256', { extractable: true });
    const oldKey: JWK = {
      ...(await exportJWK(oldPair.publicKey)),
      kid: 'old-kid',
      alg: 'RS256',
      use: 'sig',
    };
    const newKey: JWK = {
      ...(await exportJWK(newPair.publicKey)),
      kid: 'new-kid',
      alg: 'RS256',
      use: 'sig',
    };
    let jwksVersion = 0;
    let jwksFetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== JWKS_URL) throw new TypeError(`unexpected fetch: ${url}`);
      jwksFetches++;
      return Response.json({ keys: jwksVersion === 0 ? [oldKey] : [newKey] });
    });
    const base = PROVIDER_SPECS.google;
    if (base.protocol !== 'oidc') throw new Error('expected OpenID Connect');
    const spec: OidcSpec = {
      ...base,
      endpoints: { ...base.endpoints, issuers: [ISSUER], jwks: JWKS_URL },
    };
    const token = (kid: string, privateKey: CryptoKey) =>
      new SignJWT({ sub: 'user-1', nonce: 'n-1' })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(ISSUER)
        .setAudience('client-1')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);

    const initial = await verifyIdToken(
      spec,
      'client-1',
      await token('old-kid', oldPair.privateKey)
    );
    expect(initial.sub).toBe('user-1');
    expect(jwksFetches).toBe(1);

    jwksVersion = 1;
    const rotated = await verifyIdToken(
      spec,
      'client-1',
      await token('new-kid', newPair.privateKey)
    );
    expect(rotated.sub).toBe('user-1');
    expect(jwksFetches).toBe(2);

    const backchannel = await readConfiguredJwks(JWKS_URL, false, async () => {
      throw new Error('rotated key set should be shared with back-channel logout');
    });
    expect(backchannel.keys).toEqual([newKey]);

    const issuerCalls: string[] = [];
    const issuerFetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      issuerCalls.push(url);
      if (url === DISCOVERY_URL) {
        return new Response(JSON.stringify({ jwks_uri: JWKS_URL }), { status: 200 });
      }
      throw new Error(`unexpected JWKS fetch: ${url}`);
    }) as typeof fetch;
    const document = await fetchIssuerJwks(ISSUER, { fetcher: issuerFetcher });
    expect(document.keys).toEqual([newKey]);
    expect(issuerCalls).toEqual([DISCOVERY_URL]);
  });

  it('selects keys with jose rules and rejects unusable or mismatched keys', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const signingKey: JWK = {
      ...(await exportJWK(pair.publicKey)),
      kid: 'signing',
      alg: 'RS256',
      use: 'sig',
    };
    const resolver = providerJwksKeyResolver([
      signingKey,
      { ...signingKey, kid: 'encryption', use: 'enc' },
      { ...signingKey, kid: 'other-alg', alg: 'RS512' },
    ]);
    const token = { payload: '', signature: '' };
    await expect(resolver({ alg: 'RS256', kid: 'encryption' }, token)).rejects.toBeInstanceOf(
      errors.JWKSNoMatchingKey
    );
    await expect(resolver({ alg: 'RS256', kid: 'other-alg' }, token)).rejects.toBeInstanceOf(
      errors.JWKSNoMatchingKey
    );
    await expect(resolver({ alg: 'RS256', kid: 'signing' }, token)).resolves.toBeDefined();
  });

  it('makes an OIDC forced refresh visible to back-channel logout without another fetch', async () => {
    const oldKey = key('old-kid');
    const rotatedKey = key('new-kid');
    let jwksVersion = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === DISCOVERY_URL) {
        return new Response(JSON.stringify({ jwks_uri: JWKS_URL }), { status: 200 });
      }
      if (url === JWKS_URL) return jwksResponse(jwksVersion === 0 ? [oldKey] : [rotatedKey]);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    await fetchIssuerJwks(ISSUER, { fetcher });
    const beforeRotation = await readConfiguredJwks(JWKS_URL, false, async () => {
      throw new Error('cached key set should be shared');
    });
    expect(beforeRotation.keys).toEqual([oldKey]);

    jwksVersion = 1;
    await fetchIssuerJwks(ISSUER, { fetcher, forceRefresh: true });
    const afterRotation = await readConfiguredJwks(JWKS_URL, false, async () => {
      throw new Error('cached key set should be shared after forced refresh');
    });
    expect(afterRotation.keys).toEqual([rotatedKey]);
  });

  it('keeps workload issuer refresh cooldowns out of the provider cache', async () => {
    const oldKey = key('old-kid');
    const rotatedKey = key('new-kid');
    let providerFetches = 0;
    const providerFetcher = async () => {
      providerFetches++;
      return jwksResponse(providerFetches === 1 ? [oldKey] : [rotatedKey]);
    };
    await readConfiguredJwks(JWKS_URL, false, providerFetcher);
    expect(providerFetches).toBe(1);

    const cooldownIssuer = 'https://workload-cooldown.example.com';
    const cooldownFetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(cooldownIssuer)) return Response.json({ jwks_uri: JWKS_URL });
      if (url === JWKS_URL) return jwksResponse([rotatedKey]);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    await fetchIssuerJwks(cooldownIssuer, { fetcher: cooldownFetcher, forceRefresh: true });

    const providerForced = await readConfiguredJwks(JWKS_URL, true, providerFetcher);
    expect(providerForced).toEqual({ keys: [rotatedKey], refreshed: true });
    expect(providerFetches).toBe(2);
  });

  it('keeps workload issuer failures out of the provider negative cache', async () => {
    const workloadUrl = `${JWKS_URL}?workload-failing`;
    let providerFetches = 0;
    const providerFetcher = async () => {
      providerFetches++;
      return jwksResponse([key('provider-kid')]);
    };
    const failingIssuer = 'https://workload-failure.example.com';
    const failingFetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(failingIssuer)) return Response.json({ jwks_uri: workloadUrl });
      return new Response('down', { status: 503 });
    }) as typeof fetch;
    await expect(fetchIssuerJwks(failingIssuer, { fetcher: failingFetcher })).rejects.toThrow(
      /HTTP 503/
    );

    const providerLoaded = await readConfiguredJwks(workloadUrl, false, providerFetcher);
    expect(providerLoaded).toEqual({ keys: [key('provider-kid')], refreshed: true });
    expect(providerFetches).toBe(1);
  });

  it('expires discovery mappings and re-resolves a moved jwks_uri', async () => {
    const oldJwksUrl = `${JWKS_URL}?old`;
    const newJwksUrl = `${JWKS_URL}?new`;
    const oldKey = key('old-kid');
    const newKey = key('new-kid');
    let now = 1_000;
    let currentJwksUrl = oldJwksUrl;
    let currentKey = oldKey;
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url === DISCOVERY_URL) return Response.json({ jwks_uri: currentJwksUrl });
      if (url === currentJwksUrl) return jwksResponse([currentKey]);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const first = await fetchIssuerJwks(ISSUER, { fetcher, now: () => now });
    expect(first.keys).toEqual([oldKey]);

    currentJwksUrl = newJwksUrl;
    currentKey = newKey;
    now += PROVIDER_JWKS_DISCOVERY_CACHE_TTL_MS;
    const second = await fetchIssuerJwks(ISSUER, { fetcher, now: () => now });
    expect(second.keys).toEqual([newKey]);
    expect(calls).toEqual([DISCOVERY_URL, oldJwksUrl, DISCOVERY_URL, newJwksUrl]);
  });

  it('re-resolves discovery once when loading the mapped JWKS URL fails', async () => {
    const oldJwksUrl = `${JWKS_URL}?old-failing`;
    const newJwksUrl = `${JWKS_URL}?new-working`;
    const rotatedKey = key('new-kid');
    let now = 1_000;
    let discoveryJwksUrl = oldJwksUrl;
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url === DISCOVERY_URL) return Response.json({ jwks_uri: discoveryJwksUrl });
      if (url === oldJwksUrl) return new Response('gone', { status: 404 });
      if (url === newJwksUrl) return jwksResponse([rotatedKey]);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    await expect(fetchIssuerJwks(ISSUER, { fetcher, now: () => now })).rejects.toThrow(/HTTP 404/);
    expect(calls).toEqual([DISCOVERY_URL, oldJwksUrl]);

    now += PROVIDER_JWKS_NEGATIVE_CACHE_TTL_MS;
    discoveryJwksUrl = newJwksUrl;
    const recovered = await fetchIssuerJwks(ISSUER, { fetcher, now: () => now });
    expect(recovered.keys).toEqual([rotatedKey]);
    expect(calls).toEqual([DISCOVERY_URL, oldJwksUrl, oldJwksUrl, DISCOVERY_URL, newJwksUrl]);
  });

  it('keeps a single cooldown and negative cache across flows', async () => {
    let fetches = 0;
    const fetcher = async () => {
      fetches++;
      return jwksResponse([key('k1')]);
    };
    await readConfiguredJwks(JWKS_URL, false, fetcher);
    const forced = await readConfiguredJwks(JWKS_URL, true, fetcher);
    expect(forced.refreshed).toBe(true);
    const suppressed = await readConfiguredJwks(JWKS_URL, true, fetcher);
    expect(suppressed).toEqual({ keys: [key('k1')], refreshed: false });
    expect(fetches).toBe(2);

    clearOidcJwksCache();
    let failingFetches = 0;
    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => {
        failingFetches++;
        return new Response('down', { status: 503 });
      })
    ).rejects.toThrow('jwks_status_503');
    await expect(
      readConfiguredJwks(JWKS_URL, true, async () => {
        failingFetches++;
        return jwksResponse([key('k2')]);
      })
    ).rejects.toThrow('jwks_negative_cache');
    expect(failingFetches).toBe(1);
  });

  it('negative-caches OIDC failures before any discovery or JWKS request', async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch;

    await expect(fetchIssuerJwks(ISSUER, { fetcher })).rejects.toThrow(
      'OIDC fetch failed with HTTP 503'
    );
    expect(calls).toBe(1);

    await expect(fetchIssuerJwks(ISSUER, { fetcher })).rejects.toThrow(
      'OIDC issuer temporarily unavailable (cached failure)'
    );
    await expect(fetchIssuerJwks(ISSUER, { fetcher, forceRefresh: true })).rejects.toThrow(
      'OIDC issuer temporarily unavailable (cached failure)'
    );
    expect(calls).toBe(1);
  });

  it('clears the shared cache through either exported clear function', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return jwksResponse([key('k1')]);
    };
    await readConfiguredJwks(JWKS_URL, false, fetcher);
    clearOidcJwksCache();
    await readConfiguredJwks(JWKS_URL, false, fetcher);
    expect(calls).toBe(2);

    clearBackchannelJwksCache();
    await readConfiguredJwks(JWKS_URL, false, fetcher);
    expect(calls).toBe(3);
  });

  it('evicts old key sets past the 256-entry bound', async () => {
    let fetches = 0;
    const fetcher = async (url: string) => {
      fetches++;
      return jwksResponse([{ ...key(`kid-${url}`), kid: url }]);
    };
    const urls = Array.from({ length: 257 }, (_, index) => `${JWKS_URL}?entry=${index}`);
    for (const url of urls) {
      await readConfiguredJwks(url, false, () => fetcher(url));
    }
    expect(fetches).toBe(257);

    const retained = await readConfiguredJwks(urls[1]!, false, () => {
      throw new Error('a retained key set should stay cached');
    });
    expect(retained.keys).toEqual([key(urls[1]!)]);
    expect(fetches).toBe(257);

    await readConfiguredJwks(urls[0]!, false, () => fetcher(urls[0]!));
    expect(fetches).toBe(258);
  });

  it('does not refresh twice in one callback after a fresh JWKS load', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const token = await new SignJWT({ sub: 'user-1', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'missing-kid' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== `${JWKS_URL}?cold`) throw new TypeError(`unexpected fetch: ${url}`);
      fetches++;
      return Response.json({ keys: [] });
    });
    const base = PROVIDER_SPECS.google;
    if (base.protocol !== 'oidc') throw new Error('expected OpenID Connect');
    const spec: OidcSpec = {
      ...base,
      endpoints: { ...base.endpoints, issuers: [ISSUER], jwks: `${JWKS_URL}?cold` },
    };

    await expect(verifyIdToken(spec, 'client-1', token)).rejects.toMatchObject({
      failure: { kind: 'refused' },
    });
    expect(fetches).toBe(1);
  });

  it('refuses redirects when fetching a provider key set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://elsewhere.example.com/jwks.json' },
      })
    );
    const base = PROVIDER_SPECS.google;
    if (base.protocol !== 'oidc') throw new Error('expected OpenID Connect');
    const spec: OidcSpec = {
      ...base,
      endpoints: { ...base.endpoints, issuers: [ISSUER], jwks: `${JWKS_URL}?redirect` },
    };

    await expect(verifyIdToken(spec, 'client-1', 'not-a-jwt')).rejects.toMatchObject({
      failure: { kind: 'retryable', reason: 'jwks_unreachable' },
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('classifies a provider JWKS body-read timeout as jwks_timeout', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        const signal = init?.signal as AbortSignal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (signal.aborted) {
              controller.error(signal.reason);
              return;
            }
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      const base = PROVIDER_SPECS.google;
      if (base.protocol !== 'oidc') throw new Error('expected OpenID Connect');
      const spec: OidcSpec = {
        ...base,
        endpoints: { ...base.endpoints, issuers: [ISSUER], jwks: `${JWKS_URL}?slow` },
      };

      const request = verifyIdToken(spec, 'client-1', 'not-a-jwt');
      const expectation = expect(request).rejects.toMatchObject({
        failure: { kind: 'retryable', reason: 'jwks_timeout' },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts old discovery mappings past the 256-entry bound', async () => {
    const jwksFetches = new Map<string, number>();
    let discoveryFetches = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const issuer = new URL(url).hostname;
      if (url.includes('/.well-known/openid-configuration')) {
        discoveryFetches++;
        return new Response(JSON.stringify({ jwks_uri: `https://${issuer}/jwks.json` }), {
          status: 200,
        });
      }
      const count = (jwksFetches.get(url) ?? 0) + 1;
      jwksFetches.set(url, count);
      return jwksResponse([key('k1')]);
    }) as typeof fetch;

    const issuers = Array.from(
      { length: 257 },
      (_, index) => `https://issuer-${index}.example.com`
    );
    for (const issuer of issuers) {
      await fetchIssuerJwks(issuer, { fetcher });
    }
    expect(discoveryFetches).toBe(257);

    const retainedUrl = 'https://issuer-1.example.com/jwks.json';
    await fetchIssuerJwks(issuers[1]!, { fetcher });
    expect(discoveryFetches).toBe(257);
    expect(jwksFetches.get(retainedUrl)).toBe(1);

    const evictedUrl = 'https://issuer-0.example.com/jwks.json';
    await fetchIssuerJwks(issuers[0]!, { fetcher });
    expect(discoveryFetches).toBe(258);
    expect(jwksFetches.get(evictedUrl)).toBe(2);
  });
});
