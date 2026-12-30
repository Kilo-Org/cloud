import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { notifyManager, QueryClient, QueryClientProvider, skipToken } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { parseHTML } from 'linkedom';
import {
  useCachedWorkspaceSummaries,
  useWorkspaceSummaries,
  useWorkspaceSummaryLookup,
  type WorkspaceSummary,
} from './useWorkspaceSummaries';
import { useWorkspaceChats } from './useWorkspaceChats';
import { sidebarUserQueryKey } from './sidebar-queries';
import { workspaceChatFixture, workspaceSummaryFixture } from './workspace-summary-test-fixtures';
import {
  cloudAgentWorktreeIdSchema,
  STORED_SESSION_ID_MAX_LENGTH,
} from '@kilocode/session-ingest-contracts';

const USER_ID = 'synthetic-user-a';
const OTHER_USER_ID = 'synthetic-user-b';
const mockSummaries = jest.fn<Promise<{ workspaces: WorkspaceSummary[] }>, [unknown]>();
const mockListWorkspaces = jest.fn<Promise<{ workspaces: WorkspaceSummary[] }>, [unknown]>();
type ChatFixture = ReturnType<typeof workspaceChatFixture> & { tabClosed: boolean };
const mockChats = jest.fn<
  Promise<{
    chats: ChatFixture[];
    nextCursor: { createdAt: string; sessionId: string; tabOrderVersion?: string } | null;
    includedChat?: ChatFixture | null;
  }>,
  [unknown]
>();
function key(name: string, input?: unknown) {
  return [
    ['cliSessionsV2', name],
    { input, type: name === 'listWorkspaces' ? 'infinite' : 'query' },
  ];
}
const mockTrpc = {
  cliSessionsV2: {
    listWorkspaces: {
      pathFilter: () => ({ queryKey: [['cliSessionsV2', 'listWorkspaces']] }),
      infiniteQueryOptions: (input: unknown, options: object) => ({
        queryKey: key('listWorkspaces', input),
        initialPageParam: undefined,
        queryFn: () => mockListWorkspaces(input),
        ...options,
      }),
    },
    workspaceSummaries: {
      pathFilter: () => ({ queryKey: [['cliSessionsV2', 'workspaceSummaries']] }),
      queryOptions: (input: unknown) => ({
        queryKey: key('workspaceSummaries', input === skipToken ? undefined : input),
        queryFn: input === skipToken ? skipToken : () => mockSummaries(input),
      }),
    },
    workspaceChats: {
      infiniteQueryOptions: (input: unknown, options: object) => ({
        queryKey: key('workspaceChats', input === skipToken ? undefined : input),
        initialPageParam: undefined,
        queryFn:
          input === skipToken
            ? skipToken
            : ({ pageParam }: { pageParam: unknown }) =>
                mockChats({ ...(typeof input === 'object' ? input : {}), cursor: pageParam }),
        ...options,
      }),
    },
  },
};
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

async function mount(client: QueryClient, probe: () => null) {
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
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(probe)));
  });
  return async () => {
    await act(async () => {
      root.unmount();
      client.clear();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    Object.assign(globalThis, previous);
  };
}
async function flushQueryNotifications() {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    notifyManager.schedule(resolve);
    await promise;
  });
}
async function settleQueries(client: QueryClient) {
  let quiet = 0;
  for (let i = 0; i < 30; i++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const inflight = client
      .getQueryCache()
      .getAll()
      .flatMap(query =>
        query.state.fetchStatus === 'fetching' && query.promise ? [query.promise] : []
      );
    if (inflight.length > 0) {
      quiet = 0;
      await act(async () => {
        await Promise.allSettled(inflight);
      });
      continue;
    }
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      notifyManager.schedule(resolve);
      await promise;
    });
    const stillFetching = client
      .getQueryCache()
      .getAll()
      .some(query => query.state.fetchStatus === 'fetching');
    if (stillFetching) {
      quiet = 0;
      continue;
    }
    quiet += 1;
    if (quiet >= 2) break;
  }
}

beforeEach(() => {
  mockSummaries.mockReset();
  mockChats.mockReset();
  mockListWorkspaces.mockReset();
});

it('reuses cached stack summaries across filtered lists without another request', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const parent = workspaceSummaryFixture();
  const child = workspaceSummaryFixture({
    worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
    parentWorktreeId: parent.worktreeId,
    stackRootId: parent.worktreeId,
  });
  client.setQueryData(
    key('listWorkspaces', {
      organizationId: null,
      gitUrl: ['https://github.com/example/repository.git'],
    }),
    { pages: [{ workspaces: [parent, child] }], pageParams: [null] }
  );
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    received = useWorkspaceSummaryLookup({
      organizationId: null,
      worktreeIds: [child.worktreeId],
    }).workspaces;
    return null;
  });
  try {
    expect(received).toEqual([parent, child]);
    expect(mockSummaries).not.toHaveBeenCalled();
  } finally {
    await cleanup();
  }
});

it('requests missing ancestor chains in one batched summary query', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const parent = workspaceSummaryFixture();
  const child = workspaceSummaryFixture({
    worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
    parentWorktreeId: parent.worktreeId,
    stackRootId: parent.worktreeId,
  });
  client.setQueryData(key('listWorkspaces', { organizationId: null }), {
    pages: [{ workspaces: [child] }],
    pageParams: [null],
  });
  mockSummaries.mockResolvedValue({ workspaces: [parent] });
  const cleanup = await mount(client, function Probe() {
    useWorkspaceSummaryLookup({ organizationId: null, worktreeIds: [child.worktreeId] });
    return null;
  });
  try {
    expect(mockSummaries).toHaveBeenCalledTimes(1);
    expect(mockSummaries).toHaveBeenCalledWith({
      organizationId: null,
      worktreeIds: [parent.worktreeId],
      includeAncestors: true,
    });
  } finally {
    await cleanup();
  }
});

it('does not reuse a summary or workspace list cached for another user in the same organization', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const summary = workspaceSummaryFixture({ name: 'Other user workspace' });
  client.setQueryData(
    sidebarUserQueryKey(key('workspaceSummaries', { organizationId: null }), OTHER_USER_ID),
    { workspaces: [summary] }
  );
  client.setQueryData(
    sidebarUserQueryKey(key('listWorkspaces', { organizationId: null }), OTHER_USER_ID),
    { pages: [{ workspaces: [summary] }] }
  );
  mockSummaries.mockResolvedValue({ workspaces: [] });
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    received = useWorkspaceSummaryLookup({
      organizationId: null,
      userId: USER_ID,
      worktreeIds: [summary.worktreeId],
    }).workspaces;
    return null;
  });
  try {
    await settleQueries(client);
    expect(received.some(row => row.worktreeId === summary.worktreeId)).toBe(false);
    expect(mockSummaries).toHaveBeenCalledWith({
      organizationId: null,
      worktreeIds: [summary.worktreeId],
      includeAncestors: true,
    });
  } finally {
    await cleanup();
  }
});

it('does not reuse placeholder data when the signed-in user changes in the same organization', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const input = {
    organizationId: null,
    createdOnPlatform: undefined,
    gitUrl: undefined,
    search: undefined,
    limit: 200,
  };
  const first = workspaceSummaryFixture({ name: 'First user workspace' });
  const second = workspaceSummaryFixture({
    worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
    name: 'Second user workspace',
  });
  const pending = Promise.withResolvers<{ workspaces: WorkspaceSummary[] }>();
  mockListWorkspaces
    .mockResolvedValueOnce({ workspaces: [first] })
    .mockReturnValueOnce(pending.promise);
  let result: ReturnType<typeof useWorkspaceSummaries> | undefined;
  let setUser: (userId: string) => void = () => undefined;
  const cleanup = await mount(client, function Probe() {
    const [userId, setUserId] = useState(USER_ID);
    setUser = setUserId;
    result = useWorkspaceSummaries(input, userId);
    return null;
  });
  try {
    await settleQueries(client);
    expect(result?.workspaces.map(workspace => workspace.name)).toEqual(['First user workspace']);

    await act(async () => {
      setUser(OTHER_USER_ID);
    });
    expect(result?.workspaces).toEqual([]);
    expect(result?.isPlaceholderData).toBe(false);

    await act(async () => {
      pending.resolve({ workspaces: [second] });
    });
    await settleQueries(client);
    expect(result?.workspaces.map(workspace => workspace.name)).toEqual(['Second user workspace']);
    expect(mockListWorkspaces).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
  }
});

it('does not reuse a summary from another organization', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const summary = workspaceSummaryFixture();
  client.setQueryData(
    key('workspaceSummaries', { organizationId: 'synthetic-other-organization' }),
    { workspaces: [summary] }
  );
  mockSummaries.mockResolvedValue({ workspaces: [] });
  const cleanup = await mount(client, function Probe() {
    useWorkspaceSummaryLookup({ organizationId: null, worktreeIds: [summary.worktreeId] });
    return null;
  });
  try {
    expect(mockSummaries).toHaveBeenCalledWith({
      organizationId: null,
      worktreeIds: [summary.worktreeId],
      includeAncestors: true,
    });
  } finally {
    await cleanup();
  }
});

it('keeps a fetched stack lookup active for reconnect invalidation', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  mockSummaries.mockResolvedValue({ workspaces: [workspace] });
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    received = useWorkspaceSummaryLookup({
      organizationId: null,
      worktreeIds: [workspace.worktreeId],
    }).workspaces;
    return null;
  });
  try {
    await settleQueries(client);
    expect(mockSummaries).toHaveBeenCalledTimes(1);
    const active = client
      .getQueryCache()
      .findAll({ ...mockTrpc.cliSessionsV2.workspaceSummaries.pathFilter(), type: 'active' });
    expect(active).toHaveLength(1);
    mockSummaries.mockResolvedValue({ workspaces: [{ ...workspace, name: 'After reconnect' }] });
    await act(async () => {
      await client.invalidateQueries(mockTrpc.cliSessionsV2.workspaceSummaries.pathFilter());
    });
    await settleQueries(client);
    expect(mockSummaries).toHaveBeenCalledTimes(2);
    expect(received.find(row => row.worktreeId === workspace.worktreeId)?.name).toBe(
      'After reconnect'
    );
  } finally {
    await cleanup();
  }
});

it('merges scoped cached lists and summaries with newest-wins ordering across updates and removals', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const organizationId = 'synthetic-organization';
  const sharedId = 'worktree_11111111-1111-4111-8111-111111111111';
  const extraId = 'worktree_22222222-2222-4222-8222-222222222222';
  const listOnlyId = 'worktree_33333333-3333-4333-8333-333333333333';
  const otherId = 'worktree_44444444-4444-4444-8444-444444444444';
  const listKey = sidebarUserQueryKey(key('listWorkspaces', { organizationId }), USER_ID);
  const summaryKey = sidebarUserQueryKey(key('workspaceSummaries', { organizationId }), USER_ID);
  client.setQueryData(
    listKey,
    { pages: [{ workspaces: [workspaceSummaryFixture({ worktreeId: sharedId, name: 'old' })] }] },
    { updatedAt: 100 }
  );
  client.setQueryData(
    summaryKey,
    {
      workspaces: [
        workspaceSummaryFixture({ worktreeId: sharedId, name: 'newer' }),
        workspaceSummaryFixture({ worktreeId: extraId, name: 'summary only' }),
      ],
    },
    { updatedAt: 200 }
  );
  client.setQueryData(
    key('listWorkspaces', { organizationId: 'synthetic-other-organization' }),
    { pages: [{ workspaces: [workspaceSummaryFixture({ worktreeId: otherId, name: 'other' })] }] },
    { updatedAt: 300 }
  );
  client.setQueryData(
    sidebarUserQueryKey(key('listWorkspaces', { organizationId }), OTHER_USER_ID),
    {
      pages: [
        { workspaces: [workspaceSummaryFixture({ worktreeId: otherId, name: 'other user' })] },
      ],
    },
    { updatedAt: 400 }
  );
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    received = useCachedWorkspaceSummaries(organizationId, USER_ID);
    return null;
  });
  try {
    expect(received.map(workspace => workspace.name)).toEqual(['newer', 'summary only']);

    await act(async () => {
      client.setQueryData(
        listKey,
        {
          pages: [
            {
              workspaces: [
                workspaceSummaryFixture({ worktreeId: sharedId, name: 'newest' }),
                workspaceSummaryFixture({ worktreeId: listOnlyId, name: 'list only' }),
              ],
            },
          ],
        },
        { updatedAt: 500 }
      );
    });
    await flushQueryNotifications();
    expect(received.map(workspace => workspace.name)).toEqual([
      'newest',
      'summary only',
      'list only',
    ]);

    await act(async () => {
      client.removeQueries({ queryKey: summaryKey, exact: true });
    });
    await flushQueryNotifications();
    expect(received.map(workspace => workspace.name)).toEqual(['newest', 'list only']);
  } finally {
    await cleanup();
  }
});

it('skips cache scans and re-renders for unrelated, out-of-scope, and non-data cache events', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const organizationId = 'synthetic-organization';
  const listKey = sidebarUserQueryKey(key('listWorkspaces', { organizationId }), USER_ID);
  client.setQueryData(listKey, {
    pages: [
      {
        workspaces: [
          workspaceSummaryFixture({
            worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
            name: 'scoped',
          }),
        ],
      },
    ],
  });
  let renders = 0;
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    renders += 1;
    received = useCachedWorkspaceSummaries(organizationId, USER_ID);
    return null;
  });
  try {
    const cache = client.getQueryCache();
    const findAll = jest.spyOn(cache, 'findAll');
    const getQueriesData = jest.spyOn(client, 'getQueriesData');
    const rendersAfterMount = renders;
    findAll.mockClear();
    getQueriesData.mockClear();

    await act(async () => {
      client.setQueryData(key('workspaceChats', { organizationId }), { chats: [] });
      client.setQueryData(
        key('listWorkspaces', { organizationId: 'synthetic-other-organization' }),
        { pages: [{ workspaces: [workspaceSummaryFixture({ name: 'other org' })] }] }
      );
      client.setQueryData(
        sidebarUserQueryKey(key('workspaceSummaries', { organizationId }), OTHER_USER_ID),
        { workspaces: [workspaceSummaryFixture({ name: 'other user' })] }
      );
      client.getQueryCache().find({ queryKey: listKey, exact: true })?.invalidate();
      client.getQueryCache().find({ queryKey: listKey, exact: true })?.setState({
        fetchStatus: 'fetching',
      });
    });
    await flushQueryNotifications();

    expect(findAll).not.toHaveBeenCalled();
    expect(getQueriesData).not.toHaveBeenCalled();
    expect(renders).toBe(rendersAfterMount);
    expect(received.map(workspace => workspace.name)).toEqual(['scoped']);
  } finally {
    await cleanup();
  }
});

it('returns only requested stack rows and keeps lookup output stable across unrelated scoped updates', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const organizationId = 'synthetic-organization';
  const parent = workspaceSummaryFixture();
  const child = workspaceSummaryFixture({
    worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
    parentWorktreeId: parent.worktreeId,
    stackRootId: parent.worktreeId,
  });
  const unrelated = workspaceSummaryFixture({
    worktreeId: 'worktree_33333333-3333-4333-8333-333333333333',
    name: 'unrelated',
  });
  const listKey = sidebarUserQueryKey(key('listWorkspaces', { organizationId }), USER_ID);
  client.setQueryData(listKey, { pages: [{ workspaces: [parent, child, unrelated] }] });
  mockSummaries.mockResolvedValue({ workspaces: [parent, child] });
  let renders = 0;
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    renders += 1;
    received = useWorkspaceSummaryLookup({
      organizationId,
      userId: USER_ID,
      worktreeIds: [child.worktreeId],
    }).workspaces;
    return null;
  });
  try {
    await flushQueryNotifications();
    expect(received).toEqual([parent, child]);
    expect(received.some(row => row.worktreeId === unrelated.worktreeId)).toBe(false);
    const rendersAfterMount = renders;
    const workspacesAfterMount = received;

    await act(async () => {
      client.setQueryData(listKey, {
        pages: [{ workspaces: [parent, child, { ...unrelated, name: 'unrelated updated' }] }],
      });
    });
    await flushQueryNotifications();

    expect(renders).toBe(rendersAfterMount);
    expect(received).toBe(workspacesAfterMount);
    expect(received).toEqual([parent, child]);
  } finally {
    await cleanup();
  }
});

it('reuses per-query indexes so unrelated scoped updates do not rescan cached workspaces', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const organizationId = 'synthetic-organization';
  const parent = workspaceSummaryFixture();
  const child = workspaceSummaryFixture({
    worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
    parentWorktreeId: parent.worktreeId,
    stackRootId: parent.worktreeId,
  });
  const trackedId = 'worktree_33333333-3333-4333-8333-333333333333';
  const tracked = workspaceSummaryFixture({ worktreeId: trackedId, name: 'tracked' });
  let trackedReads = 0;
  Object.defineProperty(tracked, 'worktreeId', {
    enumerable: true,
    get() {
      trackedReads += 1;
      return trackedId;
    },
  });
  const filler = Array.from({ length: 400 }, (_, index) =>
    workspaceSummaryFixture({
      worktreeId: `worktree_${(index + 4).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
      name: `filler ${index}`,
    })
  );
  const bigKey = sidebarUserQueryKey(
    key('listWorkspaces', { organizationId, search: 'big' }),
    USER_ID
  );
  const smallKey = sidebarUserQueryKey(
    key('listWorkspaces', { organizationId, search: 'small' }),
    USER_ID
  );
  client.setQueryData(bigKey, { pages: [{ workspaces: [parent, child, tracked, ...filler] }] });
  client.setQueryData(smallKey, { pages: [{ workspaces: [] }] });
  mockSummaries.mockResolvedValue({ workspaces: [parent, child] });
  let renders = 0;
  let received: WorkspaceSummary[] = [];
  const cleanup = await mount(client, function Probe() {
    renders += 1;
    received = useWorkspaceSummaryLookup({
      organizationId,
      userId: USER_ID,
      worktreeIds: [child.worktreeId],
    }).workspaces;
    return null;
  });
  try {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await flushQueryNotifications();
    expect(trackedReads).toBeGreaterThan(0);
    const readsAfterMount = trackedReads;
    const rendersAfterMount = renders;
    const workspacesAfterMount = received;

    await act(async () => {
      client.setQueryData(smallKey, {
        pages: [
          {
            workspaces: [
              workspaceSummaryFixture({
                worktreeId: 'worktree_44444444-4444-4444-8444-444444444444',
                name: 'small update',
              }),
            ],
          },
        ],
      });
    });
    await flushQueryNotifications();

    expect(trackedReads).toBe(readsAfterMount);
    expect(renders).toBe(rendersAfterMount);
    expect(received).toBe(workspacesAfterMount);
  } finally {
    await cleanup();
  }
});

it('loads open tabs immediately and only requests 20 closed tabs at a time after opening history', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const summary = workspaceSummaryFixture();
  const chat = workspaceChatFixture();
  const cursor = { createdAt: chat.createdAt, sessionId: 'ses_page_end' };
  mockChats.mockImplementation(async input => {
    if (typeof input === 'object' && input && 'tabState' in input && input.tabState === 'closed')
      return { chats: [], nextCursor: 'cursor' in input && input.cursor ? null : cursor };
    return { chats: [{ ...chat, tabClosed: false }], nextCursor: null };
  });
  let result: ReturnType<typeof useWorkspaceChats> | undefined;
  const cleanup = await mount(client, function Probe() {
    result = useWorkspaceChats({
      organizationId: null,
      worktreeId: cloudAgentWorktreeIdSchema.parse(summary.worktreeId),
      workspace: summary,
      currentSessionId: chat.sessionId,
    });
    return null;
  });
  try {
    expect(mockChats).toHaveBeenCalledTimes(1);
    expect(mockChats).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabState: 'open', limit: 50 })
    );
    await act(async () => {
      result?.requestClosedHistory();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(result?.serverChats.map(chat => chat.sessionId)).toEqual(['ses_root']);
    expect(mockChats).toHaveBeenCalledTimes(2);
    await act(async () => result?.closedPages.loadMore());
    expect(mockChats).toHaveBeenLastCalledWith({
      organizationId: null,
      worktreeId: summary.worktreeId,
      tabState: 'closed',
      limit: 20,
      cursor,
    });
  } finally {
    await cleanup();
  }
});

it('loads an off-page current session in the initial open-tabs request and seeds its cache', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const openChat: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
  const closedChat: ChatFixture = {
    ...workspaceChatFixture({ sessionId: 'ses_closed_offscreen' }),
    tabClosed: true,
  };
  mockChats.mockImplementation(async input => {
    if (typeof input === 'object' && input && 'tabState' in input && input.tabState === 'open') {
      if ('includeSessionId' in input && input.includeSessionId === closedChat.sessionId) {
        return { chats: [openChat], nextCursor: null, includedChat: closedChat };
      }
      return { chats: [openChat], nextCursor: null };
    }
    if (
      typeof input === 'object' &&
      input &&
      'sessionId' in input &&
      input.sessionId === closedChat.sessionId
    ) {
      return { chats: [closedChat], nextCursor: null };
    }
    return { chats: [], nextCursor: null };
  });
  let result: ReturnType<typeof useWorkspaceChats> | undefined;
  const cleanup = await mount(client, function Probe() {
    result = useWorkspaceChats({
      organizationId: null,
      worktreeId,
      workspace,
      currentSessionId: closedChat.sessionId,
    });
    return null;
  });
  try {
    await settleQueries(client);
    expect(mockChats).toHaveBeenCalledTimes(1);
    expect(mockChats).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: null,
        worktreeId,
        tabState: 'open',
        limit: 50,
        includeSessionId: closedChat.sessionId,
      })
    );
    expect(result?.serverChats.map(chat => chat.sessionId)).toEqual([
      openChat.sessionId,
      closedChat.sessionId,
    ]);
    expect(result?.isCurrentTabStateRefreshing).toBe(false);
    const seededKey = key('workspaceChats', {
      organizationId: null,
      worktreeId,
      sessionId: closedChat.sessionId,
      limit: 1,
    });
    expect(client.getQueryData(seededKey)).toEqual({
      pages: [{ chats: [closedChat], nextCursor: null }],
      pageParams: [undefined],
    });
  } finally {
    await cleanup();
  }
});

it('seeds the user-scoped current session lookup', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const openChat: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
  const closedChat: ChatFixture = {
    ...workspaceChatFixture({ sessionId: 'ses_closed_scoped' }),
    tabClosed: true,
  };
  mockChats.mockImplementation(async input => {
    if (typeof input === 'object' && input && 'includeSessionId' in input) {
      return { chats: [openChat], nextCursor: null, includedChat: closedChat };
    }
    if (
      typeof input === 'object' &&
      input &&
      'sessionId' in input &&
      input.sessionId === closedChat.sessionId
    ) {
      return { chats: [closedChat], nextCursor: null };
    }
    return { chats: [], nextCursor: null };
  });
  const cleanup = await mount(client, function Probe() {
    useWorkspaceChats({
      organizationId: null,
      userId: USER_ID,
      worktreeId,
      workspace,
      currentSessionId: closedChat.sessionId,
    });
    return null;
  });
  try {
    await settleQueries(client);
    const seedInput = {
      organizationId: null,
      worktreeId,
      sessionId: closedChat.sessionId,
      limit: 1,
    };
    expect(
      client.getQueryData(sidebarUserQueryKey(key('workspaceChats', seedInput), USER_ID))
    ).toEqual({
      pages: [{ chats: [closedChat], nextCursor: null }],
      pageParams: [undefined],
    });
    expect(client.getQueryData(key('workspaceChats', seedInput))).toBeUndefined();
  } finally {
    await cleanup();
  }
});

it('does not overwrite a seeded current-session entry refreshed after the open fetch started', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const openChat: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
  const closedChat: ChatFixture = {
    ...workspaceChatFixture({ sessionId: 'ses_closed_refreshed' }),
    tabClosed: true,
  };
  const refreshedChat: ChatFixture = {
    ...closedChat,
    title: 'Refreshed after the open fetch started',
  };
  const openResult = Promise.withResolvers<{
    chats: ChatFixture[];
    nextCursor: null;
    includedChat: ChatFixture;
  }>();
  mockChats.mockImplementation(input => {
    if (typeof input === 'object' && input && 'includeSessionId' in input) {
      return openResult.promise;
    }
    return Promise.resolve({ chats: [openChat], nextCursor: null });
  });
  let setCurrentSessionId: (sessionId: string | null) => void = () => undefined;
  const cleanup = await mount(client, function Probe() {
    const [currentSessionId, setCurrent] = useState<string | null>(closedChat.sessionId);
    setCurrentSessionId = setCurrent;
    useWorkspaceChats({
      organizationId: null,
      worktreeId,
      workspace,
      currentSessionId,
    });
    return null;
  });
  try {
    expect(mockChats).toHaveBeenCalledWith(
      expect.objectContaining({ includeSessionId: closedChat.sessionId })
    );
    const seedInput = {
      organizationId: null,
      worktreeId,
      sessionId: closedChat.sessionId,
      limit: 1,
    };
    const seededKey = key('workspaceChats', seedInput);
    await act(async () => {
      client.setQueryData(
        seededKey,
        {
          pages: [{ chats: [refreshedChat], nextCursor: null }],
          pageParams: [undefined],
        },
        { updatedAt: Date.now() + 60_000 }
      );
      await client.invalidateQueries({ queryKey: seededKey, refetchType: 'none' });
      setCurrentSessionId(null);
    });
    await act(async () => {
      openResult.resolve({ chats: [openChat], nextCursor: null, includedChat: closedChat });
    });
    await settleQueries(client);
    expect(client.getQueryData(seededKey)).toEqual({
      pages: [{ chats: [refreshedChat], nextCursor: null }],
      pageParams: [undefined],
    });
  } finally {
    await cleanup();
  }
});

it.each([
  ['empty', ''],
  ['oversized', 's'.repeat(STORED_SESSION_ID_MAX_LENGTH + 1)],
])(
  'does not send an invalid %s currentSessionId as includeSessionId',
  async (_label, currentSessionId) => {
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    const workspace = workspaceSummaryFixture();
    const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
    const openChat: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
    mockChats.mockResolvedValue({ chats: [openChat], nextCursor: null });
    const cleanup = await mount(client, function Probe() {
      useWorkspaceChats({
        organizationId: null,
        worktreeId,
        workspace,
        currentSessionId,
      });
      return null;
    });
    try {
      await settleQueries(client);
      expect(mockChats).toHaveBeenCalled();
      for (const [input] of mockChats.mock.calls) {
        expect(input).not.toHaveProperty('includeSessionId');
      }
    } finally {
      await cleanup();
    }
  }
);

it('sends a currentSessionId at the stored session ID maximum length as includeSessionId', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const currentSessionId = 's'.repeat(STORED_SESSION_ID_MAX_LENGTH);
  const openChat: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
  mockChats.mockResolvedValue({ chats: [openChat], nextCursor: null });
  const cleanup = await mount(client, function Probe() {
    useWorkspaceChats({
      organizationId: null,
      worktreeId,
      workspace,
      currentSessionId,
    });
    return null;
  });
  try {
    await settleQueries(client);
    expect(mockChats).toHaveBeenCalled();
    expect(mockChats).toHaveBeenCalledWith(
      expect.objectContaining({ includeSessionId: currentSessionId })
    );
  } finally {
    await cleanup();
  }
});

it('falls back to the targeted current session lookup when the open page omits includedChat', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const openChat: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
  const closedChat: ChatFixture = {
    ...workspaceChatFixture({ sessionId: 'ses_closed_fallback' }),
    tabClosed: true,
  };
  mockChats.mockImplementation(async input => {
    if (
      typeof input === 'object' &&
      input &&
      'sessionId' in input &&
      input.sessionId === closedChat.sessionId
    ) {
      return { chats: [closedChat], nextCursor: null };
    }
    return { chats: [openChat], nextCursor: null };
  });
  let result: ReturnType<typeof useWorkspaceChats> | undefined;
  const cleanup = await mount(client, function Probe() {
    result = useWorkspaceChats({
      organizationId: null,
      worktreeId,
      workspace,
      currentSessionId: closedChat.sessionId,
    });
    return null;
  });
  try {
    await settleQueries(client);
    expect(mockChats).toHaveBeenCalledTimes(2);
    expect(mockChats).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        tabState: 'open',
        includeSessionId: closedChat.sessionId,
      })
    );
    expect(mockChats).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sessionId: closedChat.sessionId, limit: 1 })
    );
    expect(result?.closedChats.map(chat => chat.sessionId)).toEqual([closedChat.sessionId]);
  } finally {
    await cleanup();
  }
});

it('keeps the open-tabs cache independent of the current session while paginating', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const first: ChatFixture = { ...workspaceChatFixture(), tabClosed: false };
  const second: ChatFixture = {
    ...workspaceChatFixture({ sessionId: 'ses_second_open' }),
    tabClosed: false,
  };
  const third: ChatFixture = {
    ...workspaceChatFixture({ sessionId: 'ses_third_open' }),
    tabClosed: false,
  };
  const cursor = { createdAt: second.createdAt, sessionId: second.sessionId };
  mockChats.mockImplementation(async input => {
    if (typeof input === 'object' && input && 'tabState' in input && input.tabState === 'open') {
      if ('cursor' in input && input.cursor) return { chats: [third], nextCursor: null };
      return { chats: [first, second], nextCursor: cursor };
    }
    return { chats: [], nextCursor: null };
  });
  let navigate: (sessionId: string) => void = () => undefined;
  let result: ReturnType<typeof useWorkspaceChats> | undefined;
  const cleanup = await mount(client, function Probe() {
    const [currentSessionId, setCurrentSessionId] = useState(first.sessionId);
    navigate = setCurrentSessionId;
    result = useWorkspaceChats({
      organizationId: null,
      worktreeId,
      workspace,
      currentSessionId,
    });
    return null;
  });
  try {
    await settleQueries(client);
    expect(mockChats).toHaveBeenCalledTimes(1);
    expect(mockChats).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabState: 'open', includeSessionId: first.sessionId })
    );
    await act(async () => navigate(second.sessionId));
    await settleQueries(client);
    expect(mockChats).toHaveBeenCalledTimes(1);
    await act(async () => result?.openPages.loadMore());
    await settleQueries(client);
    expect(mockChats).toHaveBeenCalledTimes(2);
    const secondPageInput = mockChats.mock.calls[1]?.[0];
    expect(secondPageInput).toMatchObject({ tabState: 'open', cursor });
    expect(secondPageInput).not.toHaveProperty('includeSessionId');
    expect(result?.openChats.map(chat => chat.sessionId)).toEqual([
      first.sessionId,
      second.sessionId,
      third.sessionId,
    ]);
  } finally {
    await cleanup();
  }
});

it('refreshes a cached closed lookup when navigating to a reopened chat outside the loaded page', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const first = { ...workspaceChatFixture(), tabClosed: false };
  const target = { ...workspaceChatFixture({ sessionId: 'ses_overflow' }), tabClosed: true };
  const scope = { organizationId: null, worktreeId };
  const targetKey = key('workspaceChats', { ...scope, sessionId: target.sessionId, limit: 1 });
  client.setQueryData(targetKey, {
    pages: [{ chats: [target], nextCursor: null }],
    pageParams: [undefined],
  });
  const resultAfterReopen = Promise.withResolvers<{ chats: (typeof target)[]; nextCursor: null }>();
  mockChats.mockImplementation(input =>
    typeof input === 'object' && input && 'sessionId' in input
      ? resultAfterReopen.promise
      : Promise.resolve({ chats: [first], nextCursor: null })
  );
  let navigate: (sessionId: string) => void = () => undefined;
  let result: ReturnType<typeof useWorkspaceChats> | undefined;
  const cleanup = await mount(client, function Probe() {
    const [currentSessionId, setCurrentSessionId] = useState(first.sessionId);
    navigate = setCurrentSessionId;
    result = useWorkspaceChats({ ...scope, workspace, currentSessionId });
    return null;
  });
  try {
    await settleQueries(client);
    await act(async () => {
      await client.invalidateQueries({ queryKey: targetKey, refetchType: 'none' });
      navigate(target.sessionId);
    });
    expect(result?.closedChats.map(chat => chat.sessionId)).toEqual([target.sessionId]);
    expect(result?.isCurrentTabStateRefreshing).toBe(true);

    await act(async () => {
      resultAfterReopen.resolve({ chats: [{ ...target, tabClosed: false }], nextCursor: null });
      await client.getQueryCache().find({ queryKey: targetKey })?.promise;
    });
    await settleQueries(client);
    expect(result?.isCurrentTabStateRefreshing).toBe(false);
    expect(result?.closedChats).toEqual([]);
    expect(result?.openChats.map(chat => chat.sessionId)).toEqual([
      first.sessionId,
      target.sessionId,
    ]);
    expect(mockChats).not.toHaveBeenCalledWith(expect.objectContaining({ tabState: 'closed' }));
  } finally {
    await cleanup();
  }
});

it('restarts closed tab paging without a cursor after CONFLICT and uses the fresh cursor', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const workspace = workspaceSummaryFixture();
  const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
  const closedInput = { organizationId: null, worktreeId, tabState: 'closed', limit: 20 };
  const oldChat = { ...workspaceChatFixture({ sessionId: 'ses_old' }), tabClosed: true };
  const olderChat = { ...workspaceChatFixture({ sessionId: 'ses_older' }), tabClosed: true };
  const newestChat = { ...workspaceChatFixture({ sessionId: 'ses_newest' }), tabClosed: true };
  const staleCursor = {
    createdAt: oldChat.createdAt,
    sessionId: oldChat.sessionId,
    tabOrderVersion: 'a'.repeat(32),
  };
  const freshCursor = {
    createdAt: newestChat.createdAt,
    sessionId: newestChat.sessionId,
    tabOrderVersion: 'b'.repeat(32),
  };
  const staleThirdPageCursor = { ...staleCursor, sessionId: olderChat.sessionId };
  const freshThirdPageCursor = { ...freshCursor, sessionId: oldChat.sessionId };
  const conflict = TRPCClientError.from({
    error: {
      message: 'Workspace tabs changed',
      code: -32009,
      data: { code: 'CONFLICT', httpStatus: 409 },
    },
  });
  mockChats
    .mockResolvedValueOnce({ chats: [], nextCursor: null })
    .mockResolvedValueOnce({ chats: [oldChat], nextCursor: staleCursor })
    .mockResolvedValueOnce({ chats: [olderChat], nextCursor: staleThirdPageCursor })
    .mockRejectedValueOnce(conflict)
    .mockResolvedValueOnce({ chats: [newestChat], nextCursor: freshCursor })
    .mockResolvedValueOnce({ chats: [oldChat], nextCursor: freshThirdPageCursor })
    .mockResolvedValueOnce({ chats: [olderChat], nextCursor: null });

  let result: ReturnType<typeof useWorkspaceChats> | undefined;
  const cleanup = await mount(client, function Probe() {
    result = useWorkspaceChats({
      organizationId: null,
      worktreeId,
      workspace,
      currentSessionId: null,
    });
    return null;
  });
  const settle = () => settleQueries(client);
  try {
    await act(async () => result?.requestClosedHistory());
    await settle();
    expect(result?.closedPages.hasMore).toBe(true);

    await act(async () => result?.closedPages.loadMore());
    await settle();
    expect(mockChats).toHaveBeenNthCalledWith(3, { ...closedInput, cursor: staleCursor });
    expect(result?.closedChats.map(chat => chat.sessionId)).toEqual(['ses_old', 'ses_older']);

    await act(async () => result?.closedPages.loadMore());
    await settle();
    expect(mockChats).toHaveBeenNthCalledWith(4, { ...closedInput, cursor: staleThirdPageCursor });
    expect(result?.closedPages.error).toBe(true);

    await act(async () => result?.closedPages.loadMore());
    await settle();
    expect(mockChats).toHaveBeenNthCalledWith(5, { ...closedInput, cursor: undefined });
    expect(mockChats).toHaveBeenNthCalledWith(6, { ...closedInput, cursor: freshCursor });
    expect(result?.closedPages.error).toBe(false);
    expect(result?.closedChats.map(chat => chat.sessionId)).toEqual(['ses_newest', 'ses_old']);

    await act(async () => result?.closedPages.loadMore());
    await settle();
    expect(mockChats).toHaveBeenNthCalledWith(7, { ...closedInput, cursor: freshThirdPageCursor });
    expect(mockChats).toHaveBeenCalledTimes(7);
    expect(result?.closedChats.map(chat => chat.sessionId)).toEqual([
      'ses_newest',
      'ses_old',
      'ses_older',
    ]);
    expect(result?.closedPages.hasMore).toBe(false);
  } finally {
    await cleanup();
  }
});
