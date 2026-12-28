import type { QueryClient } from '@tanstack/react-query';

export function sidebarQueryInput(queryKey: readonly unknown[]) {
  const options = queryKey[1];
  if (!options || typeof options !== 'object' || !('input' in options)) return null;
  const input = options.input;
  if (!input || typeof input !== 'object') return null;
  return {
    organizationId: 'organizationId' in input ? input.organizationId : undefined,
    worktreeIds: 'worktreeIds' in input ? input.worktreeIds : undefined,
    worktreeId: 'worktreeId' in input ? input.worktreeId : undefined,
    tabState: 'tabState' in input ? input.tabState : undefined,
    userId: 'userId' in options ? options.userId : undefined,
  };
}

export type SidebarQueryScope = {
  organizationId: string | null;
  userId: string | undefined;
};

export function sidebarQueryScope(queryKey: readonly unknown[]): SidebarQueryScope {
  const options = queryKey[1];
  const optionRecord =
    options && typeof options === 'object' && !Array.isArray(options)
      ? (options as Record<string, unknown>)
      : null;
  const input = optionRecord && 'input' in optionRecord ? optionRecord.input : undefined;
  const inputRecord =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  return {
    organizationId:
      inputRecord && typeof inputRecord.organizationId === 'string'
        ? inputRecord.organizationId
        : null,
    userId:
      optionRecord && typeof optionRecord.userId === 'string' ? optionRecord.userId : undefined,
  };
}

export function sidebarQueryMatchesScope(
  queryKey: readonly unknown[],
  organizationId: string | null,
  userId: string | undefined
): boolean {
  const scope = sidebarQueryScope(queryKey);
  return scope.organizationId === organizationId && scope.userId === userId;
}

export function sidebarQueryMatchesUser(queryKey: readonly unknown[], userId: string): boolean {
  return sidebarQueryScope(queryKey).userId === userId;
}

export type SidebarScopePathFilter = { queryKey: readonly unknown[] };

export function sidebarScopedQueryFilter(
  filter: SidebarScopePathFilter,
  organizationId: string | null,
  userId: string
) {
  return {
    ...filter,
    predicate: (query: { queryKey: readonly unknown[] }) =>
      sidebarQueryMatchesScope(query.queryKey, organizationId, userId),
  };
}

type SidebarWorkspaceQueryProcedures = {
  listWorkspaces: { pathFilter: () => SidebarScopePathFilter };
  workspaceSummaries: { pathFilter: () => SidebarScopePathFilter };
  list?: { pathFilter: () => SidebarScopePathFilter };
  search?: { pathFilter: () => SidebarScopePathFilter };
};

export function invalidateSidebarWorkspaceQueries({
  queryClient,
  trpc,
  organizationId,
  userId,
  includeSessionLists = false,
}: {
  queryClient: QueryClient;
  trpc: SidebarWorkspaceQueryProcedures;
  organizationId: string | null;
  userId: string | undefined;
  includeSessionLists?: boolean;
}): Promise<unknown> {
  if (userId === undefined) return Promise.resolve();
  const invalidations = [
    queryClient.invalidateQueries(
      sidebarScopedQueryFilter(trpc.listWorkspaces.pathFilter(), organizationId, userId)
    ),
    queryClient.invalidateQueries(
      sidebarScopedQueryFilter(trpc.workspaceSummaries.pathFilter(), organizationId, userId)
    ),
  ];
  if (includeSessionLists && trpc.list && trpc.search) {
    invalidations.push(
      queryClient.invalidateQueries(
        sidebarScopedQueryFilter(trpc.list.pathFilter(), organizationId, userId)
      ),
      queryClient.invalidateQueries(
        sidebarScopedQueryFilter(trpc.search.pathFilter(), organizationId, userId)
      )
    );
  }
  return Promise.all(invalidations);
}
