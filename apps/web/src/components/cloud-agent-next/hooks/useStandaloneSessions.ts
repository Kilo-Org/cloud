import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode } from '@/lib/trpc/query-error';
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
export const PR_LINK_RETRY_COOLDOWN_MS = 60_000;
export const PR_LINK_REFRESH_COALESCE_MS = 100;

const RETRYABLE_PR_LINK_ERROR_CODES = new Set([
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'TIMEOUT',
]);

type PrRefreshScope = {
  callback: () => void;
  active: boolean;
};

type PendingPrRefresh = {
  scope: PrRefreshScope;
  timer: ReturnType<typeof setTimeout>;
};

function rememberPrLinkEntry<V>(entries: Map<string, V>, sessionId: string, value: V) {
  entries.delete(sessionId);
  entries.set(sessionId, value);
  if (entries.size > PR_LINK_ATTEMPT_HISTORY_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
}

export function recordPrLinkVerificationAttempt(
  attempted: Map<string, string>,
  sessionId: string,
  verificationKey: string
) {
  rememberPrLinkEntry(attempted, sessionId, verificationKey);
}

export function isRetryablePrLinkError(error: unknown): boolean {
  if (error instanceof TRPCClientError) {
    const code: unknown = getQueryErrorCode(error);
    if (typeof code === 'string') return RETRYABLE_PR_LINK_ERROR_CODES.has(code);
    return code === undefined && error.cause instanceof TypeError;
  }
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && RETRYABLE_PR_LINK_ERROR_CODES.has(code)) return true;
    const data = (error as { data?: unknown }).data;
    if (data !== null && typeof data === 'object') {
      const dataCode = (data as { code?: unknown }).code;
      return typeof dataCode === 'string' && RETRYABLE_PR_LINK_ERROR_CODES.has(dataCode);
    }
  }
  return false;
}

export function isThrottledPrLinkError(error: unknown): boolean {
  if (error instanceof TRPCClientError) return getQueryErrorCode(error) === 'TOO_MANY_REQUESTS';
  if (error !== null && typeof error === 'object') {
    if ((error as { code?: unknown }).code === 'TOO_MANY_REQUESTS') return true;
    const data = (error as { data?: unknown }).data;
    return (
      data !== null &&
      typeof data === 'object' &&
      (data as { code?: unknown }).code === 'TOO_MANY_REQUESTS'
    );
  }
  return false;
}

export function shouldRetryPrLinkVerification(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && isRetryablePrLinkError(error);
}

/**
 * Releases a retryable failure once for an immediate retry. A second failure
 * for the same verification key is deferred until the next rows update so a
 * persistent outage cannot spin in a tight retry loop.
 */
export function releasePrLinkVerificationForRetry(
  attempted: Map<string, string>,
  retried: Map<string, string>,
  deferred: Map<string, string>,
  sessionId: string
): boolean {
  const verificationKey = attempted.get(sessionId);
  if (verificationKey === undefined) return false;
  if (retried.get(sessionId) === verificationKey) {
    rememberPrLinkEntry(deferred, sessionId, verificationKey);
    return false;
  }
  rememberPrLinkEntry(retried, sessionId, verificationKey);
  attempted.delete(sessionId);
  return true;
}

export function deferPrLinkVerificationForCooldown(
  attempted: Map<string, string>,
  deferred: Map<string, string>,
  cooldowns: Map<string, number>,
  sessionId: string,
  now = Date.now(),
  cooldownMs = PR_LINK_RETRY_COOLDOWN_MS
): boolean {
  const verificationKey = attempted.get(sessionId);
  if (verificationKey === undefined) return false;
  rememberPrLinkEntry(deferred, sessionId, verificationKey);
  rememberPrLinkEntry(cooldowns, sessionId, now + cooldownMs);
  return true;
}

function releaseDeferredPrLinkVerification(
  attempted: Map<string, string>,
  retried: Map<string, string>,
  deferred: Map<string, string>,
  cooldowns: Map<string, number>,
  sessionId: string,
  verificationKey: string
) {
  if (attempted.get(sessionId) === verificationKey) {
    attempted.delete(sessionId);
    if (retried.get(sessionId) === verificationKey) retried.delete(sessionId);
  }
  deferred.delete(sessionId);
  cooldowns.delete(sessionId);
}

export function resumeDeferredPrLinkVerifications(
  attempted: Map<string, string>,
  retried: Map<string, string>,
  deferred: Map<string, string>,
  cooldowns: Map<string, number> = new Map(),
  now = Date.now()
) {
  for (const [sessionId, verificationKey] of deferred) {
    const readyAt = cooldowns.get(sessionId);
    if (readyAt !== undefined && readyAt > now) continue;
    releaseDeferredPrLinkVerification(
      attempted,
      retried,
      deferred,
      cooldowns,
      sessionId,
      verificationKey
    );
  }
}

export function resumeExpiredPrLinkVerifications(
  attempted: Map<string, string>,
  retried: Map<string, string>,
  deferred: Map<string, string>,
  cooldowns: Map<string, number>,
  now = Date.now()
) {
  for (const [sessionId, verificationKey] of deferred) {
    const readyAt = cooldowns.get(sessionId);
    if (readyAt === undefined || readyAt > now) continue;
    releaseDeferredPrLinkVerification(
      attempted,
      retried,
      deferred,
      cooldowns,
      sessionId,
      verificationKey
    );
  }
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
  const retried = useRef(new Map<string, string>());
  const deferred = useRef(new Map<string, string>());
  const cooldowns = useRef(new Map<string, number>());
  const [resumeTick, setResumeTick] = useState(0);
  const [verificationTick, setVerificationTick] = useState(0);
  const verificationInFlight = useRef(false);
  const scopeKey = useMemo(
    () => JSON.stringify([listInput, searchInput, isSearchActive, userId ?? null]),
    [listInput, searchInput, isSearchActive, userId]
  );
  const scope = useMemo<PrRefreshScope>(
    () => ({
      callback: () => {},
      active: true,
    }),
    [scopeKey]
  );
  const scopeRef = useRef<PrRefreshScope>(scope);
  const pendingPrRefresh = useRef<PendingPrRefresh | null>(null);
  const activeBatchScope = useRef<PrRefreshScope | null>(null);
  const flushPendingPrRefresh = useCallback((scope?: PrRefreshScope) => {
    const pending = pendingPrRefresh.current;
    if (!pending || (scope && pending.scope !== scope)) return;
    pendingPrRefresh.current = null;
    clearTimeout(pending.timer);
    pending.scope.callback();
  }, []);
  const requestPrRefresh = useCallback(
    (scope: PrRefreshScope) => {
      const pending = pendingPrRefresh.current;
      if (!scope.active) {
        if (pending?.scope === scope) {
          pendingPrRefresh.current = null;
          clearTimeout(pending.timer);
        }
        scope.callback();
        return;
      }
      if (pending) {
        if (pending.scope === scope) return;
        flushPendingPrRefresh();
      }
      const timer = setTimeout(() => {
        const current = pendingPrRefresh.current;
        if (!current || current.timer !== timer) return;
        pendingPrRefresh.current = null;
        current.scope.callback();
      }, PR_LINK_REFRESH_COALESCE_MS);
      pendingPrRefresh.current = { scope, timer };
    },
    [flushPendingPrRefresh]
  );
  useEffect(() => {
    scope.callback = onPrChanged;
  }, [onPrChanged, scope]);
  useEffect(() => {
    scopeRef.current = scope;
    scope.active = true;
    return () => {
      scope.active = false;
      flushPendingPrRefresh(scope);
    };
  }, [flushPendingPrRefresh, scope]);
  const { mutate: verifyPrLinks, isPending } = useMutation({
    ...trpc.cliSessionsV2.refreshAssociatedPullRequests.mutationOptions(),
    retry: false,
    onSuccess: result => {
      if (result.results.some(item => item.associatedPr)) {
        requestPrRefresh(activeBatchScope.current ?? scopeRef.current);
      }
      for (const item of result.results) {
        if (!item.error) continue;
        if (isRetryablePrLinkError(item.error)) {
          releasePrLinkVerificationForRetry(
            attempted.current,
            retried.current,
            deferred.current,
            item.sessionId
          );
        } else if (isThrottledPrLinkError(item.error)) {
          deferPrLinkVerificationForCooldown(
            attempted.current,
            deferred.current,
            cooldowns.current,
            item.sessionId
          );
        }
      }
    },
    onError: (error, variables) => {
      const retryable = isRetryablePrLinkError(error);
      const throttled = !retryable && isThrottledPrLinkError(error);
      if (!retryable && !throttled) return;
      for (const sessionId of variables.sessionIds) {
        if (retryable) {
          releasePrLinkVerificationForRetry(
            attempted.current,
            retried.current,
            deferred.current,
            sessionId
          );
        } else {
          deferPrLinkVerificationForCooldown(
            attempted.current,
            deferred.current,
            cooldowns.current,
            sessionId
          );
        }
      }
    },
    onSettled: () => {
      verificationInFlight.current = false;
      setVerificationTick(tick => tick + 1);
    },
  });
  const rows = isSearchActive ? search.data?.results : list.data?.cliSessions;
  const dataUpdatedAt = isSearchActive ? search.dataUpdatedAt : list.dataUpdatedAt;
  const lastDataUpdatedAt = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!rows) return;
    const now = Date.now();
    if (dataUpdatedAt !== lastDataUpdatedAt.current) {
      lastDataUpdatedAt.current = dataUpdatedAt;
      resumeDeferredPrLinkVerifications(
        attempted.current,
        retried.current,
        deferred.current,
        cooldowns.current,
        now
      );
    }
    resumeExpiredPrLinkVerifications(
      attempted.current,
      retried.current,
      deferred.current,
      cooldowns.current,
      now
    );
    if (isPending || verificationInFlight.current) return;
    const batch = nextPrLinkVerificationBatch(rows, attempted.current);
    if (batch.length === 0) return;
    for (const candidate of batch) {
      recordPrLinkVerificationAttempt(
        attempted.current,
        candidate.session_id,
        candidate.prLinkVerificationKey
      );
    }
    verificationInFlight.current = true;
    activeBatchScope.current = scopeRef.current;
    verifyPrLinks({ sessionIds: batch.map(candidate => candidate.session_id) });
  }, [dataUpdatedAt, isPending, resumeTick, rows, verificationTick, verifyPrLinks]);
  useEffect(() => {
    if (!rows) return;
    const now = Date.now();
    let nextResumeAt: number | undefined;
    for (const sessionId of deferred.current.keys()) {
      const readyAt = cooldowns.current.get(sessionId);
      if (readyAt === undefined) continue;
      if (nextResumeAt === undefined || readyAt < nextResumeAt) nextResumeAt = readyAt;
    }
    if (nextResumeAt === undefined) return;
    const timeout = setTimeout(
      () => setResumeTick(tick => tick + 1),
      Math.max(0, nextResumeAt - now)
    );
    return () => clearTimeout(timeout);
  }, [dataUpdatedAt, isPending, resumeTick, rows]);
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
