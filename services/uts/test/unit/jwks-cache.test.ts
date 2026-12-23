import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { clearJwksCache, invalidateJwksCacheEntry } from '../../src/jwks-cache';
import { readConfiguredJwks } from '../../src/signin/providers/backchannel-logout';
import { verifyIdToken } from '../../src/signin/providers/exchange';
import type { OidcSpec } from '../../src/signin/providers/specs';

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'oaiapp_cache_client';
const JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json';

const spec: OidcSpec = {
  protocol: 'oidc',
  endpoints: {
    issuers: [ISSUER],
    authorization: 'https://auth.openai.com/api/accounts/authorize',
    token: 'https://auth.openai.com/oauth/token',
    jwks: JWKS_URL,
  },
  scope: 'openid profile email',
  pkce: true,
  responseMode: 'query',
  clientAuth: 'client_secret_post',
  idTokenAlgorithms: ['RS256'],
  idTokenNonce: 'required',
  emailProof: 'email_verified',
  resource: null,
  reauthentication: 'none',
};

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
  privateKey = pair.privateKey;
  publicJwk = {
    ...(await exportJWK(pair.publicKey)),
    kid: 'cache-k1',
    alg: 'RS256',
    use: 'sig',
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearJwksCache();
});

function jwksFetcher(keys: () => JWK[]) {
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    return Response.json({ keys: keys() });
  }) as typeof fetch;
  return { fetcher, calls: () => calls };
}

async function idToken(kid = publicJwk.kid ?? 'cache-k1'): Promise<string> {
  return await new SignJWT({ sub: 'user-1', nonce: 'n-1' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(ISSUER)
    .setAudience(CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

describe('canonical JWKS cache', () => {
  it('shares keys between backchannel logout and sign-in provider verification for one URL', async () => {
    const token = await idToken();
    const urlA = 'https://shared-a.example.com/jwks.json';
    const shared = jwksFetcher(() => [publicJwk]);
    const loaded = await readConfiguredJwks(urlA, false, shared.fetcher);
    expect(loaded).toEqual({ keys: [publicJwk], refreshed: true });
    expect(shared.calls()).toBe(1);

    const specA: OidcSpec = { ...spec, endpoints: { ...spec.endpoints, jwks: urlA } };
    vi.stubGlobal('fetch', shared.fetcher);
    await expect(verifyIdToken(specA, CLIENT_ID, token)).resolves.toMatchObject({ sub: 'user-1' });
    // Provider verification reused the key set cached by backchannel logout.
    expect(shared.calls()).toBe(1);

    const urlB = 'https://shared-b.example.com/jwks.json';
    const providerFirst = jwksFetcher(() => [publicJwk]);
    vi.stubGlobal('fetch', providerFirst.fetcher);
    const specB: OidcSpec = { ...spec, endpoints: { ...spec.endpoints, jwks: urlB } };
    await expect(verifyIdToken(specB, CLIENT_ID, token)).resolves.toMatchObject({ sub: 'user-1' });
    expect(providerFirst.calls()).toBe(1);

    // Backchannel logout reused the key set cached by provider verification.
    await expect(readConfiguredJwks(urlB, false, providerFirst.fetcher)).resolves.toEqual({
      keys: [publicJwk],
      refreshed: false,
    });
    expect(providerFirst.calls()).toBe(1);
  });

  it('propagates invalidation to every consumer and does not serve invalidated keys', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const rotatedPair = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotatedPair.publicKey)),
      kid: 'cache-k2',
      alg: 'RS256',
      use: 'sig',
    };
    const source = jwksFetcher(() => [publicJwk]);
    await readConfiguredJwks(JWKS_URL, false, source.fetcher);
    expect(source.calls()).toBe(1);

    invalidateJwksCacheEntry(JWKS_URL, 'jwks_invalid', now);

    // The invalidated key set is gone and the refusal window blocks every consumer.
    await expect(readConfiguredJwks(JWKS_URL, false, source.fetcher)).rejects.toThrow(
      'jwks_negative_cache'
    );
    expect(source.calls()).toBe(1);
    await expect(verifyIdToken(spec, CLIENT_ID, await idToken())).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'jwks_invalid' },
    });
    expect(source.calls()).toBe(1);

    now += 30_000;
    const rotated = jwksFetcher(() => [rotatedJwk]);
    await expect(readConfiguredJwks(JWKS_URL, false, rotated.fetcher)).resolves.toEqual({
      keys: [rotatedJwk],
      refreshed: true,
    });
    expect(rotated.calls()).toBe(1);
  });

  it('shares a five-minute key TTL across consumers', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const source = jwksFetcher(() => [publicJwk]);

    await readConfiguredJwks(JWKS_URL, false, source.fetcher);
    vi.stubGlobal('fetch', source.fetcher);
    now += 5 * 60 * 1000 - 1;
    await expect(verifyIdToken(spec, CLIENT_ID, await idToken())).resolves.toMatchObject({
      sub: 'user-1',
    });
    expect(source.calls()).toBe(1);

    now += 1;
    vi.stubGlobal('fetch', source.fetcher);
    await expect(verifyIdToken(spec, CLIENT_ID, await idToken())).resolves.toMatchObject({
      sub: 'user-1',
    });
    expect(source.calls()).toBe(2);
  });

  it('bounds entries to 256 with oldest-entry eviction', async () => {
    const source = jwksFetcher(() => [publicJwk]);
    const urlOf = (index: number) => `https://bounded-${index}.example.com/jwks.json`;
    for (let index = 0; index <= 256; index += 1) {
      await readConfiguredJwks(urlOf(index), false, source.fetcher);
    }
    expect(source.calls()).toBe(257);

    await readConfiguredJwks(urlOf(256), false, source.fetcher);
    expect(source.calls()).toBe(257);

    await readConfiguredJwks(urlOf(0), false, source.fetcher);
    expect(source.calls()).toBe(258);
  });
});
