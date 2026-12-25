/**
 * The `activeSessions.list` floor poll, owned outside React Query's fetch path.
 *
 * React Query notifies every observer on every successful fetch, and the live
 * row consumers read `isFetching`/`isPaused`, so `notifyOnChangeProps` cannot
 * suppress the re-render. This hook instead calls the (fenced) query function
 * directly, compares the payload field-by-field, and writes the cache only when
 * it changed: an unchanged poll notifies no subscriber, and a manual cache
 * write never bumps the accepted-revision metadata the pull-to-refresh path
 * owns.
 *
 * The poll is armed by the live-sync mount — one owner for the whole app — and
 * only while a surface that shows live agents is focused.
 */

import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import {
  CancelledError,
  onlineManager,
  type QueryClient,
  type QueryFunction,
  type QueryKey,
} from '@tanstack/react-query';

import {
  type CachedActiveSession,
  type CachedActiveSessionsData,
} from '@/lib/active-sessions-live';
import { useAuth } from '@/lib/auth/auth-context';
import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { raiseBlockedAccountFromRefusal } from '@/lib/auth/blocked-account-raise';
import { isStaleDispatchSession } from '@/lib/auth/dispatch-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { handleTrpcQueryError } from '@/lib/auth/trpc-unauthorized';
import { reportTrpcError } from '@/lib/force-update-signal';
import { fenceActiveSessionsQuery } from '@/lib/query-client';
import { isPermissionDeniedError } from '@/lib/trpc-error';

/** The interval the repo shipped before the poll moved out of React Query. */
const CONNECTED_FLOOR_POLL_MS = 30_000;
const DISCONNECTED_FLOOR_POLL_MS = 10_000;
/** Upper bound for the disconnected failure backoff. */
const MAX_DISCONNECTED_FLOOR_POLL_MS = 60_000;

/**
 * Route segments that render live agent rows, or that render a control derived
 * from them. `useSegments()` reports the expo-router group segments, the same
 * shape `screen-tracking-decision.ts` matches.
 *
 * Every tabs segment is here: the tab layout renders the Agents tab badge from
 * the same cache on every tab (`_layout.tsx`), so Profile and the
 * quick-chat tab show the needs-input count too. Polling only the two row
 * screens left that badge stale on the other tabs until a foreground, push or
 * socket refresh happened to land.
 *
 * - `(0_home)`: home-screen.tsx renders the Active now tray.
 * - `(2_agents)`: session-list-screen.tsx and use-agent-session-list-data.ts
 *   render and derive the Agents list and its badge.
 * - `(3_profile)`, `(4_chat)`: the tab bar's Agents badge.
 * - `share-gate`: share-gate-sheet.tsx shows the same live rows for sharing.
 *
 * Session, chat-detail and pr-review routes are deliberately absent: the tab
 * bar is not on screen there and nothing renders the list, so the poll stays
 * off while the user is inside one session — the work is scoped to what is
 * visible.
 */
export const LIVE_AGENTS_SURFACE_SEGMENTS: readonly string[] = [
  '(0_home)',
  '(2_agents)',
  '(3_profile)',
  '(4_chat)',
  'share-gate',
];

/** True while any focused route segment belongs to a live-agents surface. */
export function isLiveAgentsSurfaceSegments(segments: readonly string[]): boolean {
  return segments.some(segment => LIVE_AGENTS_SURFACE_SEGMENTS.includes(segment));
}

/**
 * Scalar fields compared with `Object.is`; the payload differs when any of them
 * differs. `capabilities` and `associatedPr` are the nested objects and are
 * compared field-by-field one level deep.
 */
const ACTIVE_SESSION_SCALAR_FIELDS = [
  'id',
  'status',
  'title',
  'connectionId',
  'gitUrl',
  'gitBranch',
  'createdOnPlatform',
  'createdAt',
  'updatedAt',
  'lastActivityAt',
  'statusUpdatedAt',
  'platform',
  'totalCostMicrodollars',
  'organizationId',
] as const;

function areCapabilitiesEqual(
  current: CachedActiveSession['capabilities'],
  next: CachedActiveSession['capabilities']
): boolean {
  return (
    current === next ||
    (current !== undefined &&
      next !== undefined &&
      Object.is(current.attachments, next.attachments))
  );
}

function areAssociatedPrEqual(
  current: CachedActiveSession['associatedPr'],
  next: CachedActiveSession['associatedPr']
): boolean {
  if (current === undefined || next === undefined) {
    return current === next;
  }
  return (
    Object.is(current.url, next.url) &&
    Object.is(current.number, next.number) &&
    Object.is(current.state, next.state) &&
    Object.is(current.title, next.title) &&
    Object.is(current.headSha, next.headSha) &&
    Object.is(current.lastSyncedAt, next.lastSyncedAt) &&
    Object.is(current.reviewDecision, next.reviewDecision) &&
    Object.is(current.reviewDecisionPending, next.reviewDecisionPending) &&
    Object.is(current.platform, next.platform)
  );
}

function areActiveSessionsEqual(current: CachedActiveSession, next: CachedActiveSession): boolean {
  if (current === next) {
    return true;
  }
  for (const field of ACTIVE_SESSION_SCALAR_FIELDS) {
    if (!Object.is(current[field], next[field])) {
      return false;
    }
  }
  return (
    areCapabilitiesEqual(current.capabilities, next.capabilities) &&
    areAssociatedPrEqual(current.associatedPr, next.associatedPr)
  );
}

/**
 * Field-by-field equality of two `activeSessions.list` payloads, same length
 * and same order. Key order must never decide equality, so this never
 * serializes to JSON.
 */
export function areActiveSessionsPayloadsEqual(
  current: CachedActiveSessionsData,
  next: CachedActiveSessionsData
): boolean {
  if (current === next) {
    return true;
  }
  const currentSessions = current.sessions;
  const nextSessions = next.sessions;
  if (currentSessions === nextSessions) {
    return true;
  }
  if (currentSessions.length !== nextSessions.length) {
    return false;
  }
  for (let index = 0; index < currentSessions.length; index += 1) {
    const currentSession = currentSessions[index];
    const nextSession = nextSessions[index];
    if (currentSession === undefined || nextSession === undefined) {
      return false;
    }
    if (!areActiveSessionsEqual(currentSession, nextSession)) {
      return false;
    }
  }
  return true;
}

type PermissionDeniedPublishOutcome = 'published' | 'skipped-in-flight' | 'skipped-stale';

/**
 * Publishes a poll's permission denial through React Query without letting the
 * one-shot publication replace the query's real fetch policy. The throwing
 * wrapper fails the first fetch with the denial that the poll already observed;
 * a later authorized fetch (for example from an observer that stayed mounted)
 * runs the real fenced query function instead of replaying the old refusal.
 * The original options go back in `finally` if the query is still cached.
 */
async function publishPermissionDeniedPollFailure({
  queryClient,
  queryKey,
  error,
  fencedQueryFn,
  isCurrent,
}: {
  queryClient: QueryClient;
  queryKey: QueryKey;
  error: unknown;
  fencedQueryFn: QueryFunction<CachedActiveSessionsData>;
  isCurrent: () => boolean;
}): Promise<PermissionDeniedPublishOutcome> {
  if (!isCurrent()) {
    return 'skipped-stale';
  }
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  // An authoritative fetch already in flight owns this query's outcome. A
  // paused retryer must be retired first or `query()` would join it instead of
  // recording the refusal.
  if (query?.state.fetchStatus === 'fetching') {
    return 'skipped-in-flight';
  }
  if (query?.state.fetchStatus === 'paused') {
    await queryClient.cancelQueries({ queryKey, exact: true });
    // Cancellation yields: a cleanup, auth transition, or replacement cache
    // entry during the await means this refusal no longer belongs to the query
    // that `query()` would publish it against.
    const currentQuery = queryClient.getQueryCache().find({ queryKey, exact: true });
    if (!isCurrent() || currentQuery !== query) {
      return 'skipped-stale';
    }
    if (currentQuery.state.fetchStatus === 'fetching') {
      return 'skipped-in-flight';
    }
  }
  const previousOptions = query?.options;
  let thrown = false;
  const publishFailure: QueryFunction<CachedActiveSessionsData> = context => {
    if (!thrown) {
      thrown = true;
      return Promise.reject(error as Error);
    }
    return fencedQueryFn(context);
  };
  try {
    await queryClient.query({
      queryKey,
      queryFn: publishFailure,
      networkMode: 'always',
      retry: false,
      staleTime: 0,
    });
  } catch {
    // The refusal is the outcome being published; its rejection is expected.
  } finally {
    if (
      query !== undefined &&
      previousOptions !== undefined &&
      queryClient.getQueryCache().find({ queryKey, exact: true }) === query
    ) {
      query.setOptions(previousOptions);
    }
  }
  return 'published';
}

type UseActiveSessionsFloorPollOptions = {
  /** The same read gate `useActiveSessions` uses (signed in, context loaded). */
  enabled: boolean;
  /** True while a route that shows live agents is focused. */
  visible: boolean;
  /** True while the live socket transport is ready. */
  connected: boolean;
  queryClient: QueryClient;
  queryKey: QueryKey;
  queryFn: QueryFunction<CachedActiveSessionsData>;
};

/**
 * Owns the `activeSessions.list` floor poll for the app. The interval is armed
 * only while `enabled && visible` and re-arms when `connected` flips (30s
 * connected, 10s offline, the intervals the query shipped). While disconnected,
 * consecutive failed ticks back off exponentially with jitter up to a 60s cap;
 * a success, a connection flip, or a fresh visible edge resets the backoff.
 * A tick is skipped
 * while the app is not foregrounded, while the device is offline, while a tick
 * is already in flight, while React Query is already fetching this exact query
 * key (an observer mount, pull-to-refresh or live-sync refresh owns that
 * request), or before the first payload is in the cache (nothing to compare
 * against, and an empty cache belongs to the initial fetch, not this poll).
 *
 * On the false->true edge of the `enabled && visible` gate — a surface that
 * shows live agents becoming visible, or the read gate re-arming — one leading
 * tick runs before the interval is installed, so the rows reconcile as soon as
 * the surface is on screen instead of up to a full floor interval later. The
 * cold-start arm is not an edge: the surface's own query mount already fetches,
 * so the poll never duplicates it. A `connected` flip only re-arms the
 * interval: a reconnect already gets its freshness from the live-sync path, so
 * it must not add a request. The leading tick is the ordinary `tick` and keeps
 * every guard below, so it is a no-op while hidden, backgrounded, in flight, or
 * before the cache holds a payload.
 */
export function useActiveSessionsFloorPoll({
  enabled,
  visible,
  connected,
  queryClient,
  queryKey,
  queryFn,
}: UseActiveSessionsFloorPollOptions): void {
  const { authEpoch } = useAuth();
  const inFlight = useRef(false);
  // True while an interval is armed. Starts armed so the cold-start mount is
  // not treated as a visible edge, and is kept across the `connected` re-arm so
  // only the gate's own false->true edge leads a tick, never a reconnect.
  const armed = useRef(true);

  useEffect(() => {
    if (!enabled || !visible) {
      armed.current = false;
      return undefined;
    }
    const controller = new AbortController();
    let consecutiveFailures = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined = undefined;
    const schedule = (): void => {
      if (controller.signal.aborted) {
        return;
      }
      let delay = CONNECTED_FLOOR_POLL_MS;
      if (!connected) {
        if (consecutiveFailures === 0) {
          delay = DISCONNECTED_FLOOR_POLL_MS;
        } else {
          const ceiling = Math.min(
            DISCONNECTED_FLOOR_POLL_MS * 2 ** consecutiveFailures,
            MAX_DISCONNECTED_FLOOR_POLL_MS
          );
          delay = ceiling / 2 + Math.random() * (ceiling / 2);
        }
      }
      timeout = setTimeout(() => {
        void runTick();
      }, delay);
    };
    const tick = async (): Promise<void> => {
      if (AppState.currentState !== 'active' || !onlineManager.isOnline() || inFlight.current) {
        return;
      }
      if (queryClient.getQueryState(queryKey)?.fetchStatus === 'fetching') {
        return;
      }
      // The payload this tick compares against, captured before the fetch.
      const before = queryClient.getQueryData<CachedActiveSessionsData>(queryKey);
      if (before === undefined) {
        return;
      }
      inFlight.current = true;
      const fetch = fenceActiveSessionsQuery(
        queryFn,
        () => isCurrentAuthEpoch(authEpoch) && !isSignOutActive()
      );
      try {
        const next = await fetch({
          client: queryClient,
          queryKey,
          signal: controller.signal,
          meta: undefined,
        });
        consecutiveFailures = 0;
        // The effect was re-armed or unmounted while this request ran; the
        // interval it belonged to is gone, so the tick must not write.
        if (controller.signal.aborted) {
          return;
        }
        // A cache write during the flight means `before` is stale: the compare
        // below proves only that the two payloads differ, not which is newer,
        // so the poll yields to the writer instead of overwriting it with its
        // older snapshot. The next tick compares against the new payload.
        const current = queryClient.getQueryData<CachedActiveSessionsData>(queryKey);
        if (current === undefined || current !== before) {
          return;
        }
        if (areActiveSessionsPayloadsEqual(before, next)) {
          return;
        }
        queryClient.setQueryData(queryKey, next);
      } catch (error) {
        // The floor poll must never blank or error a list it did not fetch:
        // the initial fetch and the pull-to-refresh path own those states. An
        // abort is this hook's own cleanup, not a failure worth reporting, and
        // a cancelled or stale-session tick owns no refusal side effects.
        if (
          controller.signal.aborted ||
          error instanceof CancelledError ||
          !isCurrentAuthEpoch(authEpoch) ||
          isSignOutActive() ||
          isStaleDispatchSession(error)
        ) {
          return;
        }
        if (isPermissionDeniedError(error)) {
          // A permission denial is a query-cache outcome, not a swallowed
          // network failure: publish it so eviction, organization refresh,
          // terminal metadata, and live-sync's write gate all observe it.
          const outcome = await publishPermissionDeniedPollFailure({
            queryClient,
            queryKey,
            error,
            fencedQueryFn: fetch,
            isCurrent: () =>
              !controller.signal.aborted && isCurrentAuthEpoch(authEpoch) && !isSignOutActive(),
          });
          if (outcome === 'skipped-stale') {
            return;
          }
          raiseBlockedAccountFromRefusal(error);
          if (outcome === 'skipped-in-flight') {
            // The authoritative fetch stayed intact and will not run the
            // cache's `onError` for this refusal, so report its force-update
            // signal here exactly once.
            reportTrpcError(error);
          }
        } else {
          consecutiveFailures += 1;
          // The poll runs outside React Query, so the query cache never sees
          // its failure. A refused session credential still goes to the one
          // auth handler, which refreshes the token or ends the session, as a
          // 401 on any query does.
          void handleTrpcQueryError(error);
          raiseBlockedAccountFromRefusal(error);
          reportTrpcError(error);
        }
        if (__DEV__) {
          // eslint-disable-next-line no-console -- dev-only visibility for a swallowed poll failure
          console.warn('[active-sessions] floor poll failed', error);
        }
      } finally {
        // A tick whose controller was aborted must not clear the flag: cleanup
        // already cleared it for the interval that replaced this one.
        if (!controller.signal.aborted) {
          inFlight.current = false;
        }
      }
    };
    const runTick = async (): Promise<void> => {
      try {
        await tick();
      } finally {
        schedule();
      }
    };
    const shouldLeadTick = !armed.current;
    armed.current = true;
    if (shouldLeadTick) {
      void runTick();
    } else {
      schedule();
    }
    return () => {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      // Stop the in-flight request as well as future ticks: an aborted fetch
      // cannot resolve into a write after the app left the live surface, and
      // clearing the flag lets the interval armed by the next effect tick
      // immediately instead of waiting for the stale request to settle.
      controller.abort();
      inFlight.current = false;
    };
  }, [authEpoch, connected, enabled, queryClient, queryFn, queryKey, visible]);
}
