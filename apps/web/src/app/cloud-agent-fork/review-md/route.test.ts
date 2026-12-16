import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextRequest } from 'next/server';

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

type RouteGet = (request: NextRequest) => Promise<Response>;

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
  const redisClient = {
    incr: () => Promise.resolve(1),
    expire: () => Promise.resolve(1),
  };
  return { redisClient, getRedisClient: async () => redisClient };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/models', () => ({
  PRIMARY_DEFAULT_MODEL: 'test/primary-default-model',
}));

let getRoute: RouteGet;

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
  platform?: string;
  repo?: string;
  organizationId?: string;
  secFetchSite?: string | null;
  /** `null` omits the header, as a browser navigation without one would. */
  origin?: string | null;
  host?: string;
}): NextRequest {
  const url = new URL('https://kilo.test/cloud-agent-fork/review-md');
  if (params.platform) url.searchParams.set('platform', params.platform);
  if (params.repo) url.searchParams.set('repo', params.repo);
  if (params.organizationId) url.searchParams.set('organizationId', params.organizationId);

  const headers = new Headers();
  const secFetchSite = params.secFetchSite === undefined ? 'same-origin' : params.secFetchSite;
  if (secFetchSite !== null) headers.set('sec-fetch-site', secFetchSite);
  if (params.origin) headers.set('origin', params.origin);
  if (params.host) headers.set('host', params.host);

  return new NextRequest(url.toString(), { headers });
}

function getRedirectUrl(response: Response): URL {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  // This route answers with a relative Location on purpose (the dev server's
  // origin differs from the browser's), so resolve it against the request origin.
  return new URL(location ?? '', 'https://kilo.test');
}

function expectErrorRedirect(response: Response, error: string) {
  const redirectUrl = getRedirectUrl(response);
  expect(`${redirectUrl.pathname}${redirectUrl.search}`).toBe(`/code-reviews?error=${error}`);
}

describe('GET /cloud-agent-fork/review-md', () => {
  beforeAll(async () => {
    ({ GET: getRoute } = await import('./route'));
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

  it('reads the cached snapshot for the personal GitHub allowlist', async () => {
    const response = await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledWith({ forceRefresh: false });
    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('reads the cached snapshot for the personal GitLab allowlist', async () => {
    const response = await getRoute(makeRequest({ platform: 'gitlab', repo: 'owner/repo' }));

    expect(mockPersonalListGitLabRepositories).toHaveBeenCalledTimes(1);
    expect(mockPersonalListGitLabRepositories).toHaveBeenCalledWith({ forceRefresh: false });
    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('reads the cached snapshot for the organization GitHub allowlist', async () => {
    const response = await getRoute(
      makeRequest({ platform: 'github', repo: 'owner/repo', organizationId: ORG_ID })
    );

    expect(mockOrganizationListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockOrganizationListGitHubRepositories).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      forceRefresh: false,
    });
    expect(mockOrganizationPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('reads the cached snapshot for the organization GitLab allowlist', async () => {
    const response = await getRoute(
      makeRequest({ platform: 'gitlab', repo: 'owner/repo', organizationId: ORG_ID })
    );

    expect(mockOrganizationListGitLabRepositories).toHaveBeenCalledTimes(1);
    expect(mockOrganizationListGitLabRepositories).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      forceRefresh: false,
    });
    expect(mockOrganizationPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('refreshes once and recovers when the cached snapshot misses the repository', async () => {
    mockPersonalListGitHubRepositories
      .mockResolvedValueOnce(syncedEmptyRepositories)
      .mockResolvedValueOnce(repositories);

    const response = await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(2);
    expect(mockPersonalListGitHubRepositories.mock.calls).toEqual([
      [{ forceRefresh: false }],
      [{ forceRefresh: true }],
    ]);
    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it('refreshes once and rejects when the refreshed snapshot still misses the repository', async () => {
    mockPersonalListGitHubRepositories
      .mockResolvedValueOnce(syncedEmptyRepositories)
      .mockResolvedValueOnce(syncedEmptyRepositories);

    const response = await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories.mock.calls).toEqual([
      [{ forceRefresh: false }],
      [{ forceRefresh: true }],
    ]);
    expectErrorRedirect(response, 'repository_not_allowed');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('rejects immediately without refreshing when no integration is installed', async () => {
    const notInstalled: RepositoriesFixture = {
      integrationInstalled: false,
      repositories: [],
      syncedAt: null,
    };
    mockPersonalListGitHubRepositories.mockResolvedValue(notInstalled);

    const response = await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockPersonalListGitHubRepositories).toHaveBeenCalledWith({ forceRefresh: false });
    expectErrorRedirect(response, 'repository_not_allowed');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('does not ask the environment picker for a choice, because this page has no picker', async () => {
    await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));
    await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo', organizationId: ORG_ID }));

    const personal = mockPersonalPrepareSession.mock.calls[0]?.[0];
    const organization = mockOrganizationPrepareSession.mock.calls[0]?.[0];
    expect(personal).toBeDefined();
    expect(organization).toBeDefined();
    expect(personal).not.toHaveProperty('requireEnvironmentChoice');
    expect(organization).not.toHaveProperty('requireEnvironmentChoice');
  });

  it('still rejects a repository the provider does not report', async () => {
    mockPersonalListGitHubRepositories.mockResolvedValue(syncedEmptyRepositories);

    const response = await getRoute(makeRequest({ platform: 'github', repo: 'owner/repo' }));

    expectErrorRedirect(response, 'repository_not_allowed');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('starts the conversion for a deliberate direct navigation', async () => {
    const response = await getRoute(
      makeRequest({ platform: 'github', repo: 'owner/repo', secFetchSite: 'none' })
    );

    expect(mockPersonalPrepareSession).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
  });

  it.each(['same-site', 'cross-site'] as const)(
    'refuses a %s navigation before reading repositories',
    async secFetchSite => {
      const response = await getRoute(
        makeRequest({ platform: 'github', repo: 'owner/repo', secFetchSite })
      );

      expectErrorRedirect(response, 'invalid_conversion_request');
      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(mockPersonalListGitHubRepositories).not.toHaveBeenCalled();
      expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
    }
  );

  it('refuses a request that carries neither Origin nor Sec-Fetch-Site', async () => {
    const response = await getRoute(
      makeRequest({ platform: 'github', repo: 'owner/repo', secFetchSite: null })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('accepts an Origin that names the addressed host', async () => {
    const response = await getRoute(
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

  it.each(['same-site', 'cross-site'] as const)(
    'refuses a host-matching Origin beside a %s Fetch Metadata report',
    async secFetchSite => {
      const response = await getRoute(
        makeRequest({
          platform: 'github',
          repo: 'owner/repo',
          secFetchSite,
          origin: 'https://kilo.test',
          host: 'kilo.test',
        })
      );

      expectErrorRedirect(response, 'invalid_conversion_request');
      expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
    }
  );

  it('refuses an Origin that names another host', async () => {
    const response = await getRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: 'https://other.test',
        host: 'kilo.test',
      })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('refuses an opaque Origin even when Sec-Fetch-Site reports this origin', async () => {
    const response = await getRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: 'null',
        host: 'kilo.test',
      })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });

  it('refuses an Origin when the request names no addressed host', async () => {
    const response = await getRoute(
      makeRequest({
        platform: 'github',
        repo: 'owner/repo',
        secFetchSite: 'same-origin',
        origin: 'https://kilo.test',
      })
    );

    expectErrorRedirect(response, 'invalid_conversion_request');
    expect(mockPersonalPrepareSession).not.toHaveBeenCalled();
  });
});
