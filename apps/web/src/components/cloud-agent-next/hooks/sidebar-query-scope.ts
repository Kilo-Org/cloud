import type { QueryClient } from '@tanstack/react-query';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readSidebarQueryRecords(
  queryKey: readonly unknown[]
): { options: Record<string, unknown>; input: Record<string, unknown> } | null {
  const options = asRecord(queryKey[1]);
  if (!options) return null;
  const input = asRecord(options.input);
  if (!input) return null;
  return { options, input };
}

export function sidebarQueryInput(queryKey: readonly unknown[]) {
  const records = readSidebarQueryRecords(queryKey);
  if (!records) return null;
  const { options, input } = records;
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
  const options = asRecord(queryKey[1]);
  const input = readSidebarQueryRecords(queryKey)?.input;
  return {
    organizationId: input && typeof input.organizationId === 'string' ? input.organizationId : null,
    userId: options && typeof options.userId === 'string' ? options.userId : undefined,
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
