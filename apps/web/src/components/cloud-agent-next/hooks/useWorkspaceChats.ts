import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { skipToken, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode } from '@/lib/trpc/query-error';
import {
  STORED_SESSION_ID_MAX_LENGTH,
  type CloudAgentWorktreeId,
} from '@kilocode/session-ingest-contracts';
import type { StoredSession } from '../types';
import { OPEN_CHAT_TAB_PAGE_SIZE } from '../worktree-chat-tabs';
import type { WorkspaceSummary } from './useWorkspaceSummaries';
import { sidebarUserQueryKey } from './sidebar-queries';
import { workspaceChatToStoredSession } from './sidebar-workspace-model';

export const CLOSED_CHAT_TAB_PAGE_SIZE = 20;

type QueryFnContext<TQueryFn> = TQueryFn extends (context: infer TContext) => unknown
  ? TContext
  : never;

export type ChatTabPages = {
  hasMore: boolean;
  loading: boolean;
  error: boolean;
  loadMore: () => void;
};

function tabOrderChanged(error: unknown): boolean {
  return error instanceof TRPCClientError && getQueryErrorCode(error) === 'CONFLICT';
}

function retryChatPage(failureCount: number, error: unknown): boolean {
  return !tabOrderChanged(error) && failureCount < 3;
}

function useChatTabPages(
  {
    hasNextPage,
    isFetching,
    isError,
    error,
    data,
    fetchNextPage,
    refetch,
  }: ReturnType<typeof useInfiniteQuery>,
  enabled = true
): ChatTabPages {
  const hasData = data !== undefined;
  const restartPaging = tabOrderChanged(error);
  const loadMore = useCallback(() => {
    if (!enabled || isFetching) return;
    if (hasData && hasNextPage && !restartPaging) void fetchNextPage();
    else void refetch();
  }, [enabled, fetchNextPage, hasData, hasNextPage, isFetching, refetch, restartPaging]);

  return useMemo(
    () => ({ hasMore: hasNextPage, loading: !enabled || isFetching, error: isError, loadMore }),
    [enabled, hasNextPage, isFetching, isError, loadMore]
  );
}

export function mergeWorkspaceChats(
  worktreeId: string | null,
  serverChats: readonly StoredSession[],
  pendingChats: readonly StoredSession[],
  currentSessionId: string | null = null
): StoredSession[] {
  if (!worktreeId) return [];
  const byId = new Map(serverChats.map(chat => [chat.sessionId, chat]));
  for (const chat of pendingChats) {
    if (chat.worktreeId === worktreeId && chat.localSync && !byId.has(chat.sessionId)) {
      if (chat.localSync === 'synced' && chat.sessionId !== currentSessionId) continue;
      byId.set(chat.sessionId, chat);
    }
  }
  return [...byId.values()];
}

export function useWorkspaceChats({
  organizationId,
  userId,
  worktreeId,
  workspace,
  currentSessionId,
}: {
  organizationId: string | null;
  userId?: string;
  worktreeId: CloudAgentWorktreeId | null;
  workspace: WorkspaceSummary | undefined;
  currentSessionId: string | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const currentFetchingRef = useRef(false);
  const [requestedHistory, setRequestedHistory] = useState<string | null>(null);
  const scope = worktreeId ? { organizationId, worktreeId } : null;
  const scopeKey = scope ? JSON.stringify([scope, userId ?? null]) : null;
  const historyRequested = scopeKey !== null && requestedHistory === scopeKey;
  const requestClosedHistory = useCallback(() => setRequestedHistory(scopeKey), [scopeKey]);
  const openBaseInput = scope
    ? { ...scope, tabState: 'open' as const, limit: OPEN_CHAT_TAB_PAGE_SIZE }
    : null;
  const openOptions = trpc.cliSessionsV2.workspaceChats.infiniteQueryOptions(
    openBaseInput ?? skipToken,
    { getNextPageParam: page => page.nextCursor ?? undefined }
  );
  const open = useInfiniteQuery({
    ...openOptions,
    ...(openBaseInput === null
      ? {}
      : {
          queryFn: async (ctx: QueryFnContext<typeof openOptions.queryFn>) => {
            const includeSessionId =
              ctx.pageParam === undefined &&
              currentSessionId !== null &&
              currentSessionId.length > 0 &&
              currentSessionId.length <= STORED_SESSION_ID_MAX_LENGTH &&
              !currentFetchingRef.current
                ? currentSessionId
                : undefined;
            const requestInput =
              includeSessionId === undefined
                ? openBaseInput
                : { ...openBaseInput, includeSessionId };
            const requestOptions = trpc.cliSessionsV2.workspaceChats.infiniteQueryOptions(
              requestInput,
              { getNextPageParam: page => page.nextCursor ?? undefined }
            );
            if (!requestOptions.queryFn) {
              throw new Error('Workspace chat query is unavailable');
            }
            const fetchStartedAt = Date.now();
            const result = await requestOptions.queryFn({
              ...ctx,
              queryKey: requestOptions.queryKey,
            });
            if (
              ctx.pageParam === undefined &&
              includeSessionId !== undefined &&
              'includedChat' in result &&
              result.includedChat !== undefined &&
              !result.chats.some(chat => chat.sessionId === includeSessionId)
            ) {
              const seedScope = {
                organizationId: openBaseInput.organizationId,
                worktreeId: openBaseInput.worktreeId,
              };
              const seededOptions = trpc.cliSessionsV2.workspaceChats.infiniteQueryOptions(
                { ...seedScope, sessionId: includeSessionId, limit: 1 },
                { getNextPageParam: () => undefined }
              );
              const seededKey = sidebarUserQueryKey(seededOptions.queryKey, userId);
              const existing = queryClient.getQueryState(seededKey);
              if (
                existing?.fetchStatus !== 'fetching' &&
                (existing === undefined || existing.dataUpdatedAt < fetchStartedAt)
              ) {
                queryClient.setQueryData(seededKey, {
                  pages: [
                    {
                      chats: result.includedChat === null ? [] : [result.includedChat],
                      nextCursor: null,
                    },
                  ],
                  pageParams: [undefined],
                });
              }
            }
            return result;
          },
        }),
    queryKey: sidebarUserQueryKey(openOptions.queryKey, userId),
    staleTime: 5_000,
    retry: retryChatPage,
  });
  const closedOptions = trpc.cliSessionsV2.workspaceChats.infiniteQueryOptions(
    scope ? { ...scope, tabState: 'closed', limit: CLOSED_CHAT_TAB_PAGE_SIZE } : skipToken,
    { getNextPageParam: page => page.nextCursor ?? undefined }
  );
  const closed = useInfiniteQuery({
    ...closedOptions,
    queryKey: sidebarUserQueryKey(closedOptions.queryKey, userId),
    enabled: historyRequested,
    staleTime: 5_000,
    retry: retryChatPage,
  });
  const currentInOpen = open.data?.pages.some(page =>
    page.chats.some(chat => chat.sessionId === currentSessionId)
  );
  const needsCurrent = currentInOpen === false || (currentInOpen === undefined && open.isError);
  const currentOptions = trpc.cliSessionsV2.workspaceChats.infiniteQueryOptions(
    scope && currentSessionId ? { ...scope, sessionId: currentSessionId, limit: 1 } : skipToken,
    { getNextPageParam: () => undefined }
  );
  const current = useInfiniteQuery({
    ...currentOptions,
    queryKey: sidebarUserQueryKey(currentOptions.queryKey, userId),
    enabled: scope !== null && currentSessionId !== null && needsCurrent,
    staleTime: 5_000,
  });
  useEffect(() => {
    currentFetchingRef.current = current.isFetching;
  }, [current.isFetching]);
  const { openChats, closedChats } = useMemo(() => {
    const openChats = open.data?.pages.flatMap(page => page.chats) ?? [];
    const closedChats = closed.data?.pages.flatMap(page => page.chats) ?? [];
    const active = current.data?.pages[0]?.chats[0];
    if (active && needsCurrent) {
      if (!active.tabClosed) openChats.push(active);
      else if (!closedChats.some(chat => chat.sessionId === active.sessionId))
        closedChats.push(active);
    }
    const openIds = new Set(openChats.map(chat => chat.sessionId));
    return {
      openChats,
      closedChats: closedChats.filter(chat => !openIds.has(chat.sessionId)),
    };
  }, [open.data, closed.data, current.data, needsCurrent]);
  const serverChats = useMemo(
    () =>
      workspace
        ? [...openChats, ...closedChats].map(chat => workspaceChatToStoredSession(workspace, chat))
        : [],
    [workspace, openChats, closedChats]
  );
  return {
    serverChats,
    openChats,
    closedChats,
    isCurrentTabStateRefreshing:
      scope !== null &&
      currentSessionId !== null &&
      ((open.data === undefined && open.isFetching) || (needsCurrent && current.isFetching)),
    requestClosedHistory,
    openPages: useChatTabPages(open),
    closedPages: useChatTabPages(closed, historyRequested),
  };
}
