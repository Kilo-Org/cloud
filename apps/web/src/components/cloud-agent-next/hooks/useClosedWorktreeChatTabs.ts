'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { matchQuery, useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import type { WorkspaceSummary } from '@/lib/cloud-agent/workspace-read-model';
import { sidebarUserQueryKey } from './sidebar-queries';
import { sidebarQueryInput, sidebarQueryMatchesScope } from './sidebar-query-scope';
import { refreshWorkspaceTabQueries } from './workspace-refresh';
import {
  legacyWorkspaceTabImportBatches,
  reduceWorktreeChatTabs,
  workspaceChatTabsState,
  type WorkspaceChatTabSummary,
  type WorktreeChatTabsAction,
} from '../worktree-chat-tabs';

type TabAction = Exclude<WorktreeChatTabsAction, { type: 'forgetWorktree' }>;
type WorkspaceQueryData = { workspaces: WorkspaceSummary[] };
type WorkspaceCacheData = WorkspaceQueryData | InfiniteData<WorkspaceQueryData>;
type PendingAction = {
  id: number;
  action: TabAction;
  confirmedOldSession?: string;
  confirmedWorktreeId?: string;
};
type Options = {
  organizationId: string | null;
  userId?: string;
  workspaces: readonly WorkspaceChatTabSummary[];
  syncedWorktreeBySessionId?: ReadonlyMap<string, string>;
  onChanged?: (worktreeIds: readonly string[]) => void | Promise<void>;
};

function cachedWorkspaces(data: WorkspaceCacheData | undefined): WorkspaceSummary[] {
  if (!data) return [];
  return 'pages' in data ? data.pages.flatMap(page => page.workspaces) : data.workspaces;
}

function mapCachedWorkspaces(
  data: WorkspaceCacheData,
  update: (workspace: WorkspaceSummary) => WorkspaceSummary
): WorkspaceCacheData {
  return 'pages' in data
    ? {
        ...data,
        pages: data.pages.map(page => ({ ...page, workspaces: page.workspaces.map(update) })),
      }
    : { ...data, workspaces: data.workspaces.map(update) };
}

function actionWorkspace(
  { action, confirmedOldSession, confirmedWorktreeId }: PendingAction,
  workspaces: readonly WorkspaceChatTabSummary[],
  syncedWorktreeBySessionId?: ReadonlyMap<string, string>
) {
  const hasChat = (workspace: WorkspaceChatTabSummary, id: string) =>
    syncedWorktreeBySessionId?.get(id) === workspace.worktreeId ||
    (workspace.openChats ?? []).some(chat => chat.sessionId === id) ||
    (workspace.closedChats ?? []).some(chat => chat.sessionId === id);
  return workspaces.find(workspace => {
    if (action.type === 'replace') {
      return (
        workspace.worktreeId === action.worktreeId &&
        (confirmedOldSession === action.oldSessionId || hasChat(workspace, action.oldSessionId)) &&
        hasChat(workspace, action.newSessionId)
      );
    }
    if (action.type === 'reorder') {
      return (
        workspace.worktreeId === action.worktreeId &&
        hasChat(workspace, action.sessionId) &&
        (action.beforeSessionId === null || hasChat(workspace, action.beforeSessionId))
      );
    }
    return (
      (confirmedWorktreeId !== undefined && workspace.worktreeId === confirmedWorktreeId) ||
      hasChat(workspace, action.sessionId)
    );
  });
}

export function useClosedWorktreeChatTabs(
  storageKey: string | null,
  { organizationId, userId, workspaces, syncedWorktreeBySessionId, onChanged }: Options
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scopeKey = JSON.stringify([storageKey, organizationId, userId ?? null]);
  const { mutateAsync: closeTab } = useMutation(
    trpc.cliSessionsV2.closeWorkspaceTab.mutationOptions()
  );
  const { mutateAsync: reopenTab } = useMutation(
    trpc.cliSessionsV2.reopenWorkspaceTab.mutationOptions()
  );
  const { mutateAsync: reorderTab } = useMutation(
    trpc.cliSessionsV2.reorderWorkspaceTab.mutationOptions()
  );
  const { mutateAsync: replaceTab } = useMutation(
    trpc.cliSessionsV2.replaceWorkspaceTab.mutationOptions()
  );
  const { mutateAsync: importTabs } = useMutation(
    trpc.cliSessionsV2.importWorkspaceTabs.mutationOptions()
  );
  const [pending, setPending] = useState<{ scopeKey: string; actions: PendingAction[] }>({
    scopeKey,
    actions: [],
  });
  const nextId = useRef(0);
  const dispatched = useRef(new Set<number>());
  const appliedActions = useRef(new Map<string, Set<number>>());
  const writes = useRef(new Map<string, Promise<void>>());
  const current = useRef({ workspaces, syncedWorktreeBySessionId, onChanged, scopeKey });
  current.current = { workspaces, syncedWorktreeBySessionId, onChanged, scopeKey };
  const [readyScopes, setReadyScopes] = useState<ReadonlySet<string>>(new Set());
  const importAttempts = useRef(new Set<string>());
  const imports = useRef(new Map<string, Promise<void>>());

  const refresh = useCallback(
    async (worktreeIds: readonly string[]) => {
      const ids = [...new Set(worktreeIds)].map(id => cloudAgentWorktreeIdSchema.parse(id));
      const tabFilter = {
        ...trpc.cliSessionsV2.workspaceChats.pathFilter(),
        predicate: (query: { queryKey: readonly unknown[] }) => {
          const input = sidebarQueryInput(query.queryKey);
          return (
            sidebarQueryMatchesScope(query.queryKey, organizationId, userId) &&
            ids.some(id => id === input?.worktreeId)
          );
        },
      };
      const refreshTabQueries = (async () => {
        // Let non-pagination fetches that started before a local mutation settle so the refresh
        // rereads the server state instead of accepting their older response.
        const pending = queryClient
          .getQueryCache()
          .findAll(tabFilter)
          .filter(
            query => query.state.fetchStatus === 'fetching' && !query.state.fetchMeta?.fetchMore
          )
          .map(query => query.promise);
        if (pending.length > 0) await Promise.allSettled(pending);
        await refreshWorkspaceTabQueries(queryClient, tabFilter);
      })();
      const refreshSummaries = (async () => {
        for (let offset = 0; offset < ids.length; offset += 200) {
          const queryOptions = trpc.cliSessionsV2.workspaceSummaries.queryOptions({
            organizationId,
            worktreeIds: ids.slice(offset, offset + 200),
          });
          const options = {
            ...queryOptions,
            queryKey: sidebarUserQueryKey(queryOptions.queryKey, userId),
            staleTime: 0,
          };
          await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
          const result = await queryClient.fetchQuery(options);
          const byId = new Map(
            result.workspaces.map(workspace => [workspace.worktreeId, workspace])
          );
          for (const filter of [
            trpc.cliSessionsV2.listWorkspaces.pathFilter(),
            trpc.cliSessionsV2.workspaceSummaries.pathFilter(),
          ]) {
            for (const [queryKey, data] of queryClient.getQueriesData<WorkspaceCacheData>(filter)) {
              if (
                !sidebarQueryMatchesScope(queryKey, organizationId, userId) ||
                !data ||
                !cachedWorkspaces(data).some(workspace => byId.has(workspace.worktreeId))
              )
                continue;
              queryClient.setQueryData(
                queryKey,
                mapCachedWorkspaces(data, workspace => byId.get(workspace.worktreeId) ?? workspace)
              );
            }
          }
        }
      })();
      await Promise.all([refreshTabQueries, refreshSummaries]);
      if (current.current.scopeKey === scopeKey) await current.current.onChanged?.(worktreeIds);
    },
    [organizationId, queryClient, scopeKey, trpc, userId]
  );

  const removePending = useCallback(
    (ids: ReadonlySet<number>) => {
      for (const id of ids) dispatched.current.delete(id);
      setPending(value =>
        value.scopeKey === scopeKey
          ? { scopeKey, actions: value.actions.filter(entry => !ids.has(entry.id)) }
          : value
      );
    },
    [scopeKey]
  );

  useEffect(() => {
    const filter = trpc.cliSessionsV2.workspaceChats.pathFilter();
    return queryClient.getQueryCache().subscribe(event => {
      if (
        appliedActions.current.size === 0 ||
        event.type !== 'updated' ||
        event.action.type !== 'success' ||
        event.action.manual ||
        !matchQuery(filter, event.query)
      )
        return;
      const input = sidebarQueryInput(event.query.queryKey);
      if (
        !sidebarQueryMatchesScope(event.query.queryKey, organizationId, userId) ||
        typeof input?.worktreeId !== 'string' ||
        input?.tabState !== 'open'
      )
        return;
      const mutationKey = JSON.stringify([scopeKey, input.worktreeId]);
      if (writes.current.has(mutationKey)) return;
      const applied = appliedActions.current.get(mutationKey);
      if (!applied) return;
      removePending(applied);
      appliedActions.current.delete(mutationKey);
    });
  }, [organizationId, queryClient, removePending, scopeKey, trpc, userId]);

  const run = useCallback(
    async ({ action, id }: PendingAction, workspace: WorkspaceChatTabSummary) => {
      const worktreeId = cloudAgentWorktreeIdSchema.parse(workspace.worktreeId);
      const mutationKey = JSON.stringify([scopeKey, worktreeId]);
      const base = { organizationId, worktreeId };
      const write = (writes.current.get(mutationKey) ?? Promise.resolve()).then(async () => {
        try {
          await imports.current.get(scopeKey);
          switch (action.type) {
            case 'close':
              await closeTab({ ...base, sessionId: action.sessionId });
              break;
            case 'open':
              await reopenTab({ ...base, sessionId: action.sessionId });
              break;
            case 'reorder':
              await reorderTab({
                ...base,
                sessionId: action.sessionId,
                beforeSessionId: action.beforeSessionId,
              });
              break;
            case 'replace':
              await replaceTab({
                ...base,
                oldSessionId: action.oldSessionId,
                newSessionId: action.newSessionId,
              });
              break;
          }
          const applied = appliedActions.current.get(mutationKey) ?? new Set<number>();
          applied.add(id);
          appliedActions.current.set(mutationKey, applied);
        } catch {
          toast.error('Could not save chat tabs. Please try again.');
          removePending(new Set([id]));
        }
        if (writes.current.get(mutationKey) !== write) return;
        try {
          await refresh([worktreeId]);
        } catch {
          console.warn({ event: 'workspace_tab_refresh_failed', trigger: 'tab_action' });
          toast.error('Could not refresh chat tabs. Reload to see saved changes.');
          return;
        }
        const applied = appliedActions.current.get(mutationKey);
        if (applied) {
          removePending(applied);
          appliedActions.current.delete(mutationKey);
        }
      });
      writes.current.set(mutationKey, write);
      try {
        await write;
      } finally {
        if (writes.current.get(mutationKey) === write) writes.current.delete(mutationKey);
      }
    },
    [closeTab, organizationId, refresh, removePending, reopenTab, reorderTab, replaceTab, scopeKey]
  );

  const update = useCallback(
    (action: TabAction) => {
      if (current.current.scopeKey !== scopeKey) return;
      const id = ++nextId.current;
      const confirmedWorktreeId =
        action.type === 'close' || action.type === 'open'
          ? actionWorkspace(
              { id, action },
              current.current.workspaces,
              current.current.syncedWorktreeBySessionId
            )?.worktreeId
          : undefined;
      const initialConfirmedOldSession =
        action.type === 'replace' &&
        (
          current.current.workspaces.find(row => row.worktreeId === action.worktreeId)?.openChats ??
          []
        ).some(chat => chat.sessionId === action.oldSessionId)
          ? action.oldSessionId
          : undefined;
      setPending(value => {
        let actions = value.scopeKey === scopeKey ? value.actions : [];
        let nextAction = action;
        let confirmedOldSession = initialConfirmedOldSession;
        if (action.type === 'replace') {
          const previous = actions.find(
            entry =>
              !dispatched.current.has(entry.id) &&
              entry.action.type === 'replace' &&
              entry.action.worktreeId === action.worktreeId &&
              entry.action.newSessionId === action.oldSessionId
          );
          if (previous?.action.type === 'replace') {
            nextAction = { ...previous.action, newSessionId: action.newSessionId };
            confirmedOldSession = previous.confirmedOldSession;
            actions = actions.filter(
              entry =>
                entry.id !== previous.id &&
                !(
                  (entry.action.type === 'open' || entry.action.type === 'close') &&
                  entry.action.sessionId === action.oldSessionId
                )
            );
          }
        }
        return {
          scopeKey,
          actions: [
            ...actions,
            { id, action: nextAction, confirmedOldSession, confirmedWorktreeId },
          ].slice(-1_000),
        };
      });
    },
    [scopeKey]
  );

  useEffect(() => {
    if (pending.scopeKey !== scopeKey) return;
    for (const entry of pending.actions) {
      if (dispatched.current.has(entry.id)) continue;
      const workspace =
        actionWorkspace(entry, workspaces, syncedWorktreeBySessionId) ??
        (entry.confirmedWorktreeId
          ? {
              worktreeId: entry.confirmedWorktreeId,
              openChats: [],
              closedChats: [],
              latestOpenSessionId: null,
            }
          : undefined);
      if (!workspace) continue;
      if (entry.action.type === 'open') {
        const { sessionId } = entry.action;
        const mutationKey = JSON.stringify([scopeKey, workspace.worktreeId]);
        if (
          !imports.current.has(scopeKey) &&
          !writes.current.has(mutationKey) &&
          (workspace.openChats ?? []).some(chat => chat.sessionId === sessionId) &&
          !(workspace.closedChats ?? []).some(chat => chat.sessionId === sessionId) &&
          !pending.actions.some(
            other =>
              other.id !== entry.id &&
              ((other.action.type === 'close' && other.action.sessionId === sessionId) ||
                (other.action.type === 'replace' && other.action.oldSessionId === sessionId))
          )
        ) {
          setPending(value =>
            value.scopeKey === scopeKey
              ? {
                  scopeKey,
                  actions: value.actions.filter(action => action.id !== entry.id),
                }
              : value
          );
          continue;
        }
      }
      dispatched.current.add(entry.id);
      void run(entry, workspace);
    }
  }, [pending, run, scopeKey, syncedWorktreeBySessionId, workspaces]);

  useLayoutEffect(() => {
    if (importAttempts.current.has(scopeKey)) return;
    importAttempts.current.add(scopeKey);
    let rawLegacy: string | null = null;
    try {
      rawLegacy = storageKey === null ? null : window.localStorage.getItem(storageKey);
    } catch {
      setReadyScopes(value => new Set([...value, scopeKey]));
      return;
    }
    if (rawLegacy === null) {
      setReadyScopes(value => new Set([...value, scopeKey]));
      return;
    }
    const batches = legacyWorkspaceTabImportBatches(rawLegacy);
    if (batches.length === 0) {
      try {
        if (storageKey !== null) window.localStorage.removeItem(storageKey);
      } catch {
        // Ignore storage errors for empty/unparseable legacy keys.
      }
      setReadyScopes(value => new Set([...value, scopeKey]));
      return;
    }
    const importing = (async () => {
      const importedWorktreeIds = new Set<string>();
      for (const batch of batches) {
        const result = await importTabs({ organizationId, ...batch });
        for (const worktreeId of result.worktreeIds) importedWorktreeIds.add(worktreeId);
      }
      await refresh([...importedWorktreeIds]).catch((error: unknown) => {
        console.warn({ event: 'workspace_tab_refresh_failed', trigger: 'legacy_import' });
        throw error;
      });
      try {
        if (storageKey !== null) window.localStorage.removeItem(storageKey);
      } catch {
        // A blocked storage keeps the legacy key; the server merge is idempotent.
      }
    })()
      .catch(() => {
        toast.error('Could not import saved chat tabs. The browser copy was not changed.');
      })
      .finally(() => {
        imports.current.delete(scopeKey);
        setReadyScopes(value => new Set([...value, scopeKey]));
      });
    imports.current.set(scopeKey, importing);
  }, [importTabs, organizationId, refresh, scopeKey, storageKey]);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted)
        void refresh(current.current.workspaces.map(workspace => workspace.worktreeId)).catch(
          () => {
            console.warn({ event: 'workspace_tab_refresh_failed', trigger: 'page_restore' });
            toast.error('Could not refresh chat tabs. Reload to see saved changes.');
          }
        );
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [refresh]);

  const tabs = useMemo(() => {
    let state = workspaceChatTabsState(workspaces);
    for (const entry of pending.scopeKey === scopeKey ? pending.actions : []) {
      state = reduceWorktreeChatTabs(state, entry.action);
    }
    return state;
  }, [pending, scopeKey, workspaces]);

  const openChatTab = useCallback(
    (sessionId: string) => update({ type: 'open', sessionId }),
    [update]
  );
  const closeChatTab = useCallback(
    (sessionId: string) => update({ type: 'close', sessionId }),
    [update]
  );
  const replaceChatTab = useCallback(
    (
      worktreeId: string,
      oldSessionId: string,
      newSessionId: string,
      openSessionIds: readonly string[]
    ) => update({ type: 'replace', worktreeId, oldSessionId, newSessionId, openSessionIds }),
    [update]
  );
  const reorderChatTab = useCallback(
    (worktreeId: string, sessionId: string, beforeSessionId: string | null) => {
      const workspace = current.current.workspaces.find(row => row.worktreeId === worktreeId);
      update({
        type: 'reorder',
        worktreeId,
        sessionId,
        beforeSessionId,
        openSessionIds: (workspace?.openChats ?? []).map(chat => chat.sessionId),
      });
    },
    [update]
  );
  const forgetWorktreeTabs = useCallback((worktreeId: string, sessionIds: readonly string[]) => {
    const forgotten = new Set(sessionIds);
    setPending(value => ({
      ...value,
      actions: value.actions.filter(({ action }) =>
        action.type === 'replace' || action.type === 'reorder'
          ? action.worktreeId !== worktreeId
          : !forgotten.has(action.sessionId)
      ),
    }));
  }, []);

  return {
    ...tabs,
    openChatTab,
    closeChatTab,
    replaceChatTab,
    reorderChatTab,
    forgetWorktreeTabs,
    isReady: readyScopes.has(scopeKey),
  };
}
