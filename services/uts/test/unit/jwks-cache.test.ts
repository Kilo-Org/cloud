import { type JWK, SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JWKS_CACHE_MAX_ENTRIES,
  JWKS_CACHE_TTL_MS,
  JWKS_FORCE_REFRESH_COOLDOWN_MS,
  JWKS_NEGATIVE_CACHE_TTL_MS,
  cacheJwks,
  clearJwksCache,
  isJwksNegativeCached,
  isJwksRefreshCoolingDown,
  readCachedJwks,
  recordJwksFailure,
  recordJwksRefresh,
} from '../../src/jwks-cache';
import { clearOidcJwksCache } from '../../src/oidc-exchange/ssrf-jwks';
import {
  clearBackchannelJwksCache,
  readConfiguredJwks,
} from '../../src/signin/providers/backchannel-logout';
import { verifyIdToken } from '../../src/signin/providers/exchange';
import { PROVIDER_SPECS, type OidcSpec } from '../../src/signin/providers/specs';

const JWKS_URL = 'https://idp.example.com/.well-known/jwks.json';
const KEY = {
  kty: 'RSA',
  kid: 'k1',
  alg: 'RS256',
  use: 'sig',
  n: 'AQAB',
  e: 'AQAB',
} as JWK;

afterEach(() => {
  clearJwksCache();
  vi.restoreAllMocks();
});

describe('shared JWKS cache', () => {
  it('applies one positive TTL, one negative backoff, and one forced-refresh cooldown per URL', () => {
    expect(readCachedJwks(JWKS_URL, 1_000)).toEqual({ status: 'miss' });

    cacheJwks(JWKS_URL, [KEY], 1_000);
    expect(readCachedJwks(JWKS_URL, 1_000 + JWKS_CACHE_TTL_MS - 1)).toEqual({
      status: 'hit',
      keys: [KEY],
    });
    expect(readCachedJwks(JWKS_URL, 1_000 + JWKS_CACHE_TTL_MS)).toEqual({ status: 'miss' });

    clearJwksCache();
    recordJwksFailure(JWKS_URL, 1_000);
    expect(readCachedJwks(JWKS_URL, 1_000)).toEqual({
      status: 'negative',
      until: 1_000 + JWKS_NEGATIVE_CACHE_TTL_MS,
    });
    expect(isJwksNegativeCached(JWKS_URL, 1_000 + JWKS_NEGATIVE_CACHE_TTL_MS - 1)).toBe(true);
    expect(isJwksNegativeCached(JWKS_URL, 1_000 + JWKS_NEGATIVE_CACHE_TTL_MS)).toBe(false);

    cacheJwks(JWKS_URL, [KEY], 2_000);
    expect(isJwksNegativeCached(JWKS_URL, 2_000)).toBe(false);

    recordJwksRefresh(JWKS_URL, 1_000);
    expect(isJwksRefreshCoolingDown(JWKS_URL, 1_000 + JWKS_FORCE_REFRESH_COOLDOWN_MS - 1)).toBe(
      true
    );
    expect(isJwksRefreshCoolingDown(JWKS_URL, 1_000 + JWKS_FORCE_REFRESH_COOLDOWN_MS)).toBe(false);
  });

  it('bounds every map to 256 entries with oldest-entry eviction', () => {
    for (let i = 0; i < JWKS_CACHE_MAX_ENTRIES + 4; i++) {
      cacheJwks(`https://idp.example.com/key-${i}`, [KEY], 1_000);
      recordJwksFailure(`https://idp.example.com/key-${i}`, 1_000);
      recordJwksRefresh(`https://idp.example.com/key-${i}`, 1_000);
    }
    expect(readCachedJwks('https://idp.example.com/key-0', 1_000).status).toBe('miss');
    expect(readCachedJwks('https://idp.example.com/key-3', 1_000).status).toBe('miss');
    expect(readCachedJwks('https://idp.example.com/key-4', 1_000).status).toBe('hit');
    expect(isJwksNegativeCached('https://idp.example.com/key-0', 1_000)).toBe(false);
    expect(isJwksRefreshCoolingDown('https://idp.example.com/key-0', 1_000)).toBe(false);
    expect(
      isJwksRefreshCoolingDown(`https://idp.example.com/key-${JWKS_CACHE_MAX_ENTRIES + 3}`, 1_000)
    ).toBe(true);
  });

  it('invalidates every consumer through either legacy clear function', () => {
    cacheJwks(JWKS_URL, [KEY], Date.now());
    recordJwksRefresh(JWKS_URL, Date.now());
    clearOidcJwksCache();
    expect(readCachedJwks(JWKS_URL, Date.now()).status).toBe('miss');
    expect(isJwksRefreshCoolingDown(JWKS_URL, Date.now())).toBe(false);

    cacheJwks(JWKS_URL, [KEY], Date.now());
    recordJwksFailure(JWKS_URL, Date.now());
    clearBackchannelJwksCache();
    expect(readCachedJwks(JWKS_URL, Date.now()).status).toBe('miss');
    expect(isJwksNegativeCached(JWKS_URL, Date.now())).toBe(false);
  });

  it('serves positive entries and negative backoff across consumers by URL', async () => {
    const now = Date.now();
    cacheJwks(JWKS_URL, [KEY], now);
    const fetcher = vi.fn(async () => {
      throw new Error('unexpected JWKS fetch');
    });
    await expect(readConfiguredJwks(JWKS_URL, false, fetcher)).resolves.toEqual({
      keys: [KEY],
      refreshed: false,
    });
    expect(fetcher).not.toHaveBeenCalled();

    clearJwksCache();
    recordJwksFailure(JWKS_URL, now);
    await expect(readConfiguredJwks(JWKS_URL, false, fetcher)).rejects.toThrow(
      'jwks_negative_cache'
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('verifies ID tokens from the shared cache and refreshes once per cooldown on an unknown kid', async () => {
    const oldPair = await generateKeyPair('RS256', { extractable: true });
    const newPair = await generateKeyPair('RS256', { extractable: true });
    const missingPair = await generateKeyPair('RS256', { extractable: true });
    const oldJwk = {
      ...(await exportJWK(oldPair.publicKey)),
      kid: 'old-key',
      alg: 'RS256',
      use: 'sig',
    };
    const newJwk = {
      ...(await exportJWK(newPair.publicKey)),
      kid: 'new-key',
      alg: 'RS256',
      use: 'sig',
    };
    const spec: OidcSpec = {
      ...(PROVIDER_SPECS.google as OidcSpec),
      endpoints: {
        issuers: ['https://idp.test'],
        authorization: 'https://idp.test/authorize',
        token: 'https://idp.test/token',
        jwks: `https://idp.test/jwks-${crypto.randomUUID()}`,
      },
    };
    type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
    const sign = (key: SigningKey, kid: string, sub: string) =>
      new SignJWT({ sub, nonce: 'n-1' })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer('https://idp.test')
        .setAudience('client-1')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key);

    cacheJwks(spec.endpoints.jwks, [oldJwk], Date.now());
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      fetches++;
      return Response.json({ keys: [newJwk] });
    });

    await expect(
      verifyIdToken(spec, 'client-1', await sign(newPair.privateKey, 'new-key', 'user-1'))
    ).resolves.toMatchObject({ sub: 'user-1' });
    expect(fetches).toBe(1);

    fetches = 0;
    await expect(
      verifyIdToken(spec, 'client-1', await sign(missingPair.privateKey, 'missing-key', 'user-2'))
    ).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'id_token_ERR_JWKS_NO_MATCHING_KEY' },
    });
    expect(fetches).toBe(0);
  });
});
