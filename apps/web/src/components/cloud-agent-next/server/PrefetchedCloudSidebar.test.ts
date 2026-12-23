import React from 'react';
import { QueryClient, QueryClientProvider, hydrate, useQueryClient } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { PrefetchedCloudSidebar } from './PrefetchedCloudSidebar';

Object.assign(globalThis, { React });
const mockList = jest.fn<Promise<unknown>, [unknown]>();
const mockWorkspaces = jest.fn<Promise<unknown>, [unknown]>();
const mockDetails = jest.fn();
const mockPreferences = jest.fn();
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({ createTRPCContext: async () => ({}) }));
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

it('defaults optional children to null', async () => {
  const { userId, organizationId, updatedSince, preferences } = scope;
  const page = await PrefetchedCloudSidebar({
    userId,
    organizationId,
    updatedSince,
    preferences,
  });
  expect(page.props.children).toBeNull();
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['list', { userId: scope.userId }])).toEqual({ cliSessions: [] });
  client.clear();
});

it('renders children with prefetched sidebar data during server rendering', async () => {
  const { userId, organizationId, updatedSince, preferences } = scope;
  function SidebarData(): React.ReactNode {
    const client = useQueryClient();
    const list = client.getQueryData<{ cliSessions: unknown[] }>([
      'list',
      { userId: scope.userId },
    ]);
    return React.createElement('div', null, `sessions:${list?.cliSessions.length ?? 'missing'}`);
  }
  const page = await PrefetchedCloudSidebar({
    userId,
    organizationId,
    updatedSince,
    preferences,
    children: React.createElement(SidebarData),
  });
  const html = renderToString(
    React.createElement(QueryClientProvider, { client: new QueryClient() }, page)
  );
  expect(html).toContain('sessions:0');
});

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
