import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  hashKey,
  notifyManager,
  skipToken,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import type { RootRouter } from '@/routers/root-router';
import { useTRPC } from '@/lib/trpc/utils';
import {
  isWorkspaceRunningStatus,
  isWorkspaceStatusStale,
} from '@/lib/cloud-agent/workspace-activity';
import {
  sidebarQueryScopeKey,
  sidebarScopeKey,
  sidebarUserQueryKey,
  type sidebarWorkspaceListInput,
} from './sidebar-queries';
import { sidebarQueryMatchesScope } from './sidebar-query-scope';
import { MAX_STACK_ANCESTRY } from '../workspace-stacks';
import {
  WorkspaceSummaryQueryIndexCache,
  deriveScopedWorkspaceSummaries,
} from './workspace-summary-cache';

export type WorkspaceListData = inferRouterOutputs<RootRouter>['cliSessionsV2']['listWorkspaces'];
export type WorkspaceSummary = WorkspaceListData['workspaces'][number];
type WorkspaceSummariesData = inferRouterOutputs<RootRouter>['cliSessionsV2']['workspaceSummaries'];

export function getWorkspaceSummaryRefetchInterval(
  workspace: WorkspaceSummary,
  now = Date.now()
): number | false {
  if (workspace.pr?.reviewDecisionPending) return 5_000;
  const status = workspace.sessionStatus;
  if (
    isWorkspaceStatusStale(status, workspace.status.statusUpdatedAt, workspace.lastActivityAt, now)
  )
    return false;
  return isWorkspaceRunningStatus(status) || workspace.hasOpenRun ? 30_000 : false;
}

export function useWorkspaceSummaries(
  input: ReturnType<typeof sidebarWorkspaceListInput>,
  userId?: string
) {
  const trpc = useTRPC();
  const options = trpc.cliSessionsV2.listWorkspaces.infiniteQueryOptions(input, {
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
  });
  const query = useInfiniteQuery({
    ...options,
    queryKey: sidebarUserQueryKey(options.queryKey, userId),
    staleTime: 5_000,
    placeholderData: (previous, query) =>
      query && sidebarQueryScopeKey(query.queryKey) === sidebarScopeKey(input, userId)
        ? previous
        : undefined,
  });
  const workspaces = useMemo(
    () => query.data?.pages.flatMap(page => page.workspaces) ?? [],
    [query.data?.pages]
  );
  return {
    ...query,
    workspaces,
    workspaceOrder: query.data?.pages[0]?.workspaceOrder ?? 'manual',
    destinationTotals: query.data?.pages[0]?.destinationTotals ?? {},
    truncated: query.data?.pages.some(page => page.truncated) ?? false,
  };
}

function matchesPathFilter(
  queryKey: readonly unknown[],
  filter: { queryKey: readonly unknown[] }
): boolean {
  if (queryKey.length < filter.queryKey.length) return false;
  return filter.queryKey.every((part, index) => {
    const actual = queryKey[index];
    if (Array.isArray(part) && Array.isArray(actual))
      return part.length === actual.length && part.every((value, i) => value === actual[i]);
    return part === actual;
  });
}

function isDataAffectingCacheAction(action: unknown): boolean {
  if (!action || typeof action !== 'object' || !('type' in action)) return false;
  if (action.type === 'success') return true;
  if (action.type !== 'setState' || !('state' in action)) return false;
  const state = action.state;
  if (!state || typeof state !== 'object') return false;
  return 'data' in state || 'dataUpdatedAt' in state || 'dataUpdateCount' in state;
}

export function useCachedWorkspaceSummaries(
  organizationId: string | null,
  userId?: string
): WorkspaceSummary[] {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const listFilter = useMemo(() => trpc.cliSessionsV2.listWorkspaces.pathFilter(), [trpc]);
  const summaryFilter = useMemo(() => trpc.cliSessionsV2.workspaceSummaries.pathFilter(), [trpc]);
  const subscribe = useCallback(
    (notify: () => void) => {
      const batchedNotify = notifyManager.batchCalls(notify);
      return cache.subscribe(event => {
        if (event.type !== 'added' && event.type !== 'removed' && event.type !== 'updated') return;
        const { query } = event;
        if (
          !matchesPathFilter(query.queryKey, listFilter) &&
          !matchesPathFilter(query.queryKey, summaryFilter)
        )
          return;
        if (!sidebarQueryMatchesScope(query.queryKey, organizationId, userId)) return;
        if (event.type === 'updated') {
          if (!isDataAffectingCacheAction(event.action)) return;
        } else if (query.state.data === undefined) return;
        batchedNotify();
      });
    },
    [cache, listFilter, organizationId, summaryFilter, userId]
  );
  const snapshot = useCallback(
    () =>
      [...cache.findAll(listFilter), ...cache.findAll(summaryFilter)]
        .filter(
          query =>
            query.state.data !== undefined &&
            sidebarQueryMatchesScope(query.queryKey, organizationId, userId)
        )
        .map(
          query => `${query.queryHash}:${query.state.dataUpdateCount}:${query.state.dataUpdatedAt}`
        )
        .join('|'),
    [cache, listFilter, organizationId, summaryFilter, userId]
  );
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => {
    const lists = cache.findAll(listFilter).flatMap(query => {
      const data = query.state.data as InfiniteData<WorkspaceListData> | undefined;
      if (!data || !sidebarQueryMatchesScope(query.queryKey, organizationId, userId)) return [];
      return [
        {
          updatedAt: query.state.dataUpdatedAt,
          workspaces: data.pages.flatMap(page => page.workspaces),
        },
      ];
    });
    const summaries = cache.findAll(summaryFilter).flatMap(query => {
      const data = query.state.data as WorkspaceSummariesData | undefined;
      if (!data || !sidebarQueryMatchesScope(query.queryKey, organizationId, userId)) return [];
      return [{ updatedAt: query.state.dataUpdatedAt, workspaces: data.workspaces }];
    });
    const sources = [...lists, ...summaries].sort((a, b) => a.updatedAt - b.updatedAt);
    const byId = new Map<string, WorkspaceSummary>();
    for (const source of sources)
      for (const workspace of source.workspaces) byId.set(workspace.worktreeId, workspace);
    return [...byId.values()];
  }, [cache, listFilter, organizationId, summaryFilter, userId, version]);
}

export function getMissingWorkspaceAncestorIds(
  worktreeIds: readonly string[],
  workspaces: readonly WorkspaceSummary[]
): string[] {
  const byId = new Map(workspaces.map(workspace => [workspace.worktreeId, workspace]));
  const missing = new Set<string>();
  for (const worktreeId of worktreeIds) {
    const seen = new Set<string>();
    let current: string | null = worktreeId;
    while (current && !seen.has(current) && seen.size < MAX_STACK_ANCESTRY) {
      seen.add(current);
      const workspace = byId.get(current);
      if (!workspace) {
        missing.add(current);
        break;
      }
      current = workspace.parentWorktreeId;
      if (
        !current &&
        workspace.stackRootId !== workspace.worktreeId &&
        !byId.has(workspace.stackRootId)
      )
        missing.add(workspace.stackRootId);
    }
  }
  return [...missing].sort();
}

export function useWorkspaceSummaryLookup({
  organizationId,
  userId,
  worktreeIds,
  enabled = true,
}: {
  organizationId: string | null;
  userId?: string;
  worktreeIds: readonly string[];
  enabled?: boolean;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const listFilter = useMemo(() => trpc.cliSessionsV2.listWorkspaces.pathFilter(), [trpc]);
  const summaryFilter = useMemo(() => trpc.cliSessionsV2.workspaceSummaries.pathFilter(), [trpc]);
  const [indexCache] = useState(() => new WorkspaceSummaryQueryIndexCache());
  const scopeKey = `${organizationId ?? ''}\u0000${userId ?? ''}`;
  const scopeKeyRef = useRef(scopeKey);
  const seedsRef = useRef(worktreeIds);
  seedsRef.current = worktreeIds;
  const seedsKey = [...new Set(worktreeIds)].sort().join('\u0000');
  const seedsKeyRef = useRef(seedsKey);
  const ownQueryHashRef = useRef<string | undefined>(undefined);
  if (scopeKeyRef.current !== scopeKey) {
    indexCache.clear();
    ownQueryHashRef.current = undefined;
    scopeKeyRef.current = scopeKey;
    seedsKeyRef.current = seedsKey;
  } else if (seedsKeyRef.current !== seedsKey) {
    seedsKeyRef.current = seedsKey;
    ownQueryHashRef.current = undefined;
  }
  useEffect(() => () => indexCache.clear(), [indexCache]);
  const subscribe = useCallback(
    (notify: () => void) => {
      const batchedNotify = notifyManager.batchCalls(notify);
      return cache.subscribe(event => {
        if (event.type !== 'added' && event.type !== 'removed' && event.type !== 'updated') return;
        const { query } = event;
        if (event.type === 'removed') indexCache.delete(query.queryHash);
        if (
          !matchesPathFilter(query.queryKey, listFilter) &&
          !matchesPathFilter(query.queryKey, summaryFilter)
        )
          return;
        if (!sidebarQueryMatchesScope(query.queryKey, organizationId, userId)) return;
        if (event.type === 'updated') {
          if (!isDataAffectingCacheAction(event.action)) return;
          indexCache.delete(query.queryHash);
        } else if (query.state.data === undefined) {
          return;
        }
        batchedNotify();
      });
    },
    [cache, indexCache, listFilter, organizationId, summaryFilter, userId]
  );
  const snapshot = useCallback(
    () =>
      deriveScopedWorkspaceSummaries<WorkspaceSummary>({
        cache,
        listFilter,
        summaryFilter,
        organizationId,
        userId,
        seeds: seedsRef.current,
        excludeQueryHash: ownQueryHashRef.current,
        indexCache,
      }).version,
    [cache, indexCache, listFilter, organizationId, summaryFilter, userId]
  );
  const scopedVersion = useSyncExternalStore(subscribe, snapshot, snapshot);
  const scoped = useMemo(
    () =>
      deriveScopedWorkspaceSummaries<WorkspaceSummary>({
        cache,
        listFilter,
        summaryFilter,
        organizationId,
        userId,
        seeds: seedsRef.current,
        excludeQueryHash: ownQueryHashRef.current,
        indexCache,
      }),
    [cache, indexCache, listFilter, organizationId, summaryFilter, seedsKey, scopedVersion, userId]
  );
  const missing = useMemo(
    () =>
      getMissingWorkspaceAncestorIds(seedsRef.current, scoped.rows).flatMap(id => {
        const parsed = cloudAgentWorktreeIdSchema.safeParse(id);
        return parsed.success ? [parsed.data] : [];
      }),
    [scoped.rows, seedsKey]
  );
  const requestedIds = useMemo(
    () =>
      [...new Set(seedsRef.current)]
        .sort()
        .flatMap(id => {
          const parsed = cloudAgentWorktreeIdSchema.safeParse(id);
          return parsed.success ? [parsed.data] : [];
        })
        .slice(0, 200),
    [seedsKey]
  );
  const lookupIds = missing.length > 0 ? missing.slice(0, 200) : requestedIds;
  const options = trpc.cliSessionsV2.workspaceSummaries.queryOptions(
    lookupIds.length > 0 && enabled
      ? { organizationId, worktreeIds: lookupIds, includeAncestors: true }
      : skipToken
  );
  const queryKey = sidebarUserQueryKey(options.queryKey, userId);
  const queryHash = hashKey(queryKey);
  if (lookupIds.length > 0 && enabled) {
    if (ownQueryHashRef.current !== queryHash) {
      const existing = cache.find({ queryKey, exact: true });
      ownQueryHashRef.current = existing?.state.data === undefined ? queryHash : undefined;
    }
  } else if (ownQueryHashRef.current !== undefined) {
    ownQueryHashRef.current = undefined;
  }
  const initialData = useMemo(() => {
    if (missing.length > 0 || requestedIds.length === 0) return undefined;
    const requested = new Set<string>(requestedIds);
    const roots = new Set(
      scoped.rows.filter(row => requested.has(row.worktreeId)).map(row => row.stackRootId)
    );
    return {
      workspaces: scoped.rows.filter(
        row => requested.has(row.worktreeId) || roots.has(row.stackRootId)
      ),
    };
  }, [missing.length, requestedIds, scoped.rows]);
  const initialDataUpdatedAt = useCallback(
    () =>
      Math.min(
        ...(initialData?.workspaces ?? []).map(row => scoped.updatedAtById.get(row.worktreeId) ?? 0)
      ),
    [initialData, scoped.updatedAtById]
  );
  const query = useQuery({
    ...options,
    queryKey,
    initialData,
    initialDataUpdatedAt,
    staleTime: 30_000,
  });
  const workspaces = useMemo(() => {
    const byId = new Map(scoped.rows.map(workspace => [workspace.worktreeId, workspace]));
    for (const workspace of query.data?.workspaces ?? []) byId.set(workspace.worktreeId, workspace);
    return [...byId.values()];
  }, [query.data?.workspaces, scoped.rows]);
  return { ...query, workspaces };
}
