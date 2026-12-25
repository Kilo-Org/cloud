import React from 'react';
import { QueryClient, hydrate } from '@tanstack/react-query';
import { PrefetchedCloudSidebar } from './PrefetchedCloudSidebar';

Object.assign(globalThis, { React });
const mockList = jest.fn<Promise<unknown>, [unknown]>();
const mockWorkspaces = jest.fn<Promise<unknown>, [unknown]>();
const mockDetails = jest.fn();
const mockPreferences = jest.fn();
const mockCreateTRPCContext = jest.fn<Promise<unknown>, [unknown?]>(async () => ({}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts?: unknown) => mockCreateTRPCContext(opts),
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
    cliSessionsV2: {
      list: {
        queryOptions: (input: unknown) => ({ queryKey: ['list'], queryFn: () => mockList(input) }),
      },
      listWorkspaces: {
        infiniteQueryOptions: (input: unknown) => ({
          queryKey: ['workspaces'],
          initialPageParam: undefined,
          queryFn: () => mockWorkspaces(input),
        }),
      },
      worktreeDetails: { queryOptions: mockDetails },
    },
    cloudAgentSettings: { getWorkspaceOrder: { queryOptions: mockPreferences } },
    workspaceFolders: {
      list: {
        queryOptions: () => ({ queryKey: ['folders'], queryFn: async () => ({ folders: [] }) }),
      },
    },
  }),
}));

const scope = {
  userId: 'synthetic-user',
  organizationId: null,
  updatedSince: '2026-11-01T00:00:00.000Z',
  preferences: null,
  children: null,
};
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockList.mockResolvedValue({ cliSessions: [] });
  mockWorkspaces.mockResolvedValue({
    workspaces: [
      {
        worktreeId: 'worktree_synthetic',
        openChatCount: 0,
        closedChatCount: 1,
      },
    ],
    workspaceOrder: 'manual',
    nextCursor: null,
    truncated: false,
    destinationTotals: {},
  });
});
afterEach(() => jest.useRealTimers());

it('hydrates workspace counts and standalone sessions without details or a separate order request', async () => {
  const page = await PrefetchedCloudSidebar(scope);
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ standaloneOnly: true }));
  expect(client.getQueryData(['workspaces', { userId: scope.userId }])).toMatchObject({
    pages: [{ workspaces: [{ openChatCount: 0, closedChatCount: 1 }] }],
  });
  expect(client.getQueryData(['list', { userId: scope.userId }])).toEqual({ cliSessions: [] });
  expect(mockDetails).not.toHaveBeenCalled();
  expect(mockPreferences).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
  client.clear();
});

it('hydrates state without wrapping a child subtree', async () => {
  const page = await PrefetchedCloudSidebar({
    userId: scope.userId,
    organizationId: scope.organizationId,
    updatedSince: scope.updatedSince,
    preferences: scope.preferences,
  });
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(page.props.children).toBeUndefined();
  expect(client.getQueryData(['list', { userId: scope.userId }])).toEqual({ cliSessions: [] });
  client.clear();
});

it('reuses layout auth by forwarding resolvedAuth to the tRPC context', async () => {
  const resolvedAuth = {
    user: { id: scope.userId },
  } as NonNullable<Parameters<typeof PrefetchedCloudSidebar>[0]['resolvedAuth']>;
  await PrefetchedCloudSidebar({ ...scope, resolvedAuth });
  expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth });
});

it('falls back to context auth when no resolved auth is supplied', async () => {
  await PrefetchedCloudSidebar(scope);
  expect(mockCreateTRPCContext).toHaveBeenCalledWith(undefined);
});

it('keeps sibling prefetch results when workspace summaries fail', async () => {
  mockWorkspaces.mockRejectedValue(new Error('Workspace list unavailable'));
  const page = await PrefetchedCloudSidebar(scope);
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['list', { userId: scope.userId }])).toEqual({ cliSessions: [] });
  expect(mockDetails).not.toHaveBeenCalled();
  client.clear();
});

it('returns at the deadline without adding per-workspace requests', async () => {
  mockWorkspaces.mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 1_600));
    return { workspaces: [] };
  });
  const promise = PrefetchedCloudSidebar(scope);
  await jest.advanceTimersByTimeAsync(1_500);
  await promise;
  expect(mockDetails).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(100);
  expect(jest.getTimerCount()).toBe(0);
});
