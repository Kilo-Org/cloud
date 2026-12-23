import React from 'react';
import { QueryClient, hydrate } from '@tanstack/react-query';
import { PrefetchedCloudSidebar } from './PrefetchedCloudSidebar';

Object.assign(globalThis, { React });
const mockList = jest.fn<Promise<unknown>, [unknown]>();
const mockWorkspaces = jest.fn<Promise<unknown>, [unknown]>();
const mockFolders = jest.fn<Promise<unknown>, []>();
const mockDetails = jest.fn();
const mockPreferences = jest.fn();
const mockCaptureException = jest.fn();
const mockCreateTRPCContext = jest.fn<Promise<object>, []>(async () => ({}));
const mockListSignals: Array<AbortSignal | undefined> = [];
const mockWorkspaceSignals: Array<AbortSignal | undefined> = [];
const mockFolderSignals: Array<AbortSignal | undefined> = [];
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: () => mockCreateTRPCContext(),
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
    cliSessionsV2: {
      list: {
        queryOptions: (input: unknown) => ({
          queryKey: ['list'],
          queryFn: ({ signal }: { signal?: AbortSignal }) => {
            mockListSignals.push(signal);
            return mockList(input);
          },
        }),
      },
      listWorkspaces: {
        infiniteQueryOptions: (input: unknown) => ({
          queryKey: ['workspaces'],
          initialPageParam: undefined,
          queryFn: ({ signal }: { signal?: AbortSignal }) => {
            mockWorkspaceSignals.push(signal);
            return mockWorkspaces(input);
          },
        }),
      },
      worktreeDetails: { queryOptions: mockDetails },
    },
    cloudAgentSettings: { getWorkspaceOrder: { queryOptions: mockPreferences } },
    workspaceFolders: {
      list: {
        queryOptions: () => ({
          queryKey: ['folders'],
          queryFn: ({ signal }: { signal?: AbortSignal }) => {
            mockFolderSignals.push(signal);
            return mockFolders();
          },
        }),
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
  mockListSignals.length = 0;
  mockWorkspaceSignals.length = 0;
  mockFolderSignals.length = 0;
  mockList.mockResolvedValue({ cliSessions: [] });
  mockFolders.mockResolvedValue({ folders: [] });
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

it('aborts timed-out prefetch queries at the deadline and starts no post-dehydrate work', async () => {
  const listGate = Promise.withResolvers<void>();
  const workspaceGate = Promise.withResolvers<void>();
  const folderGate = Promise.withResolvers<void>();
  let postDehydrateWork = 0;
  mockList.mockImplementation(async () => {
    await listGate.promise;
    if (mockListSignals.at(-1)?.aborted !== true) postDehydrateWork += 1;
    return { cliSessions: [] };
  });
  mockWorkspaces.mockImplementation(async () => {
    await workspaceGate.promise;
    if (mockWorkspaceSignals.at(-1)?.aborted !== true) postDehydrateWork += 1;
    return { workspaces: [] };
  });
  mockFolders.mockImplementation(async () => {
    await folderGate.promise;
    if (mockFolderSignals.at(-1)?.aborted !== true) postDehydrateWork += 1;
    return { folders: [] };
  });
  const promise = PrefetchedCloudSidebar(scope);
  await jest.advanceTimersByTimeAsync(1_500);
  await promise;

  expect(mockListSignals[0]?.aborted).toBe(true);
  expect(mockWorkspaceSignals[0]?.aborted).toBe(true);
  expect(mockFolderSignals[0]?.aborted).toBe(true);
  expect(postDehydrateWork).toBe(0);

  listGate.resolve();
  workspaceGate.resolve();
  folderGate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(postDehydrateWork).toBe(0);
  expect(mockList).toHaveBeenCalledTimes(1);
  expect(mockWorkspaces).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it('cancels still-running siblings when a real prefetch failure exits early', async () => {
  const listGate = Promise.withResolvers<void>();
  mockList.mockImplementation(async () => {
    await listGate.promise;
    return { cliSessions: [] };
  });
  const error = new Error('Workspace folders unavailable');
  mockFolders.mockRejectedValue(error);

  const page = await PrefetchedCloudSidebar(scope);

  expect(mockCaptureException).toHaveBeenCalledTimes(1);
  expect(mockCaptureException).toHaveBeenCalledWith(error);
  expect(mockListSignals[0]?.aborted).toBe(true);
  listGate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['list', { userId: scope.userId }])).toBeUndefined();
  client.clear();
});

it('cancels still-running siblings when a query aborts before the deadline', async () => {
  const listGate = Promise.withResolvers<void>();
  mockList.mockImplementation(async () => {
    await listGate.promise;
    return { cliSessions: [] };
  });
  const abortError = new Error('The operation was aborted');
  abortError.name = 'AbortError';
  mockFolders.mockRejectedValue(abortError);

  const page = await PrefetchedCloudSidebar(scope);

  expect(mockCaptureException).not.toHaveBeenCalled();
  expect(mockListSignals[0]?.aborted).toBe(true);
  listGate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['list', { userId: scope.userId }])).toBeUndefined();
  client.clear();
});

it('does not start queries when the context resolves after the deadline', async () => {
  const context = Promise.withResolvers<object>();
  mockCreateTRPCContext.mockReturnValueOnce(context.promise);
  const promise = PrefetchedCloudSidebar(scope);
  await jest.advanceTimersByTimeAsync(1_500);
  await promise;
  context.resolve({});
  await Promise.resolve();
  await Promise.resolve();
  expect(mockList).not.toHaveBeenCalled();
  expect(mockWorkspaces).not.toHaveBeenCalled();
  expect(mockFolders).not.toHaveBeenCalled();
  expect(mockCaptureException).not.toHaveBeenCalled();
});
