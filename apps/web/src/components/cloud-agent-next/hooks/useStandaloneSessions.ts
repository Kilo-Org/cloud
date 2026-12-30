import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { readTrpcErrorEnvelopeField } from '@kilocode/app-shared/control-plane';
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
  timer: ReturnType<typeof setTimeout> | null;
};

export type PrLinkVerificationRecord = {
  verificationKey: string;
  attempted: boolean;
  retried: boolean;
  deferred: boolean;
  readyAt?: number;
};

export type PrLinkVerificationState = Map<string, PrLinkVerificationRecord>;

function rememberPrLinkEntry(
  entries: PrLinkVerificationState,
  sessionId: string,
  record: PrLinkVerificationRecord
) {
  entries.delete(sessionId);
  entries.set(sessionId, record);
  if (entries.size > PR_LINK_ATTEMPT_HISTORY_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
}

export function recordPrLinkVerificationAttempt(
  state: PrLinkVerificationState,
  sessionId: string,
  verificationKey: string
) {
  const existing = state.get(sessionId);
  if (existing?.verificationKey === verificationKey) {
    rememberPrLinkEntry(state, sessionId, { ...existing, attempted: true });
    return;
  }
  rememberPrLinkEntry(state, sessionId, {
    verificationKey,
    attempted: true,
    retried: false,
    deferred: false,
  });
}

export function isRetryablePrLinkError(error: unknown): boolean {
  if (error instanceof TRPCClientError) {
    const code = readTrpcErrorEnvelopeField(error, 'code');
    if (typeof code === 'string') return RETRYABLE_PR_LINK_ERROR_CODES.has(code);
    return code === undefined && error.cause instanceof TypeError;
  }
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && RETRYABLE_PR_LINK_ERROR_CODES.has(code)) return true;
    const envelopeCode = readTrpcErrorEnvelopeField(error, 'code');
    return typeof envelopeCode === 'string' && RETRYABLE_PR_LINK_ERROR_CODES.has(envelopeCode);
  }
  return false;
}

export function isThrottledPrLinkError(error: unknown): boolean {
  if (error instanceof TRPCClientError) {
    return readTrpcErrorEnvelopeField(error, 'code') === 'TOO_MANY_REQUESTS';
  }
  if (error !== null && typeof error === 'object') {
    if ((error as { code?: unknown }).code === 'TOO_MANY_REQUESTS') return true;
    return readTrpcErrorEnvelopeField(error, 'code') === 'TOO_MANY_REQUESTS';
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
  state: PrLinkVerificationState,
  sessionId: string
): boolean {
  const record = state.get(sessionId);
  if (!record?.attempted) return false;
  if (record.retried) {
    record.deferred = true;
    return false;
  }
  record.retried = true;
  record.attempted = false;
  return true;
}

export function deferPrLinkVerificationForCooldown(
  state: PrLinkVerificationState,
  sessionId: string,
  now = Date.now(),
  cooldownMs = PR_LINK_RETRY_COOLDOWN_MS
): boolean {
  const record = state.get(sessionId);
  if (!record?.attempted) return false;
  record.deferred = true;
  record.readyAt = now + cooldownMs;
  return true;
}

export function resumeDeferredPrLinkVerifications(
  state: PrLinkVerificationState,
  now = Date.now()
) {
  for (const [sessionId, record] of state) {
    if (!record.deferred) continue;
    if (record.readyAt !== undefined && record.readyAt > now) continue;
    state.delete(sessionId);
  }
}

export function resumeExpiredPrLinkVerifications(state: PrLinkVerificationState, now = Date.now()) {
  for (const [sessionId, record] of state) {
    if (!record.deferred) continue;
    if (record.readyAt === undefined || record.readyAt > now) continue;
    state.delete(sessionId);
  }
}

export const PR_LINK_VERIFICATION_BATCH_LIMIT = 20;

function isPrLinkVerificationAttempted(
  state: ReadonlyMap<string, PrLinkVerificationRecord>,
  sessionId: string,
  verificationKey: string
) {
  const record = state.get(sessionId);
  return record?.attempted === true && record.verificationKey === verificationKey;
}

export function nextPrLinkVerification(
  sessions: readonly { session_id: string; prLinkVerificationKey?: string }[],
  state: ReadonlyMap<string, PrLinkVerificationRecord>
) {
  return sessions.find(
    session =>
      session.prLinkVerificationKey !== undefined &&
      !isPrLinkVerificationAttempted(state, session.session_id, session.prLinkVerificationKey)
  );
}

export function nextPrLinkVerificationBatch(
  sessions: readonly { session_id: string; prLinkVerificationKey?: string }[],
  state: ReadonlyMap<string, PrLinkVerificationRecord>,
  limit = PR_LINK_VERIFICATION_BATCH_LIMIT
) {
  const batch: { session_id: string; prLinkVerificationKey: string }[] = [];
  if (limit <= 0) return batch;
  for (const session of sessions) {
    if (batch.length >= limit) break;
    if (
      session.prLinkVerificationKey !== undefined &&
      !isPrLinkVerificationAttempted(state, session.session_id, session.prLinkVerificationKey)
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
  sessions: Parameters<typeof getSessionActivityRefetchInterval>[0],
  now = Date.now()
): number | false {
  return getSessionActivityRefetchInterval(sessions, now);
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
  const verificationState = useRef<PrLinkVerificationState>(new Map());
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
    if (pending.timer) clearTimeout(pending.timer);
    pending.scope.callback();
  }, []);
  const queuePrRefresh = useCallback(
    (scope: PrRefreshScope) => {
      const pending = pendingPrRefresh.current;
      if (!scope.active) {
        if (pending?.scope === scope) {
          flushPendingPrRefresh(scope);
        } else {
          scope.callback();
        }
        return;
      }
      if (pending) {
        if (pending.scope === scope) return;
        flushPendingPrRefresh();
      }
      pendingPrRefresh.current = { scope, timer: null };
    },
    [flushPendingPrRefresh]
  );
  const clearPendingPrRefreshTimer = useCallback(() => {
    const pending = pendingPrRefresh.current;
    if (!pending?.timer) return;
    clearTimeout(pending.timer);
    pending.timer = null;
  }, []);
  const schedulePendingPrRefresh = useCallback(
    (scope: PrRefreshScope) => {
      const pending = pendingPrRefresh.current;
      if (!pending || pending.scope !== scope || pending.timer !== null) return;
      if (!scope.active) {
        flushPendingPrRefresh(scope);
        return;
      }
      const timer = setTimeout(() => {
        const current = pendingPrRefresh.current;
        if (!current || current.timer !== timer) return;
        if (verificationInFlight.current) {
          current.timer = null;
          return;
        }
        pendingPrRefresh.current = null;
        current.scope.callback();
      }, PR_LINK_REFRESH_COALESCE_MS);
      pending.timer = timer;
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
        queuePrRefresh(activeBatchScope.current ?? scopeRef.current);
      }
      for (const item of result.results) {
        if (!item.error) continue;
        if (isRetryablePrLinkError(item.error)) {
          releasePrLinkVerificationForRetry(verificationState.current, item.sessionId);
        } else if (isThrottledPrLinkError(item.error)) {
          deferPrLinkVerificationForCooldown(verificationState.current, item.sessionId);
        }
      }
    },
    onError: (error, variables) => {
      const retryable = isRetryablePrLinkError(error);
      const throttled = !retryable && isThrottledPrLinkError(error);
      if (!retryable && !throttled) return;
      for (const sessionId of variables.sessionIds) {
        if (retryable) {
          releasePrLinkVerificationForRetry(verificationState.current, sessionId);
        } else {
          deferPrLinkVerificationForCooldown(verificationState.current, sessionId);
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
      resumeDeferredPrLinkVerifications(verificationState.current, now);
    }
    resumeExpiredPrLinkVerifications(verificationState.current, now);
    if (isPending || verificationInFlight.current) return;
    const batch = nextPrLinkVerificationBatch(rows, verificationState.current);
    if (batch.length === 0) {
      const pending = pendingPrRefresh.current;
      if (pending) schedulePendingPrRefresh(pending.scope);
      return;
    }
    clearPendingPrRefreshTimer();
    for (const candidate of batch) {
      recordPrLinkVerificationAttempt(
        verificationState.current,
        candidate.session_id,
        candidate.prLinkVerificationKey
      );
    }
    verificationInFlight.current = true;
    activeBatchScope.current = scopeRef.current;
    verifyPrLinks({ sessionIds: batch.map(candidate => candidate.session_id) });
  }, [
    clearPendingPrRefreshTimer,
    dataUpdatedAt,
    isPending,
    resumeTick,
    rows,
    schedulePendingPrRefresh,
    verificationTick,
    verifyPrLinks,
  ]);
  useEffect(() => {
    if (!rows) return;
    const now = Date.now();
    let nextResumeAt: number | undefined;
    for (const record of verificationState.current.values()) {
      if (!record.deferred) continue;
      const readyAt = record.readyAt;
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
