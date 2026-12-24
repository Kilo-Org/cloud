import { useEffect, useMemo, useRef, useState } from 'react';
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
export const PR_LINK_VERIFICATION_BATCH_LIMIT = 20;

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

const RETRYABLE_PR_LINK_ERROR_CODES = [
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'TIMEOUT',
];

export function isRetryablePrLinkVerificationError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code: unknown = error.data?.code;
  return (
    RETRYABLE_PR_LINK_ERROR_CODES.includes(typeof code === 'string' ? code : '') ||
    (code === undefined && error.cause instanceof TypeError)
  );
}

export function shouldRetryPrLinkVerification(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && isRetryablePrLinkVerificationError(error);
}

/**
 * Releases a recorded attempt so the session can be retried once for the same
 * verification key after a retryable failure. Returns false when this key has
 * already used its retry, keeping terminal failures from looping.
 */
export function recordPrLinkVerificationRetry(
  attempted: Map<string, string>,
  retried: Map<string, string>,
  sessionId: string
): boolean {
  const verificationKey = attempted.get(sessionId);
  if (verificationKey === undefined || retried.get(sessionId) === verificationKey) return false;
  recordPrLinkVerificationAttempt(retried, sessionId, verificationKey);
  attempted.delete(sessionId);
  return true;
}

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

export function nextPrLinkVerificationBatch<
  T extends { session_id: string; prLinkVerificationKey?: string },
>(
  sessions: readonly T[],
  attempted: ReadonlyMap<string, string>,
  limit = PR_LINK_VERIFICATION_BATCH_LIMIT
): T[] {
  const candidates: T[] = [];
  for (const session of sessions) {
    if (
      session.prLinkVerificationKey !== undefined &&
      attempted.get(session.session_id) !== session.prLinkVerificationKey
    ) {
      candidates.push(session);
      if (candidates.length >= limit) break;
    }
  }
  return candidates;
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
  const retried = useRef(new Map<string, string>());
  const [settled, setSettled] = useState(0);
  const { mutate: verifyPrLinks, isPending } = useMutation({
    ...trpc.cliSessionsV2.refreshAssociatedPullRequests.mutationOptions(),
    retry: shouldRetryPrLinkVerification,
    onSuccess: result => {
      if (result.results.some(entry => entry.associatedPr)) onPrChanged();
      let released = false;
      for (const entry of result.results) {
        if (
          entry.retryable === true &&
          recordPrLinkVerificationRetry(attempted.current, retried.current, entry.sessionId)
        ) {
          released = true;
        }
      }
      if (released) setSettled(value => value + 1);
    },
    onError: (error, variables) => {
      if (!isRetryablePrLinkVerificationError(error)) return;
      let released = false;
      for (const sessionId of variables.sessionIds) {
        if (recordPrLinkVerificationRetry(attempted.current, retried.current, sessionId)) {
          released = true;
        }
      }
      if (released) setSettled(value => value + 1);
    },
  });
  const rows = isSearchActive ? search.data?.results : list.data?.cliSessions;
  useEffect(() => {
    if (isPending || !rows) return;
    const candidates = nextPrLinkVerificationBatch(rows, attempted.current);
    if (candidates.length === 0) return;
    for (const candidate of candidates) {
      if (candidate.prLinkVerificationKey === undefined) continue;
      recordPrLinkVerificationAttempt(
        attempted.current,
        candidate.session_id,
        candidate.prLinkVerificationKey
      );
    }
    verifyPrLinks({ sessionIds: candidates.map(candidate => candidate.session_id) });
  }, [isPending, rows, settled, verifyPrLinks]);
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
