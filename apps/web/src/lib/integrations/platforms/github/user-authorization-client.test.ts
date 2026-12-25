import { GitHubIdentityConflictError } from '@kilocode/db/github-identity';
import {
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  internalAssertionMaxLifetimeSeconds,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { GITHUB_USER_DISCONNECT_SCOPE } from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import type * as InternalServiceTokenAudiences from '@kilocode/worker-utils/internal-service-token-audiences';
import type * as GitTokenServiceAuth from '../git-token-service-auth';
import { disconnectStoredGitHubUserAuthorization } from './user-authorization-client';

const expected = { authorizationId: null, credentialVersion: null };
const mockConfig = {
  apiUrl: 'https://git-token-service.example.com',
};
const mockGenerateBoundedInternalServiceToken = jest.fn(
  (userId: string, _options?: { audience: string; expiresIn: number }) =>
    `short-lived-user-token:${userId}`
);
const mockExistingBrowserSessionSetup = jest.fn();
const mockMintFromRequestSession = jest.fn();
const mockResourceOriginOf = jest.fn();
const mockUtsScopeEntry = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: (...args: unknown[]) => mockExistingBrowserSessionSetup(...args),
  mintFromRequestSession: (...args: unknown[]) => mockMintFromRequestSession(...args),
}));

jest.mock('@kilocode/uts-contracts', () => {
  const actual = jest.requireActual<typeof UtsContracts>('@kilocode/uts-contracts');
  return {
    ...actual,
    resourceOriginOf: (...args: unknown[]) => mockResourceOriginOf(...args),
    utsScopeEntry: (...args: unknown[]) => mockUtsScopeEntry(...args),
  };
});

jest.mock('@kilocode/worker-utils/internal-service-token-audiences', () => {
  const actual = jest.requireActual<typeof InternalServiceTokenAudiences>(
    '@kilocode/worker-utils/internal-service-token-audiences'
  );
  return {
    ...actual,
    internalAssertionMaxLifetimeSeconds: jest.fn(actual.internalAssertionMaxLifetimeSeconds),
  };
});

jest.mock('../git-token-service-auth', () => {
  const actual = jest.requireActual<typeof GitTokenServiceAuth>('../git-token-service-auth');
  return {
    gitTokenServiceAuth: (
      path: Parameters<typeof actual.gitTokenServiceAuth>[0],
      kiloUserId: string,
      organizationId?: string,
      body?: string,
      utsBearer?: string,
      options?: { unenrolledFallback?: boolean }
    ) =>
      utsBearer === undefined
        ? actual.gitTokenServiceAuth(path, kiloUserId, organizationId, body, utsBearer, options)
        : Promise.resolve({ headers: { Authorization: `Bearer ${utsBearer}` } }),
  };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get GIT_TOKEN_SERVICE_API_URL() {
    return mockConfig.apiUrl;
  },
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  TOKEN_EXPIRY: { fiveMinutes: 5 * 60 },
  generateBoundedInternalServiceToken: (
    userId: string,
    options: { audience: string; expiresIn: number }
  ) => mockGenerateBoundedInternalServiceToken(userId, options),
}));

describe('disconnectStoredGitHubUserAuthorization', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    mockConfig.apiUrl = 'https://git-token-service.example.com';
    mockGenerateBoundedInternalServiceToken.mockClear();
    mockExistingBrowserSessionSetup.mockReset();
    mockMintFromRequestSession.mockReset();
    mockResourceOriginOf.mockReset();
    mockUtsScopeEntry.mockReset();
    jest.mocked(internalAssertionMaxLifetimeSeconds).mockClear();
  });

  it('authenticates disconnect using a short-lived user-scoped token', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ disconnected: true }), { status: 200 }));

    await disconnectStoredGitHubUserAuthorization('kilo-user-1', expected);

    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('kilo-user-1', {
      audience: 'git-token-service:github-user-authorizations:disconnect',
      expiresIn: 5 * 60,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://git-token-service.example.com/internal/github-user-authorizations/disconnect',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer short-lived-user-token:kilo-user-1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(expected),
        signal: expect.any(AbortSignal),
      }
    );
  });

  it('derives the legacy disconnect assertion lifetime from the canonical contract', async () => {
    jest.mocked(internalAssertionMaxLifetimeSeconds).mockReturnValueOnce(417);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ disconnected: true }), { status: 200 }));

    await disconnectStoredGitHubUserAuthorization('kilo-user-1', expected);

    expect(internalAssertionMaxLifetimeSeconds).toHaveBeenCalledWith(
      GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE
    );
    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('kilo-user-1', {
      audience: GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
      expiresIn: 417,
    });
    expect(fetchMock).toHaveBeenCalled();
  });

  it('accepts a UTS disconnect bearer bounded by the scope registry lifetime', async () => {
    const now = Math.floor(Date.now() / 1000);
    mockExistingBrowserSessionSetup.mockReturnValue({
      environment: 'production',
      issuer: 'https://issuer.example.com',
      client: {},
    });
    mockResourceOriginOf.mockReturnValue('https://git-token-service.example.com');
    mockUtsScopeEntry.mockReturnValue({ maxLifetimeSeconds: 300 });
    mockMintFromRequestSession.mockResolvedValue({
      kind: 'issued',
      token: 'uts-disconnect-token',
      claims: { iat: now, exp: now + 300 },
    });
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ disconnected: true }), { status: 200 }));

    await disconnectStoredGitHubUserAuthorization('kilo-user-1', expected, {
      headersList: new Headers({ cookie: 'browser=fixture' }),
      scopedUtsBrowserSession: true,
      webSessionId: '00000000-0000-4000-8000-000000000001',
      utsBrowserSession: {
        handle: 'fixture-browser-handle',
        expiresAt: now + 3600,
        generation: '00000000-0000-4000-8000-000000000001',
        reservationLive: false,
        sso: null,
      },
    });

    expect(mockUtsScopeEntry).toHaveBeenCalledWith(GITHUB_USER_DISCONNECT_SCOPE);
    expect(fetchMock).toHaveBeenCalledWith(
      new URL(
        'https://git-token-service.example.com/internal/github-user-authorizations/disconnect'
      ),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer uts-disconnect-token',
        }),
      })
    );
  });

  it('refuses a UTS disconnect bearer that exceeds the scope registry lifetime', async () => {
    const now = Math.floor(Date.now() / 1000);
    mockExistingBrowserSessionSetup.mockReturnValue({
      environment: 'production',
      issuer: 'https://issuer.example.com',
      client: {},
    });
    mockResourceOriginOf.mockReturnValue('https://git-token-service.example.com');
    mockUtsScopeEntry.mockReturnValue({ maxLifetimeSeconds: 120 });
    mockMintFromRequestSession.mockResolvedValue({
      kind: 'issued',
      token: 'uts-disconnect-token',
      claims: { iat: now, exp: now + 300 },
    });
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      disconnectStoredGitHubUserAuthorization('kilo-user-1', expected, {
        headersList: new Headers({ cookie: 'browser=fixture' }),
        scopedUtsBrowserSession: true,
        webSessionId: '00000000-0000-4000-8000-000000000001',
        utsBrowserSession: {
          handle: 'fixture-browser-handle',
          expiresAt: now + 3600,
          generation: '00000000-0000-4000-8000-000000000001',
          reservationLive: false,
          sso: null,
        },
      })
    ).rejects.toThrow('GitHub authorization disconnect request failed');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a UTS disconnect bearer when the scope definition is unavailable', async () => {
    const now = Math.floor(Date.now() / 1000);
    mockExistingBrowserSessionSetup.mockReturnValue({
      environment: 'production',
      issuer: 'https://issuer.example.com',
      client: {},
    });
    mockResourceOriginOf.mockReturnValue('https://git-token-service.example.com');
    mockUtsScopeEntry.mockReturnValue(null);
    mockMintFromRequestSession.mockResolvedValue({
      kind: 'issued',
      token: 'uts-disconnect-token',
      claims: { iat: now, exp: now + 300 },
    });
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      disconnectStoredGitHubUserAuthorization('kilo-user-1', expected, {
        headersList: new Headers({ cookie: 'browser=fixture' }),
        scopedUtsBrowserSession: true,
        webSessionId: '00000000-0000-4000-8000-000000000001',
        utsBrowserSession: {
          handle: 'fixture-browser-handle',
          expiresAt: now + 3600,
          generation: '00000000-0000-4000-8000-000000000001',
          reservationLive: false,
          sso: null,
        },
      })
    ).rejects.toThrow('GitHub authorization disconnect request failed');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails without making a request when service configuration is unavailable', async () => {
    mockConfig.apiUrl = '';
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(disconnectStoredGitHubUserAuthorization('kilo-user-1', expected)).rejects.toThrow(
      'Git token service disconnect is not configured'
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sanitizes transport failures without propagating internal request details', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('internal service URL failed'));

    await expect(disconnectStoredGitHubUserAuthorization('kilo-user-1', expected)).rejects.toThrow(
      'GitHub authorization disconnect request failed'
    );
  });

  it('reports service failures without returning response bodies', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response('credential details must not propagate', {
        status: 503,
        statusText: 'Unavailable',
      })
    );

    await expect(disconnectStoredGitHubUserAuthorization('kilo-user-1', expected)).rejects.toThrow(
      'GitHub authorization disconnect failed (503)'
    );
  });

  it('reports a stale precondition as an identity conflict', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'connection_conflict' }, { status: 409 }));

    await expect(
      disconnectStoredGitHubUserAuthorization('kilo-user-1', expected)
    ).rejects.toBeInstanceOf(GitHubIdentityConflictError);
  });
});
