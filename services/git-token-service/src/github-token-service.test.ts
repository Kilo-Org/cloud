import { testSts } from './sts-test-fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import {
  clearGitHubEgressRouteCacheForTest,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';
import {
  GitHubRepositoryPermissionsUnavailableError,
  GitHubTokenGenerationError,
  GitHubTokenService,
} from './github-token-service.js';
import type * as GitHubEgressModule from './github-egress.js';
import { createGitHubEgressRoutes, type GitHubEgressRoutes } from './github-egress.js';

vi.mock('@octokit/auth-app', () => ({
  createAppAuth: vi.fn(),
}));
vi.mock('@octokit/rest', () => ({
  Octokit: vi.fn(),
}));

vi.mock('./github-egress.js', async importOriginal => {
  const actual = await importOriginal<typeof GitHubEgressModule>();
  const directRoutes: GitHubEgressRoutes = { forInstallation: async () => null };
  return {
    ...actual,
    createGitHubEgressRoutes: ((env, ctx, options) => {
      if (options === undefined && env.HYPERDRIVE === undefined) return directRoutes;
      return actual.createGitHubEgressRoutes(env, ctx, options);
    }) satisfies typeof actual.createGitHubEgressRoutes,
  };
});

const mockGetInstallation = vi.fn();

/** Every `fetch` the service handed to Octokit, which is how the egress reaches a GitHub call. */
function octokitRequests(): unknown[] {
  return vi.mocked(Octokit).mock.calls.flatMap(([options]) => {
    const fetch = (options as { request?: { fetch?: unknown } } | undefined)?.request?.fetch;
    return fetch === undefined ? [] : [fetch];
  });
}

const ENROLLED_ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const EGRESS_ORIGIN = 'https://egress.example.com';

/** One organization association per value; `null` stands for a row without an owner. */
function installationDb(organizationIds: (string | null)[]): GitHubEgressRouteDb {
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            orderBy: async () =>
              organizationIds.map(organizationId => ({ organizationId, enabled: true })),
          }),
        }),
      }),
    }),
  } as unknown as GitHubEgressRouteDb;
}

/** Installs real Octokit and auth-app so a test can observe the transport under them. */
async function useRealOctokit(): Promise<{ privateKey: string }> {
  const [authApp, rest, cryptoModule] = await Promise.all([
    vi.importActual('@octokit/auth-app') as Promise<{ createAppAuth: typeof createAppAuth }>,
    vi.importActual('@octokit/rest') as Promise<{ Octokit: typeof Octokit }>,
    import('node:crypto'),
  ]);
  vi.mocked(createAppAuth).mockImplementation(
    authApp.createAppAuth as unknown as typeof createAppAuth
  );
  vi.mocked(Octokit).mockImplementation(function (
    options?: ConstructorParameters<typeof rest.Octokit>[0]
  ) {
    return new rest.Octokit(options) as unknown as Octokit;
  });
  const { privateKey } = cryptoModule.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKey };
}

function installationTokenResponse(): Response {
  return Response.json(
    { token: 'installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    { status: 201 }
  );
}

/** Answers the two GitHub requests the installation lookups and the mint make. */
function respondToInstallationRequests(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (input instanceof Request ? input.method : (init?.method ?? 'GET')).toUpperCase();
  if (method === 'GET' && /\/app\/installations\/\d+$/.test(url.pathname)) {
    return Response.json({ permissions: { contents: 'read' }, account: { login: 'fixture-org' } });
  }
  if (method === 'POST' && /\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
    return installationTokenResponse();
  }
  throw new Error(`unexpected synthetic GitHub request ${method} ${url.pathname}`);
}

function requestUrlOf(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

/** The egress transport under the client; the client always awaits a promise. */
function egressTransport() {
  return vi.fn(async (input: Request) => respondToInstallationRequests(input));
}

type RefreshableGitHubTokenService = {
  refreshInstallationAccountLoginIfDue(
    installationId: string,
    appType?: 'standard' | 'lite'
  ): Promise<string | null>;
};

function createTokenCache() {
  const entries = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => entries.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      entries.set(key, value);
    }),
  };
}

function createJsonTokenCache(backing = new Map<string, string>()) {
  return {
    backing,
    get: vi.fn(async (key: string, type?: string) => {
      const value = backing.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string) => {
      backing.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      backing.delete(key);
    }),
  };
}

const ALLOWED_TOKEN_ERROR_FIELDS = [
  'causeCode',
  'message',
  'name',
  'reason',
  'rejectionProvenance',
  'stack',
  'status',
];

function expectNoUpstreamDetail(error: unknown, values: string[]) {
  expect(error).toBeInstanceOf(Error);
  expect(Object.getOwnPropertyNames(error).sort()).toEqual(ALLOWED_TOKEN_ERROR_FIELDS);
  const { message, stack, ...ownFields } = error as Error & Record<string, unknown>;
  const serialized = JSON.stringify({ message, stack, ownFields });
  for (const value of values) expect(serialized).not.toContain(value);
}

describe('GitHubTokenService', () => {
  beforeEach(() => {
    clearGitHubEgressRouteCacheForTest();
    vi.restoreAllMocks();
    vi.mocked(createAppAuth).mockReset();
    vi.mocked(Octokit).mockReset();
    mockGetInstallation.mockReset();
    vi.mocked(Octokit).mockImplementation(function MockOctokit() {
      return { apps: { getInstallation: mockGetInstallation } } as unknown as Octokit;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests only selected-repository permissions and never reuses an unrestricted cache entry', async () => {
    const cache = new Map<string, unknown>();
    const tokenCache = {
      get: vi.fn(async (key: string) => cache.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        cache.set(key, JSON.parse(value));
      }),
    };
    const auth = vi.fn().mockImplementation(async (params: { permissions?: object }) => ({
      token: params.permissions ? 'repository-only-token' : 'legacy-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }));
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);
    expect(await service.getTokenForRepo('123', 'repo')).toBe('legacy-token');
    const permissions = {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      metadata: 'read',
      members: 'write',
      organization_administration: 'write',
      organization_secrets: 'read',
      email_addresses: 'read',
      unknown_future_permission: 'write',
    };
    expect(await service.getRepositoryOnlyToken('123', 'repo', 'standard', permissions)).toBe(
      'repository-only-token'
    );
    expect(auth.mock.calls[1]?.[0]).toEqual({
      type: 'installation',
      repositoryNames: ['repo'],
      permissions: { contents: 'write', issues: 'write', metadata: 'read', pull_requests: 'write' },
    });
    expect(tokenCache.put.mock.calls[1]?.[0]).toMatch(
      /^gh-token:123:standard:repo:repository-only:v2:[a-f0-9]{64}$/
    );
    expect(await service.getRepositoryOnlyToken('123', 'repo', 'standard', permissions)).toBe(
      'repository-only-token'
    );
    expect(auth).toHaveBeenCalledTimes(2);
    await service.getRepositoryOnlyToken('123', 'repo', 'standard', { contents: 'read' });
    await service.getRepositoryOnlyToken('123', 'other-repo', 'standard', permissions);
    expect(auth).toHaveBeenCalledTimes(4);
    expect(auth.mock.calls[2]?.[0]).toMatchObject({ permissions: { contents: 'read' } });
    expect(auth.mock.calls[3]?.[0]).toMatchObject({ repositoryNames: ['other-repo'] });
    expect(await service.getTokenForRepo('123', 'repo')).toBe('legacy-token');
  });

  it('drops unused permissions, caps read-only permissions, and isolates normalized permission policies', async () => {
    const cache = new Map<string, unknown>();
    const checkKey = (key: string) =>
      expect(Buffer.byteLength(key, 'utf8')).toBeLessThanOrEqual(512);
    const tokenCache = {
      get: vi.fn(async (key: string) => {
        checkKey(key);
        return cache.get(key) ?? null;
      }),
      put: vi.fn(async (key: string, value: string) => {
        checkKey(key);
        cache.set(key, JSON.parse(value));
      }),
    };
    const permissions = {
      actions: 'write',
      administration: 'write',
      artifact_metadata: 'write',
      attestations: 'write',
      checks: 'write',
      code_quality: 'write',
      codespaces: 'write',
      contents: 'write',
      dependabot_secrets: 'write',
      deployments: 'write',
      discussions: 'write',
      environments: 'write',
      issues: 'write',
      members: 'read',
      merge_queues: 'write',
      metadata: 'read',
      packages: 'write',
      pages: 'write',
      pull_requests: 'write',
      repository_custom_properties: 'write',
      repository_hooks: 'write',
      repository_projects: 'admin',
      secret_scanning_alerts: 'write',
      secrets: 'write',
      security_events: 'write',
      single_file: 'write',
      statuses: 'write',
      vulnerability_alerts: 'write',
      workflows: 'write',
    };
    const expectedNarrowed = {
      actions: 'read',
      checks: 'read',
      contents: 'write',
      issues: 'write',
      metadata: 'read',
      packages: 'read',
      pull_requests: 'write',
      statuses: 'read',
      workflows: 'write',
    };
    const repoName = 'r'.repeat(100);
    const auth = vi
      .fn()
      .mockResolvedValueOnce({
        token: 'narrowed-policy-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        token: 'read-contents-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        token: 'repo-id-policy-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    expect(await service.getRepositoryOnlyToken('123', repoName, 'standard', permissions)).toBe(
      'narrowed-policy-token'
    );
    expect(auth.mock.calls[0]?.[0]).toEqual({
      type: 'installation',
      repositoryNames: [repoName],
      permissions: expectedNarrowed,
    });
    const reordered = Object.fromEntries(Object.entries(permissions).reverse());
    expect(await service.getRepositoryOnlyToken('123', repoName, 'standard', reordered)).toBe(
      'narrowed-policy-token'
    );
    expect(
      await service.getRepositoryOnlyToken('123', repoName, 'standard', {
        ...permissions,
        contents: 'read',
      })
    ).toBe('read-contents-token');
    expect(
      await service.getRepositoryOnlyTokenForRepositoryIds('123', [4242], 'standard', permissions)
    ).toBe('repo-id-policy-token');
    expect(auth.mock.calls[2]?.[0]).toEqual({
      type: 'installation',
      repositoryIds: [4242],
      permissions: expectedNarrowed,
    });
    expect(auth).toHaveBeenCalledTimes(3);
    expect(cache.size).toBe(3);
    for (const key of cache.keys()) {
      expect(key).toMatch(/^gh-token:123:standard:.+:repository-only:v2:[a-f0-9]{64}$/);
    }
  });

  it.each([null, {}])(
    'loads missing stored permissions from the trusted installation API: %j',
    async permissions => {
      const auth = vi.fn().mockImplementation(async (params: { type: string }) =>
        params.type === 'app'
          ? { token: 'synthetic-app-jwt' }
          : {
              token: 'repository-only-token',
              expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            }
      );
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
      mockGetInstallation.mockResolvedValue({
        data: {
          permissions: {
            contents: 'read',
            pull_requests: 'read',
            members: 'read',
            organization_administration: 'write',
          },
        },
      });
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_LITE_APP_ID: 'lite-app-id',
        STS: testSts({ GITHUB_LITE_APP_PRIVATE_KEY: 'synthetic-lite-key' }),
      } as CloudflareEnv);

      expect(await service.getRepositoryOnlyToken('123', 'repo', 'lite', permissions)).toBe(
        'repository-only-token'
      );
      expect(createAppAuth).toHaveBeenNthCalledWith(1, {
        appId: 'lite-app-id',
        privateKey: 'synthetic-lite-key',
      });
      expect(Octokit).toHaveBeenCalledWith({ auth: 'synthetic-app-jwt' });
      expect(mockGetInstallation).toHaveBeenCalledWith({ installation_id: 123 });
      expect(auth.mock.calls).toEqual([
        [{ type: 'app' }],
        [
          {
            type: 'installation',
            repositoryNames: ['repo'],
            permissions: { contents: 'read', pull_requests: 'read' },
          },
        ],
      ]);
    }
  );

  it('fails closed on unavailable lookup and permits a later request to recover without broad issuance', async () => {
    const secret = 'sensitive-provider-response';
    const auth = vi.fn().mockImplementation(async (params: { type: string }) =>
      params.type === 'app'
        ? { token: 'synthetic-app-jwt' }
        : {
            token: 'repository-only-token',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          }
    );
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    mockGetInstallation
      .mockRejectedValueOnce(new Error(secret))
      .mockResolvedValueOnce({ data: { permissions: { contents: 'write', members: 'write' } } });
    const tokenCache = createTokenCache();
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const error = await service
      .getRepositoryOnlyToken('123', 'repo', 'standard', null)
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GitHubRepositoryPermissionsUnavailableError);
    expect(error).toMatchObject({
      message: 'GitHub repository permissions are unavailable; retry the request',
    });
    expect(error).not.toHaveProperty('cause');
    expect(String(error)).not.toContain(secret);
    expect(auth).toHaveBeenCalledExactlyOnceWith({ type: 'app' });
    expect(tokenCache.put).not.toHaveBeenCalled();

    expect(await service.getRepositoryOnlyToken('123', 'repo', 'standard', null)).toBe(
      'repository-only-token'
    );
    expect(auth.mock.calls[2]?.[0]).toEqual({
      type: 'installation',
      repositoryNames: ['repo'],
      permissions: { contents: 'write' },
    });
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, null, {}, { members: 'write' }, { contents: 'admin' }])(
    'never issues a token for unavailable or invalid trusted permissions: %j',
    async permissions => {
      const auth = vi.fn().mockResolvedValue({ token: 'synthetic-app-jwt' });
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
      mockGetInstallation.mockResolvedValue({ data: { permissions } });
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      } as CloudflareEnv);
      await expect(
        service.getRepositoryOnlyToken('123', 'repo', 'standard', null)
      ).rejects.toBeInstanceOf(GitHubRepositoryPermissionsUnavailableError);
      expect(auth).toHaveBeenCalledExactlyOnceWith({ type: 'app' });
    }
  );

  it.each([{ members: 'write' }, { contents: 'admin' }])(
    'fails closed without valid repository permission metadata: %j',
    async permissions => {
      const service = new GitHubTokenService({} as CloudflareEnv);
      await expect(
        service.getRepositoryOnlyToken('123', 'repo', 'standard', permissions)
      ).rejects.toThrow();
      expect(createAppAuth).not.toHaveBeenCalled();
    }
  );

  it('mints sibling-read credentials using stable repository IDs in the same installation', async () => {
    const tokenCache = createTokenCache();
    const generate = vi.fn().mockResolvedValue({
      token: 'scoped-installation-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(
      generate as unknown as ReturnType<typeof createAppAuth>
    );
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);
    expect(await service.getTokenForRepositoryIds('123', [202, 101, 202])).toBe(
      'scoped-installation-token'
    );
    expect(createAppAuth).toHaveBeenCalledWith({
      appId: 'app-id',
      privateKey: 'private-key',
      installationId: 123,
    });
    expect(generate).toHaveBeenCalledWith({
      type: 'installation',
      repositoryNames: undefined,
      repositoryIds: [101, 202],
    });
    expect(tokenCache.put).toHaveBeenCalledWith(
      'gh-token:123:standard:repository-ids:101,202',
      expect.any(String),
      expect.anything()
    );
  });

  it('bypasses token caches and requests only metadata for live repository verification', async () => {
    const tokenCache = createTokenCache();
    const auth = vi.fn().mockResolvedValue({
      token: 'fresh-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);
    const signal = new AbortController().signal;

    await expect(
      service.getFreshTokenForRepositorySelection(
        '123',
        'standard',
        {
          repositoryNames: ['repo'],
        },
        signal
      )
    ).resolves.toBe('fresh-token');
    expect(Octokit).toHaveBeenCalledWith({ request: { signal } });
    expect(auth).toHaveBeenCalledWith({
      type: 'installation',
      repositoryNames: ['repo'],
      permissions: { metadata: 'read' },
      refresh: true,
    });
    expect(tokenCache.get).not.toHaveBeenCalled();
    expect(tokenCache.put).not.toHaveBeenCalled();
  });

  it('reuses the refreshed login during cooldown without another upstream request', async () => {
    const tokenCache = createTokenCache();
    vi.mocked(createAppAuth).mockReturnValue(
      vi.fn().mockResolvedValue({ token: 'app-jwt' }) as unknown as ReturnType<typeof createAppAuth>
    );
    mockGetInstallation.mockResolvedValue({ data: { account: { login: 'renamed-owner' } } });
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv) as unknown as RefreshableGitHubTokenService;

    const result = await service.refreshInstallationAccountLoginIfDue('123');

    expect(result).toBe('renamed-owner');
    expect(tokenCache.put).toHaveBeenCalledWith(
      'gh-installation-login-refresh:v1:standard:123',
      expect.any(String),
      {
        expirationTtl: 15 * 60,
      }
    );
    await expect(service.refreshInstallationAccountLoginIfDue('123')).resolves.toBe(
      'renamed-owner'
    );
    expect(Octokit).toHaveBeenCalledWith(expect.objectContaining({ auth: 'app-jwt' }));
    expect(mockGetInstallation).toHaveBeenCalledExactlyOnceWith({ installation_id: 123 });
  });

  it('applies a supplied timeout to the installation login refresh request', async () => {
    const auth = vi.fn().mockResolvedValue({ token: 'app-jwt' });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    mockGetInstallation.mockResolvedValue({ data: { account: { login: 'renamed-owner' } } });
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
    } as CloudflareEnv);
    const timeouts = vi.spyOn(AbortSignal, 'timeout');

    await expect(
      service.refreshInstallationAccountLoginIfDue('123', 'standard', 4_000)
    ).resolves.toBe('renamed-owner');
    expect(timeouts).toHaveBeenCalledExactlyOnceWith(4_000);
    expect(mockGetInstallation).toHaveBeenCalledExactlyOnceWith({
      installation_id: 123,
      request: { signal: timeouts.mock.results[0]?.value },
    });
  });

  it('does not treat an outcome-less legacy cooldown as a completed repair', async () => {
    const tokenCache = createTokenCache();
    tokenCache.get.mockResolvedValueOnce('2026-01-01T00:00:00.000Z');
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv) as unknown as RefreshableGitHubTokenService;

    await expect(service.refreshInstallationAccountLoginIfDue('123', 'lite')).rejects.toThrow(
      'GitHub installation account login refresh did not complete'
    );
    expect(tokenCache.put).not.toHaveBeenCalled();
    expect(Octokit).not.toHaveBeenCalled();
    expect(createAppAuth).not.toHaveBeenCalled();
  });

  it('keeps a failed login refresh retryable without repeating the upstream request during cooldown', async () => {
    const tokenCache = createTokenCache();
    vi.mocked(createAppAuth).mockReturnValue(
      vi.fn().mockResolvedValue({ token: 'app-jwt' }) as unknown as ReturnType<typeof createAppAuth>
    );
    mockGetInstallation.mockRejectedValue(new Error('unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv) as unknown as RefreshableGitHubTokenService;

    await expect(service.refreshInstallationAccountLoginIfDue('123')).rejects.toThrow(
      'GitHub installation account login refresh did not complete'
    );
    await expect(service.refreshInstallationAccountLoginIfDue('123')).rejects.toThrow(
      'GitHub installation account login refresh did not complete'
    );

    expect(tokenCache.put).toHaveBeenCalledTimes(1);
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);
  });

  it('does not log authenticated response data when installation login refresh fails', async () => {
    const upstreamError = Object.assign(new Error('metadata lookup unavailable'), {
      response: { data: { token: 'sensitive-metadata-response' } },
    });
    vi.mocked(createAppAuth).mockReturnValue(
      vi.fn().mockResolvedValue({ token: 'app-jwt' }) as unknown as ReturnType<typeof createAppAuth>
    );
    mockGetInstallation.mockRejectedValue(upstreamError);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
    } as CloudflareEnv) as unknown as RefreshableGitHubTokenService;

    await expect(service.refreshInstallationAccountLoginIfDue('123')).rejects.toThrow(
      'GitHub installation account login refresh did not complete'
    );
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain('sensitive-metadata-response');
  });

  it.each([
    [404, 'Not Found', 'no_installation_found', 'other'],
    [403, 'Resource not accessible by integration', 'repository_not_installed', 'forbidden'],
    [
      403,
      'The organization has an IP allow list enabled, and your IP address is not permitted to access this resource.',
      undefined,
      'ip_allow_list',
    ],
    [
      422,
      'There is at least one repository that does not exist or is not accessible to the parent installation.',
      'repository_not_installed',
      'other',
    ],
  ] as const)(
    'logs classified GitHub %s token denial (%s) as a warning with cause %s without exposing credentials',
    async (status, message, reason, causeCode) => {
      const secret = 'sensitive-upstream-credential';
      const upstreamError = Object.assign(new Error(`provider detail: ${secret}`), {
        status,
        request: { headers: { authorization: `Bearer ${secret}` } },
        response: { data: { message, token: secret } },
      });
      const auth = vi.fn().mockRejectedValue(upstreamError);
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const tokenCache = createTokenCache();
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
        TOKEN_CACHE: tokenCache,
      } as unknown as CloudflareEnv);

      const error = await service
        .getTokenForRepo('123', 'repository')
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(GitHubTokenGenerationError);
      expect(error).toMatchObject({
        status,
        reason,
        causeCode,
        rejectionProvenance: status === 404 ? 'installation_token_http404' : undefined,
        message: 'Failed to generate GitHub installation token',
      });
      expectNoUpstreamDetail(error, [secret, message]);
      expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain(secret);
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).toHaveBeenCalledOnce();
      expect(consoleWarn).toHaveBeenCalledWith(
        JSON.stringify({
          message: 'Failed to generate GitHub installation token',
          status,
          reason,
          causeCode,
        })
      );
      expect(auth).toHaveBeenCalledOnce();
      expect(tokenCache.put).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      status: 403,
      message: 'API rate limit exceeded for installation ID 12345.',
      causeCode: 'rate_limit',
      level: 'error',
    },
    { status: 429, message: 'Too Many Requests', causeCode: 'rate_limit', level: 'error' },
    {
      status: 429,
      message:
        'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
      causeCode: 'secondary_rate_limit',
      level: 'error',
    },
    {
      status: 403,
      message:
        'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
      causeCode: 'secondary_rate_limit',
      level: 'error',
    },
    {
      status: 403,
      message: 'You have triggered an abuse detection mechanism.',
      causeCode: 'secondary_rate_limit',
      level: 'error',
    },
    {
      status: 403,
      message: 'This installation has been suspended',
      causeCode: 'installation_suspended',
      level: 'warn',
    },
    {
      status: 403,
      message:
        'The organization has an IP allow list enabled, and your IP address is not permitted to access this resource.',
      causeCode: 'ip_allow_list',
      level: 'warn',
    },
    { status: 403, message: 'Forbidden', causeCode: 'forbidden', level: 'error' },
    { status: 403, message: undefined, causeCode: 'forbidden', level: 'error' },
    { status: 404, message: 'Not Found', causeCode: 'other', level: 'warn' },
    { status: 422, message: 'Validation Failed', causeCode: 'other', level: 'error' },
    { status: 500, message: 'Server Error', causeCode: 'other', level: 'error' },
  ])(
    'logs cause $causeCode for HTTP $status at $level level without the provider message',
    async ({ status, message, causeCode, level }) => {
      const upstreamError = Object.assign(new Error('provider detail'), {
        status,
        ...(message === undefined ? {} : { response: { data: { message } } }),
      });
      vi.mocked(createAppAuth).mockReturnValue(
        Object.assign(vi.fn().mockRejectedValue(upstreamError), { hook: vi.fn() })
      );
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv);

      await service.getTokenForRepo('123', 'repository').catch(() => {});

      const expected = level === 'warn' ? consoleWarn : consoleError;
      const unexpected = level === 'warn' ? consoleError : consoleWarn;
      expect(expected).toHaveBeenCalledOnce();
      expect(unexpected).not.toHaveBeenCalled();
      const logged = JSON.parse(expected.mock.calls[0]![0] as string) as Record<string, unknown>;
      expect(logged).toMatchObject({ status, causeCode });
      if (message !== undefined) expect(JSON.stringify(expected.mock.calls)).not.toContain(message);
    }
  );

  it.each([
    {
      status: 403,
      message: 'Provider responded: Secondary rate-limit reached',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 429,
      message: 'Provider responded: Secondary rate-limit reached',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: secondary_rate_limit',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: secondary_rate_limit and API rate limit exceeded',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: Abuse detected',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 429,
      message: 'Provider responded: Abuse detected',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: abuse_detection',
      causeCode: 'secondary_rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: Primary rate limit reached',
      causeCode: 'rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: rate-limit exceeded',
      causeCode: 'rate_limit',
    },
    {
      status: 403,
      message: 'Provider responded: Exceeded the rate limit',
      causeCode: 'rate_limit',
    },
    {
      status: 403,
      message: 'The upstream service is unavailable.',
      causeCode: 'forbidden',
    },
    {
      status: 403,
      message: 'Provider responded: Too many requests',
      causeCode: 'forbidden',
    },
    {
      status: 429,
      message: 'Provider responded: Too many requests',
      causeCode: 'rate_limit',
    },
  ] as const)(
    'classifies variant GitHub $status phrase "$message" as $causeCode on the error and log',
    async ({ status, message, causeCode }) => {
      const secret = 'provider-detail-secret';
      const upstreamError = Object.assign(new Error(`provider detail: ${secret}`), {
        status,
        response: { data: { message, token: secret } },
      });
      vi.mocked(createAppAuth).mockReturnValue(
        Object.assign(vi.fn().mockRejectedValue(upstreamError), { hook: vi.fn() })
      );
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv);

      const error = await service
        .getTokenForRepo('123', 'repository')
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(GitHubTokenGenerationError);
      expect(error).toMatchObject({
        status,
        reason: undefined,
        rejectionProvenance: undefined,
        causeCode,
        message: 'Failed to generate GitHub installation token',
      });
      expectNoUpstreamDetail(error, [message, secret]);
      expect(consoleWarn).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith(
        JSON.stringify({
          message: 'Failed to generate GitHub installation token',
          status,
          reason: undefined,
          causeCode,
        })
      );
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(message);
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(secret);
    }
  );

  it('never logs the GitHub response message, which can name repositories, or a credential', async () => {
    const repositoryName = 'sensitive-repository-name';
    const secret = 'sensitive-credential-value';
    const message = `Repository ${repositoryName} is not accessible: ${secret}`;
    const upstreamError = Object.assign(new Error(`provider detail: ${secret}`), {
      status: 403,
      request: { headers: { authorization: `Bearer ${secret}` } },
      response: { data: { message, token: secret } },
    });
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockRejectedValue(upstreamError), { hook: vi.fn() })
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
    } as CloudflareEnv);

    const error = await service
      .getTokenForRepo('123', 'repository')
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(GitHubTokenGenerationError);
    expect((error as Error).message).toBe('Failed to generate GitHub installation token');
    expectNoUpstreamDetail(error, [repositoryName, secret, message]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(repositoryName);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(secret);
    expect(consoleError).toHaveBeenCalledWith(
      JSON.stringify({
        message: 'Failed to generate GitHub installation token',
        status: 403,
        reason: undefined,
        causeCode: 'forbidden',
      })
    );
  });

  it.each([
    [403, 'API rate limit exceeded'],
    [403, 'You have exceeded a secondary rate limit.'],
    [403, 'Forbidden'],
    [429, 'Too Many Requests'],
    [401, 'Bad credentials'],
    [422, 'The permissions requested are not granted to this installation.'],
    [500, 'Resource not accessible by integration'],
    [undefined, 'Not Found'],
    [undefined, 'Resource not accessible by integration'],
  ])(
    'does not infer repository access from unrecognized %s token errors',
    async (status, message) => {
      const upstreamError = Object.assign(new Error('secret-provider-detail'), {
        status,
        response: { data: { message, token: 'secret-token' } },
      });
      vi.mocked(createAppAuth).mockReturnValue(
        Object.assign(vi.fn().mockRejectedValue(upstreamError), { hook: vi.fn() })
      );
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv);

      const error = await service
        .getTokenForRepo('123', 'repository')
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(GitHubTokenGenerationError);
      expect(error).toMatchObject({
        status,
        reason: undefined,
        message: 'Failed to generate GitHub installation token',
      });
      expectNoUpstreamDetail(error, ['secret-provider-detail', 'secret-token']);
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret-');
    }
  );

  it('serves repeated token requests from the isolate L1 cache without redundant KV reads', async () => {
    const tokenCache = createJsonTokenCache();
    const mint = vi.fn().mockResolvedValue({
      token: 'isolate-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv;
    const service = new GitHubTokenService(env);

    expect(await service.getTokenForRepo('901', 'repo')).toBe('isolate-token');
    expect(await service.getTokenForRepo('901', 'repo')).toBe('isolate-token');
    expect(await new GitHubTokenService(env).getTokenForRepo('901', 'repo')).toBe('isolate-token');
    expect(tokenCache.get).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent token cache misses into one KV read and one mint', async () => {
    const tokenCache = createJsonTokenCache();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const storedGet = tokenCache.get.getMockImplementation()!;
    tokenCache.get.mockImplementation(async (key: string, type?: string) => {
      await gate;
      return storedGet(key, type);
    });
    const mint = vi.fn().mockResolvedValue({
      token: 'coalesced-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pending = Promise.all([
      service.getToken('902'),
      service.getToken('902'),
      service.getToken('902'),
    ]);
    release();
    await expect(pending).resolves.toEqual([
      'coalesced-token',
      'coalesced-token',
      'coalesced-token',
    ]);
    expect(tokenCache.get).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('clears a failed in-flight token mint so a later request can retry', async () => {
    const tokenCache = createJsonTokenCache();
    const mint = vi
      .fn()
      .mockRejectedValueOnce(new Error('upstream unavailable'))
      .mockResolvedValueOnce({
        token: 'recovered-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    await expect(service.getToken('903')).rejects.toBeInstanceOf(GitHubTokenGenerationError);
    await expect(service.getToken('903')).resolves.toBe('recovered-token');
    expect(tokenCache.get).toHaveBeenCalledTimes(2);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('caches narrowed installation permissions across isolates and invalidates them explicitly', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const auth = vi.fn().mockImplementation(async (params: { type: string }) =>
      params.type === 'app'
        ? { token: 'synthetic-app-jwt' }
        : {
            token: 'permission-cached-token',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          }
    );
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    mockGetInstallation.mockResolvedValue({
      data: {
        permissions: {
          contents: 'write',
          pull_requests: 'read',
          members: 'write',
          organization_administration: 'write',
        },
      },
    });
    const baseEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
    };
    const service = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    expect(await service.getRepositoryOnlyToken('904', 'repo', 'standard', null)).toBe(
      'permission-cached-token'
    );
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);
    const permissionPut = tokenCache.put.mock.calls.find(
      ([key]) => key === 'gh-permissions:v1:standard:904'
    );
    expect(permissionPut).toBeDefined();
    const permissionEntry = JSON.parse(permissionPut![1]) as {
      permissions: Record<string, unknown>;
      expiresAt: number;
    };
    expect(permissionEntry.permissions).toEqual({ contents: 'write', pull_requests: 'read' });
    expect(permissionEntry.expiresAt).toBeGreaterThan(Date.now());
    expect((permissionPut as unknown[])[2]).toEqual({ expirationTtl: 300 });

    const otherIsolateCache = createJsonTokenCache(backing);
    const otherIsolate = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: otherIsolateCache,
    } as unknown as CloudflareEnv);
    expect(await otherIsolate.getRepositoryOnlyToken('904', 'repo', 'standard', null)).toBe(
      'permission-cached-token'
    );
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);
    expect(otherIsolateCache.get).toHaveBeenCalledWith('gh-permissions:v1:standard:904', 'json');

    await otherIsolate.invalidateInstallationPermissionsCache('904');
    const thirdIsolate = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    expect(await thirdIsolate.getRepositoryOnlyToken('904', 'repo', 'standard', null)).toBe(
      'permission-cached-token'
    );
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
  });

  it('coalesces and reuses permission metadata per isolate and discards it on same-binding invalidation', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    let installationLookupStarted!: () => void;
    const installationStarted = new Promise<void>(resolve => {
      installationLookupStarted = resolve;
    });
    let releaseInstallation!: () => void;
    const installationGate = new Promise<void>(resolve => {
      releaseInstallation = resolve;
    });
    mockGetInstallation
      .mockImplementationOnce(async () => {
        installationLookupStarted();
        await installationGate;
        return {
          data: {
            permissions: { contents: 'write', pull_requests: 'read', members: 'write' },
          },
        };
      })
      .mockResolvedValue({
        data: { permissions: { contents: 'write', pull_requests: 'read' } },
      });
    const auth = vi.fn().mockImplementation(async (params: { type: string }) =>
      params.type === 'app'
        ? { token: 'synthetic-app-jwt' }
        : {
            token: 'same-binding-token',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          }
    );
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);
    const permissionKey = 'gh-permissions:v1:standard:905';

    const pending = Promise.all([
      service.getRepositoryOnlyToken('905', 'repo', 'standard', null),
      service.getRepositoryOnlyToken('905', 'repo', 'standard', null),
    ]);
    await installationStarted;
    releaseInstallation();
    await expect(pending).resolves.toEqual(['same-binding-token', 'same-binding-token']);
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);
    expect(tokenCache.get.mock.calls.filter(([key]) => key === permissionKey)).toHaveLength(1);
    expect(tokenCache.put.mock.calls.filter(([key]) => key === permissionKey)).toHaveLength(1);

    expect(await service.getRepositoryOnlyToken('905', 'repo-2', 'standard', null)).toBe(
      'same-binding-token'
    );
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);
    expect(tokenCache.get.mock.calls.filter(([key]) => key === permissionKey)).toHaveLength(1);

    await service.invalidateInstallationPermissionsCache('905');
    expect(await service.getRepositoryOnlyToken('905', 'repo-3', 'standard', null)).toBe(
      'same-binding-token'
    );
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
    expect(tokenCache.get.mock.calls.filter(([key]) => key === permissionKey)).toHaveLength(2);
  });

  it('caps permission L1 lifetime at the original KV expiry across isolates', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const initialNow = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(initialNow);
    const backing = new Map<string, string>();
    const auth = vi.fn().mockImplementation(async (params: { type: string }) =>
      params.type === 'app'
        ? { token: 'synthetic-app-jwt' }
        : {
            token: 'expiry-token',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          }
    );
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    mockGetInstallation.mockResolvedValue({
      data: { permissions: { contents: 'write' } },
    });
    const baseEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
    };
    const first = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    await first.getRepositoryOnlyToken('906', 'repo', 'standard', null);
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);

    const second = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    vi.setSystemTime(initialNow + 299_000);
    await second.getRepositoryOnlyToken('906', 'repo-2', 'standard', null);
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);

    vi.setSystemTime(initialNow + 300_001);
    await second.getRepositoryOnlyToken('906', 'repo-3', 'standard', null);
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight token KV lookup from repopulating caches after invalidation', async () => {
    const backing = new Map<string, string>();
    const expiresAt = Date.now() + 60 * 60 * 1000;
    backing.set('gh-token:907:standard', JSON.stringify({ token: 'stale-token', expiresAt }));
    const tokenCache = createJsonTokenCache(backing);
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>(resolve => {
      releaseLookup = resolve;
    });
    tokenCache.get.mockImplementation(async (key: string, type?: string) => {
      const value = backing.get(key);
      if (key === 'gh-token:907:standard') await lookupGate;
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    });
    const mint = vi.fn().mockResolvedValue({
      token: 'fresh-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pending = service.getToken('907');
    expect(tokenCache.get).toHaveBeenCalledWith('gh-token:907:standard', 'json');
    await service.invalidateTokenCache('907:standard');
    releaseLookup();
    await expect(pending).resolves.toBe('stale-token');
    expect(backing.has('gh-token:907:standard')).toBe(false);

    await expect(service.getToken('907')).resolves.toBe('fresh-token');
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'prevents an in-flight token mint from repopulating caches after invalidation (allowAuthRecovery=%s)',
    async allowAuthenticationRecovery => {
      const backing = new Map<string, string>();
      const tokenCache = createJsonTokenCache(backing);
      let mintStarted!: () => void;
      const started = new Promise<void>(resolve => {
        mintStarted = resolve;
      });
      let releaseMint!: () => void;
      const mintGate = new Promise<void>(resolve => {
        releaseMint = resolve;
      });
      const mint = vi.fn().mockImplementation(async () => {
        mintStarted();
        await mintGate;
        return {
          token: 'minted-token',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        };
      });
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
        TOKEN_CACHE: tokenCache,
      } as unknown as CloudflareEnv);

      const pending = service.getToken('908', 'standard', undefined, allowAuthenticationRecovery);
      await started;
      await service.invalidateTokenCache('908:standard');
      releaseMint();
      await expect(pending).resolves.toBe('minted-token');
      expect(backing.has('gh-token:908:standard')).toBe(false);

      await expect(
        service.getToken('908', 'standard', undefined, allowAuthenticationRecovery)
      ).resolves.toBe('minted-token');
      expect(mint).toHaveBeenCalledTimes(2);
      expect(
        tokenCache.get.mock.calls.filter(([key]) => key === 'gh-token:908:standard')
      ).toHaveLength(2);
    }
  );

  it('prevents an in-flight permission lookup from repopulating caches after invalidation', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    let installationLookupStarted!: () => void;
    const installationStarted = new Promise<void>(resolve => {
      installationLookupStarted = resolve;
    });
    let releaseInstallation!: () => void;
    const installationGate = new Promise<void>(resolve => {
      releaseInstallation = resolve;
    });
    mockGetInstallation
      .mockImplementationOnce(async () => {
        installationLookupStarted();
        await installationGate;
        return { data: { permissions: { contents: 'write' } } };
      })
      .mockResolvedValue({ data: { permissions: { contents: 'write' } } });
    const auth = vi.fn().mockImplementation(async (params: { type: string }) =>
      params.type === 'app'
        ? { token: 'synthetic-app-jwt' }
        : {
            token: 'permission-token',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          }
    );
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);
    const permissionKey = 'gh-permissions:v1:standard:909';

    const pending = service.getRepositoryOnlyToken('909', 'repo', 'standard', null);
    await installationStarted;
    await service.invalidateInstallationPermissionsCache('909');
    releaseInstallation();
    await expect(pending).resolves.toBe('permission-token');
    expect(backing.has(permissionKey)).toBe(false);

    await expect(service.getRepositoryOnlyToken('909', 'repo-2', 'standard', null)).resolves.toBe(
      'permission-token'
    );
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
    expect(tokenCache.get.mock.calls.filter(([key]) => key === permissionKey)).toHaveLength(2);
  });

  it('does not publish a by-name read-only token invalidated while the ID is discovered', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const cacheKey = 'gh-token:929:standard:repository-id:42:read-only:v1';
    let mintStarted!: () => void;
    const started = new Promise<void>(resolve => {
      mintStarted = resolve;
    });
    let releaseMint!: () => void;
    const mintGate = new Promise<void>(resolve => {
      releaseMint = resolve;
    });
    const mint = vi
      .fn()
      .mockImplementationOnce(async () => {
        mintStarted();
        await mintGate;
        return {
          token: 'discovered-token',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          permissions: { contents: 'read', metadata: 'read' },
          repositorySelection: 'selected',
          repositoryIds: [42],
        };
      })
      .mockResolvedValue({
        token: 'fresh-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { contents: 'read', metadata: 'read' },
        repositorySelection: 'selected',
        repositoryIds: [42],
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pending = service.getReadOnlyRepositoryToken('929', 'standard', { name: 'repo' });
    await started;
    await service.invalidateTokenCache('929:standard:repository-id:42:read-only:v1');
    releaseMint();
    await expect(pending).resolves.toEqual({ token: 'discovered-token', repositoryId: 42 });
    expect(backing.has(cacheKey)).toBe(false);

    await expect(
      service.getReadOnlyRepositoryToken('929', 'standard', { name: 'repo', id: 42 })
    ).resolves.toEqual({ token: 'fresh-token', repositoryId: 42 });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('does not restore a by-name read-only token whose KV put acknowledged after invalidation', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const cacheKey = 'gh-token:930:standard:repository-id:42:read-only:v1';
    let putCommitted!: () => void;
    const committed = new Promise<void>(resolve => {
      putCommitted = resolve;
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>(resolve => {
      releasePut = resolve;
    });
    let gated = false;
    const storedPut = tokenCache.put.getMockImplementation()!;
    tokenCache.put.mockImplementation(async (key: string, value: string) => {
      await storedPut(key, value);
      if (key === cacheKey && !gated) {
        gated = true;
        putCommitted();
        await putGate;
      }
    });
    const mint = vi
      .fn()
      .mockResolvedValueOnce({
        token: 'invalidated-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { contents: 'read', metadata: 'read' },
        repositorySelection: 'selected',
        repositoryIds: [42],
      })
      .mockResolvedValueOnce({
        token: 'fresh-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { contents: 'read', metadata: 'read' },
        repositorySelection: 'selected',
        repositoryIds: [42],
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pending = service.getReadOnlyRepositoryToken('930', 'standard', { name: 'repo' });
    await committed;
    let invalidationDone = false;
    const invalidation = service
      .invalidateTokenCache('930:standard:repository-id:42:read-only:v1')
      .then(() => {
        invalidationDone = true;
      });
    await Promise.resolve();
    expect(invalidationDone).toBe(false);
    expect(tokenCache.delete).not.toHaveBeenCalled();
    releasePut();
    await invalidation;
    expect(invalidationDone).toBe(true);
    expect(tokenCache.delete).toHaveBeenCalledWith(cacheKey);
    await expect(pending).resolves.toEqual({ token: 'invalidated-token', repositoryId: 42 });
    expect(backing.has(cacheKey)).toBe(false);

    await expect(
      service.getReadOnlyRepositoryToken('930', 'standard', { name: 'repo', id: 42 })
    ).resolves.toEqual({ token: 'fresh-token', repositoryId: 42 });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('does not publish a by-name read-only token when invalidation history is evicted during discovery', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const cacheKey = 'gh-token:934:standard:repository-id:42:read-only:v1';
    let mintStarted!: () => void;
    const started = new Promise<void>(resolve => {
      mintStarted = resolve;
    });
    let releaseMint!: () => void;
    const mintGate = new Promise<void>(resolve => {
      releaseMint = resolve;
    });
    const mint = vi
      .fn()
      .mockImplementationOnce(async () => {
        mintStarted();
        await mintGate;
        return {
          token: 'discovered-stale-token',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          permissions: { contents: 'read', metadata: 'read' },
          repositorySelection: 'selected',
          repositoryIds: [42],
        };
      })
      .mockResolvedValue({
        token: 'fresh-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { contents: 'read', metadata: 'read' },
        repositorySelection: 'selected',
        repositoryIds: [42],
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pending = service.getReadOnlyRepositoryToken('934', 'standard', { name: 'repo' });
    await started;
    await service.invalidateTokenCache('934:standard:repository-id:42:read-only:v1');
    for (let index = 0; index < 1_000; index++) {
      await service.invalidateTokenCache(`934-churn-${index}:standard`);
    }
    releaseMint();
    await expect(pending).resolves.toEqual({ token: 'discovered-stale-token', repositoryId: 42 });
    expect(backing.has(cacheKey)).toBe(false);
    expect(tokenCache.put).not.toHaveBeenCalled();

    await expect(
      service.getReadOnlyRepositoryToken('934', 'standard', { name: 'repo', id: 42 })
    ).resolves.toEqual({ token: 'fresh-token', repositoryId: 42 });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('orders an obsolete delayed token commit, invalidation delete, and concurrent newer fill', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const cacheKey = 'gh-token:931:standard';
    let oldPutStarted!: () => void;
    const started = new Promise<void>(resolve => {
      oldPutStarted = resolve;
    });
    let releaseOldCommit!: () => void;
    const oldCommitGate = new Promise<void>(resolve => {
      releaseOldCommit = resolve;
    });
    let releaseOldAck!: () => void;
    const oldAckGate = new Promise<void>(resolve => {
      releaseOldAck = resolve;
    });
    let deleteStarted!: () => void;
    const deleteEntered = new Promise<void>(resolve => {
      deleteStarted = resolve;
    });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    let gatedPut = false;
    const storedPut = tokenCache.put.getMockImplementation()!;
    tokenCache.put.mockImplementation(async (key: string, value: string) => {
      if (key === cacheKey && !gatedPut) {
        gatedPut = true;
        oldPutStarted();
        await oldCommitGate;
        await storedPut(key, value);
        await oldAckGate;
        return;
      }
      await storedPut(key, value);
    });
    const storedDelete = tokenCache.delete.getMockImplementation()!;
    tokenCache.delete.mockImplementation(async (key: string) => {
      if (key === cacheKey) {
        deleteStarted();
        await deleteGate;
      }
      await storedDelete(key);
    });
    const mint = vi
      .fn()
      .mockResolvedValueOnce({
        token: 'old-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        token: 'fresh-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const baseEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
    };
    const service = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pendingOld = service.getToken('931');
    await started;
    const invalidation = service.invalidateTokenCache('931:standard');
    const pendingFresh = service.getToken('931');
    await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2));

    // Delayed commit of the obsolete put occurs after the newer fill already minted.
    releaseOldCommit();
    releaseOldAck();
    await deleteEntered;
    // The newer fill's KV put must wait behind the invalidation delete, never racing before it.
    expect(tokenCache.put).toHaveBeenCalledTimes(1);
    releaseDelete();

    await invalidation;
    await expect(pendingOld).resolves.toBe('old-token');
    await expect(pendingFresh).resolves.toBe('fresh-token');
    expect(JSON.parse(backing.get(cacheKey)!)).toMatchObject({ token: 'fresh-token' });
    expect(tokenCache.get).toHaveBeenCalledTimes(2);
    await expect(service.getToken('931')).resolves.toBe('fresh-token');

    const otherIsolate = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    await expect(otherIsolate.getToken('931')).resolves.toBe('fresh-token');
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('waits for an in-flight token put before invalidation resolves so a delayed commit is never visible', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const cacheKey = 'gh-token:932:standard';
    let putStarted!: () => void;
    const started = new Promise<void>(resolve => {
      putStarted = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    let releaseAck!: () => void;
    const ackGate = new Promise<void>(resolve => {
      releaseAck = resolve;
    });
    let gated = false;
    const storedPut = tokenCache.put.getMockImplementation()!;
    tokenCache.put.mockImplementation(async (key: string, value: string) => {
      if (key === cacheKey && !gated) {
        gated = true;
        putStarted();
        await commitGate;
        await storedPut(key, value);
        await ackGate;
        return;
      }
      await storedPut(key, value);
    });
    const mint = vi
      .fn()
      .mockResolvedValueOnce({
        token: 'stale-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        token: 'fresh-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const baseEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
    };
    const service = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pendingOld = service.getToken('932');
    await started;
    let invalidationDone = false;
    const invalidation = service.invalidateTokenCache('932:standard').then(() => {
      invalidationDone = true;
    });
    await Promise.resolve();
    expect(invalidationDone).toBe(false);
    expect(tokenCache.delete).not.toHaveBeenCalled();

    releaseCommit();
    releaseAck();
    await invalidation;
    expect(invalidationDone).toBe(true);
    expect(tokenCache.delete).toHaveBeenCalledWith(cacheKey);
    await expect(pendingOld).resolves.toBe('stale-token');
    expect(backing.has(cacheKey)).toBe(false);

    await expect(service.getToken('932')).resolves.toBe('fresh-token');
    const otherIsolate = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    await expect(otherIsolate.getToken('932')).resolves.toBe('fresh-token');
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('orders an obsolete delayed permission commit, invalidation delete, and concurrent newer fill', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const permissionKey = 'gh-permissions:v1:standard:941';
    let oldPutStarted!: () => void;
    const started = new Promise<void>(resolve => {
      oldPutStarted = resolve;
    });
    let releaseOldCommit!: () => void;
    const oldCommitGate = new Promise<void>(resolve => {
      releaseOldCommit = resolve;
    });
    let releaseOldAck!: () => void;
    const oldAckGate = new Promise<void>(resolve => {
      releaseOldAck = resolve;
    });
    let deleteStarted!: () => void;
    const deleteEntered = new Promise<void>(resolve => {
      deleteStarted = resolve;
    });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    let gatedPut = false;
    const storedPut = tokenCache.put.getMockImplementation()!;
    tokenCache.put.mockImplementation(async (key: string, value: string) => {
      if (key === permissionKey && !gatedPut) {
        gatedPut = true;
        oldPutStarted();
        await oldCommitGate;
        await storedPut(key, value);
        await oldAckGate;
        return;
      }
      await storedPut(key, value);
    });
    const storedDelete = tokenCache.delete.getMockImplementation()!;
    tokenCache.delete.mockImplementation(async (key: string) => {
      if (key === permissionKey) {
        deleteStarted();
        await deleteGate;
      }
      await storedDelete(key);
    });
    let installationPermissions: Record<string, string> = { contents: 'write' };
    mockGetInstallation.mockImplementation(async () => ({
      data: { permissions: installationPermissions },
    }));
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockResolvedValue({ token: 'synthetic-app-jwt' }), { hook: vi.fn() })
    );
    const baseEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
    };
    const service = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pendingOld = service.resolveSessionRepositoryPermissions('941', 'standard', null);
    await started;
    const invalidation = service.invalidateInstallationPermissionsCache('941');
    installationPermissions = { contents: 'read' };
    const pendingFresh = service.resolveSessionRepositoryPermissions('941', 'standard', null);
    await vi.waitFor(() => expect(mockGetInstallation).toHaveBeenCalledTimes(2));

    releaseOldCommit();
    releaseOldAck();
    await deleteEntered;
    expect(tokenCache.put).toHaveBeenCalledTimes(1);
    releaseDelete();

    await invalidation;
    await expect(pendingOld).resolves.toEqual({ contents: 'write' });
    await expect(pendingFresh).resolves.toEqual({ contents: 'read' });
    expect(JSON.parse(backing.get(permissionKey)!).permissions).toEqual({ contents: 'read' });
    expect(tokenCache.get).toHaveBeenCalledTimes(2);
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);

    const otherIsolate = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    await expect(
      otherIsolate.resolveSessionRepositoryPermissions('941', 'standard', null)
    ).resolves.toEqual({ contents: 'read' });
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
  });

  it('waits for an in-flight permission put before invalidation resolves so stale permissions are never visible', async () => {
    const backing = new Map<string, string>();
    const tokenCache = createJsonTokenCache(backing);
    const permissionKey = 'gh-permissions:v1:standard:942';
    let putStarted!: () => void;
    const started = new Promise<void>(resolve => {
      putStarted = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    let releaseAck!: () => void;
    const ackGate = new Promise<void>(resolve => {
      releaseAck = resolve;
    });
    let gated = false;
    const storedPut = tokenCache.put.getMockImplementation()!;
    tokenCache.put.mockImplementation(async (key: string, value: string) => {
      if (key === permissionKey && !gated) {
        gated = true;
        putStarted();
        await commitGate;
        await storedPut(key, value);
        await ackGate;
        return;
      }
      await storedPut(key, value);
    });
    let installationPermissions: Record<string, string> = { contents: 'write' };
    mockGetInstallation.mockImplementation(async () => ({
      data: { permissions: installationPermissions },
    }));
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockResolvedValue({ token: 'synthetic-app-jwt' }), { hook: vi.fn() })
    );
    const baseEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
    };
    const service = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const pendingOld = service.resolveSessionRepositoryPermissions('942', 'standard', null);
    await started;
    let invalidationDone = false;
    const invalidation = service.invalidateInstallationPermissionsCache('942').then(() => {
      invalidationDone = true;
    });
    await Promise.resolve();
    expect(invalidationDone).toBe(false);
    expect(tokenCache.delete).not.toHaveBeenCalled();

    releaseCommit();
    releaseAck();
    await invalidation;
    expect(invalidationDone).toBe(true);
    expect(tokenCache.delete).toHaveBeenCalledWith(permissionKey);
    await expect(pendingOld).resolves.toEqual({ contents: 'write' });
    expect(backing.has(permissionKey)).toBe(false);

    installationPermissions = { contents: 'read' };
    await expect(
      service.resolveSessionRepositoryPermissions('942', 'standard', null)
    ).resolves.toEqual({ contents: 'read' });
    const otherIsolate = new GitHubTokenService({
      ...baseEnv,
      TOKEN_CACHE: createJsonTokenCache(backing),
    } as unknown as CloudflareEnv);
    await expect(
      otherIsolate.resolveSessionRepositoryPermissions('942', 'standard', null)
    ).resolves.toEqual({ contents: 'read' });
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
  });

  it('bounds retained in-flight token fills without attaching per-fill handlers to stalled fills', async () => {
    const tokenCache = createJsonTokenCache();
    let releaseStalled!: () => void;
    const stalledGate = new Promise<void>(resolve => {
      releaseStalled = resolve;
    });
    let releaseSlot!: () => void;
    const slotGate = new Promise<void>(resolve => {
      releaseSlot = resolve;
    });
    tokenCache.get.mockImplementation(async (key: string) => {
      if (key === 'gh-token:20001:standard') {
        await slotGate;
      } else if (key.startsWith('gh-token:20')) {
        await stalledGate;
      }
      return null;
    });
    const mint = vi.fn().mockResolvedValue({
      token: 'bounded-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const fills = Array.from({ length: 1_000 }, (_, index) =>
      service.getToken(String(20_000 + index))
    );
    const joined = service.getToken('20000');
    expect(tokenCache.get).toHaveBeenCalledTimes(1_000);

    const thenSpy = vi.spyOn(Promise.prototype, 'then');
    let overflowA!: Promise<string>;
    let overflowB!: Promise<string>;
    let overflowRest!: Promise<string>[];
    let attachedHandlers = 0;
    try {
      overflowA = service.getToken('30000');
      overflowB = service.getToken('30000');
      overflowRest = Array.from({ length: 18 }, (_, index) =>
        service.getToken(String(30_001 + index))
      );
      attachedHandlers = thenSpy.mock.calls.length;
    } finally {
      thenSpy.mockRestore();
    }
    expect(attachedHandlers).toBeLessThan(200);
    expect(tokenCache.get).toHaveBeenCalledTimes(1_000);

    // Free a single slot while the remaining 999 fills stay stalled; every overflow waiter must
    // drain through that one freed slot and duplicate keys must still coalesce.
    releaseSlot();
    await expect(Promise.all([overflowA, overflowB, ...overflowRest])).resolves.toEqual(
      Array(20).fill('bounded-token')
    );
    expect(
      tokenCache.get.mock.calls.filter(([key]) => key === 'gh-token:30000:standard')
    ).toHaveLength(1);

    releaseStalled();
    await expect(Promise.all([...fills, joined])).resolves.toEqual(
      Array(1_001).fill('bounded-token')
    );
    expect(tokenCache.get).toHaveBeenCalledTimes(1_019);
    expect(mint).toHaveBeenCalledTimes(1_019);
  });

  it('bounds retained in-flight permission fills without attaching per-fill handlers to stalled fills', async () => {
    const tokenCache = createJsonTokenCache();
    let releaseStalled!: () => void;
    const stalledGate = new Promise<void>(resolve => {
      releaseStalled = resolve;
    });
    let releaseSlot!: () => void;
    const slotGate = new Promise<void>(resolve => {
      releaseSlot = resolve;
    });
    tokenCache.get.mockImplementation(async (key: string) => {
      if (key === 'gh-permissions:v1:standard:50001') {
        await slotGate;
      } else if (key.startsWith('gh-permissions:v1:standard:50')) {
        await stalledGate;
      }
      return null;
    });
    mockGetInstallation.mockResolvedValue({ data: { permissions: { contents: 'write' } } });
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockResolvedValue({ token: 'synthetic-app-jwt' }), { hook: vi.fn() })
    );
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const fills = Array.from({ length: 1_000 }, (_, index) =>
      service.resolveSessionRepositoryPermissions(String(50_000 + index), 'standard', null)
    );
    expect(tokenCache.get).toHaveBeenCalledTimes(1_000);

    const thenSpy = vi.spyOn(Promise.prototype, 'then');
    let overflowA!: Promise<Record<string, unknown>>;
    let overflowB!: Promise<Record<string, unknown>>;
    let overflowRest!: Promise<Record<string, unknown>>[];
    let attachedHandlers = 0;
    try {
      overflowA = service.resolveSessionRepositoryPermissions('60000', 'standard', null);
      overflowB = service.resolveSessionRepositoryPermissions('60000', 'standard', null);
      overflowRest = Array.from({ length: 18 }, (_, index) =>
        service.resolveSessionRepositoryPermissions(String(60_001 + index), 'standard', null)
      );
      attachedHandlers = thenSpy.mock.calls.length;
    } finally {
      thenSpy.mockRestore();
    }
    expect(attachedHandlers).toBeLessThan(200);
    expect(tokenCache.get).toHaveBeenCalledTimes(1_000);

    releaseSlot();
    await expect(Promise.all([overflowA, overflowB, ...overflowRest])).resolves.toEqual(
      Array(20).fill({ contents: 'write' })
    );
    const overflowKey = 'gh-permissions:v1:standard:60000';
    expect(tokenCache.get.mock.calls.filter(([key]) => key === overflowKey)).toHaveLength(1);
    const overflowLookups = mockGetInstallation.mock.calls.filter(
      ([options]) => (options as { installation_id: number }).installation_id === 60_000
    );
    expect(overflowLookups).toHaveLength(1);

    releaseStalled();
    await expect(Promise.all(fills)).resolves.toEqual(Array(1_000).fill({ contents: 'write' }));
  });

  it('keeps in-flight token epochs across unrelated key capacity churn', async () => {
    const backing = new Map<string, string>();
    const hotCacheKey = 'gh-token:915:standard';
    const expiresAt = Date.now() + 60 * 60 * 1000;
    backing.set(hotCacheKey, JSON.stringify({ token: 'hot-token', expiresAt }));
    const tokenCache = createJsonTokenCache(backing);
    let releaseHot!: () => void;
    const hotGate = new Promise<void>(resolve => {
      releaseHot = resolve;
    });
    tokenCache.get.mockImplementation(async (key: string, type?: string) => {
      const value = backing.get(key);
      if (key === hotCacheKey) await hotGate;
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    });
    const mint = vi.fn().mockResolvedValue({
      // Expires inside the expiry buffer so unrelated fills never enter the bounded L1 cache.
      token: 'other-token',
      expiresAt: new Date(Date.now() + 4 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const hot = service.getToken('915');
    const fills = Array.from({ length: 1_000 }, (_, index) =>
      service.getToken(String(40_000 + index))
    );
    releaseHot();
    await expect(hot).resolves.toBe('hot-token');
    await expect(Promise.all(fills)).resolves.toEqual(Array(1_000).fill('other-token'));
    expect(tokenCache.get.mock.calls.filter(([key]) => key === hotCacheKey)).toHaveLength(1);

    await expect(service.getToken('915')).resolves.toBe('hot-token');
    expect(tokenCache.get.mock.calls.filter(([key]) => key === hotCacheKey)).toHaveLength(1);
  });

  it('clears L1 state populated while a token KV delete is still pending', async () => {
    const backing = new Map<string, string>();
    const cacheKey = 'gh-token:916:standard';
    backing.set(
      cacheKey,
      JSON.stringify({ token: 'stale-token', expiresAt: Date.now() + 60 * 60 * 1000 })
    );
    const tokenCache = createJsonTokenCache(backing);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    const storedDelete = tokenCache.delete.getMockImplementation()!;
    tokenCache.delete.mockImplementation(async (key: string) => {
      if (key === cacheKey) await deleteGate;
      await storedDelete(key);
    });
    const mint = vi.fn().mockResolvedValue({
      token: 'fresh-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const invalidation = service.invalidateTokenCache('916:standard');
    await expect(service.getToken('916')).resolves.toBe('stale-token');
    releaseDelete();
    await invalidation;
    expect(backing.has(cacheKey)).toBe(false);

    await expect(service.getToken('916')).resolves.toBe('fresh-token');
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('clears L1 permissions populated while a permission KV delete is still pending', async () => {
    const backing = new Map<string, string>();
    const permissionKey = 'gh-permissions:v1:standard:917';
    backing.set(
      permissionKey,
      JSON.stringify({
        permissions: { contents: 'write' },
        expiresAt: Date.now() + 5 * 60 * 1000,
      })
    );
    const tokenCache = createJsonTokenCache(backing);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    const storedDelete = tokenCache.delete.getMockImplementation()!;
    tokenCache.delete.mockImplementation(async (key: string) => {
      if (key === permissionKey) await deleteGate;
      await storedDelete(key);
    });
    mockGetInstallation.mockResolvedValue({ data: { permissions: { contents: 'read' } } });
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockResolvedValue({ token: 'synthetic-app-jwt' }), { hook: vi.fn() })
    );
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    const invalidation = service.invalidateInstallationPermissionsCache('917');
    await expect(
      service.resolveSessionRepositoryPermissions('917', 'standard', null)
    ).resolves.toEqual({ contents: 'write' });
    releaseDelete();
    await invalidation;
    expect(backing.has(permissionKey)).toBe(false);

    await expect(
      service.resolveSessionRepositoryPermissions('917', 'standard', null)
    ).resolves.toEqual({ contents: 'read' });
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'does not coalesce a caller AbortSignal token request (signalStartedFirst=%s)',
    async signalStartedFirst => {
      const tokenCache = createJsonTokenCache();
      let rejectFirst!: (error: Error) => void;
      const firstGate = new Promise<never>((_, reject) => {
        rejectFirst = reject;
      });
      const mint = vi
        .fn()
        .mockImplementationOnce(() => firstGate)
        .mockResolvedValueOnce({
          token: 'second-token',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
        TOKEN_CACHE: tokenCache,
      } as unknown as CloudflareEnv);
      const controller = new AbortController();

      const first = signalStartedFirst
        ? service.getToken('918', 'standard', controller.signal)
        : service.getToken('918');
      const second = signalStartedFirst
        ? service.getToken('918')
        : service.getToken('918', 'standard', controller.signal);
      try {
        await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2));
      } finally {
        controller.abort();
        rejectFirst(new Error('aborted'));
      }
      expect(tokenCache.get).toHaveBeenCalledTimes(2);

      await expect(first).rejects.toBeInstanceOf(GitHubTokenGenerationError);
      await expect(second).resolves.toBe('second-token');
    }
  );

  it.each([true, false])(
    'does not coalesce allowAuthenticationRecovery token requests (recoveryStartedFirst=%s)',
    async recoveryStartedFirst => {
      const tokenCache = createJsonTokenCache();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      const mint = vi
        .fn()
        .mockImplementationOnce(async () => {
          await firstGate;
          return {
            token: 'first-token',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          };
        })
        .mockResolvedValueOnce({
          token: 'second-token',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
      const service = new GitHubTokenService({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
        TOKEN_CACHE: tokenCache,
      } as unknown as CloudflareEnv);

      const first = recoveryStartedFirst
        ? service.getToken('919', 'standard', undefined, true)
        : service.getToken('919');
      const second = recoveryStartedFirst
        ? service.getToken('919')
        : service.getToken('919', 'standard', undefined, true);
      try {
        await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2));
      } finally {
        releaseFirst();
      }

      await expect(first).resolves.toBe('first-token');
      await expect(second).resolves.toBe('second-token');
    }
  );

  it('bounds the token L1 cache to 1,000 entries', async () => {
    const backing = new Map<string, string>();
    const expiresAt = Date.now() + 60 * 60 * 1000;
    for (let index = 0; index < 1_001; index++) {
      backing.set(
        `gh-token:${41_000 + index}:standard`,
        JSON.stringify({ token: `token-${index}`, expiresAt })
      );
    }
    const tokenCache = createJsonTokenCache(backing);
    const service = new GitHubTokenService({ TOKEN_CACHE: tokenCache } as unknown as CloudflareEnv);

    for (let index = 0; index < 1_001; index++) {
      await expect(service.getToken(String(41_000 + index))).resolves.toBe(`token-${index}`);
    }
    expect(tokenCache.get).toHaveBeenCalledTimes(1_001);
    await expect(service.getToken('42000')).resolves.toBe('token-1000');
    expect(tokenCache.get).toHaveBeenCalledTimes(1_001);
    await expect(service.getToken('41000')).resolves.toBe('token-0');
    expect(tokenCache.get).toHaveBeenCalledTimes(1_002);
  });

  it('expires a token L1 entry at expiresAt minus the expiry buffer before the L1 max TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const initialNow = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(initialNow);
    const backing = new Map<string, string>();
    backing.set(
      'gh-token:920:standard',
      JSON.stringify({
        token: 'buffer-token',
        expiresAt: initialNow + 5 * 60 * 1000 + 1_000,
      })
    );
    const tokenCache = createJsonTokenCache(backing);
    const mint = vi.fn().mockResolvedValue({
      token: 'fresh-token',
      expiresAt: new Date(initialNow + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(mint, { hook: vi.fn() }));
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    await expect(service.getToken('920')).resolves.toBe('buffer-token');
    expect(tokenCache.get).toHaveBeenCalledTimes(1);
    await expect(service.getToken('920')).resolves.toBe('buffer-token');
    expect(tokenCache.get).toHaveBeenCalledTimes(1);

    vi.setSystemTime(initialNow + 1_500);
    await expect(service.getToken('920')).resolves.toBe('fresh-token');
    expect(tokenCache.get).toHaveBeenCalledTimes(2);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('returns isolated copies of cached narrow permissions and rejects non-finite expiries', async () => {
    mockGetInstallation.mockResolvedValue({
      data: { permissions: { contents: 'write', pull_requests: 'read' } },
    });
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockResolvedValue({ token: 'synthetic-app-jwt' }), { hook: vi.fn() })
    );
    const service = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: createJsonTokenCache(),
    } as unknown as CloudflareEnv);

    const first = await service.resolveSessionRepositoryPermissions('921', 'standard', null);
    first.contents = 'read';
    delete first.pull_requests;
    const second = await service.resolveSessionRepositoryPermissions('921', 'standard', null);
    expect(second).toEqual({ contents: 'write', pull_requests: 'read' });
    expect(mockGetInstallation).toHaveBeenCalledTimes(1);

    const nonFiniteCache = {
      get: vi.fn(async (key: string) =>
        key === 'gh-permissions:v1:standard:922'
          ? { permissions: { contents: 'write' }, expiresAt: Number.NaN }
          : null
      ),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
    const nonFiniteService = new GitHubTokenService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_ID: 'app-id',
      STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'synthetic-key' }),
      TOKEN_CACHE: nonFiniteCache,
    } as unknown as CloudflareEnv);
    await expect(
      nonFiniteService.resolveSessionRepositoryPermissions('922', 'standard', null)
    ).resolves.toEqual({ contents: 'write', pull_requests: 'read' });
    expect(mockGetInstallation).toHaveBeenCalledTimes(2);
  });

  it('does not classify token-cache failures as GitHub access failures', async () => {
    const cacheError = Object.assign(new Error('cache unavailable'), { status: 404 });
    const tokenCache = createTokenCache();
    tokenCache.get.mockRejectedValueOnce(cacheError);
    const service = new GitHubTokenService({
      TOKEN_CACHE: tokenCache,
    } as unknown as CloudflareEnv);

    await expect(service.getTokenForRepo('123', 'repository')).rejects.toBe(cacheError);
    expect(createAppAuth).not.toHaveBeenCalled();
  });

  it('threads the egress fetch into the mint and the installation lookups', async () => {
    const egressFetch = vi.fn();
    const egress = { forInstallation: vi.fn(async () => egressFetch as unknown as typeof fetch) };
    const auth = vi.fn().mockResolvedValue({
      token: 'installation-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    mockGetInstallation.mockResolvedValue({ data: { permissions: { contents: 'read' } } });
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv,
      undefined,
      egress
    );

    await expect(service.getToken('123')).resolves.toBe('installation-token');
    expect(egress.forInstallation).toHaveBeenCalledWith('123', {
      allowAuthenticationRecovery: false,
    });
    expect(octokitRequests()).toContain(egressFetch);

    await expect(
      service.getRepositoryOnlyToken('123', 'repository', 'standard', null)
    ).resolves.toBe('installation-token');
    expect(egress.forInstallation).toHaveBeenCalledTimes(3);
    expect(octokitRequests()).toContain(egressFetch);
  });

  it('keeps the mint and the lookups direct when the installation stays direct', async () => {
    const egress = { forInstallation: vi.fn(async () => null) };
    const auth = vi.fn().mockResolvedValue({
      token: 'installation-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    mockGetInstallation.mockResolvedValue({ data: { permissions: { contents: 'read' } } });
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv,
      undefined,
      egress
    );

    await expect(service.getToken('123')).resolves.toBe('installation-token');
    expect(egress.forInstallation).toHaveBeenCalledWith('123', {
      allowAuthenticationRecovery: false,
    });
    expect(vi.mocked(createAppAuth).mock.calls[0]?.[0]).not.toHaveProperty('request');

    await expect(
      service.getRepositoryOnlyToken('123', 'repository', 'standard', null)
    ).resolves.toBe('installation-token');
    expect(octokitRequests()).toEqual([]);
  });

  it('routes the installation login repair lookup through the egress', async () => {
    const egressFetch = vi.fn();
    const egress = { forInstallation: vi.fn(async () => egressFetch as unknown as typeof fetch) };
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(vi.fn().mockResolvedValue({ token: 'app-token' }), { hook: vi.fn() })
    );
    mockGetInstallation.mockResolvedValue({ data: { account: { login: 'acme' } } });
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv,
      undefined,
      egress
    );

    await expect(service.refreshInstallationAccountLoginIfDue('123')).resolves.toBe('acme');
    expect(egress.forInstallation).toHaveBeenCalledWith('123');
    expect(octokitRequests()).toContain(egressFetch);
  });

  it('fails the mint instead of falling back to a direct call when the route cannot be read', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const egress = {
      forInstallation: vi.fn(async () => {
        throw new Error('egress route unavailable');
      }),
    };
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv,
      undefined,
      egress
    );

    await expect(service.getToken('123')).rejects.toBeInstanceOf(GitHubTokenGenerationError);
    expect(createAppAuth).not.toHaveBeenCalled();
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('egress route unavailable');
  });

  it('sends the installation mint through the egress and never falls back after a refusal', async () => {
    const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
    const EGRESS_ORIGIN = 'https://egress.example.com';
    const [authApp, rest, cryptoModule] = await Promise.all([
      vi.importActual('@octokit/auth-app') as Promise<{ createAppAuth: typeof createAppAuth }>,
      vi.importActual('@octokit/rest') as Promise<{ Octokit: typeof Octokit }>,
      import('node:crypto'),
    ]);
    vi.mocked(createAppAuth).mockImplementation(
      authApp.createAppAuth as unknown as typeof createAppAuth
    );
    vi.mocked(Octokit).mockImplementation(function (
      options?: ConstructorParameters<typeof rest.Octokit>[0]
    ) {
      return new rest.Octokit(options) as unknown as Octokit;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { privateKey } = cryptoModule.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const transport = vi.fn(
      async () =>
        new Response(null, {
          status: 502,
          headers: { 'Kilo-Egress-Refusal': 'egress_unavailable' },
        })
    );
    const db = installationDb([ORGANIZATION]);
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '123',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: privateKey }),
      } as CloudflareEnv,
      undefined,
      createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN }, undefined, {
        db,
        serviceTokens: { get: async () => 'synthetic-sts-token' },
        transport,
      })
    );

    await expect(service.getToken('4242')).rejects.toBeInstanceOf(GitHubTokenGenerationError);

    expect(transport).toHaveBeenCalledOnce();
    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.url).toBe(
      `${EGRESS_ORIGIN}/git-token-service/api.github.com/app/installations/4242/access_tokens`
    );
    expect(request.headers.get('X-Kilo-Org')).toBe(ORGANIZATION);
    expect(request.headers.get('Kilo-Egress-Authorization')).toBe('Bearer synthetic-sts-token');
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('sends the repository-permission lookup through the egress with its organization', async () => {
    const { privateKey } = await useRealOctokit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const transport = egressTransport();
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '123',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: privateKey }),
      } as CloudflareEnv,
      undefined,
      createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN }, undefined, {
        db: installationDb([ENROLLED_ORGANIZATION]),
        serviceTokens: { get: async () => 'synthetic-sts-token' },
        transport,
      })
    );

    await expect(
      service.getRepositoryOnlyToken('4242', 'repository', 'standard', null)
    ).resolves.toBe('installation-token');

    const requests = transport.mock.calls.map(([request]) => request as Request);
    const lookup = requests.find(
      request => request.method === 'GET' && request.url.endsWith('/app/installations/4242')
    );
    expect(lookup).toBeDefined();
    expect(lookup?.headers.get('X-Kilo-Org')).toBe(ENROLLED_ORGANIZATION);
    // The lookup is its own request; this mint proves the rest of the call also stayed shared.
    expect(
      requests.some(request => request.method === 'POST' && request.url.endsWith('/access_tokens'))
    ).toBe(true);
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('keeps the repository-permission lookup direct for an unenrolled organization', async () => {
    const { privateKey } = await useRealOctokit();
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(
        vi.fn().mockResolvedValue({
          token: 'installation-token',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        {
          hook: vi.fn(),
        }
      )
    );
    const transport = vi.fn();
    const globalFetch = vi.fn(async (input: RequestInfo | URL) =>
      respondToInstallationRequests(input)
    );
    vi.stubGlobal('fetch', globalFetch);
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '123',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: privateKey }),
      } as CloudflareEnv,
      undefined,
      createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN }, undefined, {
        db: installationDb([]),
        serviceTokens: { get: async () => 'synthetic-sts-token' },
        transport,
      })
    );

    await expect(
      service.getRepositoryOnlyToken('4343', 'repository', 'standard', null)
    ).resolves.toBe('installation-token');

    expect(transport).not.toHaveBeenCalled();
    expect(globalFetch.mock.calls.map(([input]) => requestUrlOf(input))).toContain(
      'https://api.github.com/app/installations/4343'
    );
    vi.unstubAllGlobals();
  });

  it('sends the installation login repair lookup through the egress with its organization', async () => {
    const { privateKey } = await useRealOctokit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const transport = egressTransport();
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '123',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: privateKey }),
      } as CloudflareEnv,
      undefined,
      createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN }, undefined, {
        db: installationDb([ENROLLED_ORGANIZATION]),
        serviceTokens: { get: async () => 'synthetic-sts-token' },
        transport,
      })
    );

    await expect(service.refreshInstallationAccountLoginIfDue('4444')).resolves.toBe('fixture-org');

    expect(transport).toHaveBeenCalledOnce();
    const [request] = transport.mock.calls[0] as unknown as [Request];
    expect(request.method).toBe('GET');
    expect(request.url.endsWith('/app/installations/4444')).toBe(true);
    expect(request.headers.get('X-Kilo-Org')).toBe(ENROLLED_ORGANIZATION);
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('keeps the installation login repair lookup direct for an unenrolled organization', async () => {
    const { privateKey } = await useRealOctokit();
    vi.mocked(createAppAuth).mockReturnValue(
      Object.assign(
        vi.fn().mockResolvedValue({
          token: 'installation-token',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        {
          hook: vi.fn(),
        }
      )
    );
    const transport = vi.fn();
    const globalFetch = vi.fn(async (input: RequestInfo | URL) =>
      respondToInstallationRequests(input)
    );
    vi.stubGlobal('fetch', globalFetch);
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '123',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: privateKey }),
      } as CloudflareEnv,
      undefined,
      createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN }, undefined, {
        db: installationDb([]),
        serviceTokens: { get: async () => 'synthetic-sts-token' },
        transport,
      })
    );

    await expect(service.refreshInstallationAccountLoginIfDue('4545')).resolves.toBe('fixture-org');

    expect(transport).not.toHaveBeenCalled();
    expect(globalFetch.mock.calls.map(([input]) => requestUrlOf(input))).toContain(
      'https://api.github.com/app/installations/4545'
    );
    vi.unstubAllGlobals();
  });

  it('keeps the authorized recovery mint on the egress with an empty token cache', async () => {
    const { privateKey } = await useRealOctokit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const transport = egressTransport();
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const tokenCache = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => {}),
    };
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '123',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: privateKey }),
        TOKEN_CACHE: tokenCache,
      } as unknown as CloudflareEnv,
      undefined,
      createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN }, undefined, {
        db: installationDb([ENROLLED_ORGANIZATION]),
        serviceTokens: { get: async () => 'synthetic-sts-token' },
        transport,
      })
    );

    await expect(service.getToken('4646', 'standard', undefined, true)).resolves.toBe(
      'installation-token'
    );

    expect(tokenCache.get).toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
    const [request] = transport.mock.calls[0] as unknown as [Request];
    expect(request.method).toBe('POST');
    expect(request.url.endsWith('/app/installations/4646/access_tokens')).toBe(true);
    expect(request.headers.get('X-Kilo-Org')).toBe(ENROLLED_ORGANIZATION);
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('forwards the recovery option and keeps the default mint option off', async () => {
    const forInstallation = vi.fn(async () => null);
    const auth = vi.fn().mockResolvedValue({
      token: 'installation-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
    const service = new GitHubTokenService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: 'app-id',
        STS: testSts({ GITHUB_APP_PRIVATE_KEY: 'private-key' }),
      } as CloudflareEnv,
      undefined,
      {
        forInstallation,
      }
    );

    await expect(service.getToken('123', 'standard', undefined, true)).resolves.toBe(
      'installation-token'
    );
    expect(forInstallation).toHaveBeenLastCalledWith('123', { allowAuthenticationRecovery: true });

    await expect(service.getToken('123')).resolves.toBe('installation-token');
    expect(forInstallation).toHaveBeenLastCalledWith('123', { allowAuthenticationRecovery: false });
  });
});
