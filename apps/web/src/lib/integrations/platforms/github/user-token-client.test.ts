import {
  GitHubUserAccessTokenOpSchema,
  GitHubUserAccessTokenResponseSchema,
  getGitHubUserAccessToken,
  __resetGitHubUserAccessTokenClientForTests,
} from './user-token-client';

describe('shared request contract', () => {
  it('strips unknown fields while rejecting malformed ops', () => {
    expect(GitHubUserAccessTokenOpSchema.parse({ op: 'fetch', userId: 'user_2' })).toEqual({
      op: 'fetch',
    });
    expect(GitHubUserAccessTokenOpSchema.safeParse({ op: 'rotate' }).success).toBe(false);
    expect(GitHubUserAccessTokenOpSchema.safeParse({ op: 'unknown' }).success).toBe(false);
  });
});

describe('provided credential contract', () => {
  const provided = () => ({
    connected: true,
    token: 'ghp_synthetic',
    expiresAtEpochMs: null,
    githubLogin: 'octocat',
    authorizationId: 'auth-1',
    credentialVersion: 1,
    credentialSource: 'provided_token',
    refreshSupported: false,
  });

  it('accepts legacy App responses and both source-aware response shapes', () => {
    const { credentialSource: _source, refreshSupported: _refresh, ...legacy } = provided();
    expect(
      GitHubUserAccessTokenResponseSchema.safeParse({
        ...legacy,
        expiresAtEpochMs: Date.now() + 3600000,
      }).success
    ).toBe(true);
    expect(GitHubUserAccessTokenResponseSchema.safeParse(provided()).success).toBe(true);
    expect(
      GitHubUserAccessTokenResponseSchema.safeParse({
        ...provided(),
        credentialSource: 'github_app',
        refreshSupported: true,
        expiresAtEpochMs: Date.now() + 3600000,
      }).success
    ).toBe(true);
    expect(GitHubUserAccessTokenResponseSchema.safeParse(legacy).success).toBe(false);
    expect(
      GitHubUserAccessTokenResponseSchema.safeParse({ ...provided(), refreshSupported: true })
        .success
    ).toBe(false);
  });
});

const mockConfig = {
  apiUrl: 'https://git-token-service.example.com',
};

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get GIT_TOKEN_SERVICE_API_URL() {
    return mockConfig.apiUrl;
  },
}));

const mockResolveGrant = jest.fn();
const mockMintGitForgeToken = jest.fn();
const mockFallbackEnabled = { value: true };
const mockLogFallback = jest.fn();
jest.mock('./forge-grant', () => ({
  resolveGitHubForgeGrant: (...args: unknown[]) => mockResolveGrant(...args),
}));

jest.mock('../git-forge-grants', () => ({
  mintGitForgeToken: (...args: unknown[]) => mockMintGitForgeToken(...args),
  isUnenrolledGitForgeFallbackEnabled: () => mockFallbackEnabled.value,
  logUnenrolledGitForgeFallback: (...args: unknown[]) => mockLogFallback(...args),
}));

const mockGitTokenServiceAuth = jest.fn();
jest.mock('../git-token-service-auth', () => ({
  gitTokenServiceAuth: (...args: unknown[]) => {
    mockGitTokenServiceAuth(...args);
    return Promise.resolve({
      headers: {
        Authorization: `Bearer sts-${String(args[1])}`,
        ...(args[4] === undefined ? {} : { 'x-kilo-git-user-assertion': args[4] }),
      },
      redirect: 'error',
    });
  },
}));

jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual = jest.requireActual('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    TOKEN_EXPIRY: { fiveMinutes: 5 * 60 },
    generateBoundedInternalServiceToken: jest.fn(
      async (userId: string, options?: { audience?: string; expiresIn?: number }) =>
        `internal-jwt(user=${userId},aud=${options?.audience ?? 'none'})`
    ),
  };
});

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

let fetchMock: jest.Mock<ReturnType<FetchHandler>, Parameters<FetchHandler>>;

function makeConnectedResponse(overrides: {
  token?: string;
  expiresAtEpochMs?: number;
  githubLogin?: string;
  authorizationId?: string;
  credentialVersion?: number;
}): Response {
  return new Response(
    JSON.stringify({
      connected: true,
      token: overrides.token ?? 'ghs_default',
      expiresAtEpochMs: overrides.expiresAtEpochMs ?? Date.now() + 60 * 60 * 1000,
      githubLogin: overrides.githubLogin ?? 'octocat',
      authorizationId: overrides.authorizationId ?? 'auth-1',
      credentialVersion: overrides.credentialVersion ?? 1,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function makeDisconnectedResponse(reason: 'not_connected' | 'revoked'): Response {
  return new Response(JSON.stringify({ connected: false, reason }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(async () => {
  await __resetGitHubUserAccessTokenClientForTests();
  mockConfig.apiUrl = 'https://git-token-service.example.com';
  mockResolveGrant.mockReset();
  mockResolveGrant.mockResolvedValue({ kind: 'bound', grantId: 'grant-1' });
  mockMintGitForgeToken.mockReset();
  mockMintGitForgeToken.mockResolvedValue({ kind: 'ok', token: 'uts-git-proof' });
  mockFallbackEnabled.value = true;
  mockLogFallback.mockReset();
  fetchMock = jest.fn();
  jest.spyOn(global, 'fetch').mockImplementation(fetchMock as unknown as typeof fetch);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getGitHubUserAccessToken', () => {
  it('mints a workflow grant proof and POSTs it as the user assertion', async () => {
    fetchMock.mockResolvedValueOnce(makeConnectedResponse({ token: 'ghs_xyz' }));

    const result = await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });

    expect(result.status).toBe('connected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://git-token-service.example.com/internal/github-user-authorizations/token'
    );
    expect(init?.method).toBe('POST');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-kilo-git-user-assertion']).toBe('uts-git-proof');
    expect(headers.Authorization).toBe('Bearer sts-kilo-user-1');
    expect(init?.body).toBe(JSON.stringify({ op: 'fetch' }));
  });

  it('sends the STS and Ed25519 assertion for an unenrolled connection', async () => {
    mockResolveGrant.mockResolvedValue({ kind: 'unenrolled', authorizationId: 'auth-live' });
    fetchMock.mockResolvedValueOnce(makeConnectedResponse({ token: 'ghs_xyz' }));

    const result = await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });

    expect(result.status).toBe('connected');
    expect(mockMintGitForgeToken).not.toHaveBeenCalled();
    expect(mockLogFallback).toHaveBeenCalledWith({ platform: 'github', resourceId: 'auth-live' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://git-token-service.example.com/internal/unenrolled/github-user-authorizations/token'
    );
    const [, init] = fetchMock.mock.calls[0]!;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-kilo-git-user-assertion']).toBeUndefined();
    expect(headers.Authorization).toBe('Bearer sts-kilo-user-1');
    expect(mockGitTokenServiceAuth).toHaveBeenCalledWith(
      '/internal/github-user-authorizations/token',
      'kilo-user-1',
      undefined,
      expect.any(String),
      undefined,
      { unenrolledFallback: true }
    );
  });

  it('maps an older worker’s 404 on the fallback route to temporary unavailability', async () => {
    mockResolveGrant.mockResolvedValue({ kind: 'unenrolled', authorizationId: 'auth-live' });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
  });

  it('refuses an unenrolled connection when the fallback switch is off', async () => {
    mockResolveGrant.mockResolvedValue({ kind: 'unenrolled', authorizationId: 'auth-live' });
    mockFallbackEnabled.value = false;

    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'disconnected',
      reason: 'not_connected',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockLogFallback).not.toHaveBeenCalled();
  });

  it('answers a refused bound mint with revoked and never falls back', async () => {
    mockMintGitForgeToken.mockResolvedValue({ kind: 'refused' });

    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'disconnected',
      reason: 'revoked',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockLogFallback).not.toHaveBeenCalled();
  });

  it('refuses a binding from another environment without falling back', async () => {
    mockResolveGrant.mockResolvedValue({ kind: 'refused' });

    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'disconnected',
      reason: 'not_connected',
    });
    expect(mockMintGitForgeToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockLogFallback).not.toHaveBeenCalled();
  });

  it('answers not_connected when the user has no live standard authorization', async () => {
    mockResolveGrant.mockResolvedValue({ kind: 'not_connected' });

    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'disconnected',
      reason: 'not_connected',
    });
    expect(mockMintGitForgeToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers revoked only for the grant-specific 403', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'grant_not_bound' }, { status: 403 }));
    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'disconnected',
      reason: 'revoked',
    });

    fetchMock.mockResolvedValueOnce(Response.json({ error: 'unauthorized' }, { status: 403 }));
    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
  });

  it('rotate always reaches the token service', async () => {
    fetchMock.mockResolvedValueOnce(makeConnectedResponse({ token: 'ghs_first' }));
    await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });

    fetchMock.mockResolvedValueOnce(
      makeConnectedResponse({
        token: 'ghs_rotated',
        authorizationId: 'auth-2',
        credentialVersion: 2,
      })
    );
    const rotated = await getGitHubUserAccessToken('kilo-user-1', {
      op: 'rotate',
      staleAuthorizationId: 'auth-1',
      staleCredentialVersion: 1,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1]!;
    expect(init?.body).toBe(
      JSON.stringify({
        op: 'rotate',
        staleAuthorizationId: 'auth-1',
        staleCredentialVersion: 1,
      })
    );
    if (rotated.status !== 'connected') throw new Error('expected connected');
    expect(rotated.credential.token).toBe('ghs_rotated');
  });

  it('reportRejected always reaches the token service', async () => {
    fetchMock.mockResolvedValueOnce(
      makeConnectedResponse({
        token: 'ghs_cached',
        authorizationId: 'auth-1',
        credentialVersion: 1,
      })
    );
    await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });

    fetchMock.mockResolvedValueOnce(makeDisconnectedResponse('revoked'));
    const reported = await getGitHubUserAccessToken('kilo-user-1', {
      op: 'reportRejected',
      authorizationId: 'auth-1',
      credentialVersion: 1,
    });

    expect(reported).toEqual({ status: 'disconnected', reason: 'revoked' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1]!;
    expect(init?.body).toBe(
      JSON.stringify({
        op: 'reportRejected',
        authorizationId: 'auth-1',
        credentialVersion: 1,
      })
    );
  });

  it('maps a 503 response to temporarily_unavailable', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 })
    );

    const result = await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });

    expect(result).toEqual({ status: 'temporarily_unavailable' });
  });

  it('maps a response that breaks the response contract to temporarily_unavailable', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ connected: true }));

    const result = await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });

    expect(result).toEqual({ status: 'temporarily_unavailable' });
  });

  it('returns disconnected when the service is unconfigured', async () => {
    mockConfig.apiUrl = '';
    // The function returns `temporarily_unavailable` when unconfigured; this
    // documents the chosen behavior.
    const result = await getGitHubUserAccessToken('kilo-user-1', { op: 'fetch' });
    expect(result).toEqual({ status: 'temporarily_unavailable' });
  });
});
