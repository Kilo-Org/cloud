import React from 'react';
import { QueryClient, hydrate } from '@tanstack/react-query';
import type * as ReactQuery from '@tanstack/react-query';
import { PrefetchedCloudSidebar } from './PrefetchedCloudSidebar';

Object.assign(globalThis, { React });
type TrpcQueryOptions = { trpc?: { abortOnUnmount?: boolean } };
type QueryContext = { signal?: AbortSignal };

const mockList = jest.fn<Promise<unknown>, [unknown, AbortSignal | undefined]>();
const mockWorkspaces = jest.fn<Promise<unknown>, [unknown, AbortSignal | undefined]>();
const mockFolders = jest.fn<unknown, [unknown, AbortSignal | undefined]>();
const mockDetails = jest.fn();
const mockPreferences = jest.fn();
const mockCreateTRPCContext = jest.fn<Promise<unknown>, [unknown?]>(async () => ({}));
const mockListOptions = jest.fn((input: unknown, options?: TrpcQueryOptions) => ({
  queryKey: ['list'],
  queryFn: (context?: QueryContext) =>
    mockList(input, options?.trpc?.abortOnUnmount ? context?.signal : undefined),
}));
const mockWorkspacesOptions = jest.fn(
  (input: unknown, options?: TrpcQueryOptions & { getNextPageParam?: unknown }) => ({
    queryKey: ['workspaces'],
    initialPageParam: undefined,
    queryFn: (context?: QueryContext) =>
      mockWorkspaces(input, options?.trpc?.abortOnUnmount ? context?.signal : undefined),
  })
);
const mockFoldersOptions = jest.fn((input: unknown, options?: TrpcQueryOptions) => ({
  queryKey: ['folders'],
  queryFn: async (context?: QueryContext) => {
    mockFolders(input, options?.trpc?.abortOnUnmount ? context?.signal : undefined);
    return { folders: [] };
  },
}));
const mockCaptureException = jest.fn();
const mockQueryClientOptions: unknown[] = [];
const mockInvalidateSidebarAccess = jest.fn();
const mockSidebarAccessScope = {
  deadlineAt: 0,
  run: jest.fn(),
  invalidate: (...args: unknown[]) => mockInvalidateSidebarAccess(...args),
};
const mockCreateSidebarAccessScope = jest.fn((_deadlineAt: number) => mockSidebarAccessScope);
const mockBindSidebarAccessScope = jest.fn();
jest.mock('@/routers/sidebar-prefetch-access', () => ({
  createSidebarPrefetchAccessScope: (deadlineAt: number) =>
    mockCreateSidebarAccessScope(deadlineAt),
  bindSidebarPrefetchAccessScope: (...args: unknown[]) => mockBindSidebarAccessScope(...args),
}));
jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
  return {
    ...actual,
    QueryClient: class extends actual.QueryClient {
      constructor(options?: ConstructorParameters<typeof actual.QueryClient>[0]) {
        super(options);
        mockQueryClientOptions.push(options);
      }
    },
  };
});
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts?: unknown) => mockCreateTRPCContext(opts),
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
    cliSessionsV2: {
      list: { queryOptions: mockListOptions },
      listWorkspaces: { infiniteQueryOptions: mockWorkspacesOptions },
      worktreeDetails: { queryOptions: mockDetails },
    },
    cloudAgentSettings: { getWorkspaceOrder: { queryOptions: mockPreferences } },
    workspaceFolders: { list: { queryOptions: mockFoldersOptions } },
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
  mockQueryClientOptions.length = 0;
  mockCreateTRPCContext.mockImplementation(async () => ({}));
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

async function flushTicks(count = 12) {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

it('hydrates workspace counts and standalone sessions without details or a separate order request', async () => {
  const page = await PrefetchedCloudSidebar(scope);
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(mockList.mock.calls[0]?.[0]).toMatchObject({ standaloneOnly: true });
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

it('binds the prefetch access scope to the request context and invalidates it on completion', async () => {
  const context = {};
  mockCreateTRPCContext.mockResolvedValueOnce(context);
  await PrefetchedCloudSidebar(scope);
  expect(mockCreateSidebarAccessScope).toHaveBeenCalledWith(expect.any(Number));
  expect(mockBindSidebarAccessScope).toHaveBeenCalledWith(context, mockSidebarAccessScope);
  expect(mockInvalidateSidebarAccess).toHaveBeenCalled();
});

it('invalidates the prefetch access scope at the deadline while queries are pending', async () => {
  const pending = Promise.withResolvers<unknown>();
  mockWorkspaces.mockImplementation(async () => pending.promise);
  const promise = PrefetchedCloudSidebar(scope);
  await flushTicks();
  expect(mockBindSidebarAccessScope).toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1_500);
  await promise;
  expect(mockInvalidateSidebarAccess).toHaveBeenCalled();
  pending.resolve({ workspaces: [] });
  await flushTicks();
});

it('disables query cache GC timers on the per-request client', async () => {
  await PrefetchedCloudSidebar(scope);
  expect(mockQueryClientOptions).toContainEqual({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
});

it('asks the tRPC adapter to forward query abort signals', async () => {
  await PrefetchedCloudSidebar(scope);
  expect(mockFoldersOptions).toHaveBeenCalledWith(
    { organizationId: null },
    { trpc: { abortOnUnmount: true } }
  );
  expect(mockListOptions).toHaveBeenCalledWith(expect.objectContaining({ standaloneOnly: true }), {
    trpc: { abortOnUnmount: true },
  });
  expect(mockWorkspacesOptions).toHaveBeenCalledWith(
    expect.any(Object),
    expect.objectContaining({ trpc: { abortOnUnmount: true } })
  );
});

it('keeps sibling prefetch results when workspace summaries fail', async () => {
  mockWorkspaces.mockRejectedValue(new Error('Workspace list unavailable'));
  const page = await PrefetchedCloudSidebar(scope);
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['list', { userId: scope.userId }])).toEqual({ cliSessions: [] });
  expect(mockDetails).not.toHaveBeenCalled();
  expect(mockCaptureException).not.toHaveBeenCalled();
  client.clear();
});

it('cancels pending sibling queries when one fails before the deadline', async () => {
  const listFailure = Promise.withResolvers<unknown>();
  const pendingWorkspaces = Promise.withResolvers<unknown>();
  let workspaceSignal: AbortSignal | undefined;
  mockList.mockImplementation(() => listFailure.promise);
  mockWorkspaces.mockImplementation(async (_input, signal) => {
    workspaceSignal = signal;
    return pendingWorkspaces.promise;
  });
  const promise = PrefetchedCloudSidebar(scope);
  await flushTicks();
  expect(workspaceSignal).toBeInstanceOf(AbortSignal);
  const error = new Error('List unavailable');
  listFailure.reject(error);
  const page = await promise;
  expect(workspaceSignal?.aborted).toBe(true);
  expect(mockCaptureException).toHaveBeenCalledWith(error);
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['folders', { userId: scope.userId }])).toEqual({ folders: [] });
  expect(client.getQueryData(['workspaces', { userId: scope.userId }])).toBeUndefined();
  client.clear();
  pendingWorkspaces.resolve({ workspaces: [] });
  await flushTicks();
});

it('reports a list failure before the deadline', async () => {
  const error = new Error('List unavailable');
  mockList.mockRejectedValue(error);
  await PrefetchedCloudSidebar(scope);
  expect(mockCaptureException).toHaveBeenCalledWith(error);
});

it('reports a workspace folder failure before the deadline', async () => {
  const error = new Error('Folders unavailable');
  mockFolders.mockImplementationOnce(() => {
    throw error;
  });
  await PrefetchedCloudSidebar(scope);
  expect(mockCaptureException).toHaveBeenCalledWith(error);
});

it('does not retry a failed server prefetch query before the deadline', async () => {
  const error = new Error('Session list unavailable');
  mockList.mockRejectedValue(error);
  await PrefetchedCloudSidebar(scope);
  expect(mockList).toHaveBeenCalledTimes(1);
  expect(mockCaptureException).toHaveBeenCalledWith(error);
  expect(jest.getTimerCount()).toBe(0);
  await jest.advanceTimersByTimeAsync(10_000);
  expect(mockList).toHaveBeenCalledTimes(1);
});

it('does not start queries when the context resolves after the deadline', async () => {
  const context = Promise.withResolvers<unknown>();
  mockCreateTRPCContext.mockReturnValueOnce(context.promise);
  const promise = PrefetchedCloudSidebar(scope);
  await flushTicks();
  await jest.advanceTimersByTimeAsync(1_500);
  await promise;
  context.resolve({ user: { id: scope.userId } });
  await flushTicks();
  expect(mockList).not.toHaveBeenCalled();
  expect(mockWorkspaces).not.toHaveBeenCalled();
  expect(mockFolders).not.toHaveBeenCalled();
  expect(mockCaptureException).not.toHaveBeenCalled();
});

it('suppresses a context rejection after the deadline without an unhandled rejection', async () => {
  const context = Promise.withResolvers<unknown>();
  mockCreateTRPCContext.mockReturnValueOnce(context.promise);
  const promise = PrefetchedCloudSidebar(scope);
  await flushTicks();
  await jest.advanceTimersByTimeAsync(1_500);
  await promise;
  context.reject(new Error('Context unavailable after deadline'));
  await flushTicks();
  expect(mockList).not.toHaveBeenCalled();
  expect(mockCaptureException).not.toHaveBeenCalled();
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

it('cancels in-flight queries at the deadline while preserving settled sibling queries', async () => {
  const pending = Promise.withResolvers<unknown>();
  let workspaceSignal: AbortSignal | undefined;
  mockWorkspaces.mockImplementation(async (_input, signal) => {
    workspaceSignal = signal;
    return pending.promise;
  });
  const promise = PrefetchedCloudSidebar(scope);
  await flushTicks();
  expect(workspaceSignal).toBeInstanceOf(AbortSignal);
  expect(workspaceSignal?.aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1_500);
  const page = await promise;
  expect(workspaceSignal?.aborted).toBe(true);
  expect(mockCaptureException).not.toHaveBeenCalled();
  const client = new QueryClient();
  hydrate(client, page.props.state);
  expect(client.getQueryData(['list', { userId: scope.userId }])).toEqual({ cliSessions: [] });
  expect(client.getQueryData(['folders', { userId: scope.userId }])).toEqual({ folders: [] });
  expect(client.getQueryData(['workspaces', { userId: scope.userId }])).toBeUndefined();
  client.clear();
  pending.resolve({ workspaces: [] });
  await flushTicks();
});
