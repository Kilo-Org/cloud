import { createHash } from 'node:crypto';
import type { IdentityTokenSource } from '@kilocode/service-token-client';
import type { Clock } from '@kilocode/service-token-client/vercel';
import type {
  ClaimAdmission,
  SharedPointer,
  TokenPointer,
} from '@/lib/github/sts-admin-stats-token';

const mockIsProduction = jest.fn<boolean, []>();
const mockInvalidate = jest.fn<Promise<boolean>, [string]>(async () => true);
const mockDeploymentStsIdentity = jest.fn<IdentityTokenSource, []>();
const mockConfig: { STS_URL: string } = { STS_URL: 'https://sts.kilo-sts.dev' };
const mockGetCache = jest.fn();
const mockGetRedisClient = jest.fn();

const POINTER_KEY = 'kilo:github-admin-stats-token:current';
const REDIS_CLAIM_KEY = 'kilo:github-admin-stats-token:claim';
const TOKEN_PREFIX = 'token:';

type CacheEntry = { value: unknown; untilMs: number };

/** The source's injected Runtime Cache, as the shared-token tests build it. */
type CacheState = {
  store: Map<string, CacheEntry>;
  cache: { get: jest.Mock; set: jest.Mock; delete: jest.Mock };
  put: (key: string, value: unknown, ttlSeconds?: number) => void;
  peek: (key: string) => unknown;
};

/** The source's injected pointer, as the shared-token tests build it. */
type PointerState = {
  pointer: SharedPointer;
  read: jest.Mock;
  advance: jest.Mock;
  peek: () => TokenPointer | null;
  publish: (id: string, publishedAt: number) => void;
  silence: () => void;
};

/** The stand-in for the deployment's Upstash client. */
type FakeRedis = {
  store: Map<string, string>;
  get: jest.Mock;
  set: jest.Mock;
  eval: jest.Mock;
};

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

/**
 * A faithful stand-in for Upstash: `SET NX` admission, the release script's compare-delete, plain
 * reads, and the pointer script's publish-time compare.
 */
function fakeRedis(): FakeRedis {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string, options?: { nx?: boolean; ex?: number }) => {
      if (options?.nx === true && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      const key = keys[0] ?? '';
      // The pointer script advances only while the writer holds the claim, and only to a not-older
      // publish time.
      if (script.includes("redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[4])")) {
        const fenced = script.includes("redis.call('get', KEYS[2]) ~= ARGV[3]");
        if (fenced && store.get(keys[1] ?? '') !== args[2]) return 0;
        const current = store.get(key);
        const nextAt = Number(args[1]);
        const currentAt = current === undefined ? Number.NaN : Number(current.split(':')[0]);
        if (Number.isFinite(currentAt) && currentAt > nextAt) return 0;
        store.set(key, args[0] ?? '');
        return 1;
      }
      // Redis runs the release script: the compare guards the delete, a plain script does not.
      const comparesOwner = script.includes("redis.call('get', KEYS[1]) == ARGV[1]");
      if (comparesOwner && store.get(key) !== args[0]) return 0;
      store.delete(key);
      return 1;
    }),
  };
}

/** The pointer a fake Redis holds, as the source encodes it. */
function storedPointer(redis: FakeRedis): TokenPointer | null {
  const value = redis.store.get(POINTER_KEY);
  if (value === undefined) return null;
  const [publishedAt, id] = value.split(':');
  return { publishedAt: Number(publishedAt), id: id ?? '' };
}

/** A token's tombstone key, as the source derives it synchronously. */
function tombstoneKey(token: string): string {
  return `refused:${createHash('sha256').update(token).digest('hex')}`;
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

let originalAdminToken: string | undefined;

beforeEach(() => {
  jest.resetModules();
  originalAdminToken = process.env.GITHUB_ADMIN_STATS_TOKEN;
  delete process.env.GITHUB_ADMIN_STATS_TOKEN;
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
  mockDeploymentStsIdentity.mockReset();
  mockDeploymentStsIdentity.mockReturnValue(identitySource());
  mockConfig.STS_URL = 'https://sts.kilo-sts.dev';
});

afterEach(() => {
  if (originalAdminToken === undefined) delete process.env.GITHUB_ADMIN_STATS_TOKEN;
  else process.env.GITHUB_ADMIN_STATS_TOKEN = originalAdminToken;
  jest.restoreAllMocks();
});

describe('the module token source', () => {
  it('reads the environment value outside a confirmed production deployment', async () => {
    process.env.GITHUB_ADMIN_STATS_TOKEN = '  environment-token  ';
    const fetchSpy = mockFetch(() => stsAnswer({ status: 'ok' }));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('environment-token');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetCache).not.toHaveBeenCalled();
  });

  it('refuses when no runtime supplies a token', async () => {
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'Missing env var GITHUB_ADMIN_STATS_TOKEN; required for admin GitHub stats.'
    );
  });

  it('refuses to mint when STS_URL is not the production issuer', async () => {
    mockIsProduction.mockReturnValue(true);
    mockConfig.STS_URL = 'https://sts.example.test';
    const fetchSpy = mockFetch(() => stsAnswer({ status: 'ok' }));
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).rejects.toThrow(
      'STS_URL is not the production STS issuer this deployment mints from'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetCache).not.toHaveBeenCalled();
  });

  it('mints from the current primary when STS_URL still carries the pre-flip production issuer', async () => {
    mockIsProduction.mockReturnValue(true);
    mockConfig.STS_URL = 'https://sts.kiloapps.io';
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    const [url] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe('https://sts.kilo-sts.dev/v1/ci/github-app-token');
  });

  it('mints the installation token from STS and publishes it behind a pointer', async () => {
    mockIsProduction.mockReturnValue(true);
    process.env.GITHUB_ADMIN_STATS_TOKEN = 'static-pat';
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe('https://sts.kilo-sts.dev/v1/ci/github-app-token');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer exchanged-identity');
    expect(init?.body).toBe('{}');
    expect(init?.redirect).toBe('manual');
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    // The token is published at its own immutable key, named by a pointer that holds no token.
    const pointer = storedPointer(redis);
    expect(pointer?.id).toEqual(expect.any(String));
    expect(pointer?.publishedAt).toEqual(expect.any(Number));
    expect(redis.store.get(POINTER_KEY)).not.toContain('ghs_installation');
    const published = cacheStore.get(`token:${pointer?.id}`);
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
      // The read stopped minting at the limit: the next read mints once and learns it again.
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
    // The owner deadline reads Date.now, which the fake timers move from the real start time.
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
      // The STS answer arrives with 3 s of the 35 s owner budget left.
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

  it('serves a token another instance published behind the pointer', async () => {
    mockIsProduction.mockReturnValue(true);
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    let mints = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mints += 1;
      return stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) });
    });
    const first = await importHelper();
    await expect(first.getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(mints).toBe(1);
    expect(storedPointer(redis)).not.toBeNull();
    // A cold instance: a fresh module load while the deployment's pointer and cache still hold it.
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
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    const id = crypto.randomUUID();
    redis.store.set(POINTER_KEY, `1:${id}`);
    cacheStore.set(`token:${id}`, { value: entry, untilMs: Date.now() + 3600_000 });
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('mints when the Runtime Cache refuses a read or a write', async () => {
    mockIsProduction.mockReturnValue(true);
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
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
      const redis = fakeRedis();
      mockGetRedisClient.mockResolvedValue(redis);
      redis.store.set(POINTER_KEY, `1:${crypto.randomUUID()}`);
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
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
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
    // The refused token is tombstoned, and the replacement has its own immutable entry.
    expect(cacheStore.has(tombstoneKey('ghs_1'))).toBe(true);
    expect(cacheStore.has(tombstoneKey('ghs_2'))).toBe(false);
    const entries = [...cacheStore.values()].map(item => item.value);
    expect(entries).toContainEqual({ token: 'ghs_2', renewAtMs: expect.any(Number) });
    expect(mockRuntimeCache.delete).not.toHaveBeenCalled();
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
      expect(cacheStore.has(tombstoneKey('ghs_1'))).toBe(true);
      expect(cacheStore.has(tombstoneKey('ghs_2'))).toBe(false);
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
    expect(cacheStore.has(tombstoneKey('ghs_1'))).toBe(true);
    expect(cacheStore.has(tombstoneKey('ghs_2'))).toBe(true);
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
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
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
    process.env.GITHUB_ADMIN_STATS_TOKEN = 'environment-token';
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
    pollIntervalMs: 2,
    pollMaxMs: 8,
    waitDeadlineMs: 200,
    cacheTimeoutMs: 50,
    publishTimeoutMs: 50,
    ownerBudgetMs: 35_000,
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
    hooks: { beforeEntrySet?: () => Promise<void> } = {}
  ): CacheState {
    const store = new Map<string, CacheEntry>();
    const cache = {
      get: jest.fn(async (key: string) => {
        const entry = store.get(key);
        if (entry === undefined || clock.now() >= entry.untilMs) return null;
        return entry.value;
      }),
      set: jest.fn(async (key: string, value: unknown, options?: { ttl?: number }) => {
        if (key.startsWith(TOKEN_PREFIX)) await hooks.beforeEntrySet?.();
        store.set(key, { value, untilMs: clock.now() + (options?.ttl ?? 0) * 1000 });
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

  function pointerState(): PointerState {
    let current: TokenPointer | null = null;
    let answering = true;
    const read = jest.fn(async () => (answering ? current : undefined));
    const advance = jest.fn(
      async (id: string, publishedAt: number, _ttlSeconds: number, _owner: string, _ms: number) => {
        if (!answering) return false;
        if (current !== null && current.publishedAt > publishedAt) return false;
        current = { id, publishedAt };
        return true;
      }
    );
    const pointer: SharedPointer = { read, advance };
    return {
      pointer,
      read,
      advance,
      peek: (): TokenPointer | null => current,
      publish: (id: string, publishedAt: number) => {
        current = { id, publishedAt };
      },
      silence: () => {
        answering = false;
      },
    };
  }

  function claimLock(outcomes: ClaimAdmission[] = []) {
    const queue = [...outcomes];
    const owners: Array<string | null | undefined> = [];
    const acquire = jest.fn<Promise<ClaimAdmission>, [string, string, number]>(
      async () => queue.shift() ?? 'held'
    );
    const release = jest.fn(async () => {});
    const owner = jest.fn(async () => (owners.length > 0 ? owners.shift() : null));
    return { lock: { acquire, release, owner }, acquire, release, owner, owners };
  }

  function peerPublishes(
    cache: CacheState,
    pointer: PointerState,
    clock: Clock,
    token: string,
    id = crypto.randomUUID()
  ): string {
    cache.put(`token:${id}`, entry(token, clock));
    pointer.publish(id, clock.now());
    return id;
  }

  function entry(token: string, clock: Clock) {
    return { token, renewAtMs: clock.now() + 2_700_000 };
  }

  it('publishes an immutable entry and its pointer, and a peer instance reuses it', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const claims = claimLock(['acquired']);
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    const published = pointer.peek();
    expect(published).toEqual({ id: expect.any(String), publishedAt: clock.now() });
    // The token lives at its own immutable key; the pointer holds only the id and publish time.
    expect(cacheState.peek(`token:${published?.id}`)).toEqual({
      token: 'ghs_1',
      renewAtMs: expect.any(Number),
    });
    expect(JSON.stringify(published)).not.toContain('ghs_1');

    const peerMint = jest.fn();
    const peer = new SharedInstallationToken(() => cacheState.cache, {
      mint: peerMint,
      lock: claimLock().lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(peer.get()).resolves.toBe('ghs_1');
    expect(peerMint).not.toHaveBeenCalled();
  });

  it('awaits the immutable entry write before serving the token', async () => {
    const clock = testClock();
    const gate = Promise.withResolvers<void>();
    const cacheState = sharedCache(clock, { beforeEntrySet: () => gate.promise });
    const pointer = pointerState();
    const claims = claimLock(['acquired']);
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    const wroteEntry = () =>
      cacheState.cache.set.mock.calls.some(([key]) => key.startsWith(TOKEN_PREFIX));
    const read = source.get();
    let served = false;
    void read.then(() => {
      served = true;
    });
    // Run until the entry write is in flight, then check nothing was served before it settles.
    for (let turn = 0; turn < 200 && !wroteEntry(); turn += 1) {
      await flushMacrotask();
    }
    expect(wroteEntry()).toBe(true);
    expect(served).toBe(false);
    expect(mint).toHaveBeenCalledTimes(1);
    gate.resolve();
    await expect(read).resolves.toBe('ghs_1');
    expect(served).toBe(true);
  });

  it('points at nothing when the immutable entry write fails', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    cacheState.cache.set.mockRejectedValueOnce(new Error('cache down'));
    const claims = claimLock(['acquired']);
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    // No reader can be pointed at an entry that never landed.
    expect(pointer.advance).not.toHaveBeenCalled();
    expect(pointer.peek()).toBeNull();
  });

  it('reuses a token a peer published during the jitter', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      return reads >= 2 ? { id: peerId, publishedAt: clock.now() } : null;
    });
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claimLock().lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
  });

  it('waits for the claim holder to publish instead of minting a second token', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      return reads >= 4 ? { id: peerId, publishedAt: clock.now() } : null;
    });
    const claims = claimLock(['held']);
    claims.owners.push('peer');
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
    expect(claims.owner).toHaveBeenCalledWith(REDIS_CLAIM_KEY);
  });

  it('takes the claim over when its holder left no token', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const claims = claimLock(['held', 'acquired']);
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    expect(mint).toHaveBeenCalledTimes(1);
    expect(claims.release).toHaveBeenCalledTimes(1);
    expect(pointer.peek()?.id).toEqual(expect.any(String));
    expect(cacheState.peek(`token:${pointer.peek()?.id}`)).toEqual({
      token: 'ghs_1',
      renewAtMs: expect.any(Number),
    });
  });

  it('polls when STS rate-limits the claim owner and serves the peer token', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      // The peer publishes only after this instance's own mint is refused.
      return reads >= 4 ? { id: peerId, publishedAt: clock.now() } : null;
    });
    const claims = claimLock(['acquired']);
    const { MintRateLimitedError, SharedInstallationToken } = await importHelper();
    const mint = jest.fn(async () => {
      throw new MintRateLimitedError('limited');
    });
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).toHaveBeenCalledTimes(1);
    expect(claims.release).toHaveBeenCalledTimes(1);
  });

  it('mints alone when Redis cannot answer, with no second distributed lock', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    pointer.silence();
    const claims = claimLock(['unavailable', 'unavailable']);
    const tokens = ['ghs_a', 'ghs_b'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const sources = [0, 1].map(
      () =>
        new SharedInstallationToken(() => cacheState.cache, {
          mint,
          lock: claims.lock,
          pointer: pointer.pointer,
          settings: FAST_SETTINGS,
          clock,
        })
    );
    const [a, b] = await Promise.all(sources.map(source => source.get()));
    // With no Redis there is no shared coordination, so each instance mints behind its own flight.
    expect([a, b]).toEqual(['ghs_a', 'ghs_b']);
    expect(mint).toHaveBeenCalledTimes(2);
    // No claim exists, so no pointer is advanced and no shared entry is written at all.
    expect(pointer.advance).not.toHaveBeenCalled();
    expect(cacheState.cache.set).not.toHaveBeenCalled();
    expect(cacheState.cache.delete).not.toHaveBeenCalled();
  });

  it('never lets a timed-out entry write replace the newer token', async () => {
    const clock = testClock();
    const gate = Promise.withResolvers<void>();
    let writes = 0;
    const cacheState = sharedCache(clock, {
      beforeEntrySet: async () => {
        writes += 1;
        if (writes === 1) await gate.promise;
      },
    });
    const pointer = pointerState();
    const tokens = ['ghs_a', 'ghs_b'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const first = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claimLock(['acquired']).lock,
      pointer: pointer.pointer,
      settings: { ...FAST_SETTINGS, ownerBudgetMs: 20 },
      clock,
    });
    // The entry write outlives the owner budget: the token serves without a pointer.
    await expect(first.get()).resolves.toBe('ghs_a');
    expect(pointer.peek()).toBeNull();

    // Another instance publishes while the first write is still in flight.
    const second = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claimLock(['acquired']).lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(second.get()).resolves.toBe('ghs_b');
    const newer = pointer.peek();
    expect(newer?.id).toEqual(expect.any(String));

    // The timed-out write lands last: it creates only its own unreferenced entry.
    gate.resolve();
    for (let turn = 0; turn < 200; turn += 1) await flushMacrotask();
    expect(pointer.peek()).toEqual(newer);
    expect(cacheState.peek(`token:${newer?.id}`)).toEqual({
      token: 'ghs_b',
      renewAtMs: expect.any(Number),
    });
    // A third reader still gets the newer token, and no publish reconciled anything.
    const thirdMint = jest.fn();
    const third = new SharedInstallationToken(() => cacheState.cache, {
      mint: thirdMint,
      lock: claimLock().lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(third.get()).resolves.toBe('ghs_b');
    expect(thirdMint).not.toHaveBeenCalled();
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('treats a tombstoned entry as a miss and mints a replacement', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const oldId = peerPublishes(cacheState, pointer, clock, 'ghs_old');
    cacheState.put(tombstoneKey('ghs_old'), { refused: true });
    const mint = jest.fn(async () => entry('ghs_new', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claimLock(['acquired']).lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_new');
    expect(pointer.peek()?.id).not.toBe(oldId);
    expect(cacheState.peek(`token:${oldId}`)).toEqual({
      token: 'ghs_old',
      renewAtMs: expect.any(Number),
    });
    expect(cacheState.cache.delete).not.toHaveBeenCalled();
  });

  it('tombstones a refused token without an asynchronous digest', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const digest = jest.spyOn(crypto.subtle, 'digest');
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint: jest.fn(),
      lock: claimLock().lock,
      pointer: pointerState().pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await source.evict('ghs_a');
    // The tombstone exists under the synchronous key, and the async digest never runs.
    expect(cacheState.peek(tombstoneKey('ghs_a'))).toEqual({ refused: true });
    expect(digest).not.toHaveBeenCalled();
  });

  it('lets a late 401 for an older token keep a newer replacement', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const tokens = ['ghs_a', 'ghs_b'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const sourceA = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claimLock(['acquired']).lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(sourceA.get()).resolves.toBe('ghs_a');
    await sourceA.evict('ghs_a');
    // A peer mints the replacement while the refused token's tombstone is in place.
    const idB = peerPublishes(cacheState, pointer, clock, 'ghs_b');
    // The delayed 401 for the older token arrives after the replacement is published.
    await sourceA.evict('ghs_a');
    expect(pointer.peek()?.id).toBe(idB);
    const later = new SharedInstallationToken(() => cacheState.cache, {
      mint: jest.fn(),
      lock: claimLock().lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(later.get()).resolves.toBe('ghs_b');
    expect(cacheState.cache.delete).not.toHaveBeenCalled();
  });

  it('never serves a token a peer refused while its entry write was pending', async () => {
    const clock = testClock();
    const refused = tombstoneKey('ghs_a');
    const hooks: { beforeEntrySet?: () => Promise<void> } = {};
    const cacheState = sharedCache(clock, hooks);
    hooks.beforeEntrySet = async () => {
      cacheState.put(refused, { refused: true });
    };
    const pointer = pointerState();
    const claims = claimLock(['acquired', 'acquired']);
    const mint = jest.fn(async () => entry('ghs_a', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).rejects.toThrow('already refused');
    const refusedId = pointer.peek()?.id;
    expect(cacheState.peek(`token:${refusedId}`)).toEqual({
      token: 'ghs_a',
      renewAtMs: expect.any(Number),
    });

    // The tombstone makes that entry a miss: the next read publishes a token nobody refused.
    mint.mockImplementation(async () => entry('ghs_b', clock));
    await expect(source.get()).resolves.toBe('ghs_b');
    expect(pointer.peek()?.id).not.toBe(refusedId);
  });

  it('serves memory and keeps a newer token when an older one is evicted', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const tokens = ['ghs_old', 'ghs_new'];
    const mint = jest.fn(async () => entry(tokens.shift() ?? 'ghs_missing', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claimLock(['acquired', 'acquired']).lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_old');
    const reads = pointer.read.mock.calls.length;
    await expect(source.get()).resolves.toBe('ghs_old');
    expect(pointer.read).toHaveBeenCalledTimes(reads);

    // The instance mints the replacement, then a delayed 401 for the older token arrives.
    clock.advance(46 * 60 * 1000);
    await expect(source.get()).resolves.toBe('ghs_new');
    const afterRefresh = pointer.read.mock.calls.length;
    await source.evict('ghs_old');
    await expect(source.get()).resolves.toBe('ghs_new');
    expect(pointer.read).toHaveBeenCalledTimes(afterRefresh);
    expect(cacheState.peek(`token:${pointer.peek()?.id}`)).toEqual({
      token: 'ghs_new',
      renewAtMs: expect.any(Number),
    });
  });

  it('re-reads the pointer after winning the claim and skips the mint', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      // A peer publishes between this read's first miss and its claim's recheck.
      return reads >= 3 ? { id: peerId, publishedAt: clock.now() } : null;
    });
    const claims = claimLock(['acquired']);
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    expect(mint).not.toHaveBeenCalled();
    expect(claims.release).toHaveBeenCalledTimes(1);
  });

  it('does not claim after the wait deadline crossed while reading the holder', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const acquire = jest
      .fn<Promise<ClaimAdmission>, [string, string, number]>()
      .mockResolvedValueOnce('held')
      .mockResolvedValue('acquired');
    const release = jest.fn(async () => {});
    const owner = jest.fn(async () => {
      clock.advance(1_000);
      return null;
    });
    const mint = jest.fn(async () => entry('ghs_late', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: { acquire, release, owner },
      pointer: pointer.pointer,
      settings: { ...FAST_SETTINGS, waitDeadlineMs: 100 },
      clock,
    });
    await expect(source.get()).rejects.toThrow(
      'No shared GitHub App installation token before the coordination deadline'
    );
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(mint).not.toHaveBeenCalled();
  });

  it('never starts a standalone mint when the holder read crosses the deadline', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    pointer.silence();
    const claims = claimLock(['held']);
    claims.owner.mockImplementation(async () => {
      clock.advance(1_000);
      return undefined;
    });
    const mint = jest.fn(async () => entry('ghs_late', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: { ...FAST_SETTINGS, waitDeadlineMs: 100 },
      clock,
    });
    await expect(source.get()).rejects.toThrow(
      'No shared GitHub App installation token before the coordination deadline'
    );
    // The unavailable holder read consumed the wait: no standalone 35 s mint started.
    expect(mint).not.toHaveBeenCalled();
  });

  it('never mints again after a standalone mint learns the rate limit', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    pointer.silence();
    const claims = claimLock(['held']);
    claims.owner.mockResolvedValue(undefined);
    const { MintRateLimitedError, SharedInstallationToken } = await importHelper();
    const mint = jest.fn(async () => {
      throw new MintRateLimitedError('limited');
    });
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).rejects.toThrow('limited');
    // The first standalone mint recorded the limit, so the poll never minted again.
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('only waits for a peer token once a standalone mint was rate-limited', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      // Redis is down at first, then recovers and serves the peer's pointer.
      return reads >= 7 ? { id: peerId, publishedAt: clock.now() } : undefined;
    });
    const claims = claimLock(['held', 'acquired', 'acquired']);
    claims.owner.mockResolvedValueOnce(undefined).mockResolvedValue(null);
    const { MintRateLimitedError, SharedInstallationToken } = await importHelper();
    let mints = 0;
    const mint = jest.fn(async () => {
      mints += 1;
      if (mints === 1) throw new MintRateLimitedError('limited');
      return entry('ghs_own', clock);
    });
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_peer');
    // The limit stands even after Redis recovers: no second owner read, claim or STS mint.
    expect(mint).toHaveBeenCalledTimes(1);
    expect(claims.owner).toHaveBeenCalledTimes(1);
    expect(claims.acquire.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('re-checks a post-claim hit after the claim release', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      // The peer appears only on the claim's own re-read, after this read missed.
      return reads >= 3 ? { id: peerId, publishedAt: clock.now() } : null;
    });
    const claims = claimLock(['acquired']);
    const releaseGate = Promise.withResolvers<void>();
    claims.release.mockImplementation(async () => {
      await releaseGate.promise;
    });
    const mint = jest.fn();
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    const read = source.get();
    for (let turn = 0; turn < 200 && claims.release.mock.calls.length === 0; turn += 1) {
      await flushMacrotask();
    }
    expect(claims.release).toHaveBeenCalledTimes(1);
    // The 401 for the hit lands while the claim release is in flight.
    await source.evict('ghs_peer');
    releaseGate.resolve();
    await expect(read).rejects.toThrow('already refused');
    expect(mint).not.toHaveBeenCalled();
  });

  it('abandons a claim that returns after the wait deadline', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    let acquisitions = 0;
    const acquire = jest.fn(async () => {
      acquisitions += 1;
      if (acquisitions === 1) return 'held' as const;
      clock.advance(1_000);
      return 'acquired' as const;
    });
    const release = jest.fn(async () => {});
    const owner = jest.fn(async () => null);
    const mint = jest.fn(async () => entry('ghs_late', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: { acquire, release, owner },
      pointer: pointer.pointer,
      settings: { ...FAST_SETTINGS, waitDeadlineMs: 100 },
      clock,
    });
    await expect(source.get()).rejects.toThrow(
      'No shared GitHub App installation token before the coordination deadline'
    );
    // The claim that crossed the deadline is released at once, and no mint starts.
    expect(mint).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(REDIS_CLAIM_KEY, expect.any(String));
  });

  it('keeps a polled token out of memory until its claim release completes', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const peerId = peerPublishes(cacheState, pointer, clock, 'ghs_peer');
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      return reads >= 4 ? { id: peerId, publishedAt: clock.now() } : null;
    });
    const claims = claimLock(['acquired']);
    const releaseGate = Promise.withResolvers<void>();
    claims.release.mockImplementation(async () => {
      await releaseGate.promise;
    });
    const { MintRateLimitedError, SharedInstallationToken } = await importHelper();
    const mint = jest.fn(async () => {
      throw new MintRateLimitedError('limited');
    });
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    const read = source.get();
    for (let turn = 0; turn < 200 && claims.release.mock.calls.length === 0; turn += 1) {
      await flushMacrotask();
    }
    expect(claims.release).toHaveBeenCalledTimes(1);
    // The peer token is found, but the read stays pending until the claim release finishes.
    await expect(
      Promise.race([read.then(() => 'served'), flushMacrotask().then(() => 'pending')])
    ).resolves.toBe('pending');
    // An eviction that lands during the release still wins: no token reached memory first.
    await source.evict('ghs_peer');
    releaseGate.resolve();
    await expect(read).rejects.toThrow('already refused');
  });

  it('keeps one owner budget across the pre-read, the mint and the publish', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      // The claim's own pre-read is slow and eats part of the owner budget.
      if (reads === 3) clock.advance(30);
      return null;
    });
    const claims = claimLock(['acquired']);
    const mint = jest.fn(async (budgetMs: number) => {
      clock.advance(budgetMs + 1);
      return entry('ghs_1', clock);
    });
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: { ...FAST_SETTINGS, ownerBudgetMs: 100 },
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    // The pre-read consumed 30 ms of the 100 ms owner budget.
    expect(mint).toHaveBeenCalledWith(70);
    // The mint consumed the rest: nothing is published and the token serves alone.
    expect(cacheState.cache.set).not.toHaveBeenCalled();
    expect(pointer.advance).not.toHaveBeenCalled();
    expect(pointer.peek()).toBeNull();
    // Both publication tombstone reads were skipped; only serving checks one.
    expect(cacheState.cache.get).toHaveBeenCalledTimes(1);
  });

  it('bounds the pointer advance by the owner budget left and names its claim owner', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    let reads = 0;
    pointer.read.mockImplementation(async () => {
      reads += 1;
      // The claim's own pre-read is slow and leaves 15 ms of the owner budget.
      if (reads === 3) clock.advance(85);
      return null;
    });
    const claims = claimLock(['acquired']);
    const mint = jest.fn(async () => entry('ghs_1', clock));
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: { ...FAST_SETTINGS, ownerBudgetMs: 100 },
      clock,
    });
    await expect(source.get()).resolves.toBe('ghs_1');
    expect(pointer.advance).toHaveBeenCalledTimes(1);
    const [id, publishedAt, , owner, timeoutMs] = pointer.advance.mock.calls[0] ?? [];
    expect(id).toEqual(expect.any(String));
    expect(publishedAt).toEqual(expect.any(Number));
    // The advance is fenced by the claim's owner and never outlives the owner budget.
    expect(owner).toBe(claims.acquire.mock.calls[0]?.[1]);
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(15);
  });

  it('never serves a token evicted while its claim was being released', async () => {
    const clock = testClock();
    const cacheState = sharedCache(clock);
    const pointer = pointerState();
    const claims = claimLock(['acquired', 'acquired']);
    const releaseGate = Promise.withResolvers<void>();
    claims.release.mockImplementation(async () => {
      await releaseGate.promise;
    });
    let mints = 0;
    const mint = jest.fn(async () => {
      mints += 1;
      return entry(`ghs_${mints}`, clock);
    });
    const { SharedInstallationToken } = await importHelper();
    const source = new SharedInstallationToken(() => cacheState.cache, {
      mint,
      lock: claims.lock,
      pointer: pointer.pointer,
      settings: FAST_SETTINGS,
      clock,
    });
    const read = source.get();
    for (let turn = 0; turn < 200 && claims.release.mock.calls.length === 0; turn += 1) {
      await flushMacrotask();
    }
    expect(claims.release).toHaveBeenCalled();
    // The mint published ghs_1 and its claim release is in flight when the 401 evicts the token.
    await source.evict('ghs_1');
    releaseGate.resolve();
    await expect(read).rejects.toThrow('already refused');
    // The refused token never reached memory: the next read mints a replacement.
    await expect(source.get()).resolves.toBe('ghs_2');
    expect(cacheState.peek(`token:${pointer.peek()?.id}`)).toEqual({
      token: 'ghs_2',
      renewAtMs: expect.any(Number),
    });
  });
});

describe('the Redis claim lock', () => {
  it('admits one owner atomically, reports its owner and releases only its own claim', async () => {
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    const { redisClaimLock } = await importHelper();
    await expect(redisClaimLock.acquire('claim-key', 'owner-a', 45)).resolves.toBe('acquired');
    expect(redis.set).toHaveBeenCalledWith('claim-key', 'owner-a', { nx: true, ex: 45 });
    await expect(redisClaimLock.owner('claim-key')).resolves.toBe('owner-a');
    await expect(redisClaimLock.acquire('claim-key', 'owner-b', 45)).resolves.toBe('held');
    // The compare-and-delete leaves another owner's claim in place.
    await redisClaimLock.release('claim-key', 'owner-b');
    expect(redis.store.has('claim-key')).toBe(true);
    await redisClaimLock.release('claim-key', 'owner-a');
    expect(redis.store.has('claim-key')).toBe(false);
    await expect(redisClaimLock.owner('claim-key')).resolves.toBeNull();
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
      for (let turn = 0; turn < 20; turn += 1) await flushMacrotask();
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
    mockGetRedisClient.mockResolvedValue({ ...redis, set });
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

  it('frees its own claim when the SET response is lost', async () => {
    const redis = fakeRedis();
    const set = jest.fn(() => new Promise<never>(() => {}));
    mockGetRedisClient.mockResolvedValue({ ...redis, set });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { redisClaimLock } = await importHelper();
      const acquire = redisClaimLock.acquire('claim-key', 'lost-owner', 45);
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(acquire).resolves.toBe('unavailable');
      // The command may have committed: the owner-checked release runs even without its response.
      for (let turn = 0; turn < 100 && redis.eval.mock.calls.length === 0; turn += 1) {
        await flushMacrotask();
      }
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('get', KEYS[1]) == ARGV[1]"),
        ['claim-key'],
        ['lost-owner']
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails open when Redis does not answer', async () => {
    mockGetRedisClient.mockResolvedValue({
      get: () => new Promise<never>(() => {}),
      set: () => new Promise<never>(() => {}),
      eval: async () => 0,
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { redisClaimLock } = await importHelper();
      const acquire = redisClaimLock.acquire('claim-key', 'owner', 45);
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(acquire).resolves.toBe('unavailable');
      const owner = redisClaimLock.owner('claim-key');
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(owner).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the Redis pointer', () => {
  it('advances only to a not-older publish, with the claim owner', async () => {
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    redis.store.set(REDIS_CLAIM_KEY, 'owner-a');
    const { redisPointer } = await importHelper();
    await expect(redisPointer.read()).resolves.toBeNull();
    await expect(
      redisPointer.advance('11111111-1111-4111-8111-111111111111', 200, 100, 'owner-a', 1_000)
    ).resolves.toBe(true);
    await expect(redisPointer.read()).resolves.toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      publishedAt: 200,
    });
    // A late writer with an older publish time cannot move the pointer.
    await expect(
      redisPointer.advance('22222222-2222-4222-8222-222222222222', 100, 100, 'owner-a', 1_000)
    ).resolves.toBe(false);
    await expect(redisPointer.read()).resolves.toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      publishedAt: 200,
    });
    // Redis holds no token, only the entry id and its publish time.
    expect([...redis.store.values()].join(' ')).not.toContain('ghs_');
  });

  it('refuses to advance without the live claim owner', async () => {
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    const { redisPointer } = await importHelper();
    const id = '11111111-1111-4111-8111-111111111111';
    // No claim at all: nobody may publish.
    await expect(redisPointer.advance(id, 200, 60, 'owner-a', 1_000)).resolves.toBe(false);
    // Another owner's claim: this writer is not the owner.
    redis.store.set(REDIS_CLAIM_KEY, 'owner-b');
    await expect(redisPointer.advance(id, 200, 60, 'owner-a', 1_000)).resolves.toBe(false);
    // An expired claim is no claim either.
    redis.store.delete(REDIS_CLAIM_KEY);
    await expect(redisPointer.advance(id, 200, 60, 'owner-b', 1_000)).resolves.toBe(false);
    expect(redis.store.get(POINTER_KEY)).toBeUndefined();
    // Only the live owner moves it.
    redis.store.set(REDIS_CLAIM_KEY, 'owner-a');
    await expect(redisPointer.advance(id, 200, 60, 'owner-a', 1_000)).resolves.toBe(true);
  });

  it('reads an unreadable pointer as no pointer at all', async () => {
    const redis = fakeRedis();
    mockGetRedisClient.mockResolvedValue(redis);
    redis.store.set(POINTER_KEY, 'not-a-pointer');
    const { redisPointer } = await importHelper();
    await expect(redisPointer.read()).resolves.toBeNull();
  });

  it('answers undefined when Redis cannot be read', async () => {
    mockGetRedisClient.mockRejectedValue(new Error('redis not configured'));
    const { redisPointer } = await importHelper();
    await expect(redisPointer.read()).resolves.toBeUndefined();
    await expect(
      redisPointer.advance('33333333-3333-4333-8333-333333333333', 1, 100, 'owner', 1_000)
    ).resolves.toBe(false);
  });
});
