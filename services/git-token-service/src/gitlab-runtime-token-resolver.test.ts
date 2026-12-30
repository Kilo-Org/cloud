import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearGitLabProjectIdCache,
  createGitLabProjectIdCache,
  invalidateGitLabProjectIdCacheForIntegration,
  resolveGitLabRuntimeToken,
} from './gitlab-runtime-token-resolver.js';

const integrationId = 'test-integration-id';
const credentialId = 'test-credential-id';
const instanceUrl = 'https://gitlab.example.com';
const repositoryUrl = `${instanceUrl}/group/project.git`;

function createCodeReviewDependencies(
  overrides: {
    getIntegrationStatus?: () => 'available' | 'reconnect_required' | 'not_connected';
    instanceUrl?: string;
    credentialVersion?: number;
    hasProjectCredentialCandidates?: (
      actor: unknown,
      integrationId: string,
      authorizedIntegration?: unknown
    ) => Promise<boolean>;
    findProjectCredentialCandidateIntegrationIds?: (
      actor: unknown,
      integrationIds: string[],
      authorizedIntegrations?: unknown
    ) => Promise<string[]>;
    projectLookupTimeoutMs?: number;
    projectIdCache?: ReturnType<typeof createGitLabProjectIdCache>;
  } = {}
) {
  let projectId = 4242;
  const credentialResolver = {
    getCredential: vi.fn(async (_params, selector) => {
      if (selector.credential === 'integration') {
        const status = overrides.getIntegrationStatus?.() ?? 'available';
        if (status !== 'available') {
          return { status };
        }
        return {
          status: 'available' as const,
          token: 'integration-token',
          instanceUrl: overrides.instanceUrl ?? instanceUrl,
          glabIsOAuth2: true,
          integrationId,
          credentialId,
          credentialVersion: overrides.credentialVersion ?? 1,
          source: { type: 'integration' as const },
        };
      }
      return {
        status: 'available' as const,
        token: 'project-token',
        instanceUrl: overrides.instanceUrl ?? instanceUrl,
        glabIsOAuth2: false,
        integrationId,
        credentialId,
        credentialVersion: overrides.credentialVersion ?? 1,
        source: { type: 'project' as const, projectId: String(projectId) },
      };
    }),
    ...(overrides.hasProjectCredentialCandidates
      ? { hasProjectCredentialCandidates: overrides.hasProjectCredentialCandidates }
      : {}),
    ...(overrides.findProjectCredentialCandidateIntegrationIds
      ? {
          findProjectCredentialCandidateIntegrationIds:
            overrides.findProjectCredentialCandidateIntegrationIds,
        }
      : {}),
  };
  const lookupService = {
    findGitLabIntegration: vi.fn(),
    findAuthorizedGitLabIntegrations: vi.fn().mockResolvedValue({
      success: true,
      integrations: [
        {
          integrationId,
          integrationType: 'oauth',
          accountId: '42',
          accountLogin: 'octocat',
          metadata: { gitlab_instance_url: overrides.instanceUrl ?? instanceUrl },
        },
      ],
    }),
  };
  return {
    dependencies: {
      lookupService,
      credentialResolver,
      ...(overrides.projectLookupTimeoutMs !== undefined
        ? { projectLookupTimeoutMs: overrides.projectLookupTimeoutMs }
        : {}),
      ...(overrides.projectIdCache ? { projectIdCache: overrides.projectIdCache } : {}),
    },
    setProjectId: (id: number) => {
      projectId = id;
    },
  };
}

function projectIdentityResponse(id: number): Response {
  return new Response(JSON.stringify({ id }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  clearGitLabProjectIdCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('resolveGitLabRuntimeToken one-way credentials', () => {
  it('resolves an OAuth integration through the unified resolver and fences only its stable ID', async () => {
    const integrationId = 'test-integration-id';
    const credentialResolver = {
      getCredential: vi.fn().mockResolvedValue({
        status: 'available',
        token: 'encrypted-oauth-token',
        instanceUrl: 'https://gitlab.example.com',
        glabIsOAuth2: true,
        integrationId,
        credentialId: 'test-credential-id',
        credentialVersion: 4,
        source: { type: 'integration' },
      }),
    };
    const lookupService = {
      findGitLabIntegration: vi.fn().mockResolvedValue({
        success: true,
        integrationId,
        integrationType: 'oauth',
        accountId: '42',
        accountLogin: 'octocat',
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      }),
      findAuthorizedGitLabIntegrations: vi.fn(),
    };

    await expect(
      resolveGitLabRuntimeToken({ userId: 'user-1' }, { lookupService, credentialResolver })
    ).resolves.toEqual({
      success: true,
      token: 'encrypted-oauth-token',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: true,
      integrationId,
      source: {
        type: 'integration',
        credentialId: 'test-credential-id',
      },
    });
  });
});

describe('resolveGitLabRuntimeToken GitLab project-ID caching', () => {
  it('reuses a cached positive project ID instead of fetching again', async () => {
    const fetchMock = vi.fn(async () => projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies();

    const first = await resolveGitLabRuntimeToken(
      { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
      dependencies
    );
    const second = await resolveGitLabRuntimeToken(
      { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
      dependencies
    );

    expect(first).toMatchObject({ success: true, source: { type: 'project', projectId: 4242 } });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes an AbortSignal timeout to the project lookup request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies({ projectLookupTimeoutMs: 250 });

    await resolveGitLabRuntimeToken(
      { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
      dependencies
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('never sends the integration token to a private instance address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const privateInstance = 'https://169.254.169.254';
    const { dependencies } = createCodeReviewDependencies({ instanceUrl: privateInstance });

    await expect(
      resolveGitLabRuntimeToken(
        {
          userId: 'user-1',
          repositoryUrl: `${privateInstance}/group/project.git`,
          createdOnPlatform: 'code-review',
        },
        dependencies
      )
    ).resolves.toEqual({ success: false, reason: 'project_lookup_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches lookup timeout or error within negativeTtlMs and retries after expiry', async () => {
    let now = 0;
    const cache = createGitLabProjectIdCache({ now: () => now, negativeTtlMs: 1000 });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies({ projectIdCache: cache });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 1000;
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toMatchObject({
      success: true,
      source: { type: 'project', projectId: 4242 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches non-OK and invalid project identity responses and recovers after expiry', async () => {
    let now = 0;
    const cache = createGitLabProjectIdCache({ now: () => now, negativeTtlMs: 1000 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(projectIdentityResponse(0))
      .mockResolvedValueOnce(projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies({ projectIdCache: cache });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 1000;
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    now = 2000;
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toMatchObject({
      success: true,
      source: { type: 'project', projectId: 4242 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('clears negative cache entries when the integration is invalidated', async () => {
    const cache = createGitLabProjectIdCache({ negativeTtlMs: 60_000 });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies({ projectIdCache: cache });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    cache.invalidateIntegration(integrationId);
    expect(cache.size()).toBe(0);
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('disables negative caching when negativeTtlMs is zero', async () => {
    const cache = createGitLabProjectIdCache({ negativeTtlMs: 0 });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies({ projectIdCache: cache });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'project_lookup_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(0);
  });

  it('isolates cache entries by credential version', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(projectIdentityResponse(100))
      .mockResolvedValueOnce(projectIdentityResponse(200));
    vi.stubGlobal('fetch', fetchMock);

    const versionOne = createCodeReviewDependencies({ credentialVersion: 1 });
    const versionTwo = createCodeReviewDependencies({ credentialVersion: 2 });

    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
        versionOne.dependencies
      )
    ).resolves.toMatchObject({ source: { type: 'project', projectId: 100 } });
    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
        versionTwo.dependencies
      )
    ).resolves.toMatchObject({ source: { type: 'project', projectId: 200 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('isolates cache entries by instance URL', async () => {
    const otherInstanceUrl = 'https://gitlab.other.example.test';
    const otherRepositoryUrl = `${otherInstanceUrl}/group/project.git`;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(projectIdentityResponse(100))
      .mockResolvedValueOnce(projectIdentityResponse(200));
    vi.stubGlobal('fetch', fetchMock);

    const primary = createCodeReviewDependencies({ instanceUrl });
    const secondary = createCodeReviewDependencies({ instanceUrl: otherInstanceUrl });

    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
        primary.dependencies
      )
    ).resolves.toMatchObject({
      success: true,
      instanceUrl,
      source: { type: 'project', projectId: 100 },
    });
    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', repositoryUrl: otherRepositoryUrl, createdOnPlatform: 'code-review' },
        secondary.dependencies
      )
    ).resolves.toMatchObject({
      success: true,
      instanceUrl: otherInstanceUrl,
      source: { type: 'project', projectId: 200 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('expires entries by insertion TTL without extending expiry on hits', () => {
    let now = 0;
    const cache = createGitLabProjectIdCache({ ttlMs: 1000, now: () => now });
    cache.set('key', 42, integrationId);
    now = 400;
    expect(cache.get('key')).toBe(42);
    now = 999;
    expect(cache.get('key')).toBe(42);
    now = 1000;
    expect(cache.get('key')).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it('evicts least-recently-used entries at maxEntries and ignores non-positive values', () => {
    const cache = createGitLabProjectIdCache({ maxEntries: 2 });
    cache.set('a', 1, 'i1');
    cache.set('b', 2, 'i1');
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3, 'i1');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
    cache.set('d', 0, 'i1');
    cache.set('e', -5, 'i1');
    cache.set('f', 1.5, 'i1');
    expect(cache.size()).toBe(2);
  });

  it('bounds negative entries in the shared LRU cache with their own TTL', () => {
    let now = 0;
    const cache = createGitLabProjectIdCache({
      maxEntries: 2,
      ttlMs: 5000,
      negativeTtlMs: 1000,
      now: () => now,
    });
    cache.set('a', null, 'i1');
    cache.set('b', 1, 'i1');
    now = 500;
    expect(cache.get('a')).toBeNull();
    cache.set('c', null, 'i1');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.size()).toBe(2);
    now = 1000;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBeNull();
    expect(cache.get('b')).toBeUndefined();
    now = 1500;
    expect(cache.get('c')).toBeUndefined();
  });

  it('skips negative entries when negativeTtlMs is not positive', () => {
    const cache = createGitLabProjectIdCache({ negativeTtlMs: -1 });
    cache.set('a', null, 'i1');
    expect(cache.size()).toBe(0);
    expect(cache.get('a')).toBeUndefined();
  });

  it('does not overwrite an unexpired positive entry with a negative one', () => {
    let now = 0;
    const cache = createGitLabProjectIdCache({
      ttlMs: 5000,
      negativeTtlMs: 1000,
      now: () => now,
    });
    cache.set('key', 4242, integrationId);
    now = 100;
    cache.set('key', null, integrationId);
    expect(cache.get('key')).toBe(4242);
    now = 5000;
    cache.set('key', null, integrationId);
    expect(cache.get('key')).toBeNull();
  });

  it('invalidates positive and negative entries by integration and clears all entries', () => {
    const cache = createGitLabProjectIdCache();
    cache.set('a', 1, 'i1');
    cache.set('b', null, 'i1');
    cache.set('c', null, 'i2');
    cache.invalidateIntegration('i1');
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBeNull();
    cache.clear();
    expect(cache.size()).toBe(0);
    expect(cache.get('c')).toBeUndefined();
  });

  it('invalidates cached project IDs when project candidates disappear', async () => {
    const fetchMock = vi.fn(async () => projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    let hasCandidates = true;
    const { dependencies } = createCodeReviewDependencies({
      hasProjectCredentialCandidates: vi.fn(async () => hasCandidates),
    });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await resolveGitLabRuntimeToken(params, dependencies);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    hasCandidates = false;
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'no_project_token',
    });

    hasCandidates = true;
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toMatchObject({
      success: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached project IDs when the integration credential requires reconnection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const cache = createGitLabProjectIdCache();
    let integrationStatus: 'available' | 'reconnect_required' = 'available';
    const { dependencies } = createCodeReviewDependencies({
      projectIdCache: cache,
      getIntegrationStatus: () => integrationStatus,
    });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await resolveGitLabRuntimeToken(params, dependencies);
    expect(cache.size()).toBe(1);

    integrationStatus = 'reconnect_required';
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'no_token',
    });
    expect(cache.size()).toBe(0);
  });

  it('forwards the canonical authorized integration snapshot with passthrough metadata to every code-review read step', async () => {
    const fetchMock = vi.fn(async () => projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const forgeGrant = { grant_id: 'grant-1' };
    const hasCandidates = vi.fn(
      async (_actor: unknown, _integrationId: string, _authorizedIntegration?: unknown) => true
    );
    const { dependencies } = createCodeReviewDependencies({
      hasProjectCredentialCandidates: hasCandidates,
    });
    dependencies.lookupService.findAuthorizedGitLabIntegrations.mockResolvedValue({
      success: true,
      integrations: [
        {
          integrationId,
          integrationType: 'oauth',
          accountId: '42',
          accountLogin: 'octocat',
          metadata: { gitlab_instance_url: instanceUrl, uts_forge_grant: forgeGrant },
        },
      ],
    });

    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
        dependencies
      )
    ).resolves.toMatchObject({ success: true });

    const expected = {
      integrationId,
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: { gitlab_instance_url: instanceUrl, uts_forge_grant: forgeGrant },
    };
    expect(hasCandidates).toHaveBeenCalledTimes(1);
    expect(hasCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      integrationId,
      expected
    );
    const candidateSnapshot = hasCandidates.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(Object.keys(candidateSnapshot).sort()).toEqual([
      'accountId',
      'accountLogin',
      'integrationId',
      'integrationType',
      'metadata',
    ]);
    expect(candidateSnapshot).not.toHaveProperty('instanceUrl');
    expect(candidateSnapshot).not.toHaveProperty('projectPath');

    const calls = dependencies.credentialResolver.getCredential.mock.calls as unknown as Array<
      [
        unknown,
        { credential: string },
        unknown,
        { authorizedIntegration?: Record<string, unknown> },
      ]
    >;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1].credential).toBe('integration');
    expect(calls[0]?.[3].authorizedIntegration).toEqual(expected);
    expect(calls[1]?.[1].credential).toBe('project-exact');
    expect(calls[1]?.[3].authorizedIntegration).toEqual(expected);
    expect(Object.keys(calls[0]?.[3].authorizedIntegration ?? {}).sort()).toEqual([
      'accountId',
      'accountLogin',
      'integrationId',
      'integrationType',
      'metadata',
    ]);
  });

  it('forwards the canonical authorized integration snapshot on the non-code-review path without the lookup envelope', async () => {
    const credentialResolver = {
      getCredential: vi.fn().mockResolvedValue({
        status: 'available',
        token: 'encrypted-oauth-token',
        instanceUrl,
        glabIsOAuth2: true,
        integrationId,
        credentialId,
        credentialVersion: 4,
        source: { type: 'integration' },
      }),
    };
    const lookupService = {
      findGitLabIntegration: vi.fn().mockResolvedValue({
        success: true,
        integrationId,
        integrationType: 'oauth',
        accountId: '42',
        accountLogin: 'octocat',
        metadata: { gitlab_instance_url: instanceUrl, uts_forge_grant: { grant_id: 'grant-1' } },
      }),
      findAuthorizedGitLabIntegrations: vi.fn(),
    };

    await expect(
      resolveGitLabRuntimeToken({ userId: 'user-1' }, { lookupService, credentialResolver })
    ).resolves.toMatchObject({ success: true });

    expect(lookupService.findGitLabIntegration).toHaveBeenCalledTimes(1);
    expect(lookupService.findAuthorizedGitLabIntegrations).not.toHaveBeenCalled();
    const options = credentialResolver.getCredential.mock.calls[0]?.[3] as {
      authorizedIntegration?: Record<string, unknown>;
    };
    expect(options.authorizedIntegration).toEqual({
      integrationId,
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: { gitlab_instance_url: instanceUrl, uts_forge_grant: { grant_id: 'grant-1' } },
    });
    expect(Object.keys(options.authorizedIntegration ?? {}).sort()).toEqual([
      'accountId',
      'accountLogin',
      'integrationId',
      'integrationType',
      'metadata',
    ]);
    expect(options.authorizedIntegration).not.toHaveProperty('success');
  });

  it('invalidates the default cache through the exported integration invalidator', async () => {
    const fetchMock = vi.fn(async () => projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const { dependencies } = createCodeReviewDependencies();
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await resolveGitLabRuntimeToken(params, dependencies);
    await resolveGitLabRuntimeToken(params, dependencies);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    invalidateGitLabProjectIdCacheForIntegration(integrationId);
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toMatchObject({
      success: true,
      source: { type: 'project', projectId: 4242 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent project-ID cache misses for the same key into one upstream lookup', async () => {
    const response = deferred<Response>();
    const fetchMock = vi.fn(() => response.promise);
    vi.stubGlobal('fetch', fetchMock);
    const cache = createGitLabProjectIdCache();
    const { dependencies } = createCodeReviewDependencies({ projectIdCache: cache });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    const first = resolveGitLabRuntimeToken(params, dependencies);
    const second = resolveGitLabRuntimeToken(params, dependencies);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    response.resolve(projectIdentityResponse(4242));

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({
        success: true,
        source: expect.objectContaining({ type: 'project', projectId: 4242 }),
      }),
      expect.objectContaining({
        success: true,
        source: expect.objectContaining({ type: 'project', projectId: 4242 }),
      }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cache.size()).toBe(1);
  });

  it('keeps single-flight loads isolated by cache key and bounds in-flight entries', async () => {
    const cache = createGitLabProjectIdCache({ maxEntries: 2 });
    const gate = deferred<number | null>();
    const sharedLoader = vi.fn(() => gate.promise);
    const first = cache.getOrLoad!('key-a', 'i1', sharedLoader);
    const second = cache.getOrLoad!('key-a', 'i1', sharedLoader);
    expect(sharedLoader).toHaveBeenCalledTimes(1);

    const isolatedLoader = vi.fn(async () => 22);
    await expect(cache.getOrLoad!('key-b', 'i2', isolatedLoader)).resolves.toBe(22);
    expect(isolatedLoader).toHaveBeenCalledTimes(1);
    gate.resolve(11);
    await expect(Promise.all([first, second])).resolves.toEqual([11, 11]);
    expect(cache.get('key-a')).toBe(11);
    expect(cache.get('key-b')).toBe(22);
  });

  it('does not let invalidated or cleared in-flight loads repopulate the cache', async () => {
    const cache = createGitLabProjectIdCache();
    const invalidatedGate = deferred<number | null>();
    const invalidated = cache.getOrLoad!('invalidated', 'i1', () => invalidatedGate.promise);
    cache.invalidateIntegration('i1');
    invalidatedGate.resolve(7);
    await expect(invalidated).resolves.toBe(7);
    expect(cache.get('invalidated')).toBeUndefined();
    expect(cache.size()).toBe(0);

    const clearedGate = deferred<number | null>();
    const cleared = cache.getOrLoad!('cleared', 'i1', () => clearedGate.promise);
    cache.clear();
    clearedGate.resolve(8);
    await expect(cleared).resolves.toBe(8);
    expect(cache.get('cleared')).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it('respects negativeTtlMs <= 0 for single-flight loads', async () => {
    const cache = createGitLabProjectIdCache({ negativeTtlMs: 0 });
    const firstLoader = vi.fn(async () => null);
    await expect(cache.getOrLoad!('key', 'i1', firstLoader)).resolves.toBeNull();
    expect(cache.size()).toBe(0);
    const secondLoader = vi.fn(async () => null);
    await expect(cache.getOrLoad!('key', 'i1', secondLoader)).resolves.toBeNull();
    expect(firstLoader).toHaveBeenCalledTimes(1);
    expect(secondLoader).toHaveBeenCalledTimes(1);
  });

  it('batches project candidate checks across code-review integrations', async () => {
    const secondIntegrationId = 'second-integration-id';
    const fetchMock = vi.fn(async () => projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const hasProjectCredentialCandidates = vi.fn(async () => true);
    const findProjectCredentialCandidateIntegrationIds = vi.fn(
      async (_actor: unknown, _ids: string[], _integrations?: unknown) => [integrationId]
    );
    const { dependencies } = createCodeReviewDependencies({
      hasProjectCredentialCandidates,
      findProjectCredentialCandidateIntegrationIds,
    });
    dependencies.lookupService.findAuthorizedGitLabIntegrations.mockResolvedValue({
      success: true,
      integrations: [
        {
          integrationId,
          integrationType: 'oauth',
          accountId: '42',
          accountLogin: 'octocat',
          metadata: { gitlab_instance_url: instanceUrl },
        },
        {
          integrationId: secondIntegrationId,
          integrationType: 'oauth',
          accountId: '43',
          accountLogin: 'other',
          metadata: { gitlab_instance_url: instanceUrl },
        },
      ],
    });

    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' },
        dependencies
      )
    ).resolves.toMatchObject({ success: true, integrationId });

    expect(findProjectCredentialCandidateIntegrationIds).toHaveBeenCalledTimes(1);
    expect(findProjectCredentialCandidateIntegrationIds).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      [integrationId, secondIntegrationId],
      [
        {
          integrationId,
          integrationType: 'oauth',
          accountId: '42',
          accountLogin: 'octocat',
          metadata: { gitlab_instance_url: instanceUrl },
        },
        {
          integrationId: secondIntegrationId,
          integrationType: 'oauth',
          accountId: '43',
          accountLogin: 'other',
          metadata: { gitlab_instance_url: instanceUrl },
        },
      ]
    );
    expect(hasProjectCredentialCandidates).not.toHaveBeenCalled();
    expect(dependencies.credentialResolver.getCredential).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached project IDs when the batched candidate lookup rules out an integration', async () => {
    const fetchMock = vi.fn(async () => projectIdentityResponse(4242));
    vi.stubGlobal('fetch', fetchMock);
    const cache = createGitLabProjectIdCache();
    let candidateIds = [integrationId];
    const { dependencies } = createCodeReviewDependencies({
      projectIdCache: cache,
      findProjectCredentialCandidateIntegrationIds: vi.fn(async () => candidateIds),
    });
    const params = { userId: 'user-1', repositoryUrl, createdOnPlatform: 'code-review' };

    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toMatchObject({
      success: true,
    });
    expect(cache.size()).toBe(1);

    candidateIds = [];
    await expect(resolveGitLabRuntimeToken(params, dependencies)).resolves.toEqual({
      success: false,
      reason: 'no_project_token',
    });
    expect(cache.size()).toBe(0);
  });
});

describe('resolveGitLabRuntimeToken combined ordinary lookup', () => {
  it('combines integration authorization and credential fetch on the ordinary path', async () => {
    const lookupService = {
      findGitLabIntegration: vi.fn(),
      findAuthorizedGitLabIntegrations: vi.fn(),
    };
    const credentialResolver = {
      getCredential: vi.fn(),
      getAuthorizedIntegrationCredential: vi.fn().mockResolvedValue({
        status: 'available',
        token: 'combined-token',
        instanceUrl,
        glabIsOAuth2: true,
        integrationId,
        credentialId,
        credentialVersion: 2,
        source: { type: 'integration' },
      }),
    };

    await expect(
      resolveGitLabRuntimeToken(
        { userId: 'user-1', orgId: 'org-1' },
        { lookupService, credentialResolver }
      )
    ).resolves.toEqual({
      success: true,
      token: 'combined-token',
      instanceUrl,
      glabIsOAuth2: true,
      integrationId,
      source: { type: 'integration', credentialId },
    });
    expect(credentialResolver.getAuthorizedIntegrationCredential).toHaveBeenCalledWith({
      userId: 'user-1',
      orgId: 'org-1',
    });
    expect(lookupService.findGitLabIntegration).not.toHaveBeenCalled();
    expect(credentialResolver.getCredential).not.toHaveBeenCalled();
  });

  it('preserves lookup and credential failure reasons without falling back', async () => {
    const lookupBase = {
      findGitLabIntegration: vi.fn(),
      findAuthorizedGitLabIntegrations: vi.fn(),
    };
    const lookupFailureCases = [
      'no_integration_found',
      'database_not_configured',
      'invalid_org_id',
    ] as const;
    for (const reason of lookupFailureCases) {
      const credentialResolver = {
        getCredential: vi.fn(),
        getAuthorizedIntegrationCredential: vi.fn().mockResolvedValue({ status: reason }),
      };
      await expect(
        resolveGitLabRuntimeToken(
          { userId: 'user-1' },
          { lookupService: lookupBase, credentialResolver }
        )
      ).resolves.toEqual({ success: false, reason });
      expect(lookupBase.findGitLabIntegration).not.toHaveBeenCalled();
    }

    const credentialFailureCases = [
      ['not_connected', 'no_token'],
      ['reconnect_required', 'no_token'],
      ['temporarily_unavailable', 'token_refresh_failed'],
      ['invalid_request', 'invalid_org_id'],
    ] as const;
    for (const [status, reason] of credentialFailureCases) {
      const credentialResolver = {
        getCredential: vi.fn(),
        getAuthorizedIntegrationCredential: vi.fn().mockResolvedValue({ status }),
      };
      await expect(
        resolveGitLabRuntimeToken(
          { userId: 'user-1' },
          { lookupService: lookupBase, credentialResolver }
        )
      ).resolves.toEqual({ success: false, reason });
      expect(lookupBase.findGitLabIntegration).not.toHaveBeenCalled();
    }
  });
});
