import type { IdentityTokenSource } from '@kilocode/service-token-client';

const mockIsProduction = jest.fn<boolean, []>();
const mockInvalidate = jest.fn<Promise<boolean>, [string]>(async () => true);
const mockReadServerSecret = jest.fn<Promise<string>, [string]>(async () => 'environment-token');
const mockDeploymentStsIdentity = jest.fn<IdentityTokenSource, []>();
const mockConfig: { STS_URL: string } = { STS_URL: 'https://sts.kiloapps.io' };
const mockGetCache = jest.fn();

/** The deployment's Runtime Cache: one stateful store per test, as Vercel shares one per region. */
let cacheStore: Map<string, unknown>;
const mockRuntimeCache = {
  get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown, _options?: { ttl?: number }) => {
    cacheStore.set(key, value);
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
 * Each test needs a fresh module: the helper holds its installation token and its mint promise in
 * module scope, which is the state under test, so the registry is reset and the module loaded
 * again rather than shared.
 */
async function importHelper() {
  return await import('@/lib/github/sts-admin-stats-token');
}

function mockFetch(answer: () => Response): jest.SpyInstance {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
}

/** The Error a read rejected with; a resolve, a non-Error rejection or no rejection fails the test. */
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
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('reads the environment value outside a confirmed production deployment', async () => {
  const fetchSpy = mockFetch(() => stsAnswer({ status: 'ok' }));
  const { getGitHubAdminStatsToken } = await importHelper();
  await expect(getGitHubAdminStatsToken()).resolves.toBe('environment-token');
  expect(mockReadServerSecret).toHaveBeenCalledWith('GITHUB_ADMIN_STATS_TOKEN');
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mockDeploymentStsIdentity).not.toHaveBeenCalled();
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

it('mints the installation token from STS with the exchanged identity in production', async () => {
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
  // The first read misses the shared entry; the mint writes it back with the lifetime it has left.
  expect(mockRuntimeCache.get).toHaveBeenCalledTimes(1);
  expect(mockRuntimeCache.set).toHaveBeenCalledTimes(1);
  const ttl = mockRuntimeCache.set.mock.calls[0]?.[2]?.ttl ?? 0;
  expect(ttl).toBeGreaterThan(2600);
  expect(ttl).toBeLessThanOrEqual(2700);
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
  const now = Date.now();
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(now);
  try {
    let mint = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mint += 1;
      return stsAnswer({ status: 'ok', token: `ghs_${mint}`, expiresAt: expiresIn(3600_000) });
    });
    const { getGitHubAdminStatsToken } = await importHelper();
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_1');
    jest.setSystemTime(now + 45 * 60 * 1000 + 1);
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_2');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it.each([
  [
    { status: 'denied', reason: 'grant_not_allowed' },
    403,
    'STS refused the GitHub App token (denied: grant_not_allowed)',
  ],
  [
    { status: 'limited', reason: 'rate_limited', retryAfterSeconds: 60 },
    429,
    'STS refused the GitHub App token (limited: rate_limited)',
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

it('drops the exchanged identity when STS refuses it', async () => {
  mockIsProduction.mockReturnValue(true);
  mockFetch(() => stsAnswer({ status: 'denied', reason: 'identity_rejected' }, 401));
  const { getGitHubAdminStatsToken } = await importHelper();
  await expect(getGitHubAdminStatsToken()).rejects.toThrow(
    'STS refused the GitHub App token (denied: identity_rejected)'
  );
  expect(mockInvalidate).toHaveBeenCalledWith('exchanged-identity');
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
        return calls === 1 ? new Promise<string>(() => {}) : Promise.resolve('exchanged-identity');
      })
    );
    const fetchSpy = mockFetch(() =>
      stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) })
    );
    const { getGitHubAdminStatsToken } = await importHelper();
    const stalled = rejectionOf(getGitHubAdminStatsToken());
    await jest.advanceTimersByTimeAsync(25_001);
    const error = await stalled;
    expect(error.message).toBe('No Vercel identity token for the STS audience (Error)');
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it('repeats a GitHub request once with a fresh token when GitHub refuses the cached one', async () => {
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
  // The refused token left the deployment's shared entry before the retry mined.
  expect(mockRuntimeCache.delete).toHaveBeenCalledTimes(1);
});

it('retries with a token a concurrent mint already replaced it with', async () => {
  mockIsProduction.mockReturnValue(true);
  const now = Date.now();
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(now);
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
      jest.setSystemTime(now + 46 * 60 * 1000);
      await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_2');
      return new Response(null, { status: 401 });
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual(['ghs_1', 'ghs_2']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mockRuntimeCache.delete).not.toHaveBeenCalled();
    // The newer token stayed in instance memory: the retry and this read serve it with no cache
    // round trip, so the cache was read only for the two misses above and the refused-token check.
    await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_2');
    expect(mockRuntimeCache.get).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
  }
});

it('leaves a 403 to the caller, which a new token cannot fix', async () => {
  mockIsProduction.mockReturnValue(true);
  const fetchSpy = mockFetch(() =>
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
  expect(mockRuntimeCache.delete).not.toHaveBeenCalled();
  await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
  expect(fetchSpy).toHaveBeenCalledTimes(1);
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

it('serves a token another instance shared through the Runtime Cache', async () => {
  mockIsProduction.mockReturnValue(true);
  // A counter, not the spy's call record: `jest.resetModules()` clears the record of any mock
  // function on the global object, the fetch spy included.
  let mints = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    mints += 1;
    return stsAnswer({ status: 'ok', token: 'ghs_installation', expiresAt: expiresIn(3600_000) });
  });
  const first = await importHelper();
  await expect(first.getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
  expect(mints).toBe(1);
  expect(cacheStore.size).toBe(1);
  // A cold instance: a fresh module load while the deployment's cache still holds the token.
  jest.resetModules();
  const cold = await importHelper();
  await expect(cold.getGitHubAdminStatsToken()).resolves.toBe('ghs_installation');
  expect(mints).toBe(1);
  expect(cacheStore.size).toBe(1);
});

it.each([
  ['an expired entry', { token: 'ghs_stale', renewAtMs: Date.now() - 1 }],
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
    await jest.advanceTimersByTimeAsync(1_001);
    await expect(read).resolves.toBe('ghs_installation');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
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
  expect(mockRuntimeCache.delete).toHaveBeenCalledTimes(2);
  // Both refused tokens are gone from memory and the shared entry: the next read mints again.
  await expect(getGitHubAdminStatsToken()).resolves.toBe('ghs_3');
  expect(fetchSpy).toHaveBeenCalledTimes(3);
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
