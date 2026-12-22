import {
  fetchGitLabCredential,
  GitLabCredentialBrokerResultSchema,
} from './credential-broker-client';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import { gitLabForgeBearer } from './forge-grant';

const mockConfig = { apiUrl: 'https://git-token-service.example.com' };
const mockGenerateBoundedInternalServiceToken = jest.fn(
  (userId: string, _options: { expiresIn: number; audience: string; organizationId?: string }) =>
    `broker-token:${userId}`
);

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get GIT_TOKEN_SERVICE_API_URL() {
    return mockConfig.apiUrl;
  },
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  TOKEN_EXPIRY: { fiveMinutes: 5 * 60 },
  generateBoundedInternalServiceToken: (
    userId: string,
    options: { expiresIn: number; audience: string; organizationId?: string }
  ) => mockGenerateBoundedInternalServiceToken(userId, options),
}));

jest.mock('./forge-grant', () => ({
  gitLabForgeBearer: jest.fn(async (actor: unknown) => ({
    kind: 'token',
    token: 'uts-fixture-token',
    actor,
  })),
}));

// The sender resolution is covered by the wire suites; here it only has to produce the
// bounded legacy credential the assertions below already mock.
jest.mock('../git-token-service-auth', () => ({
  gitTokenServiceAuth: jest.fn(async (_path: string, userId: string, organizationId?: string) => ({
    headers: {
      Authorization: `Bearer ${mockGenerateBoundedInternalServiceToken(userId, {
        expiresIn: 300,
        audience: 'git-token-service:gitlab-credentials',
        organizationId,
      })}`,
    },
  })),
}));

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
}

describe('fetchGitLabCredential', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    mockConfig.apiUrl = 'https://git-token-service.example.com';
    mockGenerateBoundedInternalServiceToken.mockClear();
    jest.mocked(gitTokenServiceAuth).mockClear();
    jest.mocked(gitLabForgeBearer).mockClear();
  });

  it('uses a purpose-bound actor token and posts the strict integration selector', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        status: 'available',
        token: 'glpat-integration-token',
        instanceUrl: 'https://gitlab.example.com',
        glabIsOAuth2: false,
      })
    );
    const result = await fetchGitLabCredential(
      { userId: 'user-1', organizationId: '11111111-1111-4111-8111-111111111111' },
      { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
    );

    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('user-1', {
      expiresIn: 5 * 60,
      audience: 'git-token-service:gitlab-credentials',
      organizationId: '11111111-1111-4111-8111-111111111111',
    });
    expect(result).toEqual({
      status: 'available',
      token: 'glpat-integration-token',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: false,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://git-token-service.example.com/internal/gitlab/credentials',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer broker-token:user-1',
          'Content-Type': 'application/json',
          'x-kilo-include-credential-identity': '1',
        },
        body: JSON.stringify({
          credential: 'integration',
          integrationId: '22222222-2222-4222-8222-222222222222',
        }),
        redirect: 'error',
        signal: expect.anything(),
      })
    );
  });

  it('posts only the exact requested project selector', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ status: 'not_connected' }));

    await fetchGitLabCredential(
      { userId: 'user-1' },
      {
        credential: 'project-exact',
        integrationId: '22222222-2222-4222-8222-222222222222',
        projectId: '42',
      }
    );

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      credential: 'project-exact',
      integrationId: '22222222-2222-4222-8222-222222222222',
      projectId: '42',
    });
  });

  it('routes the unenrolled project read through the prefixed fallback path', async () => {
    jest.mocked(gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ status: 'not_connected' }));

    await fetchGitLabCredential(
      { userId: 'user-1' },
      {
        credential: 'project-exact',
        integrationId: '22222222-2222-4222-8222-222222222222',
        projectId: '42',
      }
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://git-token-service.example.com/internal/unenrolled/gitlab/credentials'
    );
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-kilo-gitlab-unenrolled-fallback')
    ).toBeNull();
  });

  it('sends a signed enrollment intent on the canonical route', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ status: 'not_connected' }));
    const selector = {
      credential: 'project-exact' as const,
      integrationId: '123e4567-e89b-12d3-a456-426614174000',
      projectId: '42',
    };

    await fetchGitLabCredential({ userId: 'user-1' }, selector, 'enrollment');

    expect(gitLabForgeBearer).not.toHaveBeenCalled();
    expect(gitTokenServiceAuth).toHaveBeenCalledWith(
      '/internal/gitlab/credentials',
      'user-1',
      undefined,
      JSON.stringify(selector),
      undefined,
      { unenrolledFallback: false, enrollment: true }
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://git-token-service.example.com/internal/gitlab/credentials'
    );
  });

  it('maps an older worker’s 404 on the fallback route to temporary unavailability', async () => {
    jest.mocked(gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(null, { status: 404 }));

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        {
          credential: 'project-exact',
          integrationId: '22222222-2222-4222-8222-222222222222',
          projectId: '42',
        }
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
  });

  it('fails closed when service configuration is unavailable', async () => {
    mockConfig.apiUrl = '';
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['an extra response field', jsonResponse({ status: 'not_connected', detail: 'secret' })],
    [
      'an oversized response',
      jsonResponse(
        { status: 'temporarily_unavailable' },
        { headers: { 'Content-Length': '65536' } }
      ),
    ],
    ['a non-JSON response', new Response('unavailable', { status: 200 })],
  ])('maps %s to temporary unavailability', async (_name, response) => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(response);

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
  });

  it('retries transient temporarily_unavailable responses and succeeds when a retry recovers', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ status: 'temporarily_unavailable' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'available',
          token: 'recovered-token',
          instanceUrl: 'https://gitlab.example.com',
          glabIsOAuth2: false,
          credentialId: '33333333-3333-4333-8333-333333333333',
          credentialVersion: 4,
        })
      );

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'recovered-token',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: false,
      credentialId: '33333333-3333-4333-8333-333333333333',
      credentialVersion: 4,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries transient bearer unavailability on project-exact runtime reads', async () => {
    const bearerMock = jest.mocked(gitLabForgeBearer);
    bearerMock.mockClear();
    bearerMock.mockResolvedValueOnce({ kind: 'unavailable' }).mockResolvedValueOnce({
      kind: 'token',
      token: 'uts-fixture-token',
      actor: { userId: 'user-1' },
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        status: 'available',
        token: 'project-token',
        instanceUrl: 'https://gitlab.example.com',
        glabIsOAuth2: false,
      })
    );

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        {
          credential: 'project-exact',
          integrationId: '22222222-2222-4222-8222-222222222222',
          projectId: '42',
        }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'project-token',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: false,
    });
    expect(bearerMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry redirect or local auth-signing throws', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockRejectedValueOnce(
        new TypeError('fetch failed', { cause: new TypeError('unexpected redirect') })
      );

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const authModule = jest.requireMock<{ gitTokenServiceAuth: jest.Mock }>(
      '../git-token-service-auth'
    );
    authModule.gitTokenServiceAuth.mockRejectedValueOnce(new Error('missing signing key'));
    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails fast on 429 when Retry-After exceeds the retry budget and retries when within budget', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'available',
          token: 'after-429',
          instanceUrl: 'https://gitlab.example.com',
          glabIsOAuth2: false,
        })
      );

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'after-429',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('uses a pre-resolved forge bearer without minting another', async () => {
    const bearerMock = jest.mocked(gitLabForgeBearer);
    bearerMock.mockClear();
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        status: 'available',
        token: 'project-token',
        instanceUrl: 'https://gitlab.example.com',
        glabIsOAuth2: false,
      })
    );

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        {
          credential: 'project-exact',
          integrationId: '22222222-2222-4222-8222-222222222222',
          projectId: '42',
        },
        'runtime',
        undefined,
        { kind: 'token', token: 'resolved-proof', actor: { userId: 'user-1' } }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'project-token',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: false,
    });
    expect(bearerMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry after the caller signal aborts', async () => {
    const controller = new AbortController();
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });

    await expect(
      fetchGitLabCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: '22222222-2222-4222-8222-222222222222' },
        'runtime',
        controller.signal
      )
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('GitLabCredentialBrokerResultSchema', () => {
  it.each([
    'invalid_request',
    'not_connected',
    'reconnect_required',
    'temporarily_unavailable',
  ] as const)('accepts the strict %s result', status => {
    expect(GitLabCredentialBrokerResultSchema.parse({ status })).toEqual({ status });
  });
});
