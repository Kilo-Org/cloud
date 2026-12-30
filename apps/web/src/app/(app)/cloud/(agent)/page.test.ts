import React, { Suspense } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

type ServerAuthResult = {
  auth: { user: { id: string } };
  user: { id: string };
};

const mockGetServerComponentUserOrRedirect =
  jest.fn<(callbackPath: string) => Promise<ServerAuthResult>>();
const mockCreateTRPCContext = jest.fn<(options: unknown) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockNewSessionPanel = jest.fn((_props: { userId: string }) => null);

type RepositoriesData = { repositories: unknown[] };

const ELIGIBILITY_DATA = { isEligible: true, accessLevel: 'full' };
const GITHUB_DATA: RepositoriesData = { repositories: [] };
const GITLAB_DATA: RepositoriesData = { repositories: [] };
const RECENT_DATA: RepositoriesData = { repositories: [] };

const QUERY_OPTIONS = { trpc: { abortOnUnmount: true } };
const mockCheckEligibilityOptions = jest.fn((input?: unknown, _options?: unknown) => ({
  queryKey: [['cloudAgentNext', 'checkEligibility'], { input }],
  queryFn: () => Promise.resolve(ELIGIBILITY_DATA),
}));
const mockListGitHubOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: [['cloudAgentNext', 'listGitHubRepositories'], { input }],
  queryFn: () => Promise.resolve(GITHUB_DATA),
}));
const mockListGitLabOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: [['cloudAgentNext', 'listGitLabRepositories'], { input }],
  queryFn: () => Promise.resolve(GITLAB_DATA),
}));
const mockRecentRepositoriesOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: [['cliSessionsV2', 'recentRepositories'], { input }],
  queryFn: () => Promise.resolve(RECENT_DATA),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  cloudAgentNext: {
    checkEligibility: { queryOptions: mockCheckEligibilityOptions },
    listGitHubRepositories: { queryOptions: mockListGitHubOptions },
    listGitLabRepositories: { queryOptions: mockListGitLabOptions },
  },
  cliSessionsV2: {
    recentRepositories: { queryOptions: mockRecentRepositoriesOptions },
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('@/components/cloud-agent-next/NewSessionPanel', () => ({
  NewSessionPanel: mockNewSessionPanel,
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('PersonalCloudPage sign-in callback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: { user: { id: 'user-1' } },
      user: { id: 'user-1' },
    });
  });

  it('preserves the personal profile deep link across sign-in', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(
      PersonalCloudPage({ searchParams: Promise.resolve({ settings: 'profiles' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%3Fsettings%3Dprofiles'
    );
  });

  it('preserves the bare settings query across sign-in', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(
      PersonalCloudPage({ searchParams: Promise.resolve({ settings: '' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%3Fsettings%3D'
    );
  });

  it('keeps the plain cloud callback without a settings query', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(PersonalCloudPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud'
    );
  });
});

type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

async function loadRenderedPage() {
  const { default: PersonalCloudPage } = await import('./page');
  const tree = await PersonalCloudPage({ searchParams: Promise.resolve({}) });
  const elements = collectElements(tree);
  const panel = elements.find(element => element.type === mockNewSessionPanel);
  const suspense = elements.find(element => element.type === Suspense);
  if (!panel || !suspense) throw new Error('missing new-session panel or Suspense boundary');
  expect(panel.props).toMatchObject({ userId: 'user-1' });
  expect(suspense.props.fallback).toBeNull();
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing metadata prefetch child');
  }
  const boundary = await (child.type as unknown as AsyncContent)(child.props);
  return { tree, boundary };
}

describe('PersonalCloudPage metadata prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: { user: { id: 'user-1' } },
      user: { id: 'user-1' },
    });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockCheckEligibilityOptions.mockImplementation((input?: unknown) => ({
      queryKey: [['cloudAgentNext', 'checkEligibility'], { input }],
      queryFn: () => Promise.resolve(ELIGIBILITY_DATA),
    }));
    mockListGitHubOptions.mockImplementation((input: unknown) => ({
      queryKey: [['cloudAgentNext', 'listGitHubRepositories'], { input }],
      queryFn: () => Promise.resolve(GITHUB_DATA),
    }));
    mockListGitLabOptions.mockImplementation((input: unknown) => ({
      queryKey: [['cloudAgentNext', 'listGitLabRepositories'], { input }],
      queryFn: () => Promise.resolve(GITLAB_DATA),
    }));
    mockRecentRepositoriesOptions.mockImplementation((input: unknown) => ({
      queryKey: [['cliSessionsV2', 'recentRepositories'], { input }],
      queryFn: () => Promise.resolve(RECENT_DATA),
    }));
  });

  it('streams metadata queries with user-scoped recent repositories', async () => {
    const { boundary } = await loadRenderedPage();

    expect(mockCreateTRPCContext).toHaveBeenCalledWith({
      resolvedAuth: { user: { id: 'user-1' } },
    });
    expect(mockCheckEligibilityOptions).toHaveBeenCalledWith(undefined, QUERY_OPTIONS);
    expect(mockListGitHubOptions).toHaveBeenCalledWith({ forceRefresh: false }, QUERY_OPTIONS);
    expect(mockListGitLabOptions).toHaveBeenCalledWith({ forceRefresh: false }, QUERY_OPTIONS);
    expect(mockRecentRepositoriesOptions).toHaveBeenCalledWith(
      { organizationId: null, updatedSince: expect.any(String) },
      QUERY_OPTIONS
    );

    expect(
      hydratedQueryData(boundary, [['cloudAgentNext', 'checkEligibility'], { input: undefined }])
    ).toEqual(ELIGIBILITY_DATA);
    expect(
      hydratedQueryData(boundary, [
        ['cloudAgentNext', 'listGitHubRepositories'],
        { input: { forceRefresh: false } },
      ])
    ).toEqual(GITHUB_DATA);
    expect(
      hydratedQueryData(boundary, [
        ['cloudAgentNext', 'listGitLabRepositories'],
        { input: { forceRefresh: false } },
      ])
    ).toEqual(GITLAB_DATA);
    expect(mockRecentRepositoriesOptions.mock.calls[0]?.[0]).toEqual({
      organizationId: null,
      updatedSince: expect.any(String),
    });
    const recentKey = hydratedQueryData(boundary, [
      ['cliSessionsV2', 'recentRepositories'],
      {
        input: mockRecentRepositoriesOptions.mock.calls[0]?.[0],
        userId: 'user-1',
      },
    ]);
    expect(recentKey).toEqual(RECENT_DATA);
  });

  it('reports query failures and still renders the panel', async () => {
    const error = new Error('metadata unavailable');
    mockListGitHubOptions.mockReturnValueOnce({
      queryKey: [['cloudAgentNext', 'listGitHubRepositories'], { input: { forceRefresh: false } }],
      queryFn: () => Promise.reject(error),
    });

    const { tree, boundary } = await loadRenderedPage();

    expect(mockCaptureException).toHaveBeenCalledWith(error);
    expect(collectElements(tree).some(element => element.type === mockNewSessionPanel)).toBe(true);
    expect(
      hydratedQueryData(boundary, [['cloudAgentNext', 'checkEligibility'], { input: undefined }])
    ).toEqual(ELIGIBILITY_DATA);
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const { boundary } = await loadRenderedPage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(boundary, [['cloudAgentNext', 'checkEligibility'], { input: undefined }])
      ).toBeUndefined();
    }
  );

  it('skips prefetch when the timeout elapses before context resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );
      const pending = loadRenderedPage();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const { boundary } = await pending;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(boundary, [['cloudAgentNext', 'checkEligibility'], { input: undefined }])
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels in-flight queries on timeout and ignores late failures', async () => {
    jest.useFakeTimers();
    const cancelSpy = jest.spyOn(QueryClient.prototype, 'cancelQueries');
    try {
      const pending = Promise.withResolvers<RepositoriesData>();
      void pending.promise.catch(() => undefined);
      mockListGitHubOptions.mockReturnValueOnce({
        queryKey: [['cloudAgentNext', 'listGitHubRepositories'], { input: {} }],
        queryFn: () => pending.promise,
      });
      const pagePromise = loadRenderedPage();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      await pagePromise;

      expect(cancelSpy).toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();

      pending.reject(new Error('late failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      cancelSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
