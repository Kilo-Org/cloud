import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { sidebarListInput, sidebarWorkspaceListInput } from './sidebar-queries';
import { workspaceSummaryFixture, WORKSPACE_FIXTURE_TIME } from './workspace-summary-test-fixtures';
import { useSidebarSessions } from './useSidebarSessions';

const mockLiveUpdates = jest.fn();
jest.mock('./useSidebarLiveUpdates', () => ({
  useSidebarLiveUpdates: (input: unknown) => mockLiveUpdates(input),
}));

function mockProcedure(name: string) {
  const queryKey = (input?: unknown) => [['cliSessionsV2', name], { input, type: 'query' }];
  return {
    queryOptions: (input: unknown) => ({
      queryKey: queryKey(input),
      queryFn: async () => {
        throw new Error(`Unexpected request: ${name}`);
      },
    }),
    mutationOptions: () => ({ mutationFn: jest.fn() }),
    queryKey,
    queryFilter: (input: unknown) => ({ queryKey: queryKey(input) }),
    pathFilter: () => ({ queryKey: [['cliSessionsV2', name]] }),
    infiniteQueryOptions: (input: unknown, options: object) => ({
      queryKey: queryKey(input),
      initialPageParam: null,
      queryFn: async () => {
        throw new Error(`Unexpected request: ${name}`);
      },
      ...options,
    }),
    infiniteQueryFilter: (input: unknown) => ({ queryKey: queryKey(input) }),
  };
}

const mockRefreshPrLink = jest.fn();
const mockTrpc = {
  cliSessionsV2: {
    list: mockProcedure('list'),
    search: mockProcedure('search'),
    listWorkspaces: mockProcedure('listWorkspaces'),
    workspaceSummaries: mockProcedure('workspaceSummaries'),
    workspaceChats: mockProcedure('workspaceChats'),
    refreshAssociatedPullRequest: {
      ...mockProcedure('refreshAssociatedPullRequest'),
      mutationOptions: () => ({ mutationFn: mockRefreshPrLink }),
    },
  },
};
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const FILTERS = { organizationId: null, createdOnPlatform: undefined, gitUrl: undefined };

function sessionRow(sessionId: string, verificationKey: string, worktreeId: string | null = null) {
  return {
    session_id: sessionId,
    title: sessionId,
    git_url: null,
    git_branch: null,
    cloud_agent_session_id: null,
    cloud_agent_worktree_id: worktreeId,
    created_on_platform: 'cloud-agent',
    created_at: WORKSPACE_FIXTURE_TIME,
    updated_at: WORKSPACE_FIXTURE_TIME,
    last_activity_at: null,
    last_mode: null,
    last_model: null,
    version: 1,
    organization_id: null,
    status: 'idle',
    status_updated_at: WORKSPACE_FIXTURE_TIME,
    parent_session_id: null,
    associatedPr: null,
    prLinkVerificationKey: verificationKey,
  };
}

async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await settle();
  }
  throw new Error('Timed out waiting for condition');
}

async function mountSidebar(client: QueryClient) {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const node = window.document.getElementById('root');
  if (!node) throw new Error('Missing test root');
  const root = createRoot(node);
  function Probe() {
    useSidebarSessions({ updatedSince: WORKSPACE_FIXTURE_TIME });
    return null;
  }
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Probe)));
  });
  let unmounted = false;
  return async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => {
      root.unmount();
    });
    Object.assign(globalThis, previous);
  };
}

function createSidebarClient(rows: ReturnType<typeof sessionRow>[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const listInput = sidebarListInput({ ...FILTERS, updatedSince: WORKSPACE_FIXTURE_TIME });
  const workspaceInput = sidebarWorkspaceListInput(FILTERS);
  client.setQueryData(mockTrpc.cliSessionsV2.list.queryKey(listInput), { cliSessions: rows });
  client.setQueryData(mockTrpc.cliSessionsV2.search.queryKey({}), { results: [] });
  client.setQueryData(mockTrpc.cliSessionsV2.listWorkspaces.queryKey(workspaceInput), {
    pages: [
      {
        workspaces: [],
        workspaceOrder: 'activity',
        truncated: false,
        destinationTotals: { ungrouped: 0 },
        nextCursor: null,
      },
    ],
    pageParams: [null],
  });
  return client;
}

type PendingVerification = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

function invalidatedFamilies(spy: jest.SpyInstance) {
  return spy.mock.calls.map(
    ([filter]) => (filter as { queryKey?: unknown[][] } | undefined)?.queryKey?.[0]?.[1]
  );
}

async function resolveNext(pending: PendingVerification[], index: number, value: unknown) {
  await waitFor(() => pending.length > index);
  await act(async () => {
    pending[index]!.resolve(value);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

it('reads hydrated summaries and standalone sessions directly from React Query', () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const summary = workspaceSummaryFixture();
  const filters = { organizationId: null, createdOnPlatform: undefined, gitUrl: undefined };
  const listInput = sidebarListInput({ ...filters, updatedSince: WORKSPACE_FIXTURE_TIME });
  const workspaceInput = sidebarWorkspaceListInput(filters);
  client.setQueryData(mockTrpc.cliSessionsV2.list.queryKey(listInput), { cliSessions: [] });
  client.setQueryData(mockTrpc.cliSessionsV2.listWorkspaces.queryKey(workspaceInput), {
    pages: [
      {
        workspaces: [summary],
        workspaceOrder: 'activity',
        truncated: false,
        destinationTotals: { ungrouped: 1 },
        nextCursor: null,
      },
    ],
    pageParams: [null],
  });
  let result: ReturnType<typeof useSidebarSessions> | undefined;
  function Probe() {
    result = useSidebarSessions({ updatedSince: WORKSPACE_FIXTURE_TIME });
    return null;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  expect(result?.sessions).toEqual([]);
  expect(result?.workspaceRows[0]).toEqual(summary);
  expect(result?.cachedSessions).toEqual([]);
  expect(result?.workspaceOrder).toBe('activity');
  expect(mockLiveUpdates).toHaveBeenCalledWith(
    expect.objectContaining({
      listInput: expect.objectContaining({ standaloneOnly: true }),
      workspaces: [summary],
    })
  );
  const invalidate = jest.spyOn(client, 'invalidateQueries').mockResolvedValue();
  result?.refetchSessions();
  expect(invalidatedFamilies(invalidate).sort()).toEqual(
    ['list', 'listWorkspaces', 'search', 'workspaceChats', 'workspaceSummaries'].sort()
  );
  client.clear();
});

it('coalesces standalone PR-link changes into list-only invalidations', async () => {
  mockRefreshPrLink.mockReset();
  const client = createSidebarClient([sessionRow('ses_1', 'key_1'), sessionRow('ses_2', 'key_2')]);
  const invalidate = jest.spyOn(client, 'invalidateQueries').mockResolvedValue();
  const pending: PendingVerification[] = [];
  mockRefreshPrLink.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      })
  );
  const unmount = await mountSidebar(client);
  try {
    await waitFor(() => pending.length === 1);
    await act(async () => {
      pending[0]!.resolve({ associatedPr: { url: 'https://example.com/pr/1' } });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await waitFor(() => pending.length === 2);
    expect(invalidate).not.toHaveBeenCalled();
    await act(async () => {
      pending[1]!.resolve({ associatedPr: { url: 'https://example.com/pr/2' } });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await waitFor(() => invalidate.mock.calls.length > 0);
    await settle();
    expect(invalidatedFamilies(invalidate).sort()).toEqual(['list', 'search']);
    expect(invalidate).toHaveBeenCalledTimes(2);
  } finally {
    await unmount();
    client.clear();
  }
});

it('invalidates workspace queries once for workspace-linked sessions', async () => {
  mockRefreshPrLink.mockReset();
  const client = createSidebarClient([
    sessionRow('ses_1', 'key_1', WORKSPACE_ID),
    sessionRow('ses_2', 'key_2', WORKSPACE_ID),
  ]);
  const invalidate = jest.spyOn(client, 'invalidateQueries').mockResolvedValue();
  const pending: PendingVerification[] = [];
  mockRefreshPrLink.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      })
  );
  const unmount = await mountSidebar(client);
  try {
    await resolveNext(pending, 0, { associatedPr: { url: 'https://example.com/pr/1' } });
    await resolveNext(pending, 1, { associatedPr: { url: 'https://example.com/pr/2' } });
    await waitFor(() => invalidate.mock.calls.length > 0);
    await settle();
    expect(invalidatedFamilies(invalidate).sort()).toEqual(
      ['list', 'listWorkspaces', 'search', 'workspaceChats', 'workspaceSummaries'].sort()
    );
    expect(invalidate).toHaveBeenCalledTimes(5);
  } finally {
    await unmount();
    client.clear();
  }
});
