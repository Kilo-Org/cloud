import type { QueryClient } from '@tanstack/react-query';
import type {
  SmartFolderPreset,
  WorkspaceFolder,
  WorkspaceFolderSortMode,
  WorkspaceOrder,
} from '@/lib/cloud-agent/workspace-folders';

export type SmartFolderDefinition = {
  preset: SmartFolderPreset;
  name: string;
  description: string;
  color: WorkspaceFolder['color'];
};

export const SMART_FOLDER_DEFINITIONS: readonly SmartFolderDefinition[] = [
  {
    preset: 'needs_you',
    name: 'Needs you',
    description: 'Attention, questions, and failed turns across a workspace stack.',
    color: 'orange',
  },
  {
    preset: 'in_review',
    name: 'In review',
    description: 'Workspaces with an open or draft pull request.',
    color: 'blue',
  },
  {
    preset: 'done',
    name: 'Done',
    description: 'Workspaces whose pull requests are all merged or closed.',
    color: 'green',
  },
];

export const SIDEBAR_SORT_OPTIONS: readonly {
  value: WorkspaceFolderSortMode;
  label: string;
}[] = [
  { value: 'manual', label: 'Manual' },
  { value: 'created', label: 'Created' },
  { value: 'activity', label: 'Last activity' },
];

export type SmartFolderToggle =
  | { action: 'create'; definition: SmartFolderDefinition }
  | { action: 'delete'; folderId: string }
  | null;

export function getSmartFolderToggle(
  folders: readonly WorkspaceFolder[],
  preset: SmartFolderPreset,
  enabled: boolean
): SmartFolderToggle {
  const existing = folders.find(folder => folder.kind === 'smart' && folder.smartPreset === preset);
  if (!enabled) return existing ? { action: 'delete', folderId: existing.id } : null;
  if (existing) return null;
  const definition = SMART_FOLDER_DEFINITIONS.find(option => option.preset === preset);
  return definition ? { action: 'create', definition } : null;
}

type PathFilter = { queryKey: readonly unknown[] };

export type SidebarSettingsTRPC = {
  workspaceFolders: {
    list: { pathFilter: () => PathFilter };
  };
  cloudAgentSettings: {
    getWorkspaceOrder: { pathFilter: () => PathFilter };
  };
  cliSessionsV2: {
    listWorkspaces: { pathFilter: () => PathFilter };
    workspaceSummaries: { pathFilter: () => PathFilter };
  };
};

type WorkspaceFolderListData = { folders: WorkspaceFolder[] };

type InfiniteWorkspaceListData = {
  pages: { workspaceOrder?: WorkspaceOrder; nextCursor?: unknown }[];
  pageParams: unknown[];
};

function normalizeOrganizationId(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function queryKeyScope(queryKey: readonly unknown[]): {
  organizationId: string | null;
  userId: unknown;
} {
  const options = queryKey[1];
  const optionRecord =
    options && typeof options === 'object' && !Array.isArray(options)
      ? (options as Record<string, unknown>)
      : null;
  const input = optionRecord && 'input' in optionRecord ? optionRecord.input : undefined;
  const inputRecord = input && typeof input === 'object' ? (input as object) : null;
  return {
    organizationId:
      inputRecord && 'organizationId' in inputRecord
        ? normalizeOrganizationId((inputRecord as { organizationId?: unknown }).organizationId)
        : null,
    userId: optionRecord && 'userId' in optionRecord ? optionRecord.userId : undefined,
  };
}

function matchesSidebarScope(
  queryKey: readonly unknown[],
  organizationId: string | null,
  currentUserId: string | undefined
): boolean {
  if (currentUserId === undefined) return false;
  const scope = queryKeyScope(queryKey);
  if (scope.organizationId !== organizationId) return false;
  return scope.userId === currentUserId;
}

function matchesCurrentUser(
  queryKey: readonly unknown[],
  currentUserId: string | undefined
): boolean {
  if (currentUserId === undefined) return false;
  const scope = queryKeyScope(queryKey);
  return scope.userId === currentUserId;
}

function isInfiniteWorkspaceListData(data: unknown): data is InfiniteWorkspaceListData {
  return (
    !!data &&
    typeof data === 'object' &&
    Array.isArray((data as InfiniteWorkspaceListData).pages) &&
    Array.isArray((data as InfiniteWorkspaceListData).pageParams)
  );
}

function isCompleteSinglePage(data: InfiniteWorkspaceListData): boolean {
  return (
    data.pages.length === 1 &&
    !!data.pages[0] &&
    typeof data.pages[0] === 'object' &&
    data.pages[0].nextCursor === null
  );
}

function trimInfiniteWorkspaceList(data: InfiniteWorkspaceListData): InfiniteWorkspaceListData {
  if (data.pages.length <= 1) return data;
  return {
    ...data,
    pages: data.pages.slice(0, 1),
    pageParams: data.pageParams.slice(0, 1),
  };
}

function trimMatchingWorkspaceLists(
  queryClient: QueryClient,
  filter: PathFilter,
  predicate: (queryKey: readonly unknown[]) => boolean
): void {
  for (const query of queryClient
    .getQueryCache()
    .findAll({ ...filter, predicate: query => predicate(query.queryKey) })) {
    const data = query.state.data;
    if (!isInfiniteWorkspaceListData(data)) continue;
    const trimmed = trimInfiniteWorkspaceList(data);
    if (trimmed !== data) queryClient.setQueryData(query.queryKey, trimmed);
  }
}

export function syncWorkspaceFolderMutationCaches({
  queryClient,
  trpc,
  organizationId,
  currentUserId,
  mutation,
}: {
  queryClient: QueryClient;
  trpc: SidebarSettingsTRPC;
  organizationId: string | null;
  currentUserId?: string;
  mutation: { type: 'create'; folder: WorkspaceFolder } | { type: 'delete'; folderId: string };
}): void {
  if (currentUserId === undefined) return;
  const folderFilter = trpc.workspaceFolders.list.pathFilter();
  queryClient.setQueriesData<WorkspaceFolderListData>(
    {
      ...folderFilter,
      predicate: query => matchesSidebarScope(query.queryKey, organizationId, currentUserId),
    },
    data => {
      if (!data || !Array.isArray(data.folders)) return data;
      if (mutation.type === 'create') {
        const existingIndex = data.folders.findIndex(folder => folder.id === mutation.folder.id);
        if (existingIndex === -1) {
          return { ...data, folders: [...data.folders, mutation.folder] };
        }
        const folders = data.folders.slice();
        folders[existingIndex] = mutation.folder;
        return { ...data, folders };
      }
      if (!data.folders.some(folder => folder.id === mutation.folderId)) return data;
      return { ...data, folders: data.folders.filter(folder => folder.id !== mutation.folderId) };
    }
  );

  const workspaceFilter = trpc.cliSessionsV2.listWorkspaces.pathFilter();
  const matchesWorkspaceScope = (queryKey: readonly unknown[]) =>
    matchesSidebarScope(queryKey, organizationId, currentUserId);
  trimMatchingWorkspaceLists(queryClient, workspaceFilter, matchesWorkspaceScope);
  void queryClient.invalidateQueries({
    ...workspaceFilter,
    predicate: query => matchesWorkspaceScope(query.queryKey),
  });

  const summariesFilter = trpc.cliSessionsV2.workspaceSummaries.pathFilter();
  void queryClient.invalidateQueries({
    ...summariesFilter,
    predicate: query => matchesWorkspaceScope(query.queryKey),
  });
}

export function syncWorkspaceOrderMutationCaches({
  queryClient,
  trpc,
  workspaceOrder,
  currentUserId,
}: {
  queryClient: QueryClient;
  trpc: SidebarSettingsTRPC;
  workspaceOrder: WorkspaceOrder;
  currentUserId?: string;
}): void {
  if (currentUserId === undefined) return;
  queryClient.setQueriesData<{ workspaceOrder?: WorkspaceOrder }>(
    trpc.cloudAgentSettings.getWorkspaceOrder.pathFilter(),
    data => (data && typeof data === 'object' ? { ...data, workspaceOrder } : data)
  );

  const workspaceFilter = trpc.cliSessionsV2.listWorkspaces.pathFilter();
  const invalidateHashes = new Set<string>();
  for (const query of queryClient.getQueryCache().findAll({
    ...workspaceFilter,
    predicate: query => matchesCurrentUser(query.queryKey, currentUserId),
  })) {
    const data = query.state.data;
    if (isInfiniteWorkspaceListData(data) && isCompleteSinglePage(data)) {
      queryClient.setQueryData(query.queryKey, {
        ...data,
        pages: [{ ...data.pages[0], workspaceOrder }, ...data.pages.slice(1)],
      });
      continue;
    }
    invalidateHashes.add(query.queryHash);
    if (isInfiniteWorkspaceListData(data)) {
      const trimmed = trimInfiniteWorkspaceList(data);
      if (trimmed !== data) queryClient.setQueryData(query.queryKey, trimmed);
    }
  }
  if (invalidateHashes.size > 0) {
    void queryClient.invalidateQueries({
      ...workspaceFilter,
      predicate: query => invalidateHashes.has(query.queryHash),
    });
  }
}
