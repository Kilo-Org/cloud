import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';

type TrpcContextFixture = {
  user: {
    id: string;
  };
};

type ReviewConfigFixture = {
  customInstructions: string | null;
  modelSlug: string | null;
};

type RepositoriesFixture = {
  integrationInstalled: boolean;
  repositories: { id: number; name: string; fullName: string; private: boolean }[];
  syncedAt: string | null;
};

type PrepareSessionOutput = {
  kiloSessionId: string;
};

type RouteHandler = (request: NextRequest) => Promise<Response>;

const mockCreateTRPCContext = jest.fn<() => Promise<TrpcContextFixture>>();
const mockPersonalGetReviewConfig =
  jest.fn<(input: { platform: string }) => Promise<ReviewConfigFixture>>();
const mockOrganizationGetReviewConfig =
  jest.fn<(input: { organizationId: string; platform: string }) => Promise<ReviewConfigFixture>>();
const mockPersonalListGitHubRepositories =
  jest.fn<(input: { forceRefresh: boolean }) => Promise<RepositoriesFixture>>();
const mockPersonalListGitLabRepositories =
  jest.fn<(input: { forceRefresh: boolean }) => Promise<RepositoriesFixture>>();
const mockOrganizationListGitHubRepositories =
  jest.fn<
    (input: { organizationId: string; forceRefresh: boolean }) => Promise<RepositoriesFixture>
  >();
const mockOrganizationListGitLabRepositories =
  jest.fn<
    (input: { organizationId: string; forceRefresh: boolean }) => Promise<RepositoriesFixture>
  >();
const mockPersonalPrepareSession =
  jest.fn<(input: Record<string, unknown>) => Promise<PrepareSessionOutput>>();
const mockOrganizationPrepareSession =
  jest.fn<(input: Record<string, unknown>) => Promise<PrepareSessionOutput>>();
const mockRedisIncr = jest.fn<(key: string) => Promise<number>>().mockResolvedValue(1);
const mockRedisExpire = jest
  .fn<(key: string, seconds: number) => Promise<number>>()
  .mockResolvedValue(1);
const mockRedisExec = jest.fn<() => Promise<[number, number]>>().mockResolvedValue([1, 1]);

const mockCaller = {
  organizations: {
    reviewAgent: {
      getReviewConfig: mockOrganizationGetReviewConfig,
      listGitHubRepositories: mockOrganizationListGitHubRepositories,
      listGitLabRepositories: mockOrganizationListGitLabRepositories,
    },
    cloudAgentNext: {
      prepareSession: mockOrganizationPrepareSession,
    },
  },
  personalReviewAgent: {
    getReviewConfig: mockPersonalGetReviewConfig,
    listGitHubRepositories: mockPersonalListGitHubRepositories,
    listGitLabRepositories: mockPersonalListGitLabRepositories,
  },
  cloudAgentNext: {
    prepareSession: mockPersonalPrepareSession,
  },
};
const mockCreateCaller = jest.fn((_: TrpcContextFixture) => mockCaller);
const mockCreateCallerFactory = jest.fn(() => mockCreateCaller);

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: () => mockCreateTRPCContext(),
  createCallerFactory: () => mockCreateCallerFactory(),
}));

jest.mock('@/routers/root-router', () => ({
  rootRouter: {},
}));

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabledOrDevelopment: () => Promise.resolve(true),
}));

jest.mock('@kilocode/web-shared/lib/redis', () => {
  // Mirrors the multi().incr(key).expire(key, seconds).exec() chain used by the
  // production rate limiter, and exposes each command so tests can assert on it.
  const redisClient = {
    multi: () => {
      const transaction = {
        incr: (key: string) => {
          void mockRedisIncr(key);
          return transaction;
        },
        expire: (key: string, seconds: number) => {
          void mockRedisExpire(key, seconds);
          return transaction;
        },
        exec: () => mockRedisExec(),
      };
      return transaction;
    },
    incr: (key: string) => mockRedisIncr(key),
    expire: (key: string, seconds: number) => mockRedisExpire(key, seconds),
  };
  return { redisClient, getRedisClient: async () => redisClient };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/models', () => ({
  PRIMARY_DEFAULT_MODEL: 'test/primary-default-model',
}));

let getRoute: RouteHandler;
let postRoute: RouteHandler;

const USER_ID = 'user_1';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PERSONAL_KILO_SESSION_ID = 'ses_12345678901234567890123456';
const ORG_KILO_SESSION_ID = 'ses_abcdefabcdefabcdefabcdefab';

const repositories: RepositoriesFixture = {
  integrationInstalled: true,
  repositories: [{ id: 1, name: 'repo', fullName: 'owner/repo', private: false }],
  syncedAt: '2024-01-01T00:00:00Z',
};

const syncedEmptyRepositories: RepositoriesFixture = {
  integrationInstalled: true,
  repositories: [],
  syncedAt: '2024-01-01T00:00:00Z',
};

function makeRequest(params: {
  method?: 'GET' | 'POST';
  platform?: string;
  repo?: string;
  organizationId?: string;
  secFetchSite?: string | null;
  /** `null` omits the header, as a browser navigation without one would. */
  origin?: string | null;
  host?: string | null;
}): NextRequest {
  const { method = 'POST' } = params;
  const url = new URL('https://kilo.test/cloud-agent-fork/review-md');
  if (method === 'GET') {
    if (params.platform) url.searchParams.set('platform', params.platform);
    if (params.repo) url.searchParams.set('repo', params.repo);
    if (params.organizationId) url.searchParams.set('organizationId', params.organizationId);
  }

  const headers = new Headers();
  const secFetchSite = params.secFetchSite === undefined ? 'same-origin' : params.secFetchSite;
  if (secFetchSite !== null) headers.set('sec-fetch-site', secFetchSite);
  if (params.origin) headers.set('origin', params.origin);
  if (params.host !== null) headers.set('host', params.host ?? 'kilo.test');

  if (method === 'GET') {
    return new NextRequest(url.toString(), { headers });
  }

  const body = new URLSearchParams();
  if (params.platform !== undefined) body.set('platform', params.platform);
  if (params.repo !== undefined) body.set('repo', params.repo);
  if (params.organizationId !== undefined) body.set('organizationId', params.organizationId);
  headers.set('content-type', 'application/x-www-form-urlencoded');

  return new NextRequest(url.toString(), { method: 'POST', headers, body: body.toString() });
}

function getRedirectUrl(response: Response): URL {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  // This route answers with a relative Location on purpose (the dev server's
  // origin differs from the browser's), so resolve it against the request origin.
  return new URL(location ?? '', 'https://kilo.test');
}

function expectErrorRedirect(response: Response, error: string, pathname = '/code-reviews') {
  const redirectUrl = getRedirectUrl(response);
  expect(`${redirectUrl.pathname}${redirectUrl.search}`).toBe(`${pathname}?error=${error}`);
}

function expectNoMutation() {
  expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  expect(mockRedisIncr).not.toHaveBeenCalled();
  expect(mockRedisExpire).not.toHaveBeenCalled();
  expect(mockRedisExec).not.toHaveBeenCalled();
  expect(mockPersonalGetReviewConfig).not.toHaveBeenCalled();
  expect(mockOrganizationGetReviewConfig).not.toHaveBeenCalled();
  expect(mockPersonalListGitHubRepositories).not.toHaveBeenCalled();
  expect(mockPersonalListGitLabRepositories).not.toHaveBeenCalled();
  expect(mockOrganizationListGitHubRepositories).not.toHaveBeenCalled();
  expect(mockOrganizationListGitLabRepositories).not.toHaveBeenCalled();
  expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  expect(mockOrganizationPrepareSession).not.toHaveBeenCalled();
}

describe('GET /cloud-agent-fork/review-md', () => {
  beforeAll(async () => {
    ({ GET: getRoute, POST: postRoute } = await import('./route'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: USER_ID } });
    mockPersonalGetReviewConfig.mockResolvedValue({
      customInstructions: 'Follow the repository conventions.',
      modelSlug: null,
    });
    mockOrganizationGetReviewConfig.mockResolvedValue({
      customInstructions: 'Follow the repository conventions.',
      modelSlug: null,
    });
    mockPersonalListGitHubRepositories.mockResolvedValue(repositories);
    mockPersonalListGitLabRepositories.mockResolvedValue(repositories);
    mockOrganizationListGitHubRepositories.mockResolvedValue(repositories);
    mockOrganizationListGitLabRepositories.mockResolvedValue(repositories);
    mockPersonalPrepareSession.mockResolvedValue({ kiloSessionId: PERSONAL_KILO_SESSION_ID });
    mockOrganizationPrepareSession.mockResolvedValue({ kiloSessionId: ORG_KILO_SESSION_ID });
  });

  it('redirects to the personal settings path without authenticating or starting a session', async () => {
    const response = await getRoute(
      makeRequest({
        method: 'GET',
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: null,
      })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(`${getRedirectUrl(response).pathname}${getRedirectUrl(response).search}`).toBe(
      '/code-reviews'
    );
    expectNoMutation();
  });

  it('refuses an oversized conversion form without starting anything', async () => {
    const response = await postRoute(
      makeRequest({ platform: 'github', repo: `owner/${'x'.repeat(17 * 1024)}` })
    );

    expect(response.status).toBe(413);
    expectNoMutation();
  });

  it('redirects organizations to their settings path', async () => {
    const response = await getRoute(
      makeRequest({ method: 'GET', organizationId: ORG_ID, secFetchSite: 'cross-site' })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(`${getRedirectUrl(response).pathname}${getRedirectUrl(response).search}`).toBe(
      `/organizations/${ORG_ID}/code-reviews`
    );
    expectNoMutation();
  });

  it('rejects an invalid organizationId without authenticating or starting a session', async () => {
    const response = await getRoute(makeRequest({ method: 'GET', organizationId: 'not-a-uuid' }));

    expect(response.status).toBe(302);
    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });
});

describe('POST /cloud-agent-fork/review-md', () => {
  beforeAll(async () => {
    ({ GET: getRoute, POST: postRoute } = await import('./route'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: USER_ID } });
    mockPersonalGetReviewConfig.mockResolvedValue({
      customInstructions: 'Follow the repository conventions.',
      modelSlug: null,
    });
    mockOrganizationGetReviewConfig.mockResolvedValue({
      customInstructions: 'Follow the repository conventions.',
      modelSlug: null,
    });
    mockPersonalListGitHubRepositories.mockResolvedValue(repositories);
    mockPersonalListGitLabRepositories.mockResolvedValue(repositories);
    mockOrganizationListGitHubRepositories.mockResolvedValue(repositories);
    mockOrganizationListGitLabRepositories.mockResolvedValue(repositories);
    mockPersonalPrepareSession.mockResolvedValue({ kiloSessionId: PERSONAL_KILO_SESSION_ID });
    mockOrganizationPrepareSession.mockResolvedValue({ kiloSessionId: ORG_KILO_SESSION_ID });
  });

  it('redirects with conversion_rate_limited and starts no session when the rate limit is exceeded', async () => {
    mockRedisExec.mockResolvedValueOnce([31, 1]);

    const response = await postRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(response.status).toBe(303);
    expectErrorRedirect(response, 'conversion_rate_limited');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
    expect(mockPersonalListGitHubRepositories).not.toHaveBeenCalled();
  });

  it('reads the cached snapshot once for the personal GitHub allowlist', async () => {
    const response = await postRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledWith({ forceRefresh: false });
    expect(mockPersonalListGitHubRepositories).not.toHaveBeenCalledWith({ forceRefresh: true });
    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('reads the cached snapshot once for the personal GitLab allowlist', async () => {
    const response = await postRoute(makeRequest({ platform: 'gitlab', repo: 'owner/repo' }));

    expect(mockPersonalListGitLabRepositories).toHaveBeenCalledTimes(1);
    expect(mockPersonalListGitLabRepositories).toHaveBeenCalledWith({ forceRefresh: false });
    expect(mockPersonalListGitLabRepositories).not.toHaveBeenCalledWith({ forceRefresh: true });
    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('reads the cached snapshot once for the organization GitHub allowlist', async () => {
    const response = await postRoute(
      makeRequest({ platform: 'github', repo: 'owner/repo', organizationId: ORG_ID })
    );

    expect(mockOrganizationListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockOrganizationListGitHubRepositories).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      forceRefresh: false,
    });
    expect(mockOrganizationListGitHubRepositories).not.toHaveBeenCalledWith({
      organizationId: ORG_ID,
      forceRefresh: true,
    });
    expect(mockOrganizationPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('reads the cached snapshot once for the organization GitLab allowlist', async () => {
    const response = await postRoute(
      makeRequest({ platform: 'gitlab', repo: 'owner/repo', organizationId: ORG_ID })
    );

    expect(mockOrganizationListGitLabRepositories).toHaveBeenCalledTimes(1);
    expect(mockOrganizationListGitLabRepositories).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      forceRefresh: false,
    });
    expect(mockOrganizationListGitLabRepositories).not.toHaveBeenCalledWith({
      organizationId: ORG_ID,
      forceRefresh: true,
    });
    expect(mockOrganizationPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('refreshes once when the cached snapshot is empty and authorizes the reported repo', async () => {
    mockPersonalListGitHubRepositories
      .mockResolvedValueOnce(syncedEmptyRepositories)
      .mockResolvedValueOnce(repositories);

    const response = await postRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(2);
    expect(mockPersonalListGitHubRepositories).toHaveBeenNthCalledWith(1, { forceRefresh: false });
    expect(mockPersonalListGitHubRepositories).toHaveBeenNthCalledWith(2, { forceRefresh: true });
    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('refreshes once for an organization when the cached snapshot misses the repo', async () => {
    mockOrganizationListGitLabRepositories
      .mockResolvedValueOnce(syncedEmptyRepositories)
      .mockResolvedValueOnce(repositories);

    const response = await postRoute(
      makeRequest({ platform: 'gitlab', repo: 'owner/repo', organizationId: ORG_ID })
    );

    expect(mockOrganizationListGitLabRepositories).toHaveBeenCalledTimes(2);
    expect(mockOrganizationListGitLabRepositories).toHaveBeenNthCalledWith(1, {
      organizationId: ORG_ID,
      forceRefresh: false,
    });
    expect(mockOrganizationListGitLabRepositories).toHaveBeenNthCalledWith(2, {
      organizationId: ORG_ID,
      forceRefresh: true,
    });
    expect(mockOrganizationPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('rejects without a refresh when no integration is installed', async () => {
    mockPersonalListGitHubRepositories.mockResolvedValue({
      ...syncedEmptyRepositories,
      integrationInstalled: false,
    });

    const response = await postRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledWith({ forceRefresh: false });
    expectErrorRedirect(response, 'repository_not_allowed');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('does not ask the environment picker for a choice, because this page has no picker', async () => {
    await postRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));
    await postRoute(
      makeRequest({ platform: 'github', repo: 'owner/repo', organizationId: ORG_ID })
    );

    const personal = mockPersonalPrepareSession.mock.calls[0]?.[0];
    const organization = mockOrganizationPrepareSession.mock.calls[0]?.[0];
    expect(personal).toBeDefined();
    expect(organization).toBeDefined();
    expect(personal).not.toHaveProperty('requireEnvironmentChoice');
    expect(organization).not.toHaveProperty('requireEnvironmentChoice');
  });

  it('still rejects a repository the provider does not report', async () => {
    mockPersonalListGitHubRepositories.mockResolvedValue(syncedEmptyRepositories);

    const response = await postRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(2);
    expectErrorRedirect(response, 'repository_not_allowed');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('redirects signed-out submissions to sign in and back to the settings path', async () => {
    mockCreateTRPCContext.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'not signed in' })
    );

    const response = await postRoute(
      makeRequest({ platform: 'github', repo: 'owner/repo', organizationId: ORG_ID })
    );
    const redirectUrl = getRedirectUrl(response);

    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(redirectUrl.pathname).toBe('/users/sign_in');
    expect(redirectUrl.searchParams.get('callbackPath')).toBe(
      `/organizations/${ORG_ID}/code-reviews`
    );
    expect(mockPersonalGetReviewConfig).not.toHaveBeenCalled();
    expect(mockPersonalListGitHubRepositories).not.toHaveBeenCalled();
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
    expect(mockOrganizationPrepareSession).not.toHaveBeenCalled();
  });

  it.each(['none', 'same-site', 'cross-site'] as const)(
    'refuses a %s Sec-Fetch-Site submission before parsing the body or authenticating',
    async secFetchSite => {
      const request = makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite,
        origin: 'https://kilo.test',
        host: 'kilo.test',
      });
      const formDataSpy = jest.spyOn(request, 'formData');

      const response = await postRoute(request);

      expect(response.status).toBe(303);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expectErrorRedirect(response, 'invalid_conversion_request');
      expect(formDataSpy).not.toHaveBeenCalled();
      expectNoMutation();
    }
  );

  it('refuses a Sec-Fetch-Site none submission without Origin before parsing the body', async () => {
    const request = makeRequest({
      platform: 'github',
      repo: 'owner/repo',
      secFetchSite: 'none',
      origin: null,
      host: 'kilo.test',
    });
    const formDataSpy = jest.spyOn(request, 'formData');

    const response = await postRoute(request);

    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expectErrorRedirect(response, 'invalid_conversion_request');
    expect(formDataSpy).not.toHaveBeenCalled();
    expectNoMutation();
  });

  it('refuses a request that carries neither Origin nor Sec-Fetch-Site', async () => {
    const response = await postRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: null,
        origin: null,
      })
    );

    expect(response.status).toBe(303);
    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });

  it('accepts an Origin that names the addressed host', async () => {
    const response = await postRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: null,
        origin: 'https://kilo.test',
        host: 'kilo.test',
      })
    );

    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('accepts Sec-Fetch-Site same-origin when Origin is absent', async () => {
    const response = await postRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: null,
      })
    );

    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('refuses an Origin that names another host', async () => {
    const response = await postRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: 'https://other.test',
        host: 'kilo.test',
      })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });

  it('refuses an opaque Origin even when Sec-Fetch-Site reports this origin', async () => {
    const response = await postRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: 'null',
        host: 'kilo.test',
      })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });

  it('refuses an Origin when the request names no addressed host', async () => {
    const response = await postRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: 'https://kilo.test',
        host: null,
      })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });

  it('rejects invalid form fields without authenticating or starting a session', async () => {
    const response = await postRoute(makeRequest({ platform: 'github', repo: 'not-a-repo' }));

    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });

  it('rejects a nested three-segment repository path for GitHub', async () => {
    const response = await postRoute(
      makeRequest({ platform: 'github', repo: 'group/subgroup/repo' })
    );

    expect(response.status).toBe(303);
    expectErrorRedirect(response, 'invalid_conversion_request');
    expectNoMutation();
  });

  it.each(['owner/..', '../repo', 'group/../repo', 'group/./repo'])(
    'rejects dot segments in %s',
    async repo => {
      for (const platform of ['github', 'gitlab'] as const) {
        const response = await postRoute(makeRequest({ platform, repo }));

        expect(response.status).toBe(303);
        expectErrorRedirect(response, 'invalid_conversion_request');
      }
      expectNoMutation();
    }
  );

  it('accepts a nested three-segment repository path for GitLab', async () => {
    mockPersonalListGitLabRepositories.mockResolvedValue({
      ...repositories,
      repositories: [
        ...repositories.repositories,
        { id: 2, name: 'repo', fullName: 'group/subgroup/repo', private: false },
      ],
    });

    const response = await postRoute(
      makeRequest({ platform: 'gitlab', repo: 'group/subgroup/repo' })
    );

    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });
});
