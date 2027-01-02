import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const AUTH_RESPONSE = { user: { id: 'user-1' }, authFailedResponse: null };
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const GITHUB_PERSONAL_STATUS = { installed: true, installation: { id: 1 } };
const GITHUB_ORG_STATUS = { organization: { id: ORG_ID }, installations: [] };
const GITLAB_STATUS = { connected: false, installation: null };

const mockCaptureException = jest.fn();
const mockGetServerComponentAuth = jest.fn<() => Promise<unknown>>();
const mockCreateTRPCContext = jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<unknown>>();
const mockGetGitHubInstallation = jest.fn<(signal?: AbortSignal) => Promise<unknown>>();
const mockListOrganizationInstallations = jest.fn<(signal?: AbortSignal) => Promise<unknown>>();
const mockGetGitLabInstallation = jest.fn<(signal?: AbortSignal) => Promise<unknown>>();
const mockGitHubIntegrationDetails = jest.fn((_props: unknown) => null);
const mockGitLabIntegrationDetails = jest.fn((_props: unknown) => null);

type QueryInput = { organizationId?: string; includeRepositoriesPreview?: boolean } | undefined;
type QueryOptionsInput = { trpc?: { abortOnUnmount?: boolean } } | undefined;

const mockGitHubGetInstallationOptions = jest.fn(
  (input: QueryInput, _options?: QueryOptionsInput) => ({
    queryKey: ['githubApps', 'getInstallation', input?.organizationId ?? 'personal'],
    queryFn: ({ signal }: { signal: AbortSignal }) => mockGetGitHubInstallation(signal),
  })
);
const mockListOrganizationInstallationsOptions = jest.fn(
  (input: { organizationId: string }, _options?: QueryOptionsInput) => ({
    queryKey: ['githubApps', 'listOrganizationInstallations', input],
    queryFn: ({ signal }: { signal: AbortSignal }) => mockListOrganizationInstallations(signal),
  })
);
const mockGitLabGetInstallationOptions = jest.fn(
  (input: QueryInput, _options?: QueryOptionsInput) => ({
    queryKey: ['gitlab', 'getInstallation', input?.organizationId ?? 'personal'],
    queryFn: ({ signal }: { signal: AbortSignal }) => mockGetGitLabInstallation(signal),
  })
);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  githubApps: {
    getInstallation: { queryOptions: mockGitHubGetInstallationOptions },
    listOrganizationInstallations: {
      queryOptions: mockListOrganizationInstallationsOptions,
    },
  },
  gitlab: {
    getInstallation: { queryOptions: mockGitLabGetInstallationOptions },
  },
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: mockGetServerComponentAuth,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@/components/integrations/GitHubIntegrationDetails', () => ({
  GitHubIntegrationDetails: mockGitHubIntegrationDetails,
}));
jest.mock('@/components/integrations/GitLabIntegrationDetails', () => ({
  GitLabIntegrationDetails: mockGitLabIntegrationDetails,
}));
jest.mock('next/navigation', () => ({
  notFound: jest.fn(() => {
    throw new Error('not found');
  }),
}));

type ElementProps = {
  children?: React.ReactNode;
  state?: unknown;
} & Record<string, unknown>;
type PageElement = React.ReactElement<ElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<ElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

async function loadGitHubHelper() {
  return (await import('./PrefetchedGitHubIntegrationDetails')).PrefetchedGitHubIntegrationDetails;
}

async function loadGitLabHelper() {
  return (await import('./PrefetchedGitLabIntegrationDetails')).PrefetchedGitLabIntegrationDetails;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
  mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  mockGetGitHubInstallation.mockResolvedValue(GITHUB_PERSONAL_STATUS);
  mockListOrganizationInstallations.mockResolvedValue(GITHUB_ORG_STATUS);
  mockGetGitLabInstallation.mockResolvedValue(GITLAB_STATUS);
});

describe('PrefetchedGitHubIntegrationDetails', () => {
  it('prefetches personal getInstallation status and forwards all detail props', async () => {
    const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();

    const node = await PrefetchedGitHubIntegrationDetails({
      organizationId: undefined,
      success: true,
      userConnectionSuccess: false,
      error: 'previous_error',
      pendingApproval: false,
      existingPendingOrg: 'pending-org',
      appReturnPath: '/setup',
    });

    expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockGitHubGetInstallationOptions).toHaveBeenCalledTimes(1);
    expect(mockGitHubGetInstallationOptions).toHaveBeenCalledWith(
      { includeRepositoriesPreview: true },
      { trpc: { abortOnUnmount: true } }
    );
    expect(mockListOrganizationInstallationsOptions).not.toHaveBeenCalled();
    expect(mockGetGitHubInstallation).toHaveBeenCalledTimes(1);
    expect(hydratedQueryData(node, ['githubApps', 'getInstallation', 'personal'])).toEqual(
      GITHUB_PERSONAL_STATUS
    );
    const details = collectElements(node).find(
      element => element.type === mockGitHubIntegrationDetails
    );
    expect(details?.props).toEqual({
      organizationId: undefined,
      success: true,
      userConnectionSuccess: false,
      error: 'previous_error',
      pendingApproval: false,
      existingPendingOrg: 'pending-org',
      appReturnPath: '/setup',
    });
  });

  it('prefetches organization installations without appReturnPath', async () => {
    const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();

    const node = await PrefetchedGitHubIntegrationDetails({
      organizationId: ORG_ID,
      success: false,
      error: 'unauthorized',
      pendingApproval: false,
      existingPendingOrg: undefined,
      appReturnPath: undefined,
    });

    expect(mockListOrganizationInstallationsOptions).toHaveBeenCalledTimes(1);
    expect(mockListOrganizationInstallationsOptions).toHaveBeenCalledWith(
      { organizationId: ORG_ID },
      { trpc: { abortOnUnmount: true } }
    );
    expect(mockGitHubGetInstallationOptions).not.toHaveBeenCalled();
    expect(mockListOrganizationInstallations).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(
      hydratedQueryData(node, [
        'githubApps',
        'listOrganizationInstallations',
        { organizationId: ORG_ID },
      ])
    ).toEqual(GITHUB_ORG_STATUS);
    const details = collectElements(node).find(
      element => element.type === mockGitHubIntegrationDetails
    );
    expect(details?.props).toEqual({
      organizationId: ORG_ID,
      success: false,
      error: 'unauthorized',
      pendingApproval: false,
      existingPendingOrg: undefined,
      appReturnPath: undefined,
    });
  });

  it('prefetches organization-scoped getInstallation when appReturnPath is set', async () => {
    const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();

    const node = await PrefetchedGitHubIntegrationDetails({
      organizationId: ORG_ID,
      appReturnPath: '/return',
    });

    expect(mockGitHubGetInstallationOptions).toHaveBeenCalledTimes(1);
    expect(mockGitHubGetInstallationOptions).toHaveBeenCalledWith(
      { organizationId: ORG_ID, includeRepositoriesPreview: true },
      { trpc: { abortOnUnmount: true } }
    );
    expect(mockListOrganizationInstallationsOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(node, ['githubApps', 'getInstallation', ORG_ID])).toEqual(
      GITHUB_PERSONAL_STATUS
    );
  });

  it('falls back to the client query when the server prefetch fails', async () => {
    const prefetchError = new Error('GitHub status unavailable');
    mockCreateTRPCContext.mockRejectedValueOnce(prefetchError);
    const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();

    const node = await PrefetchedGitHubIntegrationDetails({ organizationId: ORG_ID });

    expect(mockCaptureException).toHaveBeenCalledWith(prefetchError);
    expect(
      hydratedQueryData(node, [
        'githubApps',
        'listOrganizationInstallations',
        { organizationId: ORG_ID },
      ])
    ).toBeUndefined();
    expect(
      collectElements(node).some(element => element.type === mockGitHubIntegrationDetails)
    ).toBe(true);
  });

  it('does not report expected auth refusals during prefetch', async () => {
    const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();

    for (const code of ['UNAUTHORIZED', 'FORBIDDEN'] as const) {
      mockCreateTRPCContext.mockRejectedValueOnce(new TRPCError({ code }));
      const node = await PrefetchedGitHubIntegrationDetails({ organizationId: ORG_ID });
      expect(
        hydratedQueryData(node, [
          'githubApps',
          'listOrganizationInstallations',
          { organizationId: ORG_ID },
        ])
      ).toBeUndefined();
    }

    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('aborts the in-flight query and renders without data on timeout', async () => {
    jest.useFakeTimers();
    let statusSignal: AbortSignal | undefined;
    mockListOrganizationInstallations.mockImplementationOnce(signal => {
      statusSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    try {
      const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();
      const pending = PrefetchedGitHubIntegrationDetails({ organizationId: ORG_ID });

      await jest.advanceTimersByTimeAsync(0);
      expect(statusSignal).toBeDefined();
      expect(statusSignal?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const node = await pending;

      expect(statusSignal?.aborted).toBe(true);
      expect(mockListOrganizationInstallationsOptions).toHaveBeenCalledWith(
        { organizationId: ORG_ID },
        { trpc: { abortOnUnmount: true } }
      );
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(node, [
          'githubApps',
          'listOrganizationInstallations',
          { organizationId: ORG_ID },
        ])
      ).toBeUndefined();
      expect(
        collectElements(node).some(element => element.type === mockGitHubIntegrationDetails)
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves no request-scoped query gc timers after a successful prefetch', async () => {
    jest.useFakeTimers();
    try {
      const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();

      const node = await PrefetchedGitHubIntegrationDetails({});

      expect(jest.getTimerCount()).toBe(0);
      expect(hydratedQueryData(node, ['githubApps', 'getInstallation', 'personal'])).toEqual(
        GITHUB_PERSONAL_STATUS
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('checks the deadline before context creation and before starting the query', async () => {
    const PrefetchedGitHubIntegrationDetails = await loadGitHubHelper();
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(0);
      const skippedBeforeContext = PrefetchedGitHubIntegrationDetails({ organizationId: ORG_ID });
      nowSpy.mockReturnValue(2000);
      await skippedBeforeContext;
      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(mockListOrganizationInstallations).not.toHaveBeenCalled();

      mockCreateTRPCContext.mockImplementationOnce(async () => {
        nowSpy.mockReturnValue(4000);
        return { user: { id: 'user-1' } };
      });
      const skippedBeforeQuery = await PrefetchedGitHubIntegrationDetails({
        organizationId: ORG_ID,
      });
      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockListOrganizationInstallationsOptions).not.toHaveBeenCalled();
      expect(mockListOrganizationInstallations).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(skippedBeforeQuery, [
          'githubApps',
          'listOrganizationInstallations',
          { organizationId: ORG_ID },
        ])
      ).toBeUndefined();
      expect(
        collectElements(skippedBeforeQuery).some(
          element => element.type === mockGitHubIntegrationDetails
        )
      ).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('PrefetchedGitLabIntegrationDetails', () => {
  it('prefetches personal getInstallation status and forwards all detail props', async () => {
    const PrefetchedGitLabIntegrationDetails = await loadGitLabHelper();

    const node = await PrefetchedGitLabIntegrationDetails({
      organizationId: undefined,
      success: true,
      error: 'previous_error',
      canManage: true,
    });

    expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockGitLabGetInstallationOptions).toHaveBeenCalledTimes(1);
    expect(mockGitLabGetInstallationOptions).toHaveBeenCalledWith(undefined, {
      trpc: { abortOnUnmount: true },
    });
    expect(mockGetGitLabInstallation).toHaveBeenCalledTimes(1);
    expect(hydratedQueryData(node, ['gitlab', 'getInstallation', 'personal'])).toEqual(
      GITLAB_STATUS
    );
    const details = collectElements(node).find(
      element => element.type === mockGitLabIntegrationDetails
    );
    expect(details?.props).toEqual({
      organizationId: undefined,
      success: true,
      error: 'previous_error',
      canManage: true,
    });
  });

  it('prefetches organization-scoped getInstallation status', async () => {
    const PrefetchedGitLabIntegrationDetails = await loadGitLabHelper();

    const node = await PrefetchedGitLabIntegrationDetails({
      organizationId: ORG_ID,
      success: false,
      error: 'unauthorized',
      canManage: false,
    });

    expect(mockGitLabGetInstallationOptions).toHaveBeenCalledTimes(1);
    expect(mockGitLabGetInstallationOptions).toHaveBeenCalledWith(
      { organizationId: ORG_ID },
      { trpc: { abortOnUnmount: true } }
    );
    expect(hydratedQueryData(node, ['gitlab', 'getInstallation', ORG_ID])).toEqual(GITLAB_STATUS);
    expect(
      collectElements(node).some(element => element.type === mockGitLabIntegrationDetails)
    ).toBe(true);
  });

  it('falls back to the client query when the server prefetch fails', async () => {
    const prefetchError = new Error('GitLab status unavailable');
    mockCreateTRPCContext.mockRejectedValueOnce(prefetchError);
    const PrefetchedGitLabIntegrationDetails = await loadGitLabHelper();

    const node = await PrefetchedGitLabIntegrationDetails({ organizationId: ORG_ID });

    expect(mockCaptureException).toHaveBeenCalledWith(prefetchError);
    expect(hydratedQueryData(node, ['gitlab', 'getInstallation', ORG_ID])).toBeUndefined();
    expect(
      collectElements(node).some(element => element.type === mockGitLabIntegrationDetails)
    ).toBe(true);
  });

  it('aborts the in-flight query and renders without data on timeout', async () => {
    jest.useFakeTimers();
    let statusSignal: AbortSignal | undefined;
    mockGetGitLabInstallation.mockImplementationOnce(signal => {
      statusSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    try {
      const PrefetchedGitLabIntegrationDetails = await loadGitLabHelper();
      const pending = PrefetchedGitLabIntegrationDetails({ organizationId: ORG_ID });

      await jest.advanceTimersByTimeAsync(0);
      expect(statusSignal).toBeDefined();
      expect(statusSignal?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const node = await pending;

      expect(statusSignal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(node, ['gitlab', 'getInstallation', ORG_ID])).toBeUndefined();
      expect(
        collectElements(node).some(element => element.type === mockGitLabIntegrationDetails)
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('integration detail registry server prefetch boundaries', () => {
  it('keeps app-shell GitHub and GitLab branches off the web-session prefetch path', async () => {
    const { renderIntegrationDetail } = await import('./integration-detail-registry');

    const githubNode = await renderIntegrationDetail({
      surface: 'app-shell',
      platform: 'github',
      success: false,
      selfPath: '/cloud/sessions/1',
    });
    const gitlabNode = await renderIntegrationDetail({
      surface: 'app-shell',
      platform: 'gitlab',
      success: false,
      selfPath: '/cloud/sessions/1',
    });

    expect(githubNode).toBeTruthy();
    expect(gitlabNode).toBeTruthy();
    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(
      collectElements(githubNode).some(element => element.type === mockGitHubIntegrationDetails)
    ).toBe(true);
    expect(
      collectElements(gitlabNode).some(element => element.type === mockGitLabIntegrationDetails)
    ).toBe(true);
  });

  it('routes web GitHub and GitLab branches through their prefetched wrappers', async () => {
    const { renderIntegrationDetail } = await import('./integration-detail-registry');
    const { PrefetchedGitHubIntegrationDetails } =
      await import('./PrefetchedGitHubIntegrationDetails');
    const { PrefetchedGitLabIntegrationDetails } =
      await import('./PrefetchedGitLabIntegrationDetails');

    const githubNode = await renderIntegrationDetail({
      surface: 'web',
      platform: 'github',
      search: { success: 'installed' },
    });
    const gitlabNode = await renderIntegrationDetail({
      surface: 'web',
      platform: 'gitlab',
      search: { success: 'connected' },
    });

    expect(React.isValidElement(githubNode) && githubNode.type).toBe(
      PrefetchedGitHubIntegrationDetails
    );
    expect(React.isValidElement(gitlabNode) && gitlabNode.type).toBe(
      PrefetchedGitLabIntegrationDetails
    );
    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
  });
});
