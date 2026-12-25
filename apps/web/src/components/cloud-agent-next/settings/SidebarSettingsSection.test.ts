import React, { act, createElement } from 'react';
import { createRequire } from 'node:module';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, notifyManager, type Query } from '@tanstack/react-query';
import { createTRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import type { RootRouter } from '@/routers/root-router';
import type { WorkspaceFolder } from '@/lib/cloud-agent/workspace-folders';
import { TRPCProvider } from '@/lib/trpc/utils';
import { sidebarUserQueryKey } from '../hooks/sidebar-queries';
import { SidebarSettingsSection } from './SidebarSettingsSection';

jest.mock('lucide-react', () => ({ LoaderCircle: () => null, Sparkles: () => null }));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', { type: 'button', ...props }, children),
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', null),
}));

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { createRoot } = requireFromHere('react-dom/client') as {
  createRoot: typeof createReactRoot;
};

Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';

type Calls = { path: string; input: unknown }[];
let calls: Calls = [];
let foldersResponse: WorkspaceFolder[] = [];
let workspaceOrderResponse: 'manual' | 'created' | 'activity' = 'manual';

function testFolder(overrides: Partial<WorkspaceFolder> = {}): WorkspaceFolder {
  return {
    id: 'folder_needs',
    name: 'Needs you',
    color: 'orange',
    kind: 'smart',
    smartPreset: 'needs_you',
    sortMode: 'manual',
    manualWorktreeOrder: [],
    worktreeIds: [],
    ...overrides,
  };
}

function linkResult(path: string, input: unknown): unknown {
  if (path === 'workspaceFolders.list') return { folders: foldersResponse };
  if (path === 'cloudAgentSettings.getWorkspaceOrder') {
    return { workspaceOrder: workspaceOrderResponse };
  }
  if (path === 'workspaceFolders.create') {
    const value = input as {
      name: string;
      color: WorkspaceFolder['color'];
      kind?: WorkspaceFolder['kind'];
      smartPreset?: WorkspaceFolder['smartPreset'];
    };
    return testFolder({
      id: 'folder_created',
      name: value.name,
      color: value.color,
      kind: value.kind ?? (value.smartPreset ? 'smart' : 'manual'),
      smartPreset: value.smartPreset ?? null,
    });
  }
  if (path === 'workspaceFolders.delete') return { success: true };
  if (path === 'cloudAgentSettings.setWorkspaceOrder') {
    const value = input as { workspaceOrder: typeof workspaceOrderResponse };
    workspaceOrderResponse = value.workspaceOrder;
    return { workspaceOrder: value.workspaceOrder };
  }
  throw new Error(`Unexpected tRPC path ${path}`);
}

function createTestTRPCClient() {
  return createTRPCClient<RootRouter>({
    links: [
      () =>
        ({ op }) =>
          observable(observer => {
            calls.push({ path: op.path, input: op.input });
            observer.next({ result: { data: linkResult(op.path, op.input) } });
            observer.complete();
          }),
    ],
  });
}

function workspaceListKey(organizationId: string | null, userId?: string, search?: string) {
  return sidebarUserQueryKey(
    [
      ['cliSessionsV2', 'listWorkspaces'],
      { input: { organizationId, ...(search ? { search } : {}) }, type: 'infinite' },
    ],
    userId
  );
}

function workspaceListData(workspaceOrder: 'manual' | 'created', nextCursors: (string | null)[]) {
  return {
    pages: nextCursors.map(nextCursor => ({ workspaceOrder, nextCursor })),
    pageParams: nextCursors.map((_, index) => index),
  };
}

function workspaceSummaryKey(organizationId: string | null, userId?: string) {
  return sidebarUserQueryKey(
    [
      ['cliSessionsV2', 'workspaceSummaries'],
      { input: { organizationId, worktreeIds: ['worktree_1'] }, type: 'query' },
    ],
    userId
  );
}

async function flush() {
  for (let index = 0; index < 5; index++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    notifyManager.schedule(resolve);
    await promise;
  });
}

function buttons(): HTMLButtonElement[] {
  return Array.from(domDocument.querySelectorAll('button'));
}

async function clickButton(label: string) {
  const button = buttons().find(element => element.textContent?.trim() === label);
  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => {
    button.dispatchEvent(new domWindow.Event('click', { bubbles: true }));
  });
  await flush();
}

type InvalidatedFilter = {
  queryKey?: readonly unknown[];
  predicate?: (query: Query) => boolean;
};

function matchesFilter(
  queryClient: QueryClient,
  filter: InvalidatedFilter,
  key: readonly unknown[]
) {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  return query ? Boolean(filter.predicate?.(query)) : false;
}

function spyOnInvalidateQueries(queryClient: QueryClient) {
  return jest.spyOn(queryClient, 'invalidateQueries');
}

describe('SidebarSettingsSection cache synchronization', () => {
  let queryClient: QueryClient;
  let trpcClient: ReturnType<typeof createTestTRPCClient>;
  let root: Root | undefined;

  function renderSection(currentUserId?: string) {
    const container = domDocument.getElementById('root');
    if (!container) throw new Error('Missing test root');
    act(() => {
      root = createRoot(container);
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TRPCProvider, {
            trpcClient,
            queryClient,
            children: createElement(
              SidebarSettingsSection,
              currentUserId === undefined ? {} : { currentUserId }
            ),
          })
        )
      );
    });
  }

  beforeEach(() => {
    calls = [];
    foldersResponse = [];
    workspaceOrderResponse = 'manual';
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    trpcClient = createTestTRPCClient();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    queryClient.clear();
    jest.restoreAllMocks();
  });

  it('does not fetch or render sidebar controls until the signed-in user id is available', async () => {
    renderSection();
    await flush();

    expect(calls).toEqual([]);
    expect(buttons()).toHaveLength(0);
  });

  it('shares the user-scoped folder cache and patches folder mutations without broad refetches', async () => {
    renderSection(USER_ID);
    await flush();
    expect(calls.filter(call => call.path === 'workspaceFolders.list')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'cloudAgentSettings.getWorkspaceOrder')).toHaveLength(
      1
    );

    const folderKey = sidebarUserQueryKey(
      [['workspaceFolders', 'list'], { input: { organizationId: null }, type: 'query' }],
      USER_ID
    );
    const folderQuery = queryClient.getQueryCache().find({ queryKey: folderKey, exact: true });
    expect((folderQuery?.options as { staleTime?: number } | undefined)?.staleTime).toBe(60_000);

    const matchingListKey = workspaceListKey(null, USER_ID);
    const otherUserListKey = workspaceListKey(null, OTHER_USER_ID);
    const otherOrgListKey = workspaceListKey('org-1', USER_ID);
    const matchingSummaryKey = workspaceSummaryKey(null, USER_ID);
    const otherUserSummaryKey = workspaceSummaryKey(null, OTHER_USER_ID);
    const otherOrgSummaryKey = workspaceSummaryKey('org-1', USER_ID);
    const multiPage = workspaceListData('manual', ['1', null]);
    const summaryData = { workspaces: [{ worktreeId: 'worktree_1' }] };
    queryClient.setQueryData(matchingListKey, multiPage);
    queryClient.setQueryData(otherUserListKey, multiPage);
    queryClient.setQueryData(otherOrgListKey, multiPage);
    queryClient.setQueryData(matchingSummaryKey, summaryData);
    queryClient.setQueryData(otherUserSummaryKey, summaryData);
    queryClient.setQueryData(otherOrgSummaryKey, summaryData);

    const invalidateSpy = spyOnInvalidateQueries(queryClient);
    await clickButton('Add to sidebar');

    const createdFolder = queryClient.getQueryData<{ folders: WorkspaceFolder[] }>(folderKey);
    expect(createdFolder?.folders).toEqual([
      expect.objectContaining({ id: 'folder_created', smartPreset: 'needs_you' }),
    ]);
    expect(calls.filter(call => call.path === 'workspaceFolders.create')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'workspaceFolders.list')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'cloudAgentSettings.getWorkspaceOrder')).toHaveLength(
      1
    );
    expect(queryClient.getQueryData(matchingListKey)).toEqual({
      pages: [multiPage.pages[0]],
      pageParams: [0],
    });
    expect(queryClient.getQueryData(otherUserListKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(otherOrgListKey)).toEqual(multiPage);

    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    const invalidatedFor = (path: string) =>
      invalidateSpy.mock.calls
        .map(([filter]) => (filter ?? {}) as InvalidatedFilter)
        .find(filter => {
          const first = filter.queryKey?.[0];
          return Array.isArray(first) && first[1] === path;
        });
    const listFilter = invalidatedFor('listWorkspaces');
    expect(listFilter?.queryKey).toEqual([['cliSessionsV2', 'listWorkspaces']]);
    expect(matchesFilter(queryClient, listFilter ?? {}, matchingListKey)).toBe(true);
    expect(matchesFilter(queryClient, listFilter ?? {}, otherUserListKey)).toBe(false);
    expect(matchesFilter(queryClient, listFilter ?? {}, otherOrgListKey)).toBe(false);
    const summaryFilter = invalidatedFor('workspaceSummaries');
    expect(summaryFilter?.queryKey).toEqual([['cliSessionsV2', 'workspaceSummaries']]);
    expect(matchesFilter(queryClient, summaryFilter ?? {}, matchingSummaryKey)).toBe(true);
    expect(matchesFilter(queryClient, summaryFilter ?? {}, otherUserSummaryKey)).toBe(false);
    expect(matchesFilter(queryClient, summaryFilter ?? {}, otherOrgSummaryKey)).toBe(false);

    await clickButton('Remove');
    expect(queryClient.getQueryData<{ folders: WorkspaceFolder[] }>(folderKey)?.folders).toEqual(
      []
    );
    expect(calls.filter(call => call.path === 'workspaceFolders.delete')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'workspaceFolders.list')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'cloudAgentSettings.getWorkspaceOrder')).toHaveLength(
      1
    );
  });

  it('patches order and complete list caches while trimming only the current user paginated lists', async () => {
    renderSection(USER_ID);
    await flush();
    const orderQuery = queryClient
      .getQueryCache()
      .findAll({ queryKey: [['cloudAgentSettings', 'getWorkspaceOrder']] })
      .find(query => query.state.data !== undefined);
    if (!orderQuery) throw new Error('Missing workspace order query');
    expect(orderQuery.state.data).toEqual({ workspaceOrder: 'manual' });

    const completeKey = workspaceListKey(null, USER_ID, 'complete');
    const orgCompleteKey = workspaceListKey('org-1', USER_ID, 'org-complete');
    const paginatedKey = workspaceListKey(null, USER_ID, 'paginated');
    const otherUserKey = workspaceListKey(null, OTHER_USER_ID, 'other-user');
    const matchingSummaryKey = workspaceSummaryKey(null, USER_ID);
    const otherOrgSummaryKey = workspaceSummaryKey('org-1', USER_ID);
    const otherUserSummaryKey = workspaceSummaryKey(null, OTHER_USER_ID);
    const completeData = workspaceListData('manual', [null]);
    const multiPage = workspaceListData('manual', ['1', null]);
    const summaryData = { workspaces: [{ worktreeId: 'worktree_1' }] };
    queryClient.setQueryData(completeKey, completeData);
    queryClient.setQueryData(orgCompleteKey, completeData);
    queryClient.setQueryData(paginatedKey, multiPage);
    queryClient.setQueryData(otherUserKey, multiPage);
    queryClient.setQueryData(matchingSummaryKey, summaryData);
    queryClient.setQueryData(otherOrgSummaryKey, summaryData);
    queryClient.setQueryData(otherUserSummaryKey, summaryData);

    const invalidateSpy = spyOnInvalidateQueries(queryClient);
    await clickButton('Created');

    expect(calls.filter(call => call.path === 'cloudAgentSettings.setWorkspaceOrder')).toHaveLength(
      1
    );
    expect(calls.filter(call => call.path === 'cloudAgentSettings.getWorkspaceOrder')).toHaveLength(
      1
    );
    expect(calls.filter(call => call.path === 'workspaceFolders.list')).toHaveLength(1);
    expect(queryClient.getQueryData(orderQuery.queryKey)).toEqual({ workspaceOrder: 'created' });
    expect(queryClient.getQueryData(completeKey)).toEqual(workspaceListData('created', [null]));
    expect(queryClient.getQueryData(orgCompleteKey)).toEqual(workspaceListData('created', [null]));
    expect(queryClient.getQueryData(paginatedKey)).toEqual({
      pages: [multiPage.pages[0]],
      pageParams: [0],
    });
    expect(queryClient.getQueryData(otherUserKey)).toEqual(multiPage);

    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    const invalidatedFor = (path: string) =>
      invalidateSpy.mock.calls
        .map(([filter]) => (filter ?? {}) as InvalidatedFilter)
        .find(filter => {
          const first = filter.queryKey?.[0];
          return Array.isArray(first) && first[1] === path;
        });
    const listFilter = invalidatedFor('listWorkspaces');
    expect(listFilter?.queryKey).toEqual([['cliSessionsV2', 'listWorkspaces']]);
    expect(matchesFilter(queryClient, listFilter ?? {}, completeKey)).toBe(false);
    expect(matchesFilter(queryClient, listFilter ?? {}, orgCompleteKey)).toBe(false);
    expect(matchesFilter(queryClient, listFilter ?? {}, otherUserKey)).toBe(false);
    expect(matchesFilter(queryClient, listFilter ?? {}, paginatedKey)).toBe(true);
    const summaryFilter = invalidatedFor('workspaceSummaries');
    expect(summaryFilter?.queryKey).toEqual([['cliSessionsV2', 'workspaceSummaries']]);
    expect(matchesFilter(queryClient, summaryFilter ?? {}, matchingSummaryKey)).toBe(true);
    expect(matchesFilter(queryClient, summaryFilter ?? {}, otherOrgSummaryKey)).toBe(true);
    expect(matchesFilter(queryClient, summaryFilter ?? {}, otherUserSummaryKey)).toBe(false);
  });
});
