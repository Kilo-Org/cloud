import { describe, expect, it, jest } from '@jest/globals';
import { QueryClient } from '@tanstack/react-query';
import type { WorkspaceFolder } from '@/lib/cloud-agent/workspace-folders';
import { sidebarUserQueryKey } from '../hooks/sidebar-queries';
import {
  getSmartFolderToggle,
  syncWorkspaceFolderMutationCaches,
  syncWorkspaceOrderMutationCaches,
  type SidebarSettingsTRPC,
} from './sidebar-settings';

function folder(overrides: Partial<WorkspaceFolder> = {}): WorkspaceFolder {
  return {
    id: 'folder_1',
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

describe('getSmartFolderToggle', () => {
  it('creates a missing smart folder with its preset and never duplicates it', () => {
    expect(getSmartFolderToggle([], 'needs_you', true)).toEqual({
      action: 'create',
      definition: expect.objectContaining({ preset: 'needs_you', color: 'orange' }),
    });
    expect(getSmartFolderToggle([folder()], 'needs_you', true)).toBeNull();
  });

  it('removes the existing smart folder and ignores a disabled missing one', () => {
    expect(getSmartFolderToggle([folder()], 'needs_you', false)).toEqual({
      action: 'delete',
      folderId: 'folder_1',
    });
    expect(getSmartFolderToggle([], 'needs_you', false)).toBeNull();
  });

  it('does not treat a manual folder with the same name as the smart folder', () => {
    expect(
      getSmartFolderToggle(
        [folder({ kind: 'manual', smartPreset: null, name: 'Needs you' })],
        'needs_you',
        true
      )
    ).toEqual({
      action: 'create',
      definition: expect.objectContaining({ preset: 'needs_you' }),
    });
  });
});

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';

const trpc: SidebarSettingsTRPC = {
  workspaceFolders: {
    list: { pathFilter: () => ({ queryKey: [['workspaceFolders', 'list']] }) },
  },
  cloudAgentSettings: {
    getWorkspaceOrder: {
      pathFilter: () => ({ queryKey: [['cloudAgentSettings', 'getWorkspaceOrder']] }),
    },
  },
  cliSessionsV2: {
    listWorkspaces: {
      pathFilter: () => ({ queryKey: [['cliSessionsV2', 'listWorkspaces']] }),
    },
    workspaceSummaries: {
      pathFilter: () => ({ queryKey: [['cliSessionsV2', 'workspaceSummaries']] }),
    },
  },
};

function folderKey(organizationId: string | null, userId?: string) {
  return sidebarUserQueryKey(
    [['workspaceFolders', 'list'], { input: { organizationId }, type: 'query' }],
    userId
  );
}

function workspaceListKey(organizationId: string | null, userId?: string) {
  return sidebarUserQueryKey(
    [['cliSessionsV2', 'listWorkspaces'], { input: { organizationId }, type: 'infinite' }],
    userId
  );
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

function workspaceListData(pages: { workspaceOrder: string; nextCursor: string | null }[]) {
  return { pages, pageParams: pages.map((_, index) => index) };
}

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
}

describe('syncWorkspaceFolderMutationCaches', () => {
  it('patches matching folder caches and trims only the mutated scope workspace list', () => {
    const queryClient = newClient();
    const existing = folder();
    const matchingKey = folderKey('org-1', USER_ID);
    const otherUserKey = folderKey('org-1', OTHER_USER_ID);
    const otherOrgKey = folderKey('org-2', USER_ID);
    queryClient.setQueryData(matchingKey, { folders: [existing] });
    queryClient.setQueryData(otherUserKey, { folders: [existing] });
    queryClient.setQueryData(otherOrgKey, { folders: [existing] });

    const matchingListKey = workspaceListKey('org-1', USER_ID);
    const otherUserListKey = workspaceListKey('org-1', OTHER_USER_ID);
    const otherOrgListKey = workspaceListKey('org-2', USER_ID);
    const multiPage = workspaceListData([
      { workspaceOrder: 'manual', nextCursor: '1' },
      { workspaceOrder: 'manual', nextCursor: null },
    ]);
    const matchingSummaryKey = workspaceSummaryKey('org-1', USER_ID);
    const otherUserSummaryKey = workspaceSummaryKey('org-1', OTHER_USER_ID);
    const otherOrgSummaryKey = workspaceSummaryKey('org-2', USER_ID);
    const summaryData = { workspaces: [{ worktreeId: 'worktree_1' }] };
    queryClient.setQueryData(matchingListKey, multiPage);
    queryClient.setQueryData(otherUserListKey, multiPage);
    queryClient.setQueryData(otherOrgListKey, multiPage);
    queryClient.setQueryData(matchingSummaryKey, summaryData);
    queryClient.setQueryData(otherUserSummaryKey, summaryData);
    queryClient.setQueryData(otherOrgSummaryKey, summaryData);

    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    const created = folder({ id: 'folder_new', name: 'Done', smartPreset: 'done' });
    syncWorkspaceFolderMutationCaches({
      queryClient,
      trpc,
      organizationId: 'org-1',
      currentUserId: USER_ID,
      mutation: { type: 'create', folder: created },
    });

    expect(queryClient.getQueryData(matchingKey)).toEqual({ folders: [existing, created] });
    expect(queryClient.getQueryData(otherUserKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(otherOrgKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(matchingListKey)).toEqual({
      pages: [multiPage.pages[0]],
      pageParams: [0],
    });
    expect(queryClient.getQueryData(otherUserListKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(otherOrgListKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(matchingSummaryKey)).toEqual(summaryData);
    expect(queryClient.getQueryData(otherUserSummaryKey)).toEqual(summaryData);
    expect(queryClient.getQueryData(otherOrgSummaryKey)).toEqual(summaryData);

    expect(invalidate).toHaveBeenCalledTimes(2);
    const invalidationFor = (path: string) =>
      invalidate.mock.calls
        .map(([filter]) => filter)
        .find(filter => {
          const first = filter?.queryKey?.[0];
          return Array.isArray(first) && first[1] === path;
        });
    const listFilter = invalidationFor('listWorkspaces');
    expect(listFilter?.queryKey).toEqual([['cliSessionsV2', 'listWorkspaces']]);
    const summaryFilter = invalidationFor('workspaceSummaries');
    expect(summaryFilter?.queryKey).toEqual([['cliSessionsV2', 'workspaceSummaries']]);
    const matches = (filter: typeof listFilter, key: readonly unknown[]) => {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      return query ? Boolean(filter?.predicate?.(query)) : false;
    };
    expect(matches(listFilter, matchingListKey)).toBe(true);
    expect(matches(listFilter, otherUserListKey)).toBe(false);
    expect(matches(listFilter, otherOrgListKey)).toBe(false);
    expect(matches(summaryFilter, matchingSummaryKey)).toBe(true);
    expect(matches(summaryFilter, otherUserSummaryKey)).toBe(false);
    expect(matches(summaryFilter, otherOrgSummaryKey)).toBe(false);

    syncWorkspaceFolderMutationCaches({
      queryClient,
      trpc,
      organizationId: 'org-1',
      currentUserId: USER_ID,
      mutation: { type: 'delete', folderId: created.id },
    });
    expect(queryClient.getQueryData(matchingKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(otherUserKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(otherOrgKey)).toEqual({ folders: [existing] });
    expect(invalidate).toHaveBeenCalledTimes(4);
    const invalidatedPaths = invalidate.mock.calls.map(([call]) => {
      const path = call?.queryKey?.[0];
      return Array.isArray(path) ? path[1] : undefined;
    });
    expect(invalidatedPaths).toContain('workspaceSummaries');
    expect(invalidatedPaths).not.toContain('getWorkspaceOrder');
    expect(invalidatedPaths).not.toContain('list');
  });

  it('fails closed without patching caches when currentUserId is omitted', () => {
    const queryClient = newClient();
    const existing = folder();
    const userKey = folderKey('org-1', USER_ID);
    const otherUserKey = folderKey('org-1', OTHER_USER_ID);
    const unscopedKey = folderKey('org-1');
    const otherOrgKey = folderKey('org-2', USER_ID);
    queryClient.setQueryData(userKey, { folders: [existing] });
    queryClient.setQueryData(otherUserKey, { folders: [existing] });
    queryClient.setQueryData(unscopedKey, { folders: [existing] });
    queryClient.setQueryData(otherOrgKey, { folders: [existing] });

    const listKey = workspaceListKey('org-1', USER_ID);
    const otherUserListKey = workspaceListKey('org-1', OTHER_USER_ID);
    const otherOrgListKey = workspaceListKey('org-2', USER_ID);
    const summaryKey = workspaceSummaryKey('org-1', USER_ID);
    const multiPage = workspaceListData([
      { workspaceOrder: 'manual', nextCursor: '1' },
      { workspaceOrder: 'manual', nextCursor: null },
    ]);
    const summaryData = { workspaces: [{ worktreeId: 'worktree_1' }] };
    queryClient.setQueryData(listKey, multiPage);
    queryClient.setQueryData(otherUserListKey, multiPage);
    queryClient.setQueryData(otherOrgListKey, multiPage);
    queryClient.setQueryData(summaryKey, summaryData);

    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    const created = folder({ id: 'folder_new', name: 'Done', smartPreset: 'done' });
    syncWorkspaceFolderMutationCaches({
      queryClient,
      trpc,
      organizationId: 'org-1',
      mutation: { type: 'create', folder: created },
    });

    expect(queryClient.getQueryData(userKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(otherUserKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(unscopedKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(otherOrgKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(listKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(otherUserListKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(otherOrgListKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(summaryKey)).toEqual(summaryData);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('treats user-scoped personal caches without an input as organization null', () => {
    const queryClient = newClient();
    const existing = folder();
    const personalFolderKey = sidebarUserQueryKey(
      [['workspaceFolders', 'list'], { type: 'query' }],
      USER_ID
    );
    const orgFolderKey = folderKey('org-1', USER_ID);
    queryClient.setQueryData(personalFolderKey, { folders: [existing] });
    queryClient.setQueryData(orgFolderKey, { folders: [existing] });

    const personalListKey = sidebarUserQueryKey(
      [['cliSessionsV2', 'listWorkspaces'], { type: 'infinite' }],
      USER_ID
    );
    const personalSummaryKey = sidebarUserQueryKey(
      [['cliSessionsV2', 'workspaceSummaries'], { type: 'query' }],
      USER_ID
    );
    const orgSummaryKey = workspaceSummaryKey('org-1', USER_ID);
    const summaryData = { workspaces: [{ worktreeId: 'worktree_1' }] };
    const multiPage = workspaceListData([
      { workspaceOrder: 'manual', nextCursor: '1' },
      { workspaceOrder: 'manual', nextCursor: null },
    ]);
    queryClient.setQueryData(personalListKey, multiPage);
    queryClient.setQueryData(personalSummaryKey, summaryData);
    queryClient.setQueryData(orgSummaryKey, summaryData);

    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    const created = folder({ id: 'folder_new', name: 'Done', smartPreset: 'done' });
    syncWorkspaceFolderMutationCaches({
      queryClient,
      trpc,
      organizationId: null,
      currentUserId: USER_ID,
      mutation: { type: 'create', folder: created },
    });

    expect(queryClient.getQueryData(personalFolderKey)).toEqual({
      folders: [existing, created],
    });
    expect(queryClient.getQueryData(orgFolderKey)).toEqual({ folders: [existing] });
    expect(queryClient.getQueryData(personalListKey)).toEqual({
      pages: [multiPage.pages[0]],
      pageParams: [0],
    });
    expect(invalidate).toHaveBeenCalledTimes(2);
    const invalidationFor = (path: string) =>
      invalidate.mock.calls
        .map(([filter]) => filter)
        .find(filter => {
          const first = filter?.queryKey?.[0];
          return Array.isArray(first) && first[1] === path;
        });
    const listQuery = queryClient.getQueryCache().find({
      queryKey: personalListKey,
      exact: true,
    });
    expect(
      listQuery ? Boolean(invalidationFor('listWorkspaces')?.predicate?.(listQuery)) : false
    ).toBe(true);
    const summaryQuery = queryClient.getQueryCache().find({
      queryKey: personalSummaryKey,
      exact: true,
    });
    expect(
      summaryQuery
        ? Boolean(invalidationFor('workspaceSummaries')?.predicate?.(summaryQuery))
        : false
    ).toBe(true);
    const orgSummaryQuery = queryClient.getQueryCache().find({
      queryKey: orgSummaryKey,
      exact: true,
    });
    expect(
      orgSummaryQuery
        ? Boolean(invalidationFor('workspaceSummaries')?.predicate?.(orgSummaryQuery))
        : false
    ).toBe(false);

    syncWorkspaceOrderMutationCaches({
      queryClient,
      trpc,
      workspaceOrder: 'created',
      currentUserId: USER_ID,
    });
    expect(queryClient.getQueryData(personalListKey)).toEqual({
      pages: [multiPage.pages[0]],
      pageParams: [0],
    });
  });
});

describe('syncWorkspaceOrderMutationCaches', () => {
  it('patches the order and complete single-page lists while trimming and invalidating the rest', () => {
    const queryClient = newClient();
    const orderKey = [['cloudAgentSettings', 'getWorkspaceOrder'], { type: 'query' }];
    const foldersKey = folderKey('org-1', USER_ID);
    queryClient.setQueryData(orderKey, { workspaceOrder: 'manual' });
    queryClient.setQueryData(foldersKey, { folders: [folder()] });

    const personalComplete = sidebarUserQueryKey(
      [
        ['cliSessionsV2', 'listWorkspaces'],
        { input: { organizationId: null, search: 'a' }, type: 'infinite' },
      ],
      USER_ID
    );
    const orgComplete = sidebarUserQueryKey(
      [
        ['cliSessionsV2', 'listWorkspaces'],
        { input: { organizationId: 'org-1' }, type: 'infinite' },
      ],
      USER_ID
    );
    const paginated = sidebarUserQueryKey(
      [
        ['cliSessionsV2', 'listWorkspaces'],
        { input: { organizationId: 'org-1', search: 'b' }, type: 'infinite' },
      ],
      USER_ID
    );
    const singleIncomplete = sidebarUserQueryKey(
      [
        ['cliSessionsV2', 'listWorkspaces'],
        { input: { organizationId: 'org-1', search: 'c' }, type: 'infinite' },
      ],
      USER_ID
    );
    const otherUserComplete = sidebarUserQueryKey(
      [
        ['cliSessionsV2', 'listWorkspaces'],
        { input: { organizationId: null, search: 'd' }, type: 'infinite' },
      ],
      OTHER_USER_ID
    );
    const empty = sidebarUserQueryKey(
      [
        ['cliSessionsV2', 'listWorkspaces'],
        { input: { organizationId: 'org-2' }, type: 'infinite' },
      ],
      USER_ID
    );
    const matchingSummary = workspaceSummaryKey('org-1', USER_ID);
    const otherOrgSummary = workspaceSummaryKey('org-2', USER_ID);
    const otherUserSummary = workspaceSummaryKey('org-1', OTHER_USER_ID);
    const summaryData = { workspaces: [{ worktreeId: 'worktree_1' }] };
    queryClient.setQueryData(matchingSummary, summaryData);
    queryClient.setQueryData(otherOrgSummary, summaryData);
    queryClient.setQueryData(otherUserSummary, summaryData);

    const completeData = workspaceListData([{ workspaceOrder: 'manual', nextCursor: null }]);
    const multiPage = workspaceListData([
      { workspaceOrder: 'manual', nextCursor: '1' },
      { workspaceOrder: 'manual', nextCursor: null },
    ]);
    const incompleteData = workspaceListData([{ workspaceOrder: 'manual', nextCursor: '1' }]);
    queryClient.setQueryData(personalComplete, completeData);
    queryClient.setQueryData(orgComplete, completeData);
    queryClient.setQueryData(paginated, multiPage);
    queryClient.setQueryData(singleIncomplete, incompleteData);
    queryClient.setQueryData(otherUserComplete, completeData);
    queryClient.getQueryCache().build(queryClient, { queryKey: empty });

    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    syncWorkspaceOrderMutationCaches({
      queryClient,
      trpc,
      workspaceOrder: 'created',
      currentUserId: USER_ID,
    });

    expect(queryClient.getQueryData(orderKey)).toEqual({ workspaceOrder: 'created' });
    expect(queryClient.getQueryData(foldersKey)).toEqual({ folders: [folder()] });
    expect(queryClient.getQueryData(personalComplete)).toEqual(
      workspaceListData([{ workspaceOrder: 'created', nextCursor: null }])
    );
    expect(queryClient.getQueryData(orgComplete)).toEqual(
      workspaceListData([{ workspaceOrder: 'created', nextCursor: null }])
    );
    expect(queryClient.getQueryData(paginated)).toEqual({
      pages: [multiPage.pages[0]],
      pageParams: [0],
    });
    expect(queryClient.getQueryData(singleIncomplete)).toEqual(incompleteData);
    expect(queryClient.getQueryData(otherUserComplete)).toEqual(completeData);

    expect(invalidate).toHaveBeenCalledTimes(2);
    const filters = invalidate.mock.calls.map(([filter]) => filter);
    const filterFor = (path: string) =>
      filters.find(filter => {
        const first = filter?.queryKey?.[0];
        return Array.isArray(first) && first[1] === path;
      });
    const listFilter = filterFor('listWorkspaces');
    expect(listFilter?.queryKey).toEqual([['cliSessionsV2', 'listWorkspaces']]);
    const matchesList = (key: readonly unknown[]) => {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      return query ? Boolean(listFilter?.predicate?.(query)) : false;
    };
    expect(matchesList(paginated)).toBe(true);
    expect(matchesList(singleIncomplete)).toBe(true);
    expect(matchesList(empty)).toBe(true);
    expect(matchesList(personalComplete)).toBe(false);
    expect(matchesList(orgComplete)).toBe(false);
    expect(matchesList(otherUserComplete)).toBe(false);
    const summaryFilter = filterFor('workspaceSummaries');
    expect(summaryFilter?.queryKey).toEqual([['cliSessionsV2', 'workspaceSummaries']]);
    const matchesSummary = (key: readonly unknown[]) => {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      return query ? Boolean(summaryFilter?.predicate?.(query)) : false;
    };
    expect(matchesSummary(matchingSummary)).toBe(true);
    expect(matchesSummary(otherOrgSummary)).toBe(true);
    expect(matchesSummary(otherUserSummary)).toBe(false);
  });

  it('patches user-scoped personal caches without an input and fails closed when currentUserId is omitted', () => {
    const queryClient = newClient();
    const orderKey = [['cloudAgentSettings', 'getWorkspaceOrder'], { type: 'query' }];
    queryClient.setQueryData(orderKey, { workspaceOrder: 'manual' });

    const personalUserKey = sidebarUserQueryKey(
      [['cliSessionsV2', 'listWorkspaces'], { type: 'infinite' }],
      USER_ID
    );
    const otherUserKey = sidebarUserQueryKey(
      [['cliSessionsV2', 'listWorkspaces'], { type: 'infinite' }],
      OTHER_USER_ID
    );
    const completeData = workspaceListData([{ workspaceOrder: 'manual', nextCursor: null }]);
    queryClient.setQueryData(personalUserKey, completeData);
    queryClient.setQueryData(otherUserKey, completeData);

    syncWorkspaceOrderMutationCaches({
      queryClient,
      trpc,
      workspaceOrder: 'created',
      currentUserId: USER_ID,
    });
    expect(queryClient.getQueryData(personalUserKey)).toEqual(
      workspaceListData([{ workspaceOrder: 'created', nextCursor: null }])
    );
    expect(queryClient.getQueryData(otherUserKey)).toEqual(completeData);

    const multiPage = workspaceListData([
      { workspaceOrder: 'manual', nextCursor: '1' },
      { workspaceOrder: 'manual', nextCursor: null },
    ]);
    queryClient.setQueryData(orderKey, { workspaceOrder: 'manual' });
    queryClient.setQueryData(personalUserKey, multiPage);
    queryClient.setQueryData(otherUserKey, multiPage);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    syncWorkspaceOrderMutationCaches({
      queryClient,
      trpc,
      workspaceOrder: 'created',
    });
    expect(queryClient.getQueryData(orderKey)).toEqual({ workspaceOrder: 'manual' });
    expect(queryClient.getQueryData(personalUserKey)).toEqual(multiPage);
    expect(queryClient.getQueryData(otherUserKey)).toEqual(multiPage);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
