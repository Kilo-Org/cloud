import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { createPrChangeCoalescer } from './pr-change-coalescer';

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

export function nextPrLinkVerification<
  T extends { session_id: string; prLinkVerificationKey?: string },
>(sessions: readonly T[], attempted: ReadonlyMap<string, string>): T | undefined {
  return sessions.find(
    session =>
      session.prLinkVerificationKey !== undefined &&
      attempted.get(session.session_id) !== session.prLinkVerificationKey
  );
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
  onPrChanged: (info: { hasWorkspace: boolean }) => void;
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
  const prChanges = useRef<ReturnType<typeof createPrChangeCoalescer> | null>(null);
  if (prChanges.current === null) prChanges.current = createPrChangeCoalescer();
  const inFlight = useRef(false);
  const candidateHasWorkspace = useRef(false);
  const [settledVersion, setSettledVersion] = useState(0);
  const mounted = useRef(true);
  const onPrChangedRef = useRef(onPrChanged);
  const flushPrChange = useCallback(() => {
    const change = prChanges.current?.take();
    if (change) onPrChangedRef.current(change);
  }, []);
  useEffect(() => {
    if (onPrChangedRef.current === onPrChanged) return;
    flushPrChange();
    onPrChangedRef.current = onPrChanged;
  }, [flushPrChange, onPrChanged]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flushPrChange();
    };
  }, [flushPrChange]);
  const { mutate: verifyPrLink } = useMutation({
    ...trpc.cliSessionsV2.refreshAssociatedPullRequest.mutationOptions(),
    retry: shouldRetryPrLinkVerification,
    onSuccess: result => {
      if (!result.associatedPr) return;
      prChanges.current?.recordChange(candidateHasWorkspace.current);
      if (!mounted.current) flushPrChange();
    },
    onSettled: () => {
      inFlight.current = false;
      if (mounted.current) setSettledVersion(version => version + 1);
    },
  });
  const rows = isSearchActive ? search.data?.results : list.data?.cliSessions;
  useEffect(() => {
    if (inFlight.current) return;
    if (!rows) {
      flushPrChange();
      return;
    }
    const candidate = nextPrLinkVerification(rows, attempted.current);
    if (!candidate?.prLinkVerificationKey) {
      flushPrChange();
      return;
    }
    inFlight.current = true;
    candidateHasWorkspace.current = Boolean(candidate.cloud_agent_worktree_id);
    recordPrLinkVerificationAttempt(
      attempted.current,
      candidate.session_id,
      candidate.prLinkVerificationKey
    );
    verifyPrLink({ sessionId: candidate.session_id });
  }, [flushPrChange, rows, settledVersion, verifyPrLink]);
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
