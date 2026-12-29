import React, { Suspense } from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const mockResolvedAuth = {
  user: { id: 'user-1', google_user_name: 'Test User' },
  authFailedResponse: null,
};

type BitbucketReadiness = {
  connected: boolean;
  ready: boolean;
  missingRequiredScopes: string[];
  canManage: boolean;
  canTriggerManualReview: boolean;
};

const githubStatusData = { connected: true };
const gitlabStatusData = {
  connected: true,
  reconnectRequired: false,
  integration: {
    accountLogin: 'acme',
    repositorySelection: 'selected',
    installedAt: '2026-01-01T00:00:00.000Z',
    instanceUrl: 'https://gitlab.example.test',
  },
};
const bitbucketConnectedReady: BitbucketReadiness = {
  connected: true,
  ready: true,
  missingRequiredScopes: [],
  canManage: true,
  canTriggerManualReview: false,
};
const bitbucketConnectedNotReady: BitbucketReadiness = {
  connected: true,
  ready: false,
  missingRequiredScopes: ['repository:write'],
  canManage: true,
  canTriggerManualReview: false,
};
const bitbucketDisconnected: BitbucketReadiness = {
  connected: false,
  ready: false,
  missingRequiredScopes: ['repository:read', 'repository:write'],
  canManage: true,
  canTriggerManualReview: false,
};
const reviewConfigData = {
  actionRequired: null,
  modelSlug: 'anthropic/claude-sonnet-4',
  thinkingEffort: 'medium',
};

type MockQueryOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};
type OrganizationInput = { organizationId: string };
type ReviewConfigInput = { organizationId: string; platform: 'github' | 'gitlab' | 'bitbucket' };
type PrefetchQueryOptions = { trpc?: { abortOnUnmount?: boolean } };
const prefetchOptions = { trpc: { abortOnUnmount: true } };

const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockGetServerComponentAuth = jest.fn<() => Promise<typeof mockResolvedAuth>>();
const mockCaptureException = jest.fn();

const githubKey = (input: OrganizationInput) =>
  ['organizations', 'reviewAgent', 'getGitHubStatus', input] as const;
const gitlabKey = (input: OrganizationInput) =>
  ['organizations', 'reviewAgent', 'getGitLabStatus', input] as const;
const bitbucketKey = (input: OrganizationInput) =>
  ['organizations', 'reviewAgent', 'getBitbucketReadiness', input] as const;
const reviewConfigKey = (input: ReviewConfigInput) =>
  ['organizations', 'reviewAgent', 'getReviewConfig', input] as const;

let bitbucketReadinessData: BitbucketReadiness = bitbucketConnectedReady;
let reviewConfigDataForPlatform: unknown = reviewConfigData;

const mockGetGitHubStatusOptions = jest.fn(
  (input: OrganizationInput, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: githubKey(input),
    queryFn: () => Promise.resolve(githubStatusData),
  })
);
const mockGetGitLabStatusOptions = jest.fn(
  (input: OrganizationInput, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: gitlabKey(input),
    queryFn: () => Promise.resolve(gitlabStatusData),
  })
);
const mockGetBitbucketReadinessOptions = jest.fn(
  (input: OrganizationInput, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: bitbucketKey(input),
    queryFn: () => Promise.resolve(bitbucketReadinessData),
  })
);
const mockGetReviewConfigOptions = jest.fn(
  (input: ReviewConfigInput, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: reviewConfigKey(input),
    queryFn: () => Promise.resolve(reviewConfigDataForPlatform),
  })
);
const mockListGitHubRepositoriesOptions = jest.fn(() => {
  throw new Error('repository prefetch should not run');
});
const mockListGitLabRepositoriesOptions = jest.fn(() => {
  throw new Error('repository prefetch should not run');
});
const mockCouncilEntitlementOptions = jest.fn(() => {
  throw new Error('council entitlement prefetch should not run');
});

const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    reviewAgent: {
      getGitHubStatus: { queryOptions: mockGetGitHubStatusOptions },
      getGitLabStatus: { queryOptions: mockGetGitLabStatusOptions },
      getBitbucketReadiness: { queryOptions: mockGetBitbucketReadinessOptions },
      getReviewConfig: { queryOptions: mockGetReviewConfigOptions },
      getCouncilEntitlement: { queryOptions: mockCouncilEntitlementOptions },
      listGitHubRepositories: { queryOptions: mockListGitHubRepositoriesOptions },
      listGitLabRepositories: { queryOptions: mockListGitLabRepositoriesOptions },
    },
  },
}));

const mockReviewAgentPageClient = jest.fn((_props: Record<string, unknown>) => null);
let mockAuthorized = true;
let mockRole = 'owner';

type LayoutRenderArgs = {
  organization: { id: string; name: string };
  role: string;
  isGlobalAdmin: boolean;
  isSupport: boolean;
  auth: Record<string, unknown>;
};
type LayoutProps = {
  params: Promise<{ id: string }>;
  render: (args: LayoutRenderArgs) => React.ReactNode;
};
const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) =>
  mockAuthorized
    ? props.render({
        organization: { id: ORG_ID, name: 'Acme' },
        role: mockRole,
        isGlobalAdmin: false,
        isSupport: false,
        auth: {},
      })
    : React.createElement('div', null, 'denied')
);

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: mockGetServerComponentAuth,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('./ReviewAgentPageClient', () => ({
  ReviewAgentPageClient: mockReviewAgentPageClient,
}));
jest.mock('@/lib/integrations/validate-return-path', () => ({
  validateReturnPath: (path: string) => path,
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  canManageOrganizationBilling: (role?: string) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isLocalCodeReviewDevelopmentEnabled: () => false,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

function renderLayout(pageElement: React.ReactNode): React.ReactNode {
  const layout = collectElements(pageElement).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  return mockOrganizationByPageLayout(layout.props as unknown as LayoutProps);
}

async function resolveContent(pageElement: React.ReactNode): Promise<React.ReactNode> {
  const rendered = renderLayout(pageElement);
  const suspense = collectElements(rendered).find(element => element.type === Suspense);
  if (!suspense) throw new Error('missing Suspense');
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing review agent page content');
  }
  return (child.type as unknown as AsyncContent)(child.props);
}

async function loadPageElement(search: Record<string, string> = {}) {
  const Page = (await import('./page')).default;
  return await Page({
    params: Promise.resolve({ id: ORG_ID }),
    searchParams: Promise.resolve(search),
  });
}

async function renderPage(search: Record<string, string> = {}) {
  const pageElement = await loadPageElement(search);
  const content = await resolveContent(pageElement);
  return { pageElement, rendered: renderLayout(pageElement), content };
}

function hydratedBoundaryState(node: React.ReactNode) {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  return boundary.props.state as Parameters<typeof hydrate>[1];
}

function findClientProps(node: React.ReactNode) {
  const client = collectElements(node).find(element => element.type === mockReviewAgentPageClient);
  if (!client) throw new Error('missing ReviewAgentPageClient');
  return client.props;
}

describe('Organization review agent page prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthorized = true;
    mockRole = 'owner';
    bitbucketReadinessData = bitbucketConnectedReady;
    reviewConfigDataForPlatform = reviewConfigData;
    mockGetServerComponentAuth.mockResolvedValue(mockResolvedAuth);
    mockCreateTRPCContext.mockResolvedValue({
      user: { id: 'user-1' },
      signedOrganizationId: ORG_ID,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('prefetches only the initial platform status and selected config with the full request context', async () => {
    const { content } = await renderPage({});

    expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: mockResolvedAuth });
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        router: {},
        ctx: expect.objectContaining({
          user: { id: 'user-1' },
          signedOrganizationId: ORG_ID,
        }),
        queryClient: expect.any(QueryClient),
      })
    );
    expect(mockListGitHubRepositoriesOptions).not.toHaveBeenCalled();
    expect(mockListGitLabRepositoriesOptions).not.toHaveBeenCalled();
    expect(mockCouncilEntitlementOptions).not.toHaveBeenCalled();
    const scopedInput = { organizationId: ORG_ID };
    expect(mockGetGitHubStatusOptions).toHaveBeenCalledWith(scopedInput, prefetchOptions);
    expect(mockGetGitLabStatusOptions).not.toHaveBeenCalled();
    expect(mockGetBitbucketReadinessOptions).not.toHaveBeenCalled();
    expect(mockGetReviewConfigOptions).toHaveBeenCalledWith(
      {
        organizationId: ORG_ID,
        platform: 'github',
      },
      prefetchOptions
    );

    expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toEqual(
      githubStatusData
    );
    expect(hydratedQueryData(content, gitlabKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(hydratedQueryData(content, bitbucketKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(
      hydratedQueryData(content, reviewConfigKey({ organizationId: ORG_ID, platform: 'github' }))
    ).toEqual(reviewConfigData);
    expect(findClientProps(content)).toMatchObject({
      organizationId: ORG_ID,
      organizationName: 'Acme',
      initialPlatform: 'github',
      initialTab: 'config',
      canManageGitLab: true,
    });
  });

  it.each([
    { platform: 'github', readiness: bitbucketConnectedReady },
    { platform: 'gitlab', readiness: bitbucketConnectedNotReady },
    { platform: 'bitbucket', readiness: bitbucketConnectedReady },
    { platform: 'bitbucket', readiness: bitbucketDisconnected },
  ] as const)(
    'prefetches only the $platform status, configuration, and $readiness.connected/$readiness.ready Bitbucket readiness',
    async ({ platform, readiness }) => {
      bitbucketReadinessData = readiness;
      const selectedConfig = { ...reviewConfigData, platform };
      reviewConfigDataForPlatform = selectedConfig;

      const { content } = await renderPage({ platform });

      const scopedInput = { organizationId: ORG_ID };
      const statusMocks = {
        github: mockGetGitHubStatusOptions,
        gitlab: mockGetGitLabStatusOptions,
        bitbucket: mockGetBitbucketReadinessOptions,
      } as const;
      for (const [candidatePlatform, mock] of Object.entries(statusMocks)) {
        if (candidatePlatform === platform) {
          expect(mock).toHaveBeenCalledTimes(1);
          expect(mock).toHaveBeenCalledWith(scopedInput, prefetchOptions);
        } else {
          expect(mock).not.toHaveBeenCalled();
        }
      }
      expect(mockGetReviewConfigOptions).toHaveBeenCalledTimes(1);
      expect(mockGetReviewConfigOptions).toHaveBeenCalledWith(
        {
          organizationId: ORG_ID,
          platform,
        },
        prefetchOptions
      );
      expect(hydratedQueryData(content, githubKey(scopedInput))).toEqual(
        platform === 'github' ? githubStatusData : undefined
      );
      expect(hydratedQueryData(content, gitlabKey(scopedInput))).toEqual(
        platform === 'gitlab' ? gitlabStatusData : undefined
      );
      expect(hydratedQueryData(content, bitbucketKey(scopedInput))).toEqual(
        platform === 'bitbucket' ? readiness : undefined
      );
      expect(
        hydratedQueryData(content, reviewConfigKey({ organizationId: ORG_ID, platform }))
      ).toEqual(selectedConfig);
      expect(findClientProps(content)).toMatchObject({ initialPlatform: platform });
    }
  );

  it('hydrates the exact keys so fresh client queries reuse seeded data and refetch after invalidation', async () => {
    const { content } = await renderPage({ platform: 'bitbucket' });
    const hydrated = new QueryClient({
      defaultOptions: { queries: { staleTime: 60 * 1000 } },
    });
    hydrate(hydrated, hydratedBoundaryState(content));

    expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(hydratedQueryData(content, gitlabKey({ organizationId: ORG_ID }))).toBeUndefined();

    const browserFetches = jest.fn(() => undefined);
    const browserQuery = (queryKey: readonly unknown[], value: unknown) => ({
      queryKey,
      queryFn: () => {
        browserFetches();
        return Promise.resolve(value);
      },
    });
    const browserQueries = [
      browserQuery(bitbucketKey({ organizationId: ORG_ID }), bitbucketConnectedReady),
      browserQuery(
        reviewConfigKey({ organizationId: ORG_ID, platform: 'bitbucket' }),
        reviewConfigData
      ),
    ];
    for (const query of browserQueries) {
      await expect(hydrated.fetchQuery(query)).resolves.toBeDefined();
    }
    expect(browserFetches).not.toHaveBeenCalled();
    expect(hydrated.getQueryData(bitbucketKey({ organizationId: ORG_ID }))).toEqual(
      bitbucketConnectedReady
    );

    await hydrated.invalidateQueries({
      queryKey: bitbucketKey({ organizationId: ORG_ID }),
      exact: true,
    });
    await expect(
      hydrated.fetchQuery(
        browserQuery(bitbucketKey({ organizationId: ORG_ID }), bitbucketConnectedReady)
      )
    ).resolves.toEqual(bitbucketConnectedReady);
    expect(browserFetches).toHaveBeenCalledTimes(1);
    hydrated.clear();
  });

  const failureCases: Array<{
    name: string;
    search: Record<string, string>;
    platform: 'github' | 'gitlab' | 'bitbucket';
    override: (error: Error) => void;
    key: readonly unknown[];
  }> = [
    {
      name: 'GitHub status',
      search: {},
      platform: 'github',
      override: (error: Error) =>
        mockGetGitHubStatusOptions.mockImplementationOnce(input => ({
          queryKey: githubKey(input),
          queryFn: () => Promise.reject(error),
        })),
      key: githubKey({ organizationId: ORG_ID }),
    },
    {
      name: 'GitLab status',
      search: { platform: 'gitlab' },
      platform: 'gitlab',
      override: (error: Error) =>
        mockGetGitLabStatusOptions.mockImplementationOnce(input => ({
          queryKey: gitlabKey(input),
          queryFn: () => Promise.reject(error),
        })),
      key: gitlabKey({ organizationId: ORG_ID }),
    },
    {
      name: 'Bitbucket readiness',
      search: { platform: 'bitbucket' },
      platform: 'bitbucket',
      override: (error: Error) =>
        mockGetBitbucketReadinessOptions.mockImplementationOnce(input => ({
          queryKey: bitbucketKey(input),
          queryFn: () => Promise.reject(error),
        })),
      key: bitbucketKey({ organizationId: ORG_ID }),
    },
    {
      name: 'review config',
      search: {},
      platform: 'github',
      override: (error: Error) =>
        mockGetReviewConfigOptions.mockImplementationOnce(input => ({
          queryKey: reviewConfigKey(input),
          queryFn: () => Promise.reject(error),
        })),
      key: reviewConfigKey({ organizationId: ORG_ID, platform: 'github' }),
    },
  ];

  it.each(failureCases)(
    'keeps successful sibling results when $name fails',
    async ({ override, key, name, search, platform }) => {
      const failure = new Error(`${name} failed`);
      override(failure);
      const { content } = await renderPage(search);

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(failure);
      expect(hydratedQueryData(content, key)).toBeUndefined();
      expect(
        collectElements(content).some(element => element.type === mockReviewAgentPageClient)
      ).toBe(true);

      const selectedStatusKey =
        platform === 'github'
          ? githubKey({ organizationId: ORG_ID })
          : platform === 'gitlab'
            ? gitlabKey({ organizationId: ORG_ID })
            : bitbucketKey({ organizationId: ORG_ID });
      const keys = [selectedStatusKey, reviewConfigKey({ organizationId: ORG_ID, platform })];
      for (const candidate of keys) {
        if (JSON.stringify(candidate) === JSON.stringify(key)) continue;
        expect(hydratedQueryData(content, candidate)).toBeDefined();
      }
    }
  );

  it('renders the client without hydration when the prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const { content } = await renderPage({});

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(hydratedQueryData(content, bitbucketKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(findClientProps(content)).toMatchObject({ organizationId: ORG_ID });
  });

  it('does not report expected authorization refusals from the prefetch context', async () => {
    mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    const { content } = await renderPage({});

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(findClientProps(content)).toMatchObject({ organizationId: ORG_ID });
  });

  it('keeps partial success and cancels the remaining prefetches on timeout', async () => {
    jest.useFakeTimers();
    let aborted = false;
    mockGetGitHubStatusOptions.mockReturnValueOnce({
      queryKey: githubKey({ organizationId: ORG_ID }),
      queryFn: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const pageElement = await loadPageElement({});
    const contentPromise = resolveContent(pageElement);

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1500);
    const content = await contentPromise;

    expect(aborted).toBe(true);
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(hydratedQueryData(content, gitlabKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(hydratedQueryData(content, bitbucketKey({ organizationId: ORG_ID }))).toBeUndefined();
    expect(
      hydratedQueryData(content, reviewConfigKey({ organizationId: ORG_ID, platform: 'github' }))
    ).toEqual(reviewConfigData);
    expect(findClientProps(content)).toMatchObject({ organizationId: ORG_ID });
  });

  it('reports a genuine query failure even when a sibling query times out', async () => {
    jest.useFakeTimers();
    try {
      const queryError = new Error('GitHub status failed');
      mockGetGitHubStatusOptions.mockReturnValueOnce({
        queryKey: githubKey({ organizationId: ORG_ID }),
        queryFn: () => Promise.reject(queryError),
      });
      mockGetReviewConfigOptions.mockReturnValueOnce({
        queryKey: reviewConfigKey({ organizationId: ORG_ID, platform: 'github' }),
        queryFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      });
      const pageElement = await loadPageElement({});
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(queryError);
      expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toBeUndefined();
      expect(
        hydratedQueryData(content, reviewConfigKey({ organizationId: ORG_ID, platform: 'github' }))
      ).toBeUndefined();
      expect(findClientProps(content)).toMatchObject({ organizationId: ORG_ID });
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a late context failure after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (reason: unknown) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const pageElement = await loadPageElement({});
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      const lateError = new Error('late context failure');
      rejectContext(lateError);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(lateError);
      expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toBeUndefined();
      expect(findClientProps(content)).toMatchObject({ organizationId: ORG_ID });
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips prefetch when the timeout elapses before the context resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );
      const pageElement = await loadPageElement({});
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(content, githubKey({ organizationId: ORG_ID }))).toBeUndefined();
      expect(findClientProps(content)).toMatchObject({ organizationId: ORG_ID });
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not prefetch when organization authorization fails', async () => {
    mockAuthorized = false;
    const pageElement = await loadPageElement({});

    const rendered = renderLayout(pageElement);

    expect(mockOrganizationByPageLayout).toHaveBeenCalledTimes(1);
    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(collectElements(rendered).some(element => element.type === HydrationBoundary)).toBe(
      false
    );
  });
});
