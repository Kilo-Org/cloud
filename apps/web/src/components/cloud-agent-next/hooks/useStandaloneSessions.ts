import { useEffect, useMemo, useRef } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import {
  isWorkspaceOpenRunStatus,
  isWorkspaceRunningStatus,
  isWorkspaceStatusStale,
  isWorkspaceTimestampFresh,
} from '@/lib/cloud-agent/workspace-activity';
import { apiSessionToDbSession } from '../store/db-session-atoms';
import { dbSessionToStoredSession } from './sidebar-session-model';
import {
  sidebarQueryScopeKey,
  sidebarScopeKey,
  sidebarUserQueryKey,
  type sidebarListInput,
} from './sidebar-queries';

export const PR_LINK_ATTEMPT_HISTORY_LIMIT = 1000;

export function recordPrLinkVerificationAttempt(
  attempted: Map<string, string>,
  sessionId: string,
  verificationKey: string
) {
  attempted.delete(sessionId);
  attempted.set(sessionId, verificationKey);
  if (attempted.size > PR_LINK_ATTEMPT_HISTORY_LIMIT) {
    const oldest = attempted.keys().next().value;
    if (oldest !== undefined) attempted.delete(oldest);
  }
}

export function shouldRetryPrLinkVerification(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1 || !(error instanceof TRPCClientError)) return false;
  const code: unknown = error.data?.code;
  return (
    [
      'INTERNAL_SERVER_ERROR',
      'BAD_GATEWAY',
      'SERVICE_UNAVAILABLE',
      'GATEWAY_TIMEOUT',
      'TIMEOUT',
    ].includes(typeof code === 'string' ? code : '') ||
    (code === undefined && error.cause instanceof TypeError)
  );
}

export const PR_LINK_VERIFICATION_BATCH_LIMIT = 20;

export function nextPrLinkVerification(
  sessions: readonly { session_id: string; prLinkVerificationKey?: string }[],
  attempted: ReadonlyMap<string, string>
) {
  return sessions.find(
    session =>
      session.prLinkVerificationKey !== undefined &&
      attempted.get(session.session_id) !== session.prLinkVerificationKey
  );
}

export function nextPrLinkVerificationBatch(
  sessions: readonly { session_id: string; prLinkVerificationKey?: string }[],
  attempted: ReadonlyMap<string, string>,
  limit = PR_LINK_VERIFICATION_BATCH_LIMIT
) {
  const batch: { session_id: string; prLinkVerificationKey: string }[] = [];
  if (limit <= 0) return batch;
  for (const session of sessions) {
    if (batch.length >= limit) break;
    if (
      session.prLinkVerificationKey !== undefined &&
      attempted.get(session.session_id) !== session.prLinkVerificationKey
    ) {
      batch.push({
        session_id: session.session_id,
        prLinkVerificationKey: session.prLinkVerificationKey,
      });
    }
  }
  return batch;
}

export type SidebarSearchInput = {
  search_string: string;
  organizationId: string | null;
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
};

export function getSessionActivityRefetchInterval(
  sessions: readonly {
    status: string | null;
    status_updated_at?: string | null;
    updated_at: string;
    latest_run_status?: string | null;
    associatedPr?: { reviewDecisionPending: boolean } | null;
  }[],
  now = Date.now()
): number | false {
  if (sessions.some(session => session.associatedPr?.reviewDecisionPending)) return 5_000;
  return sessions.some(
    session =>
      (isWorkspaceRunningStatus(session.status) &&
        !isWorkspaceStatusStale(
          session.status,
          session.status_updated_at,
          session.updated_at,
          now
        )) ||
      (isWorkspaceOpenRunStatus(session.latest_run_status) &&
        isWorkspaceTimestampFresh(session.updated_at, now))
  )
    ? 30_000
    : false;
}

export function getStandaloneSessionRefetchInterval(
  sessions: Parameters<typeof getSessionActivityRefetchInterval>[0]
): number | false {
  return sessions.length === 0 ? false : getSessionActivityRefetchInterval(sessions) || 30_000;
}

export function useStandaloneSessions({
  listInput,
  searchInput,
  isSearchActive,
  onPrChanged,
  userId,
}: {
  listInput: ReturnType<typeof sidebarListInput>;
  searchInput: SidebarSearchInput;
  isSearchActive: boolean;
  onPrChanged: () => void;
  userId?: string;
}) {
  const trpc = useTRPC();
  const listOptions = trpc.cliSessionsV2.list.queryOptions(listInput);
  const list = useQuery({
    ...listOptions,
    queryKey: sidebarUserQueryKey(listOptions.queryKey, userId),
    staleTime: 5_000,
    enabled: !isSearchActive,
    refetchInterval: query =>
      getStandaloneSessionRefetchInterval(query.state.data?.cliSessions ?? []),
  });
  const searchOptions = trpc.cliSessionsV2.search.queryOptions(searchInput);
  const search = useQuery({
    ...searchOptions,
    queryKey: sidebarUserQueryKey(searchOptions.queryKey, userId),
    staleTime: 5_000,
    enabled: isSearchActive,
    placeholderData: (previous, query) =>
      query && sidebarQueryScopeKey(query.queryKey) === sidebarScopeKey(searchInput, userId)
        ? previous
        : undefined,
    refetchInterval: query => getSessionActivityRefetchInterval(query.state.data?.results ?? []),
  });
  const attempted = useRef(new Map<string, string>());
  const { mutate: verifyPrLinks, isPending } = useMutation({
    ...trpc.cliSessionsV2.refreshAssociatedPullRequests.mutationOptions(),
    retry: shouldRetryPrLinkVerification,
    onSuccess: result => {
      if (result.results.some(item => item.associatedPr)) onPrChanged();
    },
  });
  const rows = isSearchActive ? search.data?.results : list.data?.cliSessions;
  useEffect(() => {
    if (isPending || !rows) return;
    const batch = nextPrLinkVerificationBatch(rows, attempted.current);
    if (batch.length === 0) return;
    for (const candidate of batch) {
      recordPrLinkVerificationAttempt(
        attempted.current,
        candidate.session_id,
        candidate.prLinkVerificationKey
      );
    }
    verifyPrLinks({ sessionIds: batch.map(candidate => candidate.session_id) });
  }, [isPending, rows, verifyPrLinks]);
  const standaloneSessions = useMemo(
    () =>
      list.data?.cliSessions.map(row => dbSessionToStoredSession(apiSessionToDbSession(row))) ?? [],
    [list.data?.cliSessions]
  );
  const sessions = useMemo(
    () =>
      isSearchActive
        ? (search.data?.results.map(row => dbSessionToStoredSession(apiSessionToDbSession(row))) ??
          [])
        : standaloneSessions,
    [isSearchActive, search.data?.results, standaloneSessions]
  );
  return {
    sessions,
    standaloneSessions,
    isLoading: !isSearchActive && list.isLoading,
    isFetching: isSearchActive ? search.isFetching : list.isFetching,
  };
}
