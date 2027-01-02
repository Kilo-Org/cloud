/* oxlint-disable max-lines -- session queries, lifecycle reconciliation, and grouped date sections share one hook module */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { getLanguageSnapshot } from '@/i18n';
import { useActiveSessions } from '@/lib/active-sessions-query';
import {
  currentAuthEpoch,
  isCurrentAuthEpoch,
  subscribeAuthEpochChange,
} from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  getActiveSessionsQueryMetadata,
  subscribeActiveSessionsQueryMetadata,
} from '@/lib/query-client';

import { createOperationCoordinator } from '@/components/agents/use-history-backfill';
import { sortActiveSessionsByCreatedAt } from '@/lib/active-session-order';
import { stabilizeSessionIdSet } from '@/lib/stable-string-set';
import {
  filterActiveSessionsByOrganization,
  selectActiveExclusionIds,
} from '@/lib/active-sessions-live';
import {
  collectSearchPages,
  collectUnfilteredPages,
  sessionPagesAtRetentionBound,
} from '@/lib/agent-session-pages';
import {
  buildAgentSessionSearchQueryOptions,
  buildStoredSessionsQueryOptions,
  type UseAgentSessionSearchOptions,
  type UseAgentSessionsOptions,
} from '@/lib/agent-session-queries';
import {
  computeInWindowDayIndices,
  countAgentSessionsInWeekdayWindow,
  groupPreparedAgentSessionsByDate,
  prepareAgentSessionsForDateGrouping,
} from '@/lib/agent-session-groups';
import {
  type AgentSessionSortBy,
  DEFAULT_AGENT_SESSION_SORT,
  parseAgentSessionSortBy,
} from '@/lib/agent-session-sort';
import { calendarDayIndex } from '@/lib/device-calendar-day';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { useLiveSessionsHold } from '@/lib/hooks/use-live-sessions-hold';
import { useRelativeTimeNow } from '@/lib/hooks/use-now-ticker';
import { deviceTimeZone } from '@/lib/intl-cache';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { useTRPC } from '@/lib/trpc';
import { isTrpcClientError, readTrpcErrorField } from '@/lib/trpc-error';

// ── Types ────────────────────────────────────────────────────────────

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type StoredSession = RouterOutputs['cliSessionsV2']['list']['cliSessions'][number];

export type ActiveSession = RouterOutputs['activeSessions']['list']['sessions'][number];

type UseRecentAgentRepositoriesOptions = {
  organizationId?: string | null;
  enabled?: boolean;
};

// ── Query-input builders ─────────────────────────────────────────────

/**
 * Resolve the effective sort once and use it for both the server `orderBy`
 * field and the client-side date grouping, so the section a row lands in
 * always agrees with the timestamp it shows.
 */
function resolveSortBy(sortBy: AgentSessionSortBy | undefined): AgentSessionSortBy {
  return parseAgentSessionSortBy(sortBy ?? DEFAULT_AGENT_SESSION_SORT);
}

// ── Date helpers ─────────────────────────────────────────────────────

function getStartOfDay(date: Date): Date {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  return result;
}

function subDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() - days);
  return result;
}

function getUpdatedSince(days: number): string {
  return getStartOfDay(subDays(new Date(), days)).toISOString();
}

// ── Queries ──────────────────────────────────────────────────────────

function useStoredSessions(options?: UseAgentSessionsOptions) {
  const trpc = useTRPC();

  return useInfiniteQuery(buildStoredSessionsQueryOptions(trpc, options));
}

export function useRecentAgentRepositories(options?: UseRecentAgentRepositoriesOptions) {
  const trpc = useTRPC();
  const updatedSince = useMemo(() => getUpdatedSince(30), []);

  return useQuery(
    trpc.cliSessionsV2.recentRepositories.queryOptions(
      {
        organizationId: options?.organizationId,
        updatedSince,
      },
      { staleTime: 60_000, enabled: options?.enabled }
    )
  );
}

/**
 * Group sessions for the date sections while memoizing each pure stage
 * independently. Timestamp parsing/sorting depends only on the rows and sort
 * field; the 7-day partition and per-row calendar-day indices depend on the
 * window and zone, so a periodic clock tick that leaves both unchanged keeps
 * the exact `dateGroups` reference instead of redoing `O(N log N)` work.
 */
// eslint-disable-next-line max-params -- rows, sort field, clock tick and device zone are independent inputs
function useGroupedAgentSessions<T extends { created_at: string; updated_at: string }>(
  sessions: T[],
  sortBy: AgentSessionSortBy,
  now: number,
  timeZone: string
) {
  const prepared = useMemo(
    () => prepareAgentSessionsForDateGrouping(sessions, sortBy),
    [sessions, sortBy]
  );
  const inWindowCount = useMemo(
    () => countAgentSessionsInWeekdayWindow(prepared, now),
    [prepared, now]
  );
  const inWindowDayIndices = useMemo(
    () => computeInWindowDayIndices(prepared, inWindowCount, timeZone),
    [prepared, inWindowCount, timeZone]
  );
  // Only rows inside the window need a reference to today; skipping the probe
  // when the window is empty keeps idle/old lists free of calendar formatting.
  const todayIndex = useMemo(
    () => (inWindowCount > 0 ? calendarDayIndex(new Date(now), timeZone) : Number.NaN),
    [inWindowCount, now, timeZone]
  );
  // Read during render so a language change rebuilds the section headings on
  // the render that observes it, without waiting for a clock tick.
  const language = getLanguageSnapshot();
  return useMemo(
    () =>
      groupPreparedAgentSessionsByDate(prepared, {
        todayIndex,
        inWindowCount,
        inWindowDayIndices,
        timeZone,
        language,
      }),
    [prepared, todayIndex, inWindowCount, inWindowDayIndices, timeZone, language]
  );
}

// ── Search ───────────────────────────────────────────────────────────

/**
 * Server-side session search, now cursor-paginated for consistent
 * page size and dedupe across pages. Uses `useInfiniteQuery` with
 * `keepPreviousData` so stale rows stay visible during a search-text
 * refinement while the footer spinner signals the next-page fetch.
 */
export function useAgentSessionSearch(options: UseAgentSessionSearchOptions) {
  const trpc = useTRPC();
  const sortBy = resolveSortBy(options.sortBy);

  const query = useInfiniteQuery(buildAgentSessionSearchQueryOptions(trpc, options));

  const sessions = useMemo(() => collectSearchPages(query.data?.pages), [query.data]);
  // The search list shares the stored history's guarded cursor, so the last
  // page's own cursor says whether the bound cut it.
  const isRetentionLimited = sessionPagesAtRetentionBound(query.data?.pages);
  // The sections are calendar days of the device's own zone, so they read the
  // same shared clock the row labels do (see `useRelativeTimeNow`): a heading
  // cannot outlive a zone change or a midnight the rows already followed. The
  // zone is resolved here rather than inside the grouping so the rows under a
  // heading can be handed the very zone that heading was grouped in.
  const now = useRelativeTimeNow();
  // The tick is the traced input: React Compiler memoizes a call against its own
  // arguments, and `deviceTimeZone()` takes none, so an untracked probe would
  // freeze the zone for the life of the screen while the row clocks — which
  // re-probe on every format — already read the new one.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the tick is the dependency, not an input the body reads
  const timeZone = useMemo(() => deviceTimeZone(), [now]);
  const dateGroups = useGroupedAgentSessions(sessions, sortBy, now, timeZone);

  return {
    dateGroups,
    timeZone,
    isPending: query.isPending,
    // A paused search (offline, no cached page of its own) is neither loading
    // nor errored: it has no rows and will not resolve until the network
    // returns, so callers must offer a retry instead of a skeleton that never
    // settles.
    isPaused: query.isPaused,
    // Header-level fetch only — footer spinner has its own flag.
    isFetching: query.isFetching && !query.isFetchingNextPage,
    isError: query.isError,
    refetch: query.refetch,
    hasNextPage: query.hasNextPage,
    isRetentionLimited,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    isPlaceholderData: query.isPlaceholderData,
    fetchNextPage: query.fetchNextPage,
  };
}

// ── Main hook ────────────────────────────────────────────────────────

/** Nothing retained for this scope, shared so the empty case allocates nothing. */
const NO_CONFIRMED_ROWS: ActiveSession[] = [];

function useAgentSessionsCore(
  options: UseAgentSessionsOptions | undefined,
  sortActiveSessions: boolean
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const stored = useStoredSessions(options);
  const active = useActiveSessions(options);
  // The app's one shared AppState store (seeded `true`), so a mount never
  // invents a background -> active edge. Used below for the foreground
  // reconcile that replaced React Query's native window-focus fan-out.
  const { isActive } = useAppLifecycle();

  // Rows delivered since this hook mounted, as opposed to rows restored from
  // the query cache (in-memory or the encrypted read cache). Only a delivery
  // advances `dataUpdatedAt`, which is what a refresh has to respect:
  // `reconcileFirstPage` keeps the retained pages, replaces them when page one
  // arrives (a delivery), and re-anchors a trimmed start cursor through
  // `setState`, which writes no data and leaves the stamp alone. A failed or
  // paused refresh writes nothing either. The flag latches once true, so a
  // later refresh cannot make rows already delivered this mount read as stale.
  // A fresh screen mount that cannot reach the API therefore has no fresh rows
  // even when a previous mount left rows cached. The Agents history screen uses this to show its
  // retryable full-screen error on a failed fresh open instead of presenting
  // stale rows as loaded, while a failure after rows were actually delivered
  // this mount keeps them with the inline error.
  const [storedDataUpdatedAtAtMount] = useState(stored.dataUpdatedAt);
  const storedFetchedSinceMountRef = useRef(false);
  if (
    !storedFetchedSinceMountRef.current &&
    stored.dataUpdatedAt > storedDataUpdatedAtAtMount &&
    (stored.data?.pages.length ?? 0) > 0
  ) {
    storedFetchedSinceMountRef.current = true;
  }
  const storedFetchedSinceMount = storedFetchedSinceMountRef.current;

  // One coordinator per hook instance, shared by the stored list's next-page
  // fetch and every stored reconcile (foreground edge, pull-to-refresh, retry,
  // departure trigger). The backfill selector's `isFetching` gate only sees
  // the previous render, so the backfill effect and the foreground effect can
  // fire in the same commit; serializing both operations guarantees they never
  // overlap the same infinite query. The query methods are aliased because
  // React Query memoizes them, and listing the object itself would rebuild the
  // callbacks every render (the backfill effect depends on their stability).
  const enqueueStoredOperation = useMemo(() => createOperationCoordinator(), []);
  const storedFetchNextPage = stored.fetchNextPage;
  // Foreground/refresh reconcile. `reconcileFirstPage` refetches page one only
  // and keeps the retained pages on screen until that page arrives, so a
  // refresh that is paused by lost connectivity or fails never blanks the list
  // into its empty or full-screen error state.
  const storedReconcile = useCallback(async () => {
    await enqueueStoredOperation(() =>
      reconcileFirstPage(queryClient, trpc.cliSessionsV2.list.pathFilter().queryKey)
    );
  }, [enqueueStoredOperation, queryClient, trpc]);
  const fetchNextPage = useCallback(async () => {
    await enqueueStoredOperation(storedFetchNextPage);
  }, [enqueueStoredOperation, storedFetchNextPage]);

  // A session can repeat across pages when it is updated while older pages
  // load (the cursor follows the selected sort field). Dedupe by session_id
  // using the shared collection helper.
  const storedSessions = useMemo(() => collectUnfilteredPages(stored.data?.pages), [stored.data]);
  // `hasNextPage` folds the bound into the server's answer, so the last loaded
  // page's own cursor is what tells a truncated history from a finished one.
  const storedAtRetentionBound = sessionPagesAtRetentionBound(stored.data?.pages);

  // The server already filters by context; this covers the window where a WS
  // heartbeat has introduced a row the client has not enriched yet (see
  // `filterActiveSessionsByOrganization`). Callers that only need membership
  // (the share gate) skip the active-session sort; the full hook keeps it.
  const activeSessions = useMemo(() => {
    const filtered = filterActiveSessionsByOrganization(
      active.canRead ? (active.data?.sessions ?? []) : [],
      options?.organizationId ?? null
    );
    return sortActiveSessions ? sortActiveSessionsByCreatedAt(filtered) : filtered;
  }, [active.canRead, active.data, options?.organizationId, sortActiveSessions]);

  // Heartbeats and polls re-deliver the active list even when membership is
  // unchanged. Keep the Set reference stable across those updates so list
  // renderers that depend on it (and the departure effect below) do not churn.
  const stableActiveIdsRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const activeSessionIds = useMemo(() => {
    const stable = stabilizeSessionIdSet(
      stableActiveIdsRef.current,
      activeSessions.map(session => session.id)
    );
    stableActiveIdsRef.current = stable;
    return stable;
  }, [activeSessions]);

  // Unfiltered cache ids for history exclusion. Differs from
  // `activeSessionIds` (org-filtered, tray-oriented) by also covering live
  // rows the org filter hides until enrichment — the Agents list excludes
  // those from history immediately (direct move into the tray at enrichment).
  // The departure-refetch effect below intentionally keeps diffing the
  // filtered set: an unenriched row that disappears re-renders from the
  // already-loaded stored pages as soon as the exclusion lifts.
  // Compatibility: the old Agents combined list used it for exclusion; remove
  // when no caller remains.
  const activeExclusionIds = useMemo(
    () => selectActiveExclusionIds(active.canRead ? (active.data?.sessions ?? []) : []),
    [active.canRead, active.data]
  );

  // Departure-triggered stored reset. Only the active poll has a refetch
  // interval (10s); the stored/history list does not. When a session id
  // leaves the active set, the just-terminated session has not yet shown up
  // in history, so resetting the stored list to page one and refetching makes
  // it reappear. `reconcileFirstPage` refetches page one only and replaces the
  // pages when it arrives, so the newest session returns even when `maxPages`
  // evicted its page. A plain `refetch()` would re-request every retained page
  // from the cursor they start at, and would not bring back an evicted page.
  //
  // The guard is strictly "id present before, absent now": the empty→populated
  // transition (first poll) is ignored, and the initial mount with a non-empty
  // set is ignored (no "before" to compare against). The reconcile keeps the
  // rows on screen while it refetches page one.
  const previousActiveIdsRef = useRef<{ ids: ReadonlySet<string>; epoch: number } | null>(null);
  useEffect(() => {
    const epoch = currentAuthEpoch();
    const previous = previousActiveIdsRef.current;
    previousActiveIdsRef.current = { ids: activeSessionIds, epoch };
    if (!active.canRead || !previous || previous.epoch !== epoch) {
      return;
    }
    let departedId: string | undefined = undefined;
    for (const id of previous.ids) {
      if (!activeSessionIds.has(id)) {
        departedId = id;
        break;
      }
    }
    if (departedId) {
      scheduleCacheMaintenance(() => {
        if (isCurrentAuthEpoch(epoch) && !isSignOutActive()) {
          // Through the coordinator, like every other stored reconcile. Naming
          // the entry directly joins whatever fetch is already in flight on
          // the same infinite query instead of queueing behind it, so a page-one
          // reconcile raised during a next-page fetch would never run and the
          // just-terminated session would not reach history until a later
          // refresh.
          void storedReconcile();
        }
      });
    }
  }, [active.canRead, activeSessionIds, storedReconcile]);

  // App-foreground edge. The native window-focus refetch is off (see the
  // builder), so the hook owns the OS-foreground refresh and reconciles page
  // one instead of fanning a refetch out over every retained page.
  // `wasActiveRef` mirrors the store's seeded `true`, so a mount while active
  // never invents an edge. Callers that drive their own foreground refresh
  // (the Agents list) pass `refetchOnWindowFocus: false` and are not
  // reconciled twice.
  const wasActiveRef = useRef(isActive);
  const ownsForegroundReconcile = options?.refetchOnWindowFocus !== false;
  useEffect(() => {
    if (!wasActiveRef.current && isActive && ownsForegroundReconcile) {
      void storedReconcile();
    }
    wasActiveRef.current = isActive;
  }, [isActive, ownsForegroundReconcile, storedReconcile]);

  return {
    storedSessions,
    activeSessions,
    activeSessionIds,
    activeExclusionIds,
    isLoading: stored.isLoading || active.isLoading,
    isError: stored.isError || active.isError,
    // Stored and active sessions come from independent queries with very
    // different failure modes: a transient active-poll blip (10s interval)
    // is common and should never hide stored history, while a stored-list
    // failure is the one that actually blocks showing sessions at all.
    // Callers that need to tell these apart (e.g. deciding promo vs error
    // vs "keep showing stale data") should use these instead of `isError`.
    storedIsError: stored.isError,
    storedIsSuccess: stored.isSuccess,
    // A paused stored query (offline, no cached page) is neither loading nor
    // errored, but it has no rows and will not resolve until the network
    // returns. Callers that gate on "nothing to show" must treat paused as
    // unresolved rather than as a settled page, so they can offer a retry
    // instead of a skeleton that never settles.
    storedIsPaused: stored.isPaused,
    // The stored query's failure code, when it has a tRPC envelope. Callers
    // that act on a denial (the Share Gate resolving a new-session
    // organization) must not read any stored failure — a network blip or an
    // unrelated error carrying a top-level `code` is not a membership answer.
    storedErrorCode: isTrpcClientError(stored.error)
      ? readTrpcErrorField(stored.error, 'code')
      : undefined,
    storedFetchedSinceMount,
    // React Query v5's `isLoading` is `isPending && isFetching`, so it is false
    // on the first render (the observer has not started the fetch yet) and
    // while a query is paused (offline). `isPending` stays true until the query
    // settles, so the list surfaces must key "no data yet" off this flag — a
    // cached list has `isPending: false` and keeps rendering during a refetch.
    storedIsPending: stored.isPending,
    // Any stored-list fetch in flight (initial load, refetch, next page),
    // used by the backfill selector to serialize automatic fetches behind
    // user- or focus-driven refetches on the same infinite query. The selector
    // only observes the previous render, so `createOperationCoordinator`
    // closes the same-commit gap where the backfill effect and a focus
    // refetch fire before these flags update.
    storedIsFetching: stored.isFetching,
    // Loaded stored pages; the backfill bound is `data.pages.length`, not the
    // rendered row count, because active-set exclusion can hide whole pages.
    storedLoadedPageCount: stored.data?.pages.length ?? 0,
    activeIsError: active.isError,
    // A paused active query is neither loading (`isLoading` is
    // `isPending && isFetching`, and a paused query is not fetching) nor
    // errored, yet its liveness result is unresolved. Callers that gate on
    // "nothing live" must treat paused as unknown, not as settled empty.
    activeIsPaused: active.isPaused,
    hasNextPage: stored.hasNextPage,
    storedAtRetentionBound,
    isFetchingNextPage: stored.isFetchingNextPage,
    // The last next-page attempt failed. The loaded rows stay, so the footer
    // owns a Retry that calls `fetchNextPage`, and the end-reach gate must stop
    // re-firing until a page lands: the other paginated lists read the same
    // flag for the same reason.
    isFetchNextPageError: stored.isFetchNextPageError,
    fetchNextPage,
    // Stored-only reconcile for surfaces that own their refresh lifecycle and
    // already share the live cache (history focus, foreground, pull). Never
    // overlaps a next-page fetch on the same infinite query.
    refetchStored: storedReconcile,
    // Retry paths and callers such as the Share Gate refresh both stored and
    // active sessions.
    refetch: async () => {
      await Promise.all([storedReconcile(), active.refetch()]);
    },
  };
}

export function useAgentSessions(options?: UseAgentSessionsOptions) {
  const core = useAgentSessionsCore(options, true);
  const sortBy = resolveSortBy(options?.sortBy);
  const now = useRelativeTimeNow();
  // Same traced tick as the search hook above, so a zone change reaches the
  // stored list's headings on the next minute tick instead of never.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the tick is the dependency, not an input the body reads
  const timeZone = useMemo(() => deviceTimeZone(), [now]);
  const dateGroups = useGroupedAgentSessions(core.storedSessions, sortBy, now, timeZone);
  return { ...core, dateGroups, timeZone };
}

/**
 * Lightweight selector for surfaces that only need stored rows, active
 * membership/capabilities, and query state (the share gate). It shares the
 * query keys, cache entries, lifecycle reconciliation, and refetch behavior
 * with `useAgentSessions`, but does not subscribe to the relative-time ticker,
 * probe the device time zone, sort active sessions, or parse stored rows for
 * date grouping.
 */
export function useAgentSessionsSelector(options?: UseAgentSessionsOptions) {
  return useAgentSessionsCore(options, false);
}

/**
 * Live-only Agents tab variant. Reads the same `activeSessions.list` query as
 * `useAgentSessions` but never mounts the stored/history infinite query, so the
 * tab does not wait on stored pages. Reuses the shared active query.
 */
export function useLiveAgentSessions(options?: UseAgentSessionsOptions) {
  const active = useActiveSessions(options);
  const authEpoch = useSyncExternalStore(
    subscribeAuthEpochChange,
    currentAuthEpoch,
    currentAuthEpoch
  );
  const queryClient = useQueryClient();
  const query = active.canRead
    ? queryClient.getQueryCache().find({ queryKey: active.queryKey, exact: true })
    : undefined;
  const subscribe = useCallback(
    (listener: () => void) => subscribeActiveSessionsQueryMetadata(query, listener),
    [query]
  );
  const getSnapshot = useCallback(() => getActiveSessionsQueryMetadata(query), [query]);
  const metadata = useSyncExternalStore(subscribe, getSnapshot);
  const cacheSessions = useMemo(
    () =>
      sortActiveSessionsByCreatedAt(
        filterActiveSessionsByOrganization(
          active.canRead ? (active.data?.sessions ?? []) : [],
          options?.organizationId ?? null
        )
      ),
    [active.canRead, active.data, options?.organizationId]
  );

  // The last accepted server answer listed sessions while the cache reads
  // empty: that emptiness came from a write no server answer confirmed (a
  // socket write, or the floor poll's own `setQueryData`), so it is not proof
  // that nothing runs. The surface keeps the rows this hook instance last
  // rendered, and a fresh instance (a remount, such as a route reset back to
  // the Agents tab) paints its loading card until the confirmation answer
  // lands. Only an accepted answer that lists no sessions resolves the zero
  // state.
  const confirmedRowsRef = useRef<{ scopeKey: string; rows: ActiveSession[] }>({
    scopeKey: '',
    rows: NO_CONFIRMED_ROWS,
  });
  const scopeKey = `${authEpoch}:${JSON.stringify(active.queryKey)}`;
  useEffect(() => {
    if (cacheSessions.length > 0) {
      confirmedRowsRef.current = { scopeKey, rows: cacheSessions };
    } else if (confirmedRowsRef.current.scopeKey !== scopeKey) {
      // A context or account change must never show the previous scope's rows
      // (the same rule the render hold's scope key keeps).
      confirmedRowsRef.current = { scopeKey, rows: NO_CONFIRMED_ROWS };
    }
  }, [cacheSessions, scopeKey]);
  const retained = confirmedRowsRef.current;
  const confirmedRows = retained.scopeKey === scopeKey ? retained.rows : NO_CONFIRMED_ROWS;
  const unconfirmedEmpty = cacheSessions.length === 0 && metadata.acceptedSessionIds.size > 0;
  const activeSessions = unconfirmedEmpty ? confirmedRows : cacheSessions;
  // One confirmation per emptiness episode: the answer either lists the rows
  // again or confirms the emptiness, and a repeated empty (rows back, then
  // gone again) re-arms it. Without the latch a failing answer would loop. The
  // fetch is also what a remount needs: the cached empty list can be fresh
  // enough that mounting the query fetches nothing.
  const confirmationRequestedRef = useRef(false);
  // Aliased so the confirmation effect lists stable values (the query object
  // itself is rebuilt every render).
  const activeCanRead = active.canRead;
  const activeRefetch = active.refetch;
  useEffect(() => {
    if (!unconfirmedEmpty) {
      confirmationRequestedRef.current = false;
      return;
    }
    if (!activeCanRead || confirmationRequestedRef.current) {
      return;
    }
    confirmationRequestedRef.current = true;
    void activeRefetch();
  }, [unconfirmedEmpty, activeCanRead, activeRefetch]);

  // The socket writers (`sessions.list`, `sessions.heartbeat`,
  // `cli.disconnected`) empty the live set the moment a CLI socket blips, and
  // the reconnect restores the rows a moment later. Hold the last rows through
  // that window so the surface does not flash the empty state on a reconnect;
  // the hold is scoped to the query key and auth epoch so a context or
  // account change still loads.
  const renderedActiveSessions = useLiveSessionsHold({
    current: activeSessions,
    scopeKey,
    canHold: active.canRead,
  });

  return {
    activeSessions: renderedActiveSessions,
    // Preserve the old flags; presentation must use provenance, not isLoading,
    // to distinguish unconfirmed empty data from accepted empty success.
    isLoading: active.isLoading,
    isError: active.isError,
    // Empty success needs the accepted answer to be the empty list. While an
    // earlier answer still lists rows, the surface stays unresolved instead of
    // presenting those rows as gone.
    hasAcceptedSuccess: metadata.acceptedRevision > 0 && !unconfirmedEmpty,
    terminalError: metadata.terminalError,
    isFetching: active.canRead && active.isFetching,
    isPaused: active.canRead && active.isPaused,
    refetch: active.refetch,
  };
}
