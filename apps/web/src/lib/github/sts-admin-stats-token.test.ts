import { createHash } from 'node:crypto';
import type { IdentityTokenSource } from '@kilocode/service-token-client';
import type { Clock } from '@kilocode/service-token-client/vercel';

const mockIsProduction = jest.fn<boolean, []>();
const mockInvalidate = jest.fn<Promise<boolean>, [string]>(async () => true);
const mockReadServerSecret = jest.fn<Promise<string>, [string]>(async () => 'environment-token');
const mockDeploymentStsIdentity = jest.fn<IdentityTokenSource, []>();
const mockConfig: { STS_URL: string } = { STS_URL: 'https://sts.kiloapps.io' };
const mockGetCache = jest.fn();
const mockGetRedisClient = jest.fn();

const MAIN_KEY = 'kilo-maintainer-installation';
const CLAIM_KEY = `${MAIN_KEY}:claim`;

type CacheEntry = { value: unknown; untilMs: number };

/** The deployment's Runtime Cache: one stateful store per test, as Vercel shares one per region. */
let cacheStore: Map<string, CacheEntry>;
const mockRuntimeCache = {
  get: jest.fn(async (key: string) => {
    const entry = cacheStore.get(key);
    if (entry === undefined || Date.now() >= entry.untilMs) return null;
    return entry.value;
  }),
  set: jest.fn(async (key: string, value: unknown, _options?: { ttl?: number }) => {
    cacheStore.set(key, { value, untilMs: Date.now() + (_options?.ttl ?? 0) * 1000 });
  }),
  delete: jest.fn(async (key: string) => {
    cacheStore.delete(key);
  }),
};

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get STS_URL() {
    return mockConfig.STS_URL;
  },
  isConfirmedProductionRuntime: () => mockIsProduction(),
}));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: mockReadServerSecret,
}));
jest.mock('@kilocode/web-shared/lib/sts-deployment-identity', () => ({
  deploymentStsIdentity: () => mockDeploymentStsIdentity(),
}));
jest.mock('@vercel/functions', () => ({
  getCache: () => {
    mockGetCache();
    return mockRuntimeCache;
  },
}));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}));

function identitySource(
  call: () => Promise<string> = async () => 'exchanged-identity'
): IdentityTokenSource {
  return Object.assign(call, { invalidate: mockInvalidate });
}

function stsAnswer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function expiresIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

/** A faithful stand-in for Upstash: `SET NX` admission and the release script's compare-delete. */
function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: jest.fn(async (key: string, value: string, options?: { nx?: boolean }) => {
      if (options?.nx === true && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      const key = keys[0] ?? '';
      // Redis runs the release script: the compare guards the delete, a plain script does not.
      const comparesOwner = script.includes("redis.call('get', KEYS[1]) == ARGV[1]");
      if (comparesOwner && store.get(key) !== args[0]) return 0;
      store.delete(key);
      return 1;
    }),
  };
}

/** A token's tombstone key, as the source derives it. */
async function tombstoneKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0'));
  return `refused:${hex.join('')}`;
}

/**
 * Each module-level test needs a fresh module: the source holds its installation token and its
 * mint promise in module scope, which is the state under test.
 */
async function importHelper() {
  return await import('@/lib/github/sts-admin-stats-token');
}

/** Lets the event loop run one turn, so an async digest or a sibling read can settle. */
function flushMacrotask(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

function mockFetch(answer: () => Response): jest.SpyInstance {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
}

/** The Error a read rejected with; a resolve, a non-Error rejection or none fails the test. */
async function rejectionOf(read: Promise<unknown>): Promise<Error> {
  try {
    await read;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error rejection, got ${String(error)}`);
  }
  throw new Error('expected the read to reject');
}

beforeEach(() => {
  jest.resetModules();
  cacheStore = new Map();
  mockGetCache.mockClear();
  mockGetRedisClient.mockReset();
  mockGetRedisClient.mockRejectedValue(new Error('redis not configured'));
  mockRuntimeCache.get.mockClear();
  mockRuntimeCache.set.mockClear();
  mockRuntimeCache.delete.mockClear();
  mockIsProduction.mockReturnValue(false);
  mockInvalidate.mockClear();
  mockInvalidate.mockResolvedValue(true);
  mockReadServerSecret.mockReset();
  mockReadServerSecret.mockResolvedValue('environment-token');
  mockDeploymentStsIdentity.mockReset();
  mockDeploymentStsIdentity.mockReturnValue(identitySource());
  mockConfig.STS_URL = 'https://sts.kiloapps.io';
  // A real `crypto.subtle.digest` settles on the thread pool after an unpredictable number of
  // macrotasks, so the fake clock's per-sleep tick can outrun it on a busy runner. Hash
  // synchronously here: every coordination step then stays on the microtask queue, and the fake
  // clock ticks only where the source awaits a sleep, which is the ordering under test.
  jest.spyOn(crypto.subtle, 'digest').mockImplementation(async (_algorithm, data) => {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const hash = createHash('sha256').update(bytes).digest();
    return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength) as ArrayBuffer;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the module token source', () => {
  it('reads the environment value outside a confirmed production deployment', async () => {
    const fetchSpy = mockFetch(() => stsAnswer({ status: 'ok' }));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('environment-token');
    expect(mockReadServerSecret).toHaveBeenCalledWith('GITHUB_ADMIN_STATS_TOKEN');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetCache).not.toHaveBeenCalled();
  });

  it('refuses when no runtime supplies a token', async () => {
    mockReadServerSecret.mockResolvedValue('');
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'Missing env var GITHUB_ADMIN_STATS_TOKEN; required for admin GitHub stats.'
    );
  });

  it('refuses to mint when STS_URL is not the production issuer', async () => {
    mockIsProduction.mockReturnValue(true);
    mockConfig.STS_URL = 'https://sts-staging.kiloapps.io';
    const fetchSpy = mockFetch(() => stsAnswer({ status: 'ok' }));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'STS_URL is not the production STS issuer this deployment mints from'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockReadServerSecret).not.toHaveBeenCalled();
    expect(mockGetCache).not.toHaveBeenCalled();
  });

  it('mints the installation token from STS and publishes it for the deployment', async () => {
    mockIsProduction.mockReturnValue(true);
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe('https://sts.kiloapps.io/v1/ci/github-app-token');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer exchanged-identity');
    expect(init?.body).toBe('{}');
    expect(init?.redirect).toBe('manual');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(mockReadServerSecret).not.toHaveBeenCalled();

    // The mint is published with the lifetime it has left, so a cold instance reuses it.
    const published = cacheStore.get(MAIN_KEY);
    expect(published?.value).toEqual({
      token: 'ghs_installation',
      renewAtMs: expect.any(Number),
    });
    const ttlSeconds = ((published?.untilMs ?? 0) - Date.now()) / 1000;
    expect(ttlSeconds).toBeGreaterThan(2600);
    expect(ttlSeconds).toBeLessThanOrEqual(2700);
  });

  it('reuses one token until it has under ten minutes left', async () => {
    mockIsProduction.mockReturnValue(true);
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await getGitHubAdminStatsToken();
    await getGitHubAdminStatsToken();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('shares one mint across concurrent reads', async () => {
    mockIsProduction.mockReturnValue(true);
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(
      Promise.all([getGitHubAdminStatsToken(), getGitHubAdminStatsToken()])
    ).resolves.toEqual(['ghs_installation', 'ghs_installation']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('mints again after forty-five minutes even when GitHub allowed a longer life', async () => {
    mockIsProduction.mockReturnValue(true);
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let mint = 0;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        mint += 1;
        return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
      });
      const { getGitHubAdminStatsToken } = await importHelper();
      await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_1');
      now += 45 * 60 * 1000 + 1;
      await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_2');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each([
    [
      { status: 'denied', reason: 'grant_not_allowed' },
      403,
      'STS refused the GitHub App token (denied: grant_not_allowed)',
    ],
    [{ status: 'invalid_request' }, 400, 'STS refused the GitHub App token (invalid_request)'],
  ] as const)('reports %j and mints again on the next read', async (answer, status, message) => {
    mockIsProduction.mockReturnValue(true);
    const fetchSpy = mockFetch(() => stsAnswer(answer, status));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(message);
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(message);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mockInvalidate).not.toHaveBeenCalled();
  });

  it('polls on an STS rate limit and reports it at the coordination deadline', async () => {
    mockIsProduction.mockReturnValue(true);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const fetchSpy = mockFetch(() =>
        stsAnswer({ status: 'limited', reason: 'rate_limited', retryAfterSeconds: 60 }, 429)
      );
      const { getGitHubAdminStatsToken } = await importHelper();
      const first = rejectionOf(getGitHubAdminStatsToken());
      await jest.advanceTimersByTimeAsync(41_000);
      expect((await first).message).toBe(
        'STS refused the GitHub App token (limited: rate_limited)'
      );
      // The claim was released at the deadline, so the next read mints and learns the limit again.
      const second = rejectionOf(getGitHubAdminStatsToken());
      await jest.advanceTimersByTimeAsync(41_000);
      expect((await second).message).toBe(
        'STS refused the GitHub App token (limited: rate_limited)'
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops the exchanged identity when STS refuses it', async () => {
    mockIsProduction.mockReturnValue(true);
    mockFetch(() => stsAnswer({ status: 'denied', reason: 'identity_rejected' }, 401));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'STS refused the GitHub App token (denied: identity_rejected)'
    );
    expect(mockInvalidate).toHaveBeenCalledWith('exchanged-identity');
  });

  it('keeps a refused identity cleanup inside the mint deadline', async () => {
    mockIsProduction.mockReturnValue(true);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    // The mint deadline reads Date.now, which the fake timers do not move by themselves.
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => 1_000_000 + jest.now());
    try {
      const answer = Promise.withResolvers<Response>();
      jest.spyOn(globalThis, 'fetch').mockImplementation(() => answer.promise);
      let cleanupStarted = false;
      mockInvalidate.mockImplementation(() => {
        cleanupStarted = true;
        return new Promise<boolean>(() => {});
      });
      const { getGitHubAdminStatsToken } = await importHelper();
      const read = getGitHubAdminStatsToken();
      // The STS answer arrives with 3 s of the 35 s mint budget left.
      await jest.advanceTimersByTimeAsync(32_000);
      answer.resolve({
        status: 401,
        body: null,
        json: async () => ({ status: 'denied', reason: 'identity_rejected' }),
      } as unknown as Response);
      // Run to the cleanup without moving the clock, so its bound starts from 32 s.
      for (let turn = 0; turn < 100 && !cleanupStarted; turn += 1) {
        await jest.advanceTimersByTimeAsync(0);
      }
      expect(cleanupStarted).toBe(true);
      await jest.advanceTimersByTimeAsync(2_900);
      // At 34.9 s the cleanup is still running, but it ends with the budget, not 5 s past it.
      await expect(
        Promise.race([read.then(() => 'done'), flushMacrotask().then(() => 'pending')])
      ).resolves.toBe('pending');
      await jest.advanceTimersByTimeAsync(600);
      await expect(read).rejects.toThrow(
        'STS refused the GitHub App token (denied: identity_rejected)'
      );
    } finally {
      nowSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('answers an unreadable STS result without caching it', async () => {
    mockIsProduction.mockReturnValue(true);
    mockFetch(() => Response.json({ status: 'ok' }));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'STS GitHub App token request answered no readable result'
    );
  });

  it('refuses a result whose body and status disagree', async () => {
    mockIsProduction.mockReturnValue(true);
    mockFetch(() => stsAnswer({ status: 'denied', reason: 'grant_not_allowed' }, 200));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'STS answered 200 for a denied GitHub App token result'
    );
  });

  it('keeps the OIDC token out of a failed identity exchange', async () => {
    mockIsProduction.mockReturnValue(true);
    const secret = 'oidc-secret-value';
    mockDeploymentStsIdentity.mockReturnValue(
      identitySource(async () => {
        throw new Error(`the exchange echoed ${secret}`);
      })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    const error = await rejectionOf(getGitHubAdminStatsToken());
    expect(error.message).toBe('No Vercel identity token for the STS audience (Error)');
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
  });

  it('keeps the identity token out of a failed STS request', async () => {
    mockIsProduction.mockReturnValue(true);
    const secret = 'oidc-secret-value';
    mockDeploymentStsIdentity.mockReturnValue(identitySource(async () => secret));
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error(`the request failed with Bearer ${secret}`);
    });
    const { getGitHubAdminStatsToken } = await importHelper();
    const error = await rejectionOf(getGitHubAdminStatsToken());
    expect(error.message).toBe('STS GitHub App token request failed (Error)');
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
  });

  it('bounds a stalled identity exchange and mints on the next read', async () => {
    mockIsProduction.mockReturnValue(true);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      let calls = 0;
      mockDeploymentStsIdentity.mockReturnValue(
        identitySource(() => {
          calls += 1;
          return calls === 1 ? new Promise<string>(() => {}) : Promise.resolve('exchanged');
        })
      );
      const fetchSpy = mockFetch(() =>
        stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
      );
      const { getGitHubAdminStatsToken } = await importHelper();
      const stalled = rejectionOf(getGitHubAdminStatsToken());
      await jest.advanceTimersByTimeAsync(31_000);
      const error = await stalled;
      expect(error.message).toBe('No Vercel identity token for the STS audience (Error)');
      const next = getGitHubAdminStatsToken();
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(next).resolves.toBe('ghs_installation');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('serves a token another instance published through the Runtime Cache', async () => {
    mockIsProduction.mockReturnValue(true);
    let mints = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mints += 1;
      return stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) });
    });
    const first = await importHelper();
    await expect(first.getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(mints).toBe(1);
    expect(cacheStore.has(MAIN_KEY)).toBe(true);
    // A cold instance: a fresh module load while the deployment's cache still holds the token.
    jest.resetModules();
    const cold = await importHelper();
    await expect(cold.getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(mints).toBe(1);
  });

  it.each([
    ['an expired entry', { token: 'ghs_stale', renewAtMs: 1 }],
    ['an unreadable entry', 'not-a-token'],
  ] as const)('mints instead of serving %s', async (_case, entry) => {
    mockIsProduction.mockReturnValue(true);
    mockRuntimeCache.get.mockResolvedValueOnce(entry);
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('mints when the Runtime Cache refuses a read or a write', async () => {
    mockIsProduction.mockReturnValue(true);
    mockRuntimeCache.get.mockRejectedValueOnce(new Error('cache down'));
    mockRuntimeCache.set.mockRejectedValueOnce(new Error('cache down'));
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('mints when the Runtime Cache does not answer', async () => {
    mockIsProduction.mockReturnValue(true);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockRuntimeCache.get.mockReturnValueOnce(new Promise<never>(() => {}));
      const fetchSpy = mockFetch(() =>
        stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
      );
      const { getGitHubAdminStatsToken } = await importHelper();
      const read = getGitHubAdminStatsToken();
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(read).resolves.toBe('ghs_installation');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('repeats a GitHub request once when GitHub refuses the cached token', async () => {
    mockIsProduction.mockReturnValue(true);
    let mint = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mint += 1;
      return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
    });
    const { withGitHubAdminStatsToken } = await importHelper();
    const seen: string[] = [];
    const response = await withGitHubAdminStatsToken(async token => {
      seen.push(token);
      return token === 'ghs_1'
        ? new Response(null, { status: 401 })
        : new Response('[]', { status: 200 });
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual(['ghs_1', 'ghs_2']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // The refused token is tombstoned, and the shared entry is overwritten, never deleted.
    expect(cacheStore.has(await tombstoneKey('ghs_1'))).toBe(true);
    expect(cacheStore.get(MAIN_KEY)?.value).toEqual({
      token: 'ghs_2',
      renewAtMs: expect.any(Number),
    });
  });

  it('retries with a token a concurrent mint already replaced it with', async () => {
    mockIsProduction.mockReturnValue(true);
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let mint = 0;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        mint += 1;
        return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
      });
      const { getGitHubAdminStatsToken, withGitHubAdminStatsToken } = await importHelper();
      await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_1');
      const seen: string[] = [];
      const response = await withGitHubAdminStatsToken(async token => {
        seen.push(token);
        if (seen.length > 1) return new Response('[]', { status: 200 });
        // A concurrent read mints the replacement while this request is on the wire.
        now += 46 * 60 * 1000;
        await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_2');
        return new Response(null, { status: 401 });
      });
      expect(response.status).toBe(200);
      expect(seen).toEqual(['ghs_1', 'ghs_2']);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      // The late 401 for ghs_1 tombstoned it and left the published replacement untouched.
      expect(cacheStore.has(await tombstoneKey('ghs_1'))).toBe(true);
      expect(cacheStore.has(await tombstoneKey('ghs_2'))).toBe(false);
      await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_2');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('drops the replacement a second 401 refused, and asks no third time', async () => {
    mockIsProduction.mockReturnValue(true);
    let mint = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mint += 1;
      return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
    });
    const { getGitHubAdminStatsToken, withGitHubAdminStatsToken } = await importHelper();
    const seen: string[] = [];
    const response = await withGitHubAdminStatsToken(async token => {
      seen.push(token);
      return new Response(null, { status: 401 });
    });
    expect(seen).toEqual(['ghs_1', 'ghs_2']);
    expect(response.status).toBe(401);
    expect(cacheStore.has(await tombstoneKey('ghs_1'))).toBe(true);
    expect(cacheStore.has(await tombstoneKey('ghs_2'))).toBe(true);
    // Both refused tokens are tombstoned: the next read mints a third instead of serving either.
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_3');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('cancels a retry 401 body before writing its tombstone', async () => {
    mockIsProduction.mockReturnValue(true);
    let mint = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mint += 1;
      return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
    });
    const order: string[] = [];
    const storeSet = mockRuntimeCache.set.getMockImplementation();
    if (storeSet === undefined) throw new Error('the cache mock lost its implementation');
    mockRuntimeCache.set.mockImplementation(
      async (key: string, value: unknown, options?: { ttl?: number }) => {
        if (key.startsWith('refused:')) order.push('tombstone');
        await storeSet(key, value, options);
      }
    );
    try {
      const { withGitHubAdminStatsToken } = await importHelper();
      let requests = 0;
      const response = await withGitHubAdminStatsToken(async () => {
        requests += 1;
        const body = new ReadableStream({
          cancel: () => {
            order.push(`cancel-${requests}`);
          },
        });
        return new Response(body, { status: 401 });
      });
      expect(response.status).toBe(401);
      // Both refused bodies are released before their tombstone write, the retry's included.
      expect(order).toEqual(['cancel-1', 'tombstone', 'cancel-2', 'tombstone']);
    } finally {
      mockRuntimeCache.set.mockImplementation(storeSet);
    }
  });

  it('answers two concurrent 401s from the single replacement mint', async () => {
    mockIsProduction.mockReturnValue(true);
    let mint = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mint += 1;
      return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
    });
    const { withGitHubAdminStatsToken } = await importHelper();
    const seen: string[] = [];
    const request = async (token: string) => {
      seen.push(token);
      return new Response(null, { status: token === 'ghs_1' ? 401 : 200 });
    };
    const [first, second] = await Promise.all([
      withGitHubAdminStatsToken(request),
      withGitHubAdminStatsToken(request),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(seen.filter(token => token === 'ghs_1')).toHaveLength(2);
    expect(seen.filter(token => token === 'ghs_2')).toHaveLength(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('releases the refused response before asking for a replacement', async () => {
    mockIsProduction.mockReturnValue(true);
    const order: string[] = [];
    let mints = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mints += 1;
      order.push('mint');
      if (mints === 1) {
        return stsAnswer({ status: 'ok', token: 'ghs_1', expiresAt: expiresIn(3600_000) });
      }
      throw new Error('the identity exchange is down');
    });
    const { withGitHubAdminStatsToken } = await importHelper();
    const body = new ReadableStream({
      cancel: () => {
        order.push('cancel');
      },
    });
    await expect(
      withGitHubAdminStatsToken(async () => new Response(body, { status: 401 }))
    ).rejects.toThrow('STS GitHub App token request failed');
    // The body was released before the refresh ran, so its failure is the error the caller sees.
    expect(order).toEqual(['mint', 'cancel', 'mint']);
  });

  it('leaves a 403 to the caller, which a new token cannot fix', async () => {
    mockIsProduction.mockReturnValue(true);
    mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken, withGitHubAdminStatsToken } = await importHelper();
    let requests = 0;
    const response = await withGitHubAdminStatsToken(async () => {
      requests += 1;
      return new Response(null, { status: 403 });
    });
    expect(response.status).toBe(403);
    expect(requests).toBe(1);
    expect(cacheStore.size).toBe(1);
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
  });

  it('does not repeat a 401 for the environment token, which no mint replaces', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const { withGitHubAdminStatsToken } = await importHelper();
    let requests = 0;
    const response = await withGitHubAdminStatsToken(async () => {
      requests += 1;
      return new Response(null, { status: 401 });
    });
    expect(response.status).toBe(401);
    expect(requests).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetCache).not.toHaveBeenCalled();
  });
});

/** The source's own coordination, with an instant clock so a test never waits. */
describe('the shared installation token', () => {
  const FAST_SETTINGS = {
    jitterMs: 0,
    settleMs: 0,
    pollIntervalMs: 2,
    pollMaxMs: 8,
    waitDeadlineMs: 200,
    cacheTimeoutMs: 50,
    claimTtlSeconds: 45,
    refusedTtlSeconds: 3600,
  } as const;

  function testClock(startMs = 1_000_000) {
    let current = startMs;
    const clock: Clock & { advance: (ms: number) => void } = {
      now: () => current,
      // Advance the fake clock, but yield a macrotask: the source's async digests and cache calls
      // resolve off the microtask queue, and a sibling read must be able to complete between polls.
      sleep: (ms: number) => {
        current += ms;
        return flushMacrotask();
      },
      random: () => 0.5,
      advance: (ms: number) => {
        current += ms;
      },
    };
    return clock;
  }

  function sharedCache(
    clock: Clock,
    hooks: { beforeMainSet?: () => Promise<void>; afterMainSet?: () => void } = {}
  ) {
    const store = new Map<string, CacheEntry>();
    const cache = {
      get: jest.fn(async (key: string) => {
        const entry = store.get(key);
        if (entry === undefined || clock.now() >= entry.untilMs) return null;
        return entry.value;
      }),
      set: jest.fn(async (key: string, value: unknown, options?: { ttl?: number }) => {
        if (key === MAIN_KEY && hooks.beforeMainSet !== undefined) await hooks.beforeMainSet();
        store.set(key, { value, untilMs: clock.now() + (options?.ttl ?? 0) * 1000 });
        if (key === MAIN_KEY) hooks.afterMainSet?.();
      }),
      delete: jest.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    const put = (key: string, value: unknown, ttlSeconds = 3_600) => {
      store.set(key, { value, untilMs: clock.now() + ttlSeconds * 1000 });
    };
    return { store, cache, put, peek: (key: string): unknown => store.get(key)?.value };
  }

  function entry(token: string, clock: Clock) {
    return { token, renewAtMs: clock.now() + 2_700_000 };
  }

  it('publishes the minted token before serving it, and a peer instance reuses it', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_1', renewAtMs: expect.any(Number) });
    expect(mint).toHaveBeenCalledTimes(1);

    const peerMint = jest.fn();
    const peer = new SharedInstallationToken(() => cache, {
      mint: peerMint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(peer.get()).resolves.toBe('ghs_1');
    expect(peerMint).not.toHaveBeenCalled();
  });

  it('awaits the shared write before serving the token', async () => {
    const clock = testClock();
    const gate = Promise.withResolvers<void>();
    const { cache } = sharedCache(clock, { beforeMainSet: () => gate.promise });
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    const wroteMain = () => cache.set.mock.calls.some(([key]) => key === MAIN_KEY);
    const read = source.get();
    let served = false;
    void read.then(() => {
      served = true;
    });
    // Run until the shared write is in flight, then check nothing was served before it settles.
    for (let turn = 0; turn < 200 && !wroteMain(); turn += 1) {
      await flushMacrotask();
    }
    expect(wroteMain()).toBe(true);
    expect(served).toBe(false);
    expect(mint).toHaveBeenCalledTimes(1);
    gate.resolve();
    await expect(read).resolves.toBe('ghs_1');
    expect(served).toBe(true);
  });

  it('reuses a token a peer published during the jitter', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    let mainReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key !== MAIN_KEY) return null;
      mainReads += 1;
      return mainReads >= 2 ? entry('ghs_peer', clock) : null;
    });
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
  });

  it('waits for the claim holder to publish instead of minting a second token', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    let mainReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key === MAIN_KEY) {
        mainReads += 1;
        return mainReads >= 3 ? entry('ghs_peer', clock) : null;
      }
      if (key === CLAIM_KEY) return { owner: 'peer' };
      return null;
    });
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
  });

  it('takes the claim over when its holder left no token', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    let claimReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key === MAIN_KEY) return null;
      if (key === CLAIM_KEY) {
        claimReads += 1;
        if (claimReads === 1) return { owner: 'peer' };
        if (claimReads === 2) return null;
        return peek(CLAIM_KEY) ?? null;
      }
      return null;
    });
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('polls when STS rate-limits the claim owner and serves the peer token', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    let mainReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key === CLAIM_KEY) return peek(CLAIM_KEY) ?? null;
      if (key !== MAIN_KEY) return null;
      mainReads += 1;
      // The peer publishes only after this instance's own mint is refused.
      return mainReads >= 4 ? entry('ghs_peer', clock) : null;
    });
    const { MintRateLimitedError, SharedInstallationToken } = await importHelper();
    const mint = jest.fn(async () => {
      throw new MintRateLimitedError('limited');
    });
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('mints directly when the cache keeps no claim marker', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    cache.get.mockImplementation(async () => null);
    cache.set.mockImplementation(async () => {});
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('treats a tombstoned entry as a miss and mints a replacement', async () => {
    const clock = testClock();
    const { cache, put, peek } = sharedCache(clock);
    put(MAIN_KEY, entry('ghs_old', clock));
    put(await tombstoneKey('ghs_old'), { refused: true });
    const mint = jest.fn(async () => entry('ghs_new', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_new');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_new', renewAtMs: expect.any(Number) });
    expect(cache.delete.mock.calls.every(([key]) => key !== MAIN_KEY)).toBe(true);
  });

  it('lets a late 401 for an older token keep a newer replacement', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    const tokens = ['ghs_a', 'ghs_b'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const sourceA = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(sourceA.get()).resolves.toBe('ghs_a');
    await sourceA.evict('ghs_a');
    // A peer mints the replacement while the refused token's tombstone is in place.
    const peer = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(peer.get()).resolves.toBe('ghs_b');
    // The delayed 401 for the older token arrives after the replacement is published.
    await sourceA.evict('ghs_a');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_b', renewAtMs: expect.any(Number) });
    const later = new SharedInstallationToken(() => cache, {
      mint: jest.fn(),
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(later.get()).resolves.toBe('ghs_b');
    expect(cache.delete.mock.calls.every(([key]) => key !== MAIN_KEY)).toBe(true);
  });

  it('never serves a token a peer refused while its shared write was pending', async () => {
    const clock = testClock();
    const refused = await tombstoneKey('ghs_a');
    const { cache, put, peek } = sharedCache(clock, {
      afterMainSet: () => put(refused, { refused: true }),
    });
    const mint = jest.fn(async () => entry('ghs_a', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).rejects.toThrow('already refused');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_a', renewAtMs: expect.any(Number) });

    // The tombstone makes that entry a miss: the next read publishes a token nobody refused.
    mint.mockImplementation(async () => entry('ghs_b', clock));
    await expect(source.get()).resolves.toBe('ghs_b');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_b', renewAtMs: expect.any(Number) });
  });

  it('serves memory and keeps a newer token when an older one is evicted', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    const tokens = ['ghs_old', 'ghs_new'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_old');
    const reads = cache.get.mock.calls.length;
    await expect(source.get()).resolves.toBe('ghs_old');
    expect(cache.get).toHaveBeenCalledTimes(reads);

    // The instance mints the replacement, then a delayed 401 for the older token arrives.
    clock.advance(46 * 60 * 1000);
    await expect(source.get()).resolves.toBe('ghs_new');
    const afterRefresh = cache.get.mock.calls.length;
    await source.evict('ghs_old');
    await expect(source.get()).resolves.toBe('ghs_new');
    expect(cache.get).toHaveBeenCalledTimes(afterRefresh);
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_new', renewAtMs: expect.any(Number) });
  });

  it('re-reads the shared token after winning the claim and skips the mint', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    let mainReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key !== MAIN_KEY) return null;
      mainReads += 1;
      // A peer publishes between this read's first miss and its claim's recheck.
      return mainReads >= 3 ? entry('ghs_peer', clock) : null;
    });
    const release = jest.fn(async () => {});
    const lock = { acquire: jest.fn(async () => 'acquired' as const), release };
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      lock,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('yields to an active fallback claim when Redis recovers', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    let mainReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key === CLAIM_KEY) return { owner: 'fallback-owner' };
      if (key !== MAIN_KEY) return null;
      mainReads += 1;
      // The fallback owner publishes after this read has already won its Redis claim.
      return mainReads >= 5 ? entry('ghs_peer', clock) : null;
    });
    const release = jest.fn(async () => {});
    const lock = { acquire: jest.fn(async () => 'acquired' as const), release };
    const mint = jest.fn(async () => entry('ghs_own', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      lock,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    // The fallback owner's mint is the one in flight, so its Redis-won peer yields and waits.
    expect(mint).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('restores the newest token when a slower older publish settles last', async () => {
    const clock = testClock();
    const firstWrite = Promise.withResolvers<void>();
    let mainWrites = 0;
    const { cache, peek } = sharedCache(clock, {
      beforeMainSet: async () => {
        mainWrites += 1;
        if (mainWrites === 1) await firstWrite.promise;
      },
    });
    const tokens = ['ghs_a', 'ghs_b'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      settings: { ...FAST_SETTINGS, publishTimeoutMs: 20 },
      clock,
    });
    // The first publish times out while its shared write is still in flight, then serves ghs_a.
    await expect(source.get()).resolves.toBe('ghs_a');
    // Its renewal passes and a newer token is published over the shared entry.
    clock.advance(46 * 60 * 1000);
    await expect(source.get()).resolves.toBe('ghs_b');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_b', renewAtMs: expect.any(Number) });
    // The timed-out older write lands now: it must not leave ghs_a over its replacement.
    firstWrite.resolve();
    for (let turn = 0; turn < 200; turn += 1) await flushMacrotask();
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_b', renewAtMs: expect.any(Number) });
  });

  it('never serves a token evicted while its claim was being released', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    const releaseGate = Promise.withResolvers<void>();
    const release = jest.fn(async () => {
      await releaseGate.promise;
    });
    const acquire = jest.fn(async () => 'acquired' as const);
    let mints = 0;
    const mint = jest.fn(async () => {
      mints += 1;
      return entry(`ghs_${mints}`, clock);
    });
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      lock: { acquire, release },
      settings: FAST_SETTINGS,
      clock,
    });
    const read = source.get();
    for (let turn = 0; turn < 200 && release.mock.calls.length === 0; turn += 1) {
      await flushMacrotask();
    }
    expect(release).toHaveBeenCalled();
    // The mint published ghs_1 and its claim release is in flight when the 401 evicts the token.
    await source.evict('ghs_1');
    releaseGate.resolve();
    await expect(read).rejects.toThrow('already refused');
    // The refused token never reached memory: the next read mints a replacement.
    await expect(source.get()).resolves.toBe('ghs_2');
    expect(peek(MAIN_KEY)).toEqual({ token: 'ghs_2', renewAtMs: expect.any(Number) });
  });

  it('ends the wait at the deadline instead of taking a claim past it', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    const outcomes: Array<'acquired' | 'held' | 'unavailable'> = ['held', 'held', 'acquired'];
    const acquire = jest.fn(async () => outcomes.shift() ?? 'held');
    const release = jest.fn(async () => {});
    const mint = jest.fn(async () => entry('ghs_late', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      lock: { acquire, release },
      settings: {
        jitterMs: 0,
        settleMs: 0,
        pollIntervalMs: 4,
        pollMaxMs: 4,
        waitDeadlineMs: 5,
        cacheTimeoutMs: 50,
        claimTtlSeconds: 45,
        refusedTtlSeconds: 3600,
      },
      clock,
    });
    // The second poll wakes at the deadline: the takeover claim that follows it never runs.
    await expect(source.get()).rejects.toThrow(
      'No shared GitHub App installation token before the coordination deadline'
    );
    expect(mint).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it('releases an owned claim before serving a peer token after a rate limit', async () => {
    const clock = testClock();
    const { cache, peek } = sharedCache(clock);
    let mainReads = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (key === CLAIM_KEY) return peek(CLAIM_KEY) ?? null;
      if (key !== MAIN_KEY) return null;
      mainReads += 1;
      // The peer publishes only after this instance's own mint is refused.
      return mainReads >= 4 ? entry('ghs_peer', clock) : null;
    });
    const release = jest.fn(async () => {});
    const lock = { acquire: jest.fn(async () => 'acquired' as const), release };
    const { MintRateLimitedError, SharedInstallationToken } = await importHelper();
    const mint = jest.fn(async () => {
      throw new MintRateLimitedError('limited');
    });
    const source = new SharedInstallationToken(() => cache, {
      mint,
      lock,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).toHaveBeenCalledTimes(1);
    // The peer's token ends the wait, and the owned claim is released before it is served.
    expect(release).toHaveBeenCalled();
    expect(peek(CLAIM_KEY)).toBeUndefined();
  });

  it('admits one owner through Redis and shares its single mint', async () => {
    const clock = testClock();
    const { cache } = sharedCache(clock);
    mockGetRedisClient.mockResolvedValue(fakeRedis());
    let mints = 0;
    const mint = jest.fn(async () => {
      mints += 1;
      return entry(`ghs_${mints}`, clock);
    });
    const { redisClaimLock, SharedInstallationToken } = await importHelper();
    const first = new SharedInstallationToken(() => cache, {
      mint,
      lock: redisClaimLock,
      settings: FAST_SETTINGS,
      clock,
    });
    const second = new SharedInstallationToken(() => cache, {
      mint,
      lock: redisClaimLock,
      settings: FAST_SETTINGS,
      clock,
    });
    const [a, b] = await Promise.all([first.get(), second.get()]);
    expect(a).toBe(b);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('never waits out a live owner: a waiter covers a 34 s mint', async () => {
    const clock = testClock();
    const start = clock.now();
    const { cache } = sharedCache(clock);
    cache.get.mockImplementation(async (key: string) => {
      if (key !== MAIN_KEY) return null;
      // The owner publishes at 34 s: inside the 35 s mint budget and the 40 s wait.
      return clock.now() - start >= 34_000 ? entry('ghs_peer', clock) : null;
    });
    // The wait deadline stays at its default, which must outlive a full mint.
    const lock = { acquire: async () => 'held' as const, release: async () => {} };
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cache, {
      mint,
      lock,
      settings: {
        jitterMs: 0,
        settleMs: 0,
        pollIntervalMs: 2,
        pollMaxMs: 400,
        cacheTimeoutMs: 50,
        claimTtlSeconds: 45,
        refusedTtlSeconds: 3600,
      },
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
    expect(clock.now() - start).toBeGreaterThanOrEqual(34_000);
    expect(clock.now() - start).toBeLessThan(40_000);
  });
});

describe('the Redis claim lock', () => {
  it('admits one owner atomically and releases only its own claim', async () => {
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    const { redisClaimLock } = await importHelper();
    await expect(redisClaimLock.acquire('claim-key', 'owner-a', 45)).resolves.toBe('acquired');
    expect(redis.set).toHaveBeenCalledWith('claim-key', 'owner-a', { nx: true, ex: 45 });
    await expect(redisClaimLock.acquire('claim-key', 'owner-b', 45)).resolves.toBe('held');
    // The compare-and-delete leaves another owner's claim in place.
    await redisClaimLock.release('claim-key', 'owner-b');
    expect(redis.store.has('claim-key')).toBe(true);
    await redisClaimLock.release('claim-key', 'owner-a');
    expect(redis.store.has('claim-key')).toBe(false);
  });

  it('never submits a claim through a Redis client that arrives after the deadline', async () => {
    const redis = fakeRedis();
    const client = Promise.withResolvers<typeof redis>();
    mockGetRedisClient.mockReturnValue(client.promise);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { redisClaimLock } = await importHelper();
      const acquire = redisClaimLock.acquire('claim-key', 'owner', 45);
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(acquire).resolves.toBe('unavailable');
      // The deadline passed while the client was being acquired: its SET NX EX never runs.
      client.resolve(redis);
      await flushMacrotask();
      await flushMacrotask();
      expect(redis.set).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('releases a claim Redis takes after the deadline instead of orphaning it', async () => {
    const redis = fakeRedis();
    const settled = Promise.withResolvers<void>();
    const set = jest.fn(async (key: string, value: string, options?: { nx?: boolean }) => {
      await settled.promise;
      return redis.set(key, value, options);
    });
    mockGetRedisClient.mockResolvedValue({ set, eval: redis.eval });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { redisClaimLock } = await importHelper();
      const acquire = redisClaimLock.acquire('claim-key', 'late-owner', 45);
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(acquire).resolves.toBe('unavailable');
      // The SET NX EX lands after the deadline: Redis holds the claim, so it is freed at once.
      settled.resolve();
      for (let turn = 0; turn < 100; turn += 1) await flushMacrotask();
      expect(redis.store.has('claim-key')).toBe(false);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('get', KEYS[1]) == ARGV[1]"),
        ['claim-key'],
        ['late-owner']
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails open when Redis does not answer', async () => {
    mockGetRedisClient.mockResolvedValue({
      set: () => new Promise<never>(() => {}),
      eval: async () => 0,
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { redisClaimLock } = await importHelper();
      const acquire = redisClaimLock.acquire('claim-key', 'owner', 45);
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(acquire).resolves.toBe('unavailable');
    } finally {
      jest.useRealTimers();
    }
  });
});
