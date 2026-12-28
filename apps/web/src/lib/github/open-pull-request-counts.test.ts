jest.mock('@kilocode/web-shared/lib/fetchWithBackoff', () => ({
  fetchWithBackoff: (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
    options?: { fetch?: typeof fetch }
  ) => (options?.fetch ?? fetch)(input, init),
}));

jest.mock('@kilocode/github-egress-client', () => ({
  ...jest.requireActual<object>('@kilocode/github-egress-client'),
  createGitHubEgressFetch: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/sts-deployment', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-deployment'),
  stsIssuerOfDeployment: () => 'https://sts.example.test',
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: async () => 'test-sts-token',
}));

/**
 * The client factory the egress module imported. Read after `jest.resetModules()` so each test
 * gets the fresh mock instance the module under test holds.
 */
function mockedCreateGitHubEgressFetch(): jest.Mock {
  return jest.requireMock<{ createGitHubEgressFetch: jest.Mock }>('@kilocode/github-egress-client')
    .createGitHubEgressFetch;
}

import { KILO_ORGANIZATION_ID } from '@kilocode/app-shared/organizations';
import { parseGithubListPullRequestsSummaryResponse } from '@/lib/github/open-pull-request-counts';

const originalEnv = process.env;

beforeEach(() => {
  // Reset the module registry so each test gets a fresh import with clean caches.
  jest.resetModules();
  process.env = {
    ...originalEnv,
    GITHUB_ADMIN_STATS_TOKEN: 'test-token',
  };
  // The egress route is chosen from the environment, so every test starts on the direct path.
  delete process.env.GITHUB_EGRESS_ORIGIN;
});

afterEach(() => {
  process.env = originalEnv;
});

async function importModule() {
  return await import('@/lib/github/open-pull-request-counts');
}

function mockGithubJsonResponse(json: unknown): Response {
  return new Response(JSON.stringify(json), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Default org members response: empty org (all authors are external)
function emptyOrgMembersResponse(): Response {
  return mockGithubJsonResponse([]);
}

// Org members response with specified members
function orgMembersResponse(logins: string[]): Response {
  return mockGithubJsonResponse(logins.map(login => ({ login })));
}

type GraphqlInteractionFixture = {
  issueCommentLogins?: string[];
  issueCommentsHasNextPage?: boolean;
  reviews?: Array<{ state: string; userLogin?: string | null }>;
  reviewsHasNextPage?: boolean;
  reviewCommentLogins?: string[];
  reviewCommentsHasNextPage?: boolean;
};

function mockGraphqlInteractionsResponse(
  init: RequestInit | undefined,
  fixtureForPullRequest: (prNumber: number) => GraphqlInteractionFixture
): Response {
  const payload = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
  const query = payload.query ?? '';
  const repository: Record<string, unknown> = {};
  for (const match of query.matchAll(/(\w+): pullRequest\(number:\s*(\d+)\)/g)) {
    const alias = match[1]!;
    const prNumber = Number(match[2]);
    const fixture = fixtureForPullRequest(prNumber);
    const reviews = fixture.reviews ?? [];
    repository[alias] = {
      comments: {
        pageInfo: { hasNextPage: fixture.issueCommentsHasNextPage ?? false },
        nodes: (fixture.issueCommentLogins ?? []).map(login => ({ author: { login } })),
      },
      reviews: {
        pageInfo: { hasNextPage: fixture.reviewsHasNextPage ?? false },
        nodes: reviews.map(review => ({
          state: review.state,
          author: review.userLogin ? { login: review.userLogin } : null,
        })),
      },
      reviewThreads: {
        pageInfo: { hasNextPage: fixture.reviewCommentsHasNextPage ?? false },
        nodes: (fixture.reviewCommentLogins ?? []).map(login => ({
          comments: { pageInfo: { hasNextPage: false }, nodes: [{ author: { login } }] },
        })),
      },
    };
  }
  return mockGithubJsonResponse({ data: { repository } });
}

function isGraphqlRequest(urlString: string): boolean {
  return urlString === 'https://api.github.com/graphql';
}

function isPullRequestInteractionRestRequest(urlString: string): boolean {
  return /\/issues\/\d+\/comments|\/pulls\/\d+\/(?:comments|reviews)/.test(urlString);
}

function rejectingBodyResponse(status: number): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('synthetic-body-stream-failure'));
      },
    }),
    { status }
  );
}

async function capturePullCountFailureWarning(response: Response): Promise<unknown> {
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
  try {
    await expect(getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 })).rejects.toHaveProperty(
      'message',
      'GitHub list pulls failed: 403'
    );
    const lastCall = warnSpy.mock.calls[warnSpy.mock.calls.length - 1];
    return lastCall?.[1];
  } finally {
    fetchMock.mockRestore();
    warnSpy.mockRestore();
  }
}

it('rejects a malformed admin token before the GitHub request', async () => {
  process.env.GITHUB_ADMIN_STATS_TOKEN = 'fixture-token\r\ninvalid';
  const fetchSpy = jest.spyOn(globalThis, 'fetch');
  try {
    const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
    await expect(getKilocodeRepoOpenPullRequestCounts()).rejects.toHaveProperty(
      'message',
      'Invalid provider credential header'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it('uses the current legacy admin token for each uncached request', async () => {
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json([]));
  try {
    await getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 });
    const nextToken = 'rotated-fixture-token';
    process.env.GITHUB_ADMIN_STATS_TOKEN = nextToken;
    await getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 });
    expect(
      fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'))
    ).toEqual(['Bearer test-token', `Bearer ${nextToken}`]);
  } finally {
    fetchMock.mockRestore();
  }
});

it('sends the kilo-cloud-web User-Agent on each admin stats request', async () => {
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json([]));
  try {
    await getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(
      fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('User-Agent'))
    ).toEqual(fetchMock.mock.calls.map(() => 'kilo-cloud-web'));
  } finally {
    fetchMock.mockRestore();
  }
});

it('sends admin stats requests through the egress fetch when GITHUB_EGRESS_ORIGIN is set', async () => {
  process.env.GITHUB_EGRESS_ORIGIN = 'https://egress.example.test';
  const egressFetch = jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json([])
  );
  mockedCreateGitHubEgressFetch().mockReturnValue(egressFetch);
  const directFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('the direct transport must not be used');
  });
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  try {
    await getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 });
    expect(directFetch).not.toHaveBeenCalled();
    expect(egressFetch.mock.calls.length).toBeGreaterThan(0);
    expect(String(egressFetch.mock.calls[0]?.[0])).toMatch(
      /^https:\/\/api\.github\.com\/repos\/Kilo-Org\//
    );
    expect(mockedCreateGitHubEgressFetch()).toHaveBeenCalledWith(
      expect.objectContaining({
        egressOrigin: 'https://egress.example.test',
        caller: 'web',
        organizationId: KILO_ORGANIZATION_ID,
      })
    );
  } finally {
    directFetch.mockRestore();
  }
});

it('keeps admin stats requests direct while GITHUB_EGRESS_ORIGIN is unset', async () => {
  const directFetch = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json([]));
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  try {
    await getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 });
    expect(directFetch).toHaveBeenCalled();
    expect(mockedCreateGitHubEgressFetch()).not.toHaveBeenCalled();
  } finally {
    directFetch.mockRestore();
  }
});

it('logs the classified GitHub error reason and request id on a non-2xx response', async () => {
  const details = await capturePullCountFailureWarning(
    new Response(JSON.stringify({ message: 'API rate limit exceeded for installation ID 42' }), {
      status: 403,
      headers: { 'x-github-request-id': 'C0DE:1234:5678:9ABC:6789ABCD' },
    })
  );
  expect(details).toEqual(
    expect.objectContaining({
      status: 403,
      operation: 'list pulls',
      githubErrorReason: 'rate_limit_exceeded',
      requestId: 'C0DE:1234:5678:9ABC:6789ABCD',
    })
  );
});

it.each([
  [
    'resource not accessible by integration',
    'Resource not accessible by integration',
    'resource_not_accessible_by_integration',
  ],
  [
    'ip allow list',
    'Your request was blocked because the organization has an IP allow list enabled.',
    'ip_allow_list',
  ],
  [
    'user-agent',
    'Request forbidden by administrative rules. Please make sure your request has a User-Agent header.',
    'user_agent_required',
  ],
  ['rate limit', 'API rate limit exceeded for installation ID 42.', 'rate_limit_exceeded'],
] as const)(
  'classifies a known GitHub 403 (%s) into a safe reason',
  async (_case, message, githubErrorReason) => {
    const details = await capturePullCountFailureWarning(
      Response.json({ message }, { status: 403 })
    );
    expect(details).toEqual(
      expect.objectContaining({
        status: 403,
        operation: 'list pulls',
        githubErrorReason,
      })
    );
  }
);

it('logs an unrecognized GitHub error without any response text', async () => {
  const details = await capturePullCountFailureWarning(
    new Response(JSON.stringify({ message: 'Token ghs_echoed_secret_123 cannot be used' }), {
      status: 403,
      headers: { 'x-github-request-id': 'DEAD:1234:5678' },
    })
  );
  expect(details).toEqual(
    expect.objectContaining({
      status: 403,
      operation: 'list pulls',
      githubErrorReason: 'unrecognized_error',
      requestId: 'DEAD:1234:5678',
    })
  );
  const serialized = JSON.stringify(details);
  expect(serialized).not.toContain('ghs_echoed_secret_123');
  expect(serialized).not.toContain('Token');
});

it('reads at most 512 bytes of an oversized error body', async () => {
  const details = await capturePullCountFailureWarning(
    new Response(`${'x'.repeat(600)} API rate limit exceeded`, { status: 403 })
  );
  expect(details).toEqual(
    expect.objectContaining({
      status: 403,
      operation: 'list pulls',
      githubErrorReason: 'unrecognized_error',
    })
  );
  expect(JSON.stringify(details)).not.toContain('xxxx');
});

it('preserves the HTTP error when the error body stream rejects', async () => {
  const details = await capturePullCountFailureWarning(rejectingBodyResponse(403));
  expect(details).toEqual(
    expect.objectContaining({
      status: 403,
      operation: 'list pulls',
      githubErrorReason: 'body_read_failed',
    })
  );
});

it('rejects a bare token x-github-request-id as null', async () => {
  const details = await capturePullCountFailureWarning(
    new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
      status: 403,
      headers: { 'x-github-request-id': 'ghs_synthetic_test_token_123' },
    })
  );
  expect(details).toEqual(
    expect.objectContaining({
      status: 403,
      operation: 'list pulls',
      githubErrorReason: 'resource_not_accessible_by_integration',
      requestId: null,
    })
  );
  expect(JSON.stringify(details)).not.toContain('ghs_synthetic_test_token_123');
});

it('logs body_read_failed when the error body is already locked', async () => {
  const locked = new Response('locked', { status: 403 });
  if (!locked.body) throw new Error('expected a response body');
  locked.body.getReader();
  const details = await capturePullCountFailureWarning(locked);
  expect(details).toEqual(
    expect.objectContaining({
      status: 403,
      operation: 'list pulls',
      githubErrorReason: 'body_read_failed',
    })
  );
});

it('logs body_read_timeout when the error body stream stalls', async () => {
  jest.useFakeTimers();
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const stalledBody = new ReadableStream<Uint8Array>({ start() {} });
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(stalledBody, { status: 403 }));
  try {
    const pending = getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 }).then(
      () => undefined,
      (error: unknown) => error
    );
    await jest.advanceTimersByTimeAsync(500);
    const error = await pending;
    expect(error).toHaveProperty('message', 'GitHub list pulls failed: 403');
    expect(warnSpy).toHaveBeenCalledWith(
      'GitHub admin request failed',
      expect.objectContaining({
        status: 403,
        operation: 'list pulls',
        githubErrorReason: 'body_read_timeout',
      })
    );
  } finally {
    fetchMock.mockRestore();
    warnSpy.mockRestore();
    jest.useRealTimers();
  }
});

it.each([
  [
    'HTTP failure',
    () =>
      new Response('synthetic-admin-provider-body', {
        status: 503,
        statusText: 'synthetic-admin-provider-status',
      }),
    'GitHub list pulls failed: 503',
  ],
  [
    'invalid JSON',
    () => new Response('synthetic-admin-provider-body'),
    'GitHub list pulls returned an invalid response',
  ],
  [
    'invalid schema',
    () => Response.json('synthetic-admin-provider-body'),
    'GitHub list pulls returned an invalid response',
  ],
] as const)('sanitizes %s from a pull request count read', async (_case, makeResponse, message) => {
  const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(makeResponse());
  try {
    const request = getKilocodeRepoOpenPullRequestCounts();
    await expect(request).rejects.toHaveProperty('message', message);
    await expect(request).rejects.not.toHaveProperty('cause');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    fetchMock.mockRestore();
  }
});

describe('getKilocodeRepoOpenPullRequestsSummary bot author classification', () => {
  it('treats PRs authored by user.type === Bot as team PRs and excludes them from external list', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 1,
        title: 'bot pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'renovate', type: 'Bot' },
      },
      {
        number: 2,
        title: 'external pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/2',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 1,
        review_comments: 2,
        user: { login: 'some-user', type: 'User' },
      },
    ]);

    const graphqlRequestedPullRequests: number[] = [];
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            graphqlRequestedPullRequests.push(prNumber);
            if (prNumber !== 2) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return {};
          });
        }

        // List pulls endpoint includes query params (e.g. /pulls?state=open...)
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        // Bulk org members endpoint
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
    });

    expect(summary.totalOpenPullRequests).toBe(2);
    expect(summary.teamOpenPullRequests).toBe(1);
    expect(summary.externalOpenPullRequests).toBe(1);

    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.authorLogin).toBe('some-user');
    expect(summary.externalOpenPullRequestsList[0]?.repo).toBe('kilocode');
    expect(summary.externalOpenPullRequestsList.some(pr => pr.authorLogin === 'renovate')).toBe(
      false
    );
    expect(graphqlRequestedPullRequests).toEqual([2]);

    fetchMock.mockRestore();
  });

  it('does not compute teamCommented for bot-authored PRs', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 1,
        title: 'bot pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'dependabot', type: 'Bot' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          throw new Error('No interaction lookups expected for bot-only PR list');
        }

        // List pulls endpoint includes query params (e.g. /pulls?state=open...)
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        // Bulk org members endpoint
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
    });

    expect(summary.totalOpenPullRequests).toBe(1);
    expect(summary.teamOpenPullRequests).toBe(1);
    expect(summary.externalOpenPullRequests).toBe(0);
    expect(summary.externalOpenPullRequestsList).toHaveLength(0);

    fetchMock.mockRestore();
  });
});

describe('getKilocodeRepoRecentlyClosedExternalPRs', () => {
  it('classifies merged vs closed-unmerged, derives displayDate, and excludes bots + org members', async () => {
    const closedPrsJson = [
      {
        number: 1,
        title: 'Merged external PR',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        closed_at: '2024-01-02T00:00:00.000Z',
        merged_at: '2024-01-01T00:00:00.000Z',
        user: { login: 'external-user', type: 'User' },
      },
      {
        number: 2,
        title: 'Closed external PR',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/2',
        closed_at: '2024-01-03T00:00:00.000Z',
        merged_at: null,
        user: { login: 'external-user-2', type: 'User' },
      },
      {
        number: 3,
        title: 'Bot PR should be excluded',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/3',
        closed_at: '2024-01-04T00:00:00.000Z',
        merged_at: null,
        user: { login: 'renovate', type: 'Bot' },
      },
      {
        number: 4,
        title: 'Org member PR should be excluded',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/4',
        closed_at: '2024-01-05T00:00:00.000Z',
        merged_at: null,
        user: { login: 'kilo-team-member', type: 'User' },
      },
    ];

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (
          urlString.includes('/repos/Kilo-Org/kilocode/pulls?') &&
          urlString.includes('state=closed')
        ) {
          return mockGithubJsonResponse(closedPrsJson);
        }

        // Bulk org members endpoint — kilo-team-member is a member
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoRecentlyClosedExternalPRs } = await importModule();
    const result = await getKilocodeRepoRecentlyClosedExternalPRs({
      ttlMs: 0,
      maxResults: 50,
      repos: ['kilocode'],
    });

    expect(result.prs.map(pr => pr.number)).toEqual([2, 1]);
    expect(result.prs[0]?.status).toBe('closed');
    expect(result.prs[0]?.displayDate).toBe('2024-01-03T00:00:00.000Z');
    expect(result.prs[0]?.repo).toBe('kilocode');
    expect(result.prs[1]?.status).toBe('merged');
    expect(result.prs[1]?.displayDate).toBe('2024-01-01T00:00:00.000Z');
    expect(result.prs[1]?.repo).toBe('kilocode');

    expect(typeof result.thisWeekMergedCount).toBe('number');
    expect(typeof result.thisWeekClosedCount).toBe('number');
    expect(typeof result.weekStart).toBe('string');

    fetchMock.mockRestore();
  });
});

describe('getKilocodeRepoOpenPullRequestsSummary draft filtering', () => {
  it('excludes draft PRs by default from counts and external list', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 1,
        title: 'draft external pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: true,
        comments: 0,
        review_comments: 0,
        user: { login: 'draft-user', type: 'User' },
      },
      {
        number: 2,
        title: 'ready external pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/2',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 1,
        review_comments: 2,
        user: { login: 'some-user', type: 'User' },
      },
      {
        number: 3,
        title: 'draft bot pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/3',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: true,
        comments: 0,
        review_comments: 0,
        user: { login: 'renovate', type: 'Bot' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 2) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return {};
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
    });

    // Only PR #2 should be considered.
    expect(summary.totalOpenPullRequests).toBe(1);
    expect(summary.teamOpenPullRequests).toBe(0);
    expect(summary.externalOpenPullRequests).toBe(1);
    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.number).toBe(2);

    fetchMock.mockRestore();
  });

  it('includes draft PRs when includeDrafts=true', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 1,
        title: 'draft external pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: true,
        comments: 0,
        review_comments: 0,
        user: { login: 'draft-user', type: 'User' },
      },
      {
        number: 2,
        title: 'ready external pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/2',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 1,
        review_comments: 2,
        user: { login: 'some-user', type: 'User' },
      },
      {
        number: 3,
        title: 'draft bot pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/3',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: true,
        comments: 0,
        review_comments: 0,
        user: { login: 'renovate', type: 'Bot' },
      },
    ]);

    const graphqlRequestedPullRequests: number[] = [];
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            graphqlRequestedPullRequests.push(prNumber);
            if (prNumber !== 1 && prNumber !== 2) {
              throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            }
            return {};
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      includeDrafts: true,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
    });

    expect(summary.totalOpenPullRequests).toBe(3);
    expect(summary.teamOpenPullRequests).toBe(1);
    expect(summary.externalOpenPullRequests).toBe(2);
    expect(summary.externalOpenPullRequestsList.map(pr => pr.number).sort((a, b) => a - b)).toEqual(
      [1, 2]
    );
    expect(graphqlRequestedPullRequests.sort((a, b) => a - b)).toEqual([1, 2]);

    fetchMock.mockRestore();
  });
});

describe('getKilocodeRepoOpenPullRequestsSummary team approval classification', () => {
  it('treats PRs with a team APPROVED review as teamCommented even when there are zero comments', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 10,
        title: 'external pr needing approval signal',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/10',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-user', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 10) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return { reviews: [{ state: 'APPROVED', userLogin: 'kilo-team-member' }] };
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        // Bulk org members — kilo-team-member is in the org
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
      maxPullRequestReviewPages: 1,
    });

    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.number).toBe(10);
    expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(true);

    fetchMock.mockRestore();
  });

  it('treats PRs with a team COMMENTED review as teamCommented even when there are zero comments', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 11,
        title: 'external pr needing reviewed signal',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/11',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-user', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 11) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return { reviews: [{ state: 'COMMENTED', userLogin: 'kilo-team-member' }] };
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
      maxPullRequestReviewPages: 1,
    });

    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.number).toBe(11);
    expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(true);

    fetchMock.mockRestore();
  });

  it('treats PRs with a team CHANGES_REQUESTED review as teamCommented even when there are zero comments', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 12,
        title: 'external pr needing changes requested signal',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/12',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-user', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 12) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return { reviews: [{ state: 'CHANGES_REQUESTED', userLogin: 'kilo-team-member' }] };
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
      maxPullRequestReviewPages: 1,
    });

    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.number).toBe(12);
    expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(true);

    fetchMock.mockRestore();
  });

  it('treats PRs with a team inline review comment as teamCommented even when there are zero issue comments and no reviews', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 13,
        title: 'external pr needing inline review comment signal',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/13',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 1,
        user: { login: 'external-user', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 13) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return { reviewCommentLogins: ['kilo-team-member'] };
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
      maxPullRequestReviewPages: 1,
    });

    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.number).toBe(13);
    expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(true);

    fetchMock.mockRestore();
  });

  it('does not treat external-only reviews/comments as teamCommented', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 14,
        title: 'external pr with external-only interaction',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/14',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 1,
        user: { login: 'external-user', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 14) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return {
              reviews: [{ state: 'COMMENTED', userLogin: 'external-reviewer' }],
              reviewCommentLogins: ['external-reviewer'],
            };
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        // No org members
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
      maxPullRequestReviewPages: 1,
    });

    expect(summary.externalOpenPullRequestsList).toHaveLength(1);
    expect(summary.externalOpenPullRequestsList[0]?.number).toBe(14);
    expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(false);

    fetchMock.mockRestore();
  });

  it('computes reviewStatus with precedence and ignores external-only approvals', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      {
        number: 20,
        title: 'external pr with mixed reviews',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/20',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-user', type: 'User' },
      },
      {
        number: 21,
        title: 'external pr approved by external only',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/21',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-user', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber === 20) {
              return {
                // Same reviewer submits multiple reviews; latest wins.
                reviews: [
                  { state: 'APPROVED', userLogin: 'external-reviewer' },
                  { state: 'COMMENTED', userLogin: 'external-reviewer' },
                  { state: 'CHANGES_REQUESTED', userLogin: 'external-reviewer' },
                  { state: 'APPROVED', userLogin: 'kilo-team-member' },
                ],
              };
            }
            if (prNumber === 21) {
              // Only external approval; should NOT be considered approved.
              return { reviews: [{ state: 'APPROVED', userLogin: 'external-reviewer' }] };
            }
            throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }

        // kilo-team-member is in the org
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
      maxPullRequestReviewPages: 1,
    });

    const pr20 = summary.externalOpenPullRequestsList.find(pr => pr.number === 20);
    const pr21 = summary.externalOpenPullRequestsList.find(pr => pr.number === 21);

    expect(pr20?.reviewStatus).toBe('changes_requested');
    expect(pr21?.reviewStatus).toBe('no_reviews');

    fetchMock.mockRestore();
  });
});

describe('multi-repo aggregation', () => {
  it('aggregates open PR counts and lists across repos with correct repo field', async () => {
    const kilocodePrs = parseGithubListPullRequestsSummaryResponse([
      {
        number: 1,
        title: 'kilocode pr',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-a', type: 'User' },
      },
    ]);

    const cloudPrs = parseGithubListPullRequestsSummaryResponse([
      {
        number: 10,
        title: 'cloud pr',
        html_url: 'https://github.com/Kilo-Org/cloud/pull/10',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'external-b', type: 'User' },
      },
      {
        number: 11,
        title: 'cloud team pr',
        html_url: 'https://github.com/Kilo-Org/cloud/pull/11',
        created_at: '2020-01-01T00:00:00.000Z',
        draft: false,
        comments: 0,
        review_comments: 0,
        user: { login: 'kilo-member', type: 'User' },
      },
    ]);

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 1 && prNumber !== 10) {
              throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            }
            return {};
          });
        }

        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(kilocodePrs);
        }
        if (urlString.includes('/repos/Kilo-Org/cloud/pulls?')) {
          return mockGithubJsonResponse(cloudPrs);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-member']);
        }

        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    const summary = await getKilocodeRepoOpenPullRequestsSummary({
      ttlMs: 0,
      repos: ['kilocode', 'cloud'],
      commentConcurrency: 1,
      maxIssueCommentPages: 1,
      maxReviewCommentPages: 1,
    });

    expect(summary.totalOpenPullRequests).toBe(3);
    expect(summary.teamOpenPullRequests).toBe(1);
    expect(summary.externalOpenPullRequests).toBe(2);
    expect(summary.externalOpenPullRequestsList).toHaveLength(2);

    const pr1 = summary.externalOpenPullRequestsList.find(pr => pr.number === 1);
    const pr10 = summary.externalOpenPullRequestsList.find(pr => pr.number === 10);
    expect(pr1?.repo).toBe('kilocode');
    expect(pr10?.repo).toBe('cloud');

    fetchMock.mockRestore();
  });

  it('merges closed PRs across repos sorted by displayDate and trims to maxResults', async () => {
    const kilocodeClosedPrs = [
      {
        number: 1,
        title: 'oldest merged',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        closed_at: '2024-01-01T00:00:00.000Z',
        merged_at: '2024-01-01T00:00:00.000Z',
        user: { login: 'external-a', type: 'User' },
      },
      {
        number: 2,
        title: 'newest closed',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/2',
        closed_at: '2024-01-10T00:00:00.000Z',
        merged_at: null,
        user: { login: 'external-b', type: 'User' },
      },
    ];

    const cloudClosedPrs = [
      {
        number: 20,
        title: 'middle merged',
        html_url: 'https://github.com/Kilo-Org/cloud/pull/20',
        closed_at: '2024-01-06T00:00:00.000Z',
        merged_at: '2024-01-05T00:00:00.000Z',
        user: { login: 'external-c', type: 'User' },
      },
    ];

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (
          urlString.includes('/repos/Kilo-Org/kilocode/pulls?') &&
          urlString.includes('state=closed')
        ) {
          return mockGithubJsonResponse(kilocodeClosedPrs);
        }
        if (
          urlString.includes('/repos/Kilo-Org/cloud/pulls?') &&
          urlString.includes('state=closed')
        ) {
          return mockGithubJsonResponse(cloudClosedPrs);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoRecentlyClosedExternalPRs } = await importModule();

    // maxResults=2 should trim to 2 after cross-repo sort
    const result = await getKilocodeRepoRecentlyClosedExternalPRs({
      ttlMs: 0,
      maxResults: 2,
      repos: ['kilocode', 'cloud'],
    });

    expect(result.prs).toHaveLength(2);
    // Sorted by displayDate desc: PR #2 (Jan 10), PR #20 (Jan 5 merged_at)
    expect(result.prs[0]?.number).toBe(2);
    expect(result.prs[0]?.repo).toBe('kilocode');
    expect(result.prs[1]?.number).toBe(20);
    expect(result.prs[1]?.repo).toBe('cloud');

    fetchMock.mockRestore();
  });

  it('aggregates week stats across repos', async () => {
    // Use a fixed "now" in the middle of a known week (Mon Jan 15 2024)
    const now = new Date('2024-01-17T12:00:00.000Z');

    const kilocodeClosedPrs = [
      {
        number: 1,
        title: 'merged this week',
        html_url: 'https://github.com/Kilo-Org/kilocode/pull/1',
        closed_at: '2024-01-16T00:00:00.000Z',
        merged_at: '2024-01-16T00:00:00.000Z',
        user: { login: 'external-a', type: 'User' },
      },
    ];

    const cloudClosedPrs = [
      {
        number: 20,
        title: 'also merged this week',
        html_url: 'https://github.com/Kilo-Org/cloud/pull/20',
        closed_at: '2024-01-17T00:00:00.000Z',
        merged_at: '2024-01-17T00:00:00.000Z',
        user: { login: 'external-b', type: 'User' },
      },
      {
        number: 21,
        title: 'closed unmerged this week',
        html_url: 'https://github.com/Kilo-Org/cloud/pull/21',
        closed_at: '2024-01-15T00:00:00.000Z',
        merged_at: null,
        user: { login: 'external-c', type: 'User' },
      },
    ];

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (
          urlString.includes('/repos/Kilo-Org/kilocode/pulls?') &&
          urlString.includes('state=closed')
        ) {
          return mockGithubJsonResponse(kilocodeClosedPrs);
        }
        if (
          urlString.includes('/repos/Kilo-Org/cloud/pulls?') &&
          urlString.includes('state=closed')
        ) {
          return mockGithubJsonResponse(cloudClosedPrs);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoRecentlyClosedExternalPRs } = await importModule();
    const result = await getKilocodeRepoRecentlyClosedExternalPRs({
      ttlMs: 0,
      maxResults: 50,
      repos: ['kilocode', 'cloud'],
      now,
      timeZone: 'UTC',
    });

    // 1 merged from kilocode + 1 merged from cloud = 2
    expect(result.thisWeekMergedCount).toBe(2);
    // 1 closed-unmerged from cloud
    expect(result.thisWeekClosedCount).toBe(1);
    expect(result.prs).toHaveLength(3);

    fetchMock.mockRestore();
  });

  it('defaults to all repos when repos param is omitted', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (urlString.includes('/pulls?')) {
          return mockGithubJsonResponse([]);
        }

        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }

        return new Response('', { status: 404, statusText: `Unexpected fetch: ${urlString}` });
      });

    const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
    await getKilocodeRepoOpenPullRequestsSummary({ ttlMs: 0 });

    const pullsCalls = fetchMock.mock.calls.filter(([input]) => {
      const url = typeof input === 'string' ? input : input.toString();
      return url.includes('/pulls?');
    });

    const repos = pullsCalls.map(([input]) => {
      const url = typeof input === 'string' ? input : input.toString();
      const match = url.match(/repos\/Kilo-Org\/([^/]+)\/pulls/);
      return match?.[1];
    });

    expect(repos).toContain('kilocode');
    expect(repos).toContain('cloud');
    expect(repos).toContain('kilo-marketplace');
    expect(repos).toContain('kilocode-legacy');

    fetchMock.mockRestore();
  });
});

describe('open pull request read bounds', () => {
  it('stops at the page cap and reports a truncated count', async () => {
    let pages = 0;
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input).includes('/orgs/Kilo-Org/members')) return emptyOrgMembersResponse();
      pages += 1;
      return mockGithubJsonResponse(
        Array.from({ length: 100 }, (_, index) => externalOpenPr(pages * 100 + index))
      );
    });

    try {
      const { getKilocodeRepoOpenPullRequestCounts, MAX_OPEN_PULL_REQUEST_PAGES } =
        await importModule();
      const counts = await getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 });

      expect(pages).toBe(MAX_OPEN_PULL_REQUEST_PAGES);
      expect(counts).toMatchObject({
        truncated: true,
        totalOpenPullRequests: MAX_OPEN_PULL_REQUEST_PAGES * 100,
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('refuses a response past the byte cap without buffering it', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const cancel = jest.fn();
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull: controller => controller.enqueue(chunk),
          cancel,
        })
      )
    );

    try {
      const { getKilocodeRepoOpenPullRequestCounts } = await importModule();
      await expect(getKilocodeRepoOpenPullRequestCounts({ ttlMs: 0 })).rejects.toThrow(
        'GitHub list pulls returned an oversized response'
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });
});

function externalOpenPr(number: number) {
  return {
    number,
    title: `external pr ${number}`,
    html_url: `https://github.com/Kilo-Org/kilocode/pull/${number}`,
    created_at: '2020-01-01T00:00:00.000Z',
    draft: false,
    comments: 0,
    review_comments: 0,
    user: { login: `external-${number}`, type: 'User' },
  };
}

describe('getKilocodeRepoOpenPullRequestsSummary batched interactions', () => {
  it('batches per-PR interaction lookups into bounded GraphQL requests without REST fan-out', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse(
      Array.from({ length: 30 }, (_, index) => externalOpenPr(index + 1))
    );
    let graphqlCalls = 0;
    const interactionRestCalls: string[] = [];
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          graphqlCalls += 1;
          return mockGraphqlInteractionsResponse(init, () => ({}));
        }
        if (isPullRequestInteractionRestRequest(urlString)) {
          interactionRestCalls.push(urlString);
          return mockGithubJsonResponse([]);
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const summary = await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
      });

      expect(summary.externalOpenPullRequests).toBe(30);
      expect(summary.externalOpenPullRequestsList).toHaveLength(30);
      // 30 PRs / 25 per GraphQL request = 2 requests instead of 3 REST calls per PR.
      expect(graphqlCalls).toBe(2);
      expect(interactionRestCalls).toEqual([]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('deduplicates concurrent interaction lookups for the same PR across overlapping calls', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([externalOpenPr(30)]);
    const graphqlInits: RequestInit[] = [];
    let resolveGraphql!: (response: Response) => void;
    const graphqlResponse = new Promise<Response>(resolve => {
      resolveGraphql = resolve;
    });
    let signalFirstGraphql!: () => void;
    const firstGraphql = new Promise<void>(resolve => {
      signalFirstGraphql = resolve;
    });

    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          graphqlInits.push(init ?? {});
          signalFirstGraphql();
          return graphqlResponse;
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const withoutDrafts = getKilocodeRepoOpenPullRequestsSummary({ repos: ['kilocode'] });
      const withDrafts = getKilocodeRepoOpenPullRequestsSummary({
        repos: ['kilocode'],
        includeDrafts: true,
      });

      await firstGraphql;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(graphqlInits).toHaveLength(1);

      resolveGraphql(mockGraphqlInteractionsResponse(graphqlInits[0], () => ({})));
      const [withoutDraftsSummary, withDraftsSummary] = await Promise.all([
        withoutDrafts,
        withDrafts,
      ]);

      expect(withoutDraftsSummary.externalOpenPullRequestsList).toHaveLength(1);
      expect(withDraftsSummary.externalOpenPullRequestsList).toHaveLength(1);
      expect(graphqlInits).toHaveLength(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('falls back to REST pagination from page 2 when GraphQL reports additional pages', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([externalOpenPr(16)]);
    const restIssueCommentPages: string[] = [];
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 16) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return {
              issueCommentLogins: ['external-16'],
              issueCommentsHasNextPage: true,
            };
          });
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/issues/16/comments')) {
          const page = new URL(urlString).searchParams.get('page');
          restIssueCommentPages.push(page ?? '');
          if (page === '1') {
            return mockGithubJsonResponse(
              Array.from({ length: 100 }, (_, index) => ({
                user: { login: `external-${index}` },
              }))
            );
          }
          return mockGithubJsonResponse([{ user: { login: 'kilo-team-member' } }]);
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const summary = await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
        maxIssueCommentPages: 2,
        maxReviewCommentPages: 1,
        maxPullRequestReviewPages: 1,
      });

      expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(true);
      expect(restIssueCommentPages).toEqual(['2']);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('reuses prefetched GraphQL first pages without refetching page 1', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([
      externalOpenPr(42),
      externalOpenPr(43),
    ]);
    const restIssueCommentPages: string[] = [];
    const restReviewPages: string[] = [];
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber === 42) {
              return {
                issueCommentLogins: ['kilo-team-member'],
                issueCommentsHasNextPage: true,
              };
            }
            if (prNumber === 43) {
              return {
                reviews: [{ state: 'APPROVED', userLogin: 'kilo-team-member' }],
                reviewsHasNextPage: true,
              };
            }
            throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
          });
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/issues/42/comments')) {
          const page = new URL(urlString).searchParams.get('page') ?? '';
          restIssueCommentPages.push(page);
          if (page === '1') {
            return mockGithubJsonResponse(
              Array.from({ length: 100 }, (_, index) => ({
                user: { login: `external-${index}` },
              }))
            );
          }
          return mockGithubJsonResponse([]);
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls/43/reviews')) {
          const page = new URL(urlString).searchParams.get('page') ?? '';
          restReviewPages.push(page);
          if (page === '1') {
            return mockGithubJsonResponse(
              Array.from({ length: 100 }, (_, index) => ({
                state: 'APPROVED',
                user: { login: `external-${index}` },
              }))
            );
          }
          return mockGithubJsonResponse([]);
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const summary = await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
        commentConcurrency: 1,
        maxIssueCommentPages: 2,
        maxReviewCommentPages: 1,
        maxPullRequestReviewPages: 2,
      });

      const issueCommentPr = summary.externalOpenPullRequestsList.find(pr => pr.number === 42);
      const reviewPr = summary.externalOpenPullRequestsList.find(pr => pr.number === 43);
      expect(issueCommentPr?.teamCommented).toBe(true);
      expect(reviewPr?.teamCommented).toBe(true);
      expect(reviewPr?.reviewStatus).toBe('approved');
      expect(restIssueCommentPages).toEqual(['2']);
      expect(restReviewPages).toEqual(['2']);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('sanitizes GraphQL errors instead of leaking raw response text', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([externalOpenPr(17)]);
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGithubJsonResponse({
            errors: [{ message: 'synthetic-secret-ghs_token_must_not_leak' }],
          });
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const error = await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain('synthetic-secret');
      expect(error).not.toHaveProperty('cause');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('reuses cached interactions and supports explicit invalidation', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([externalOpenPr(18)]);
    let graphqlCalls = 0;
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          graphqlCalls += 1;
          return mockGraphqlInteractionsResponse(init, () => ({}));
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary, invalidatePullRequestInteractionCache } =
        await importModule();
      await getKilocodeRepoOpenPullRequestsSummary({ ttlMs: 0, repos: ['kilocode'] });
      await getKilocodeRepoOpenPullRequestsSummary({ ttlMs: 0, repos: ['kilocode'] });
      expect(graphqlCalls).toBe(1);

      invalidatePullRequestInteractionCache();
      await getKilocodeRepoOpenPullRequestsSummary({ ttlMs: 0, repos: ['kilocode'] });
      expect(graphqlCalls).toBe(2);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('bounds the interaction cache by evicting the oldest entries', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse(
      Array.from({ length: 501 }, (_, index) => externalOpenPr(index + 1))
    );
    let graphqlCalls = 0;
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          graphqlCalls += 1;
          return mockGraphqlInteractionsResponse(init, () => ({}));
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          const page = Number(new URL(urlString).searchParams.get('page') ?? '1');
          return mockGithubJsonResponse(prListJson.slice((page - 1) * 100, page * 100));
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      await getKilocodeRepoOpenPullRequestsSummary({ ttlMs: 0, repos: ['kilocode'] });
      const callsAfterFirst = graphqlCalls;
      expect(callsAfterFirst).toBe(Math.ceil(501 / 25));

      await getKilocodeRepoOpenPullRequestsSummary({ ttlMs: 0, repos: ['kilocode'] });
      // At least one oldest entry was evicted, so the second call must refetch something.
      expect(graphqlCalls).toBeGreaterThan(callsAfterFirst);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('bounds nested review-thread connections in each batched GraphQL request', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([externalOpenPr(40)]);
    let query = '';
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
          query = String(body.query ?? '');
          return mockGraphqlInteractionsResponse(init, () => ({}));
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
        maxReviewCommentPages: 1,
      });

      const threadConnection = query.match(
        /reviewThreads\(first:\s*(\d+)\)\s*\{[\s\S]*?comments\(first:\s*(\d+)\)/
      );
      expect(threadConnection).not.toBeNull();
      const threadsFirst = Number(threadConnection?.[1]);
      const commentsPerThreadFirst = Number(threadConnection?.[2]);
      expect(threadsFirst).toBeGreaterThan(0);
      expect(commentsPerThreadFirst).toBeGreaterThan(0);
      expect(threadsFirst * commentsPerThreadFirst).toBeLessThanOrEqual(100);
      expect(query).not.toContain('reviewThreads(first: 100)');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('falls back to bounded REST review-comment pages when GraphQL review threads truncate', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse([externalOpenPr(41)]);
    const restReviewCommentPages: string[] = [];
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          return mockGraphqlInteractionsResponse(init, prNumber => {
            if (prNumber !== 41) throw new Error(`Unexpected GraphQL PR: ${prNumber}`);
            return {
              reviewCommentLogins: ['external-reviewer'],
              reviewCommentsHasNextPage: true,
            };
          });
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return orgMembersResponse(['kilo-team-member']);
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls/41/comments')) {
          const page = new URL(urlString).searchParams.get('page') ?? '';
          restReviewCommentPages.push(page);
          if (page === '1') {
            return mockGithubJsonResponse(
              Array.from({ length: 100 }, (_, index) => ({
                user: { login: `external-${index}` },
              }))
            );
          }
          return mockGithubJsonResponse([{ user: { login: 'kilo-team-member' } }]);
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const summary = await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
        commentConcurrency: 1,
        maxIssueCommentPages: 1,
        maxReviewCommentPages: 2,
        maxPullRequestReviewPages: 1,
      });

      expect(summary.externalOpenPullRequestsList[0]?.teamCommented).toBe(true);
      expect(restReviewCommentPages).toEqual(['1', '2']);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('bounds GraphQL batch fan-out and per-PR REST fallback lookups by commentConcurrency', async () => {
    const prListJson = parseGithubListPullRequestsSummaryResponse(
      Array.from({ length: 60 }, (_, index) => externalOpenPr(index + 1))
    );
    let activeGraphql = 0;
    let maxActiveGraphql = 0;
    let activeRest = 0;
    let maxActiveRest = 0;
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === 'string' ? input : input.toString();

        if (isGraphqlRequest(urlString)) {
          activeGraphql += 1;
          maxActiveGraphql = Math.max(maxActiveGraphql, activeGraphql);
          await new Promise(resolve => setTimeout(resolve, 10));
          activeGraphql -= 1;
          return mockGraphqlInteractionsResponse(init, () => ({
            issueCommentsHasNextPage: true,
          }));
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/pulls?')) {
          return mockGithubJsonResponse(prListJson);
        }
        if (urlString.includes('/orgs/Kilo-Org/members')) {
          return emptyOrgMembersResponse();
        }
        if (urlString.includes('/repos/Kilo-Org/kilocode/issues/')) {
          activeRest += 1;
          maxActiveRest = Math.max(maxActiveRest, activeRest);
          await new Promise(resolve => setTimeout(resolve, 10));
          activeRest -= 1;
          return mockGithubJsonResponse([]);
        }
        throw new Error(`Unexpected fetch: ${urlString}`);
      });

    try {
      const { getKilocodeRepoOpenPullRequestsSummary } = await importModule();
      const summary = await getKilocodeRepoOpenPullRequestsSummary({
        ttlMs: 0,
        repos: ['kilocode'],
        commentConcurrency: 2,
        maxIssueCommentPages: 2,
        maxReviewCommentPages: 1,
        maxPullRequestReviewPages: 1,
      });

      expect(summary.externalOpenPullRequestsList).toHaveLength(60);
      expect(maxActiveGraphql).toBeLessThanOrEqual(2);
      expect(maxActiveRest).toBeLessThanOrEqual(2);
      expect(maxActiveGraphql).toBe(2);
      expect(maxActiveRest).toBe(2);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
