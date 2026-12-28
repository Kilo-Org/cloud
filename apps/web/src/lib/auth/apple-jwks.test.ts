import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { STALE_CACHE_MAX_AGE_MS } from './apple-jwks';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

// The module under test keeps key-set state at module scope, so every test
// loads a fresh instance instead of sharing cache, cooldown, and in-flight
// refresh state across cases.

describe('verifyAppleJwtWithJwks', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = publicKey.export({ format: 'jwk' });

  const jwkForKey = (kid: string) => ({ ...publicJwk, kid, use: 'sig', alg: 'RS256' });

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  const jwksResponse = (keys: ReturnType<typeof jwkForKey>[], originAt = Date.now()) =>
    new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', Date: new Date(originAt).toUTCString() },
    });
  const signToken = (
    kid: string,
    claims: Record<string, unknown> = {},
    audience = 'com.kilocode.kiloapp'
  ) =>
    jwt.sign(claims, privateKey, {
      algorithm: 'RS256',
      keyid: kid,
      issuer: 'https://appleid.apple.com',
      audience,
      expiresIn: '5m',
    });
  // The stale-bound tests advance the mocked clock by days; a token signed
  // with expiresIn would be expired long before the case ends, so these
  // carry an explicit 48-hour window from the mocked signing time.
  const signLongLivedToken = (kid: string, nowMs: number, sub = 'user-1') =>
    jwt.sign(
      { sub, iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + 48 * 3600 },
      privateKey,
      {
        algorithm: 'RS256',
        keyid: kid,
        issuer: 'https://appleid.apple.com',
        audience: 'com.kilocode.kiloapp',
      }
    );

  const loadFreshModule = async () => {
    jest.resetModules();
    // Static import would share the module-scope key-set state across tests;
    // a fresh dynamic import gives each case its own cache and cooldown.
    return import('./apple-jwks');
  };
  // Arbitrary 200 bodies (malformed envelopes, unusable entries) do not fit
  // the JWK-typed helper above.
  const rawJwksResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json', Date: new Date(Date.now()).toUTCString() },
    });

  it('classifies JWT verification failures as client errors', async () => {
    const { verifyAppleJwtWithJwks, AppleJwtClientError } = await loadFreshModule();
    jest.spyOn(global, 'fetch').mockResolvedValue(jwksResponse([jwkForKey('verification-key')]));
    const token = signToken('verification-key', { email: 'user@example.com' }, 'wrong-audience');

    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      AppleJwtClientError
    );
  });

  it('rejects verification without a configured audience before fetching keys', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(jwksResponse([jwkForKey('key')]));
    const token = signToken('key');

    for (const audience of ['', [], ['']]) {
      await expect(verifyAppleJwtWithJwks(token, audience)).rejects.toThrow(
        'Apple JWT verification requires an audience'
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves JWKS fetch failures as server errors', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    const token = signToken('unseen-key');

    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      'Failed to fetch Apple JWKS: 503'
    );
  });

  it('rejects repeated unknown-kid tokens with a bounded number of key-set fetches', async () => {
    const { verifyAppleJwtWithJwks, AppleJwtClientError } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => jwksResponse([jwkForKey('known-key')]));
    const token = signToken('unknown-key');

    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      AppleJwtClientError
    );
    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      AppleJwtClientError
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 31_000;
    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      AppleJwtClientError
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent unknown-kid refreshes into a single fetch', async () => {
    const { verifyAppleJwtWithJwks, AppleJwtClientError } = await loadFreshModule();
    let pendingResolve!: (response: Response) => void;
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => new Promise<Response>(resolve => (pendingResolve = resolve)));
    const token = signToken('unknown-key');

    const first = verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    const second = verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    pendingResolve(jwksResponse([jwkForKey('known-key')]));
    await expect(first).rejects.toThrow(AppleJwtClientError);
    await expect(second).rejects.toThrow(AppleJwtClientError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('verifies tokens signed by a rotated key after refreshing the key set', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('old-key')]))
      .mockResolvedValueOnce(jwksResponse([jwkForKey('new-key')]));

    const oldToken = signToken('old-key', { sub: 'user-1' });
    const payload = await verifyAppleJwtWithJwks(oldToken, 'com.kilocode.kiloapp');
    expect(payload.sub).toBe('user-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://appleid.apple.com/auth/keys', {
      signal: expect.any(AbortSignal),
      next: { revalidate: 3600 },
    });

    now += 31_000;
    const newToken = signToken('new-key', { sub: 'user-2' });
    const newPayload = await verifyAppleJwtWithJwks(newToken, 'com.kilocode.kiloapp');
    expect(newPayload.sub).toBe('user-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://appleid.apple.com/auth/keys', {
      signal: expect.any(AbortSignal),
      cache: 'no-store',
    });
  });

  it.each(['stale', 'undated'])(
    'does not bootstrap a cold isolate from a %s framework response during an outage',
    async freshness => {
      const { verifyAppleJwtWithJwks } = await loadFreshModule();
      const now = 1_700_000_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const oldKey = jwkForKey('old-key');
      const cached =
        freshness === 'stale'
          ? jwksResponse([oldKey], now - STALE_CACHE_MAX_AGE_MS - 1_000)
          : Response.json({ keys: [oldKey] });
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(cached)
        .mockResolvedValueOnce(new Response(null, { status: 503 }));

      await expect(
        verifyAppleJwtWithJwks(signToken('old-key'), 'com.kilocode.kiloapp')
      ).rejects.toThrow('Failed to fetch Apple JWKS: 503');
      expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://appleid.apple.com/auth/keys', {
        signal: expect.any(AbortSignal),
        cache: 'no-store',
      });
    }
  );

  it('resolves a rotated kid on the first request with a warm framework cache', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    const now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('old-key')], now - 60_000))
      .mockResolvedValueOnce(jwksResponse([jwkForKey('rotated-key')]));

    await expect(
      verifyAppleJwtWithJwks(signToken('rotated-key', { sub: 'fixture' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'fixture' });
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://appleid.apple.com/auth/keys', {
      signal: expect.any(AbortSignal),
      cache: 'no-store',
    });
  });

  it('refreshes the key set at cache expiry', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = Math.floor(Date.now() / 1000) * 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]))
      .mockResolvedValueOnce(jwksResponse([jwkForKey('renewed-key')]));

    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'fixture' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'fixture' });

    now += 60 * 60 * 1000 - 1;
    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'fixture' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'fixture' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(
      verifyAppleJwtWithJwks(signToken('renewed-key', { sub: 'fixture' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'fixture' });
    await expect(
      verifyAppleJwtWithJwks(signToken('current-key'), 'com.kilocode.kiloapp')
    ).rejects.toThrow('No matching Apple public key');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the cached key set usable when a refresh fails', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]))
      .mockResolvedValue(new Response(null, { status: 503 }));

    const goodToken = signToken('current-key', { sub: 'user-1' });
    await verifyAppleJwtWithJwks(goodToken, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 31_000;
    const unknownToken = signToken('rotated-away-key');
    // The first unknown-kid token starts the refresh; its failure falls back
    // to the cached key set, so the failed-refresh fallback propagates the
    // fetch error as a server fault while the held kid still verifies. A
    // propagated failure is reported by the receiving route, not the module.
    await expect(verifyAppleJwtWithJwks(unknownToken, 'com.kilocode.kiloapp')).rejects.toThrow(
      'Failed to fetch Apple JWKS: 503'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      jest.requireMock<{ captureException: jest.Mock }>('@sentry/nextjs').captureException
    ).not.toHaveBeenCalled();

    await expect(verifyAppleJwtWithJwks(unknownToken, 'com.kilocode.kiloapp')).rejects.toThrow(
      'Failed to fetch Apple JWKS: 503'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Within the TTL and the refresh cooldown, the cached key set still
    // verifies tokens whose kid it holds. The outage was already reported when
    // the failure was handed to the route, so this verification of the fallback
    // set adds no second report.
    const payload = await verifyAppleJwtWithJwks(goodToken, 'com.kilocode.kiloapp');
    expect(payload.sub).toBe('user-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      jest.requireMock<{ captureException: jest.Mock }>('@sentry/nextjs').captureException
    ).not.toHaveBeenCalled();

    // After the cache TTL expires with refreshes still failing, the cached key
    // set keeps verifying the kid it holds while the retry stays bounded. The
    // outage was already reported when the failure was handed to the route, so
    // this later verification of the fallback set adds no second report.
    now += 60 * 60 * 1000;
    await verifyAppleJwtWithJwks(
      signToken('current-key', { sub: 'user-1' }),
      'com.kilocode.kiloapp'
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      jest.requireMock<{ captureException: jest.Mock }>('@sentry/nextjs').captureException
    ).not.toHaveBeenCalled();
    // The outage was already reported; a later failed attempt in the same
    // outage adds no second report and no report per attempt.
    now += 31_000;
    await verifyAppleJwtWithJwks(
      signToken('current-key', { sub: 'user-1' }),
      'com.kilocode.kiloapp'
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(
      jest.requireMock<{ captureException: jest.Mock }>('@sentry/nextjs').captureException
    ).not.toHaveBeenCalled();
  });

  it('fails closed once the cached key set is past the stale bound', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]))
      .mockResolvedValue(new Response(null, { status: 503 }));

    const token = signLongLivedToken('current-key', now);
    await verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A failed refresh inside the stale bound still verifies the held kid.
    now += STALE_CACHE_MAX_AGE_MS;
    await verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Past the bound the cached key set no longer covers a failed refresh:
    // the fetch error propagates and the route reports it.
    now += 31_000;
    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      'Failed to fetch Apple JWKS: 503'
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // An immediate retry lands on the cooldown branch, which fails closed too.
    now += 1_000;
    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      'Failed to fetch Apple JWKS: 503'
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('resets the stale window after a successful refresh', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    const captureException = jest.requireMock<{ captureException: jest.Mock }>(
      '@sentry/nextjs'
    ).captureException;
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]))
      .mockResolvedValue(new Response(null, { status: 503 }));

    const token = signLongLivedToken('current-key', now);
    await verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past the bound with refreshes still failing, verification fails closed.
    // The failure propagates, so the receiving route reports it, not the module.
    now += STALE_CACHE_MAX_AGE_MS + 31_000;
    await expect(verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp')).rejects.toThrow(
      'Failed to fetch Apple JWKS: 503'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(captureException).not.toHaveBeenCalled();

    // A successful refresh stores a new fetchedAt and clears the failure.
    now += 31_000;
    fetchMock.mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]));
    await verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // The reset window again covers failed refreshes: the cached set verifies
    // after the cache TTL and another outage, bounded by the cooldown.
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    now += 60 * 60 * 1000;
    await verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(captureException).toHaveBeenCalledTimes(1);
    now += 31_000;
    await verifyAppleJwtWithJwks(token, 'com.kilocode.kiloapp');
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('keeps the healthy key set when a refresh returns a malformed body', async () => {
    const { verifyAppleJwtWithJwks, AppleJwtClientError } = await loadFreshModule();
    const captureException = jest.requireMock<{ captureException: jest.Mock }>(
      '@sentry/nextjs'
    ).captureException;
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]))
      .mockResolvedValueOnce(rawJwksResponse({ keys: 'nope' }))
      .mockResolvedValueOnce(jwksResponse([jwkForKey('rotated-key')]));

    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'user-1' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // An unknown kid triggers the refresh. A body that is not a key-set
    // envelope must count as a failed refresh: a server error, not a raw
    // TypeError raised while searching an unchecked body.
    now += 31_000;
    const rotatedToken = signToken('rotated-key', { sub: 'user-2' });
    const error = await verifyAppleJwtWithJwks(rotatedToken, 'com.kilocode.kiloapp').catch(
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(AppleJwtClientError);
    expect(error).toHaveProperty(
      'message',
      'Malformed Apple JWKS response: expected an object with a keys array'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The failure propagates, so the receiving route reports it, not the module.
    expect(captureException).not.toHaveBeenCalled();

    // The malformed body did not replace the healthy cache, so the cached set
    // still verifies its own kid.
    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'user-3' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-3' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After the cooldown a healthy body is fetched and the rotated kid verifies.
    now += 31_000;
    await expect(
      verifyAppleJwtWithJwks(rotatedToken, 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-2' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('treats a key set whose only entry has unusable key material as a failed refresh', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        rawJwksResponse({ keys: [{ ...publicJwk, kid: 'broken-key', n: '!!!' }] })
      )
      .mockResolvedValueOnce(jwksResponse([jwkForKey('rotated-key')]));

    const brokenToken = signToken('broken-key', { sub: 'user-1' });
    const error = await verifyAppleJwtWithJwks(brokenToken, 'com.kilocode.kiloapp').catch(
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).toHaveProperty('message', 'Malformed Apple JWKS response: no usable RSA key');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Inside the cooldown the recorded failure is rethrown, without a fetch.
    await expect(
      verifyAppleJwtWithJwks(brokenToken, 'com.kilocode.kiloapp')
    ).rejects.toHaveProperty('message', 'Malformed Apple JWKS response: no usable RSA key');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A later healthy body after the cooldown serves.
    now += 31_000;
    await expect(
      verifyAppleJwtWithJwks(signToken('rotated-key', { sub: 'user-2' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-2' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops entries of another key type or missing members and keeps the usable key', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      rawJwksResponse({
        keys: [
          { kty: 'EC', kid: 'ec-key', crv: 'P-256', x: 'x', y: 'y' },
          { kty: 'RSA', kid: 'missing-modulus-key', e: 'AQAB' },
          jwkForKey('usable-key'),
        ],
      })
    );

    await expect(
      verifyAppleJwtWithJwks(signToken('usable-key', { sub: 'user-1' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats an empty or non-array key set as a failed refresh', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jwksResponse([jwkForKey('current-key')]))
      .mockResolvedValueOnce(rawJwksResponse({ keys: [] }))
      .mockResolvedValueOnce(rawJwksResponse({ keys: 'nope' }));

    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'user-1' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 31_000;
    await expect(
      verifyAppleJwtWithJwks(signToken('unknown-key'), 'com.kilocode.kiloapp')
    ).rejects.toThrow('Malformed Apple JWKS response: no usable RSA key');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'user-2' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-2' });

    now += 31_000;
    await expect(
      verifyAppleJwtWithJwks(signToken('unknown-key'), 'com.kilocode.kiloapp')
    ).rejects.toThrow('Malformed Apple JWKS response: expected an object with a keys array');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(
      verifyAppleJwtWithJwks(signToken('current-key', { sub: 'user-3' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-3' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('refetches direct with a fresh timeout and clamps fetchedAt when the initial Date is far in the future', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const futureDate = new Date(now + 120_000).toUTCString();
    const cdnAgedDirectDate = new Date(now - 30 * 60 * 1000).toUTCString();
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [jwkForKey('future-key')] }), {
          status: 200,
          headers: { 'content-type': 'application/json', date: futureDate },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [jwkForKey('direct-key')] }), {
          status: 200,
          headers: { 'content-type': 'application/json', date: cdnAgedDirectDate },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [jwkForKey('refreshed-key')] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            date: new Date(now + 40 * 60 * 1000).toUTCString(),
          },
        })
      );

    await expect(
      verifyAppleJwtWithJwks(signToken('direct-key', { sub: 'user-1' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Direct refetch gets its own AbortSignal instead of reusing the initial fetch's timer.
    expect(fetchMock.mock.calls[1]?.[1]?.signal).not.toBe(fetchMock.mock.calls[0]?.[1]?.signal);

    // Because the direct refetch's Date was 30 min old, advancing 35 min crosses the 1 h TTL
    // and triggers a fresh fetch (whereas stamping Date.now() would not have refreshed yet).
    now += 35 * 60 * 1000;
    await expect(
      verifyAppleJwtWithJwks(signToken('refreshed-key', { sub: 'user-2' }), 'com.kilocode.kiloapp')
    ).resolves.toMatchObject({ sub: 'user-2' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects an oversized chunked JWKS response without Content-Length and cancels the stream', async () => {
    const { verifyAppleJwtWithJwks, AppleJwtClientError } = await loadFreshModule();
    let cancelled = false;
    let pulled = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
      },
      cancel() {
        cancelled = true;
      },
    });
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(oversizedStream, {
        status: 200,
        headers: { 'Content-Type': 'application/json', Date: new Date(Date.now()).toUTCString() },
      })
    );

    const error = await verifyAppleJwtWithJwks(
      signToken('oversized-key'),
      'com.kilocode.kiloapp'
    ).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppleJwtClientError);
    expect(error).toHaveProperty('message', 'Malformed Apple JWKS response: response too large');
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(6);
  });

  it('rejects a JWKS response whose declared Content-Length exceeds the cap', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ keys: [jwkForKey('known-key')] }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(128 * 1024),
          Date: new Date(Date.now()).toUTCString(),
        },
      })
    );

    await expect(
      verifyAppleJwtWithJwks(signToken('known-key'), 'com.kilocode.kiloapp')
    ).rejects.toThrow('Malformed Apple JWKS response: response too large');
  });

  it('rejects a JWKS response with more than the maximum allowed key entries', async () => {
    const { verifyAppleJwtWithJwks } = await loadFreshModule();
    const tooManyKeys = Array.from({ length: 65 }, (_, index) => ({
      kty: 'EC',
      kid: `extra-${index}`,
    }));
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(rawJwksResponse({ keys: tooManyKeys }));

    await expect(
      verifyAppleJwtWithJwks(signToken('extra-0'), 'com.kilocode.kiloapp')
    ).rejects.toThrow('Malformed Apple JWKS response: too many keys');
  });
});
