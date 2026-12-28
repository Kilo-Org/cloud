import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  focusManager,
  onlineManager,
  replaceEqualDeep,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import type { KiloSessionId, UserWebSessionEventData } from '@kilocode/cloud-agent-sdk';
import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';
import type { RootRouter } from '@/routers/root-router';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { isWorkspaceRunningStatus } from '@/lib/cloud-agent/workspace-activity';
import { useOptionalManager, useUserWebConnection } from '../CloudAgentProvider';
import {
  sidebarUserQueryKey,
  type sidebarListInput,
  type sidebarWorkspaceListInput,
} from './sidebar-queries';
import {
  getWorkspaceSummaryRefetchInterval,
  type WorkspaceListData,
  type WorkspaceSummary,
} from './useWorkspaceSummaries';
import {
  createWorkspaceRefreshCoordinator,
  refreshWorkspaceTabQueries,
  WORKSPACE_REFRESH_TIMEOUT_MS,
} from './workspace-refresh';
import { sidebarQueryInput } from './sidebar-query-scope';
import { workspaceHasNavigationSession } from './sidebar-workspace-model';
import {
  acceptsSidebarStatusUpdate,
  workspaceRefreshChangesMembership,
} from './workspace-refresh-membership';

type Outputs = inferRouterOutputs<RootRouter>['cliSessionsV2'];
type SessionRow = UserWebSessionEventData<'session.created'>['session'];
type SidebarSession = Outputs['list']['cliSessions'][number];
type WorkspaceChat = Outputs['workspaceChats']['chats'][number];
type Options = {
  organizationId: string | null;
  userId?: string;
  workspaceListInput: ReturnType<typeof sidebarWorkspaceListInput>;
  listInput: ReturnType<typeof sidebarListInput>;
  searchInput: {
    search_string: string;
    organizationId: string | null;
    createdOnPlatform?: string | string[];
    gitUrl?: string | string[];
  };
  isSearchActive: boolean;
  workspaces: readonly WorkspaceSummary[];
};

function patchCachedQuery<T>(queryClient: QueryClient, queryKey: QueryKey, patch: (data: T) => T) {
  const state = queryClient.getQueryState<T>(queryKey);
  if (state?.data === undefined) return;
  const data = state.data;
  const updated = replaceEqualDeep(data, patch(data));
  if (updated === data) return;

  if (state.fetchStatus !== 'idle') {
    const cache = queryClient.getQueryCache();
    const query = cache.find<T>({ queryKey, exact: true });
    if (query?.state.fetchMeta?.fetchMore) {
      // Pagination appends to the pages it captured before the live patch.
      void query.promise?.then(
        () => {
          if (cache.get(query.queryHash) !== query) return;
          const latest = query.state.data;
          if (latest === undefined) return;
          const reapplied = replaceEqualDeep(latest, patch(latest));
          if (reapplied !== latest) queryClient.setQueryData(queryKey, reapplied);
        },
        () => undefined
      );
    } else {
      // Reverting before the write resets fetchStatus without publishing a cancellation error.
      void query?.cancel({ revert: true });
    }
  }
  queryClient.setQueryData(queryKey, updated);
}

function matchesScope(
  queryKey: readonly unknown[],
  scope: Pick<Options, 'organizationId' | 'userId'>
): boolean {
  const input = sidebarQueryInput(queryKey);
  return !!input && input.organizationId === scope.organizationId && input.userId === scope.userId;
}

function matchesRow(row: SessionRow, options: Options): boolean {
  if (row.organizationId !== options.organizationId || row.parentSessionId) return false;
  const platforms = options.listInput.createdOnPlatform;
  const choices =
    platforms === undefined ? null : Array.isArray(platforms) ? platforms : [platforms];
  if (
    choices &&
    !choices.some(
      platform =>
        platform === row.createdOnPlatform ||
        (platform === 'other' && !KNOWN_PLATFORMS.some(known => known === row.createdOnPlatform))
    )
  )
    return false;
  const repositories = options.listInput.gitUrl;
  return (
    repositories === undefined ||
    (Array.isArray(repositories) ? repositories : [repositories]).some(url => url === row.gitUrl)
  );
}

export function useSidebarLiveUpdates(options: Options): void {
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const connection = useUserWebConnection();
  const manager = useOptionalManager();
  const focused = useSyncExternalStore(
    focusManager.subscribe,
    () => focusManager.isFocused(),
    () => true
  );
  const online = useSyncExternalStore(
    onlineManager.subscribe,
    () => onlineManager.isOnline(),
    () => true
  );
  const current = useRef(options);
  current.current = options;
  const createRefresh = useMemo(
    () => (isActive: () => boolean) =>
      createWorkspaceRefreshCoordinator(
        async ids => {
          const scope = current.current;
          const fetchSummaries = (
            input: inferRouterInputs<RootRouter>['cliSessionsV2']['workspaceSummaries'],
            userId?: string
          ) => {
            const options = trpc.cliSessionsV2.workspaceSummaries.queryOptions(input);
            return queryClient.fetchQuery({
              ...options,
              queryKey: sidebarUserQueryKey(options.queryKey, userId),
              queryFn: async ({ signal }) => {
                const deadline = new AbortController();
                const timer = setTimeout(
                  () => deadline.abort(new Error('Workspace summary refresh timed out')),
                  WORKSPACE_REFRESH_TIMEOUT_MS
                );
                try {
                  return await trpcClient.cliSessionsV2.workspaceSummaries.query(input, {
                    signal: AbortSignal.any([signal, deadline.signal]),
                  });
                } finally {
                  clearTimeout(timer);
                }
              },
              staleTime: 0,
              gcTime: 60_000,
              retry: 1,
            });
          };
          const worktreeIds = ids.flatMap(id => {
            const parsed = cloudAgentWorktreeIdSchema.safeParse(id);
            return parsed.success ? [parsed.data] : [];
          });
          if (worktreeIds.length === 0) return;
          const listKey = sidebarUserQueryKey(
            trpc.cliSessionsV2.listWorkspaces.infiniteQueryKey(scope.workspaceListInput),
            scope.userId
          );
          const previousById = new Map<string, WorkspaceSummary>();
          for (const row of scope.workspaces) previousById.set(row.worktreeId, row);
          for (const row of queryClient
            .getQueryData<InfiniteData<WorkspaceListData>>(listKey)
            ?.pages.flatMap(page => page.workspaces) ?? [])
            previousById.set(row.worktreeId, row);
          for (const [key, data] of queryClient.getQueriesData<Outputs['workspaceSummaries']>(
            trpc.cliSessionsV2.workspaceSummaries.pathFilter()
          )) {
            if (!matchesScope(key, scope)) continue;
            for (const row of data?.workspaces ?? []) previousById.set(row.worktreeId, row);
          }
          const result = await fetchSummaries(
            {
              organizationId: scope.organizationId,
              worktreeIds,
              createdOnPlatform: scope.workspaceListInput.createdOnPlatform,
              gitUrl: scope.workspaceListInput.gitUrl,
              search: scope.workspaceListInput.search,
            },
            scope.userId
          );
          const replacements = new Map(result.workspaces.map(row => [row.worktreeId, row]));
          const lookupIds = new Set([
            ...queryClient
              .getQueriesData<Outputs['workspaceSummaries']>(
                trpc.cliSessionsV2.workspaceSummaries.pathFilter()
              )
              .flatMap(([key, data]) =>
                matchesScope(key, scope) ? (data?.workspaces.map(row => row.worktreeId) ?? []) : []
              ),
            ...queryClient
              .getQueryCache()
              .findAll({
                ...trpc.cliSessionsV2.workspaceChats.pathFilter(),
                type: 'active',
                predicate: query => matchesScope(query.queryKey, scope),
              })
              .flatMap(query => {
                const id = sidebarQueryInput(query.queryKey)?.worktreeId;
                return typeof id === 'string' ? [id] : [];
              }),
          ]);
          const missingLookupIds = worktreeIds.filter(
            id => !replacements.has(id) && lookupIds.has(id)
          );
          const lookupReplacements = new Map(replacements);
          if (missingLookupIds.length > 0) {
            const lookups = await fetchSummaries(
              {
                organizationId: scope.organizationId,
                worktreeIds: missingLookupIds,
              },
              scope.userId
            );
            for (const row of lookups.workspaces) lookupReplacements.set(row.worktreeId, row);
          }
          if (current.current !== scope) {
            if (
              current.current.organizationId !== scope.organizationId ||
              current.current.userId !== scope.userId ||
              current.current.workspaceListInput !== scope.workspaceListInput
            )
              return;
          }
          const requested = new Set<string>(worktreeIds);
          const cachedRows = queryClient
            .getQueryData<InfiniteData<WorkspaceListData>>(listKey)
            ?.pages.flatMap(page => page.workspaces);
          const tabRefreshIds = worktreeIds.filter(id => {
            const previous = previousById.get(id);
            const next = lookupReplacements.get(id);
            if (!previous || !next) return true;
            return (
              previous.chatTabsRevision !== next.chatTabsRevision ||
              previous.chatCount !== next.chatCount ||
              previous.closedChatCount !== next.closedChatCount
            );
          });
          const membershipChanged =
            cachedRows &&
            workspaceRefreshChangesMembership(cachedRows, result.workspaces, worktreeIds);
          const foldersChanged = cachedRows?.some(
            row =>
              replacements.has(row.worktreeId) &&
              replacements.get(row.worktreeId)?.folderId !== row.folderId
          );
          const replaceRows = (
            rows: WorkspaceSummary[],
            byId: ReadonlyMap<string, WorkspaceSummary>
          ) =>
            rows.flatMap(row => {
              const replacement = byId.get(row.worktreeId);
              return replacement ? [replacement] : requested.has(row.worktreeId) ? [] : [row];
            });
          patchCachedQuery<InfiniteData<WorkspaceListData>>(queryClient, listKey, data => ({
            ...data,
            pages: data.pages.map(page => ({
              ...page,
              workspaces: replaceRows(page.workspaces, replacements),
            })),
          }));
          for (const [key] of queryClient.getQueriesData<Outputs['workspaceSummaries']>({
            ...trpc.cliSessionsV2.workspaceSummaries.pathFilter(),
            predicate: query => matchesScope(query.queryKey, scope),
          })) {
            patchCachedQuery<Outputs['workspaceSummaries']>(queryClient, key, data => ({
              ...data,
              workspaces: replaceRows(data.workspaces, lookupReplacements),
            }));
          }
          if (tabRefreshIds.length > 0) {
            const refreshIds = new Set<string>(tabRefreshIds);
            void refreshWorkspaceTabQueries(
              queryClient,
              {
                ...trpc.cliSessionsV2.workspaceChats.pathFilter(),
                predicate: query => {
                  const input = sidebarQueryInput(query.queryKey);
                  return (
                    !!input &&
                    matchesScope(query.queryKey, scope) &&
                    typeof input.worktreeId === 'string' &&
                    refreshIds.has(input.worktreeId)
                  );
                },
              },
              isActive
            ).catch(() => {
              if (isActive())
                console.warn({ event: 'workspace_tab_refresh_failed', trigger: 'live_update' });
            });
          }
          if (membershipChanged)
            void queryClient.invalidateQueries(
              {
                ...trpc.cliSessionsV2.listWorkspaces.infiniteQueryFilter(scope.workspaceListInput),
                queryKey: sidebarUserQueryKey(
                  trpc.cliSessionsV2.listWorkspaces.infiniteQueryKey(scope.workspaceListInput),
                  scope.userId
                ),
              },
              { cancelRefetch: false }
            );
          if (foldersChanged)
            void queryClient.invalidateQueries(
              {
                ...trpc.workspaceFolders.list.pathFilter(),
                predicate: query => matchesScope(query.queryKey, scope),
              },
              { cancelRefetch: false }
            );
        },
        (_error, failedIds) => {
          void queryClient.invalidateQueries({
            ...trpc.cliSessionsV2.workspaceSummaries.pathFilter(),
            refetchType: 'none',
            predicate: query => {
              const input = sidebarQueryInput(query.queryKey);
              return (
                !!input &&
                matchesScope(query.queryKey, current.current) &&
                'worktreeIds' in input &&
                Array.isArray(input.worktreeIds) &&
                input.worktreeIds.some(id => failedIds.includes(id))
              );
            },
          });
        }
      ),
    [queryClient, trpc, trpcClient]
  );

  const refresh = useRef<ReturnType<typeof createWorkspaceRefreshCoordinator> | null>(null);
  useEffect(() => {
    let active = true;
    const coordinator = createRefresh(() => active);
    refresh.current = coordinator;
    return () => {
      active = false;
      coordinator.dispose();
      if (refresh.current === coordinator) refresh.current = null;
    };
  }, [createRefresh]);

  useEffect(() => {
    if (!connection) return;
    const patchSessionCaches = (
      scope: Options,
      patchSession: (session: SidebarSession) => SidebarSession | null,
      patchChat: (chat: WorkspaceChat) => WorkspaceChat | null
    ) => {
      const patchRows = <T>(rows: T[], patch: (row: T) => T | null) =>
        rows.flatMap(row => patch(row) ?? []);
      patchCachedQuery<Outputs['list']>(
        queryClient,
        sidebarUserQueryKey(trpc.cliSessionsV2.list.queryKey(scope.listInput), scope.userId),
        data => ({
          ...data,
          cliSessions: patchRows(data.cliSessions, session => {
            const updated = patchSession(session);
            return scope.listInput.standaloneOnly &&
              !session.cloud_agent_worktree_id &&
              updated?.cloud_agent_worktree_id
              ? null
              : updated;
          }),
        })
      );
      patchCachedQuery<Outputs['search']>(
        queryClient,
        sidebarUserQueryKey(trpc.cliSessionsV2.search.queryKey(scope.searchInput), scope.userId),
        data => ({ ...data, results: patchRows(data.results, patchSession) })
      );
      const chatsQueries = queryClient.getQueryCache().findAll({
        ...trpc.cliSessionsV2.workspaceChats.pathFilter(),
        predicate: query => matchesScope(query.queryKey, scope),
      });
      for (const { queryKey } of chatsQueries)
        patchCachedQuery<InfiniteData<Outputs['workspaceChats']>>(queryClient, queryKey, data => ({
          ...data,
          pages: data.pages.map(page => ({ ...page, chats: patchRows(page.chats, patchChat) })),
        }));
    };

    let disposed = false;
    const reportTabRefreshFailure = (trigger: 'live_update' | 'reconnect') => {
      if (!disposed) console.warn({ event: 'workspace_tab_refresh_failed', trigger });
    };
    const refreshTabQueries = (worktreeIds?: ReadonlySet<string>) =>
      refreshWorkspaceTabQueries(
        queryClient,
        {
          ...trpc.cliSessionsV2.workspaceChats.pathFilter(),
          predicate: query => {
            const input = sidebarQueryInput(query.queryKey);
            return (
              matchesScope(query.queryKey, options) &&
              typeof input?.worktreeId === 'string' &&
              (!worktreeIds || worktreeIds.has(input.worktreeId))
            );
          },
        },
        () => !disposed
      );
    const tabRefresh = createWorkspaceRefreshCoordinator(
      ids => refreshTabQueries(new Set(ids)),
      () => reportTabRefreshFailure('live_update')
    );
    const refreshSessionWorkspace = (sessionId: string, worktreeId?: string | null) => {
      const scope = current.current;
      const hasSession = (workspace: WorkspaceSummary) =>
        workspaceHasNavigationSession(workspace, sessionId);
      const workspaceId =
        worktreeId ??
        scope.workspaces.find(hasSession)?.worktreeId ??
        queryClient
          .getQueriesData<Outputs['workspaceSummaries']>(
            trpc.cliSessionsV2.workspaceSummaries.pathFilter()
          )
          .flatMap(([key, data]) => (matchesScope(key, scope) ? (data?.workspaces ?? []) : []))
          .find(hasSession)?.worktreeId ??
        queryClient
          .getQueriesData<InfiniteData<Outputs['workspaceChats']>>(
            trpc.cliSessionsV2.workspaceChats.pathFilter()
          )
          .flatMap(([key, data]) => {
            const input = sidebarQueryInput(key);
            return !!input &&
              matchesScope(key, scope) &&
              typeof input.worktreeId === 'string' &&
              data?.pages.some(page => page.chats.some(chat => chat.sessionId === sessionId))
              ? [input.worktreeId]
              : [];
          })[0];
      if (workspaceId) refresh.current?.schedule(workspaceId);
      return workspaceId;
    };
    const patchRow = (row: SessionRow, metadataChanged: boolean) => {
      const scope = current.current;
      if (row.organizationId !== scope.organizationId) return;
      if (!row.parentSessionId) refreshSessionWorkspace(row.sessionId, row.worktreeId);
      patchSessionCaches(
        scope,
        session => {
          if (
            session.session_id !== row.sessionId ||
            !acceptsSidebarStatusUpdate(
              { statusUpdatedAt: session.status_updated_at, updatedAt: session.updated_at },
              row
            )
          )
            return session;
          return {
            ...session,
            title: row.title,
            git_url: row.gitUrl,
            git_branch: row.gitBranch,
            cloud_agent_worktree_id: row.worktreeId ?? session.cloud_agent_worktree_id,
            status: row.status,
            status_updated_at: row.statusUpdatedAt,
            updated_at: row.updatedAt,
          };
        },
        chat =>
          chat.sessionId === row.sessionId &&
          acceptsSidebarStatusUpdate(
            { statusUpdatedAt: chat.sessionStatusUpdatedAt, updatedAt: chat.updatedAt },
            row
          )
            ? {
                ...chat,
                title: row.title,
                updatedAt: row.updatedAt,
                sessionStatus: row.status,
                sessionStatusUpdatedAt: row.statusUpdatedAt,
              }
            : chat
      );
      if (!metadataChanged || !matchesRow(row, scope)) return;
      if (!row.worktreeId)
        void queryClient.invalidateQueries(
          {
            ...trpc.cliSessionsV2.list.queryFilter(scope.listInput),
            queryKey: sidebarUserQueryKey(
              trpc.cliSessionsV2.list.queryKey(scope.listInput),
              scope.userId
            ),
          },
          { cancelRefetch: false }
        );
      if (scope.isSearchActive)
        void queryClient.invalidateQueries(
          {
            ...trpc.cliSessionsV2.search.queryFilter(scope.searchInput),
            queryKey: sidebarUserQueryKey(
              trpc.cliSessionsV2.search.queryKey(scope.searchInput),
              scope.userId
            ),
          },
          { cancelRefetch: false }
        );
    };
    const refreshRepositories = () => {
      const scope = current.current;
      void queryClient.invalidateQueries(
        {
          ...trpc.cliSessionsV2.recentRepositories.pathFilter(),
          predicate: query => matchesScope(query.queryKey, scope),
        },
        { cancelRefetch: false }
      );
    };
    const unsubscribe = [
      connection.onSessionEvent('workspace.updated', event => {
        refresh.current?.schedule(event.worktreeId);
      }),
      connection.onSessionEvent('session.created', event => {
        patchRow(event.session, true);
        if (
          event.session.organizationId === current.current.organizationId &&
          event.session.worktreeId &&
          !event.session.parentSessionId
        )
          tabRefresh.schedule(event.session.worktreeId);
        if (event.session.gitUrl && matchesRow(event.session, current.current))
          refreshRepositories();
      }),
      connection.onSessionEvent('session.updated', event => {
        const scope = current.current;
        const previous = queryClient
          .getQueryData<Outputs['list']>(
            sidebarUserQueryKey(trpc.cliSessionsV2.list.queryKey(scope.listInput), scope.userId)
          )
          ?.cliSessions.find(row => row.session_id === event.session.sessionId);
        patchRow(event.session, true);
        // The branch the agent switched to reaches the browser only in this
        // metadata notification, so the open chat takes it from here as well.
        if (event.session.gitBranch) {
          manager?.updateFetchedSessionBranch(
            event.session.sessionId as KiloSessionId,
            event.session.gitBranch
          );
        }
        const previousWorkspace = scope.workspaces.find(
          workspace =>
            workspace.worktreeId === event.session.worktreeId ||
            workspaceHasNavigationSession(workspace, event.session.sessionId)
        );
        if (
          matchesRow(event.session, scope) &&
          (previous?.git_url ?? previousWorkspace?.gitUrl) !== event.session.gitUrl
        )
          refreshRepositories();
      }),
      connection.onSessionEvent('session.status.updated', event => {
        if ('session' in event) {
          patchRow(event.session, false);
          return;
        }
        const scope = current.current;
        const knownStandalone = queryClient
          .getQueryData<Outputs['list']>(
            sidebarUserQueryKey(trpc.cliSessionsV2.list.queryKey(scope.listInput), scope.userId)
          )
          ?.cliSessions.some(
            row => row.session_id === event.sessionId && !row.cloud_agent_worktree_id
          );
        if (
          !knownStandalone &&
          !refreshSessionWorkspace(event.sessionId) &&
          scope.workspaces.length > 0
        ) {
          void queryClient
            .fetchQuery({
              ...trpc.cliSessionsV2.get.queryOptions({ session_id: event.sessionId }),
              staleTime: 5_000,
              retry: false,
            })
            .then(session => {
              if (
                current.current.organizationId === scope.organizationId &&
                session.organization_id === scope.organizationId &&
                !session.parent_session_id &&
                session.cloud_agent_worktree_id
              )
                refresh.current?.schedule(session.cloud_agent_worktree_id);
            })
            .catch(() => console.warn({ event: 'workspace_status_lookup_failed' }));
        }
        const incoming = {
          statusUpdatedAt: event.statusUpdatedAt,
          updatedAt: event.updatedAt ?? event.changedAt,
        };
        patchSessionCaches(
          scope,
          row =>
            row.session_id === event.sessionId &&
            acceptsSidebarStatusUpdate(
              { statusUpdatedAt: row.status_updated_at, updatedAt: row.updated_at },
              incoming
            )
              ? {
                  ...row,
                  status: event.status,
                  status_updated_at: event.statusUpdatedAt,
                  updated_at: incoming.updatedAt,
                }
              : row,
          chat =>
            chat.sessionId === event.sessionId &&
            acceptsSidebarStatusUpdate(
              { statusUpdatedAt: chat.sessionStatusUpdatedAt, updatedAt: chat.updatedAt },
              incoming
            )
              ? {
                  ...chat,
                  sessionStatus: event.status,
                  sessionStatusUpdatedAt: event.statusUpdatedAt,
                  updatedAt: incoming.updatedAt,
                }
              : chat
        );
      }),
      connection.onSessionEvent('session.deleted', event => {
        const scope = current.current;
        if (event.organizationId !== scope.organizationId) return;
        if (!event.parentSessionId) {
          const worktreeId = refreshSessionWorkspace(event.sessionId, event.worktreeId);
          if (worktreeId) tabRefresh.schedule(worktreeId);
        }
        patchSessionCaches(
          scope,
          row => (row.session_id === event.sessionId ? null : row),
          chat => (chat.sessionId === event.sessionId ? null : chat)
        );
      }),
      connection.onReconnect(() => {
        const scope = current.current;
        void queryClient.invalidateQueries(
          {
            ...trpc.cliSessionsV2.listWorkspaces.infiniteQueryFilter(scope.workspaceListInput),
            queryKey: sidebarUserQueryKey(
              trpc.cliSessionsV2.listWorkspaces.infiniteQueryKey(scope.workspaceListInput),
              scope.userId
            ),
          },
          { cancelRefetch: false }
        );
        void queryClient.invalidateQueries(
          {
            ...trpc.cliSessionsV2.list.queryFilter(scope.listInput),
            queryKey: sidebarUserQueryKey(
              trpc.cliSessionsV2.list.queryKey(scope.listInput),
              scope.userId
            ),
          },
          { cancelRefetch: false }
        );
        void queryClient.invalidateQueries(
          {
            ...trpc.cliSessionsV2.workspaceSummaries.pathFilter(),
            predicate: query => matchesScope(query.queryKey, scope),
          },
          { cancelRefetch: false }
        );
        void refreshTabQueries().catch(() => reportTabRefreshFailure('reconnect'));
        if (scope.isSearchActive)
          void queryClient.invalidateQueries(
            {
              ...trpc.cliSessionsV2.search.queryFilter(scope.searchInput),
              queryKey: sidebarUserQueryKey(
                trpc.cliSessionsV2.search.queryKey(scope.searchInput),
                scope.userId
              ),
            },
            { cancelRefetch: false }
          );
      }),
    ];
    return () => {
      disposed = true;
      tabRefresh.dispose();
      unsubscribe.forEach(dispose => dispose());
    };
  }, [connection, options.organizationId, options.userId, queryClient, refresh, trpc]);

  const pollAt = useRef(new Map<string, number>());
  useEffect(() => {
    if (!focused || !online) return;
    const now = Date.now();
    const polling = options.workspaces.flatMap(workspace => {
      const interval = getWorkspaceSummaryRefetchInterval(workspace, now);
      return interval ? [{ id: workspace.worktreeId, interval }] : [];
    });
    const ids = new Set(polling.map(row => row.id));
    for (const id of [...pollAt.current.keys()]) {
      if (ids.has(id)) continue;
      const workspace = options.workspaces.find(row => row.worktreeId === id);
      if (workspace && isWorkspaceRunningStatus(workspace.sessionStatus)) {
        refresh.current?.schedule(id);
      }
      pollAt.current.delete(id);
    }
    if (polling.length === 0) return;
    for (const row of polling)
      if (!pollAt.current.has(row.id)) pollAt.current.set(row.id, now + row.interval);
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const activeRows = polling.filter(row => pollAt.current.has(row.id));
      if (activeRows.length === 0) return;
      const dueAt = Math.min(
        ...activeRows.map(row => pollAt.current.get(row.id) ?? Date.now() + row.interval)
      );
      timer = setTimeout(
        () => {
          const at = Date.now();
          for (const row of polling) {
            const workspace = current.current.workspaces.find(
              workspace => workspace.worktreeId === row.id
            );
            const interval = workspace && getWorkspaceSummaryRefetchInterval(workspace, at);
            if (!interval) {
              if (pollAt.current.has(row.id)) {
                if (workspace) refresh.current?.schedule(row.id);
                pollAt.current.delete(row.id);
              }
              continue;
            }
            if ((pollAt.current.get(row.id) ?? Infinity) <= at) {
              refresh.current?.schedule(row.id);
              pollAt.current.set(row.id, at + interval);
            }
          }
          if (pollAt.current.size > 0) schedule();
        },
        Math.max(0, dueAt - Date.now())
      );
    };
    schedule();
    return () => clearTimeout(timer);
  }, [focused, online, options.workspaces, refresh]);
}
