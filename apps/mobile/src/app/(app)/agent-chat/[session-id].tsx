/* eslint-disable max-lines -- The route keeps its open-identity fences and metadata refresh coordinator together. */
import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { type Href, useLocalSearchParams } from 'expo-router';
import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useCallback, useRef, useSyncExternalStore } from 'react';

import {
  getAuthenticatedOwner,
  isAuthenticatedOwner,
  isCurrentOwner,
  subscribeAuthenticatedOwner,
} from '@/lib/context-scope';

import { SessionDetailContent } from '@/components/agents/session-detail-content';
import { SESSION_HEADER_TITLE_LINES } from '@/components/agents/session-header';
import {
  SessionComposerSkeleton,
  SessionReadOnlyFooterPlaceholder,
  SessionSkeletonMessages,
} from '@/components/agents/session-detail-skeleton';
import { SessionContextMetrics } from '@/components/agents/session-context-metrics';
import { AgentSessionProvider } from '@/components/agents/session-provider';
import { useSessionSlowLoadPhase } from '@/components/agents/session-slow-load';
import { useIdentityConfirmation } from '@/components/agents/user-web-connection-provider';
import { SessionPermanentError } from '@/components/agents/session-permanent-error';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { ScreenHeader } from '@/components/screen-header';
import { parseParam } from '@/lib/route-params';
import { parseOrganizationScope } from '@/lib/cloud-agent-scope';
import { AGENTS_SESSIONS_HREF } from '@/lib/agents-sessions-route';
import { isAddressableStoredSessionId } from '@/lib/session-id-shape';
import { useRestoredRouteOpen } from '@/lib/hooks/use-restored-route-open';
import { useSessionHeaderBack } from '@/lib/navigation/back-to-agents-sessions';
import { useSessionRouteBack } from '@/lib/navigation/session-route-back';
import { sessionDisplayTitle } from '@/lib/session-display-title';
import { parseResumeAnchor } from '@/lib/session-resume';
import { useRestoredAccountId } from '@/lib/hooks/use-restored-account-id';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { shouldRetrySessionNotFound } from '@/lib/spawned-not-found-retry';
import {
  foregroundMetadataRefreshOptions,
  refreshForegroundQueryIfStale,
} from '@/lib/query/foreground-refresh-policy';
import { trpcClient, useTRPC } from '@/lib/trpc';

type SessionRuntimeStateResult = Awaited<
  ReturnType<typeof trpcClient.cliSessionsV2.getWithRuntimeState.query>
>;
type SessionMetadataRefreshListener = (result: SessionRuntimeStateResult) => void;
type SessionRefreshCoordinator = {
  key: string;
  metadataInFlight: Promise<SessionRuntimeStateResult> | null;
  refreshInFlight: Promise<SessionRuntimeStateResult> | null;
};

export default function SessionDetailScreen() {
  const owner = useSyncExternalStore(subscribeAuthenticatedOwner, getAuthenticatedOwner);
  const confirmation = useIdentityConfirmation();
  const {
    'session-id': rawSessionId,
    organizationId: rawOrganizationId,
    via,
    spawned,
    cloned,
    shareId: rawShareId,
    autoSend: autoSendRaw,
    mode: modeParam,
    at: resumeAtRaw,
  } = useLocalSearchParams<{
    'session-id': string;
    organizationId?: string;
    via?: string;
    /**
     * C3b: set to `'1'` by the new-agent screen's `kilo remote` happy
     * path. Together with `cloned=1`, it marks a pending-ingest open: a
     * transient `NOT_FOUND` from `cliSessionsV2.getWithRuntimeState` (the
     * ingest row has not been written yet) is retried up to 8 times at 1s
     * each before falling through to the permanent not-found screen. Every
     * other open treats `NOT_FOUND` as terminal on the first response, so
     * stale or deleted sessions do not repeat the metadata read. Access
     * denials stay immediate because `UNAUTHORIZED`/`FORBIDDEN` are never
     * retried.
     */
    spawned?: string;
    /** `'1'` when the spawn cloned a session onto a remote CLI; its first page waits for the sync. */
    cloned?: string;
    shareId?: string;
    autoSend?: string;
    /** Agent mode the spawn was started with; seeds the composer before the CLI reports one. */
    mode?: string;
    /**
     * Resume anchor: the message id a `?at=` deep link recorded on the other
     * device. Missing or unknown is not an error — the session opens at the
     * bottom exactly as it does without the param.
     */
    at?: string;
    /** Legacy title hints remain accepted but carry no account ownership, so ignore them. */
    title?: string;
  }>();
  // `session-id` is required: a malformed deep link can hand us `undefined`
  // or a `string[]`, both of which parseParam rejects. Optional params keep
  // the existing first-element unwrapping below.
  const sessionId = parseParam(rawSessionId);
  // Param can be string | string[] depending on how the route was opened. The
  // organization decides which procedures every request below uses, and those
  // validate it as a UUID: a hand-built link (or a navigation that lost the
  // param) must read as "no route scope" so the metadata read resolves the real
  // one, instead of failing every org-scoped request with a permanent 400.
  const routeOrganizationId = parseOrganizationScope(rawOrganizationId);
  const shareId = parseParam(rawShareId) ?? undefined;
  const autoSendParam = Array.isArray(autoSendRaw) ? autoSendRaw[0] : autoSendRaw;
  const spawnedMode = Array.isArray(modeParam) ? modeParam[0] : modeParam;
  // A pending-ingest open is one the spawn/clone flow created while its
  // ingest row may still be pending. It shares the retry window and the
  // composer placeholder decision below.
  const pendingIngest = spawned === '1' || cloned === '1';
  const resumeAt = parseResumeAnchor(resumeAtRaw);
  // Whether the relaunch repair opened this destination. It is keyed on the
  // destination this screen renders, never on the focused route's pathname: a
  // sheet or a share gate in front of this screen must not answer for it.
  const restoredOpen = useRestoredRouteOpen(
    sessionId === null ? '' : `/(app)/agent-chat/${sessionId}`
  );
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  // System Back answers the way the header's back control does: it pops the
  // route the person came from, and it never leaves the app while this screen
  // is open.
  useSessionRouteBack();
  // The header's Back answers the same way: history first, then the list.
  const sessionHeaderBack = useSessionHeaderBack();
  // The account that owns this device's persisted transcript. The live
  // confirmation wins; the id restored from the encrypted read cache keeps the
  // cached transcript readable only when the account cannot be confirmed at all
  // — the API unreachable on a cold start. That id is written only after an
  // authoritative `user.getMe` for the current credentials, and the cold-start
  // restore is fenced on the auth epoch, so it can never scope another
  // account's rows. Sign-in clears the prior hint before storing new credentials;
  // a fresh sign-in is not a restore, so the route must stay pending
  // (`identityPending`) until `user.getMe` answers.
  const restoredUserId = useRestoredAccountId(owner.authEpoch, owner.restored);
  // The open identity captures everything that makes this route render a
  // different session scope: the owner generation and resolved account, the
  // session id, and the route organization. A retained route instance swaps
  // identity when any of these change.
  const sessionScopeUserId = owner.userId ?? restoredUserId;
  const identityPending = sessionScopeUserId === null;
  const identityFailed = identityPending && confirmation.isError;
  const providerKey = `${owner.generation}:${sessionScopeUserId}:${sessionId}:${routeOrganizationId ?? 'personal'}`;
  // The open's clock starts at route mount — before the metadata query and
  // the transcript screen — so the slow-load threshold measures from when
  // the user tapped, not from when SessionDetailContent happens to mount.
  // Keyed on the open identity: a reused route instance opening a different
  // session or account scope restarts the clock.
  const openStart = useRef({ identity: providerKey, startedAt: Date.now() });
  if (openStart.current.identity !== providerKey) {
    openStart.current = { identity: providerKey, startedAt: Date.now() };
  }
  const sessionRendered = useRef<string | null>(null);
  if (sessionRendered.current !== null && sessionRendered.current !== providerKey) {
    // A reused route instance opening a different session or account scope
    // restarts the rendered guard with the clock.
    sessionRendered.current = null;
  }
  // Narrow metadata freshness to this session's own query key. The whole
  // `cliSessionsV2` procedure prefix would also invalidate the stored
  // `cliSessionsV2.list` pages behind this pushed route, so returning to the app
  // (or refocusing the route) must never refetch those retained list pages.
  const metadataQueryInput = { session_id: sessionId ?? '' };
  const metadataQueryKey = trpc.cliSessionsV2.getWithRuntimeState.queryKey(metadataQueryInput);
  const metadataQueryHash = hashKey([
    ...metadataQueryKey,
    owner.authEpoch,
    owner.generation,
    owner.userId,
  ]);
  const metadataQueryOptions = trpc.cliSessionsV2.getWithRuntimeState.queryOptions(
    metadataQueryInput,
    {
      retry: (failureCount, error) => {
        // Only pending-ingest opens repeat a transient `NOT_FOUND` within
        // the shared 8×1s budget. Every other open treats it as terminal on
        // the first response, so stale or deleted sessions perform a single
        // metadata read. The account boundary stays immediate because an
        // access denial is `UNAUTHORIZED`/`FORBIDDEN`, which the predicate
        // never retries.
        const errorCode =
          (error as { data?: { code?: string } } | null)?.data?.code ??
          (error as { code?: string } | null)?.code;
        return shouldRetrySessionNotFound({
          attempt: failureCount,
          errorCode,
          pendingIngest,
        });
      },
      // kilocode_change - C3b: TanStack Query's default retryDelay is
      // exponential backoff (1s, 2s, 4s, 8s, ... capped at 30s), which
      // would stretch the 8-attempt ceiling well past the "~8s is
      // generous" budget the spawned-row window actually needs. Pin a
      // flat 1s cadence so 8 attempts stay close to 8 seconds elapsed,
      // matching the plan's stated timing. Only in effect while a retry is
      // allowed at all (a `NOT_FOUND` within the budget) — every other code
      // returns `false` on the first failure, so this delay is never
      // consulted.
      retryDelay: 1000,
    }
  );
  // A param the store cannot address as a session id never starts a
  // metadata read: the permanent not-found state below renders instead, so
  // a malformed param cannot fire the read even when the route was opened
  // without an organization. The rule accepts every id shape the store can
  // hold, not only the canonical one, because an older stored session is
  // addressed by the id it was created with.
  const metadataQueryEnabled =
    isAuthenticatedOwner(owner) &&
    routeOrganizationId === undefined &&
    sessionId !== null &&
    isAddressableStoredSessionId(sessionId);

  // One in-flight refresh per metadata snapshot identity (owner generation,
  // account, auth epoch, session, route organization, and query enabled state).
  // The coordinator keeps no completed result: once settled its in-flight
  // entries clear, so overlapping focus/foreground/content callers share one
  // request while the next return goes back through the QueryClient freshness
  // policy.
  const refreshSnapshotIdentity = `${providerKey}:${metadataQueryHash}:${
    metadataQueryEnabled ? '1' : '0'
  }`;
  const refreshCoordinatorRef = useRef<SessionRefreshCoordinator | null>(null);
  let coordinator = refreshCoordinatorRef.current;
  if (coordinator === null || coordinator.key !== refreshSnapshotIdentity) {
    coordinator = {
      key: refreshSnapshotIdentity,
      metadataInFlight: null,
      refreshInFlight: null,
    };
    refreshCoordinatorRef.current = coordinator;
  }

  // Listeners belong to the mounted route scope, not one coordinator instance:
  // a same-provider identity change (e.g. restored identity confirmed) swaps
  // the coordinator without remounting the session subtree.
  const sessionMetadataListenersRef = useRef<{
    key: string;
    listeners: Set<SessionMetadataRefreshListener>;
  } | null>(null);
  let listenerScope = sessionMetadataListenersRef.current;
  if (listenerScope === null || listenerScope.key !== providerKey) {
    listenerScope = { key: providerKey, listeners: new Set() };
    sessionMetadataListenersRef.current = listenerScope;
  }

  // Bind the coordinator, target query key/hash, and session id to the full
  // snapshot identity rather than resolving mutable refs when a query runs. A
  // TanStack query from a previous identity can still resume or retry after
  // the route instance is reused; it must keep using its own snapshot so it
  // cannot fetch the next session's metadata into the old cache entry, share
  // another identity's in-flight slot, or notify the next session's listeners.
  // Owner and query options stay current per request while the identity is
  // unchanged, since they can change without changing the identity key.
  const refreshSnapshotRef = useRef<{
    identity: string;
    coordinator: SessionRefreshCoordinator;
    owner: typeof owner;
    sessionId: typeof sessionId;
    target: {
      queryKey: typeof metadataQueryKey;
      queryHash: string;
      options: typeof metadataQueryOptions;
    } | null;
  } | null>(null);
  let snapshot = refreshSnapshotRef.current;
  if (snapshot === null || snapshot.identity !== refreshSnapshotIdentity) {
    snapshot = {
      identity: refreshSnapshotIdentity,
      coordinator,
      owner,
      sessionId,
      target: metadataQueryEnabled
        ? {
            queryKey: metadataQueryKey,
            queryHash: metadataQueryHash,
            options: metadataQueryOptions,
          }
        : null,
    };
    refreshSnapshotRef.current = snapshot;
  } else {
    // Same snapshot identity: refresh the request-time values read when a
    // request starts, without re-binding the session-scoped coordinator or
    // query key/hash.
    snapshot.owner = owner;
    if (snapshot.target !== null) {
      snapshot.target.options = metadataQueryOptions;
    }
  }
  const refreshSnapshot = snapshot;

  const fetchSessionMetadata = useCallback(
    (
      context?: Parameters<NonNullable<typeof metadataQueryOptions.queryFn>>[0]
    ): Promise<SessionRuntimeStateResult> => {
      const {
        coordinator: requestCoordinator,
        owner: ownerAtRequest,
        target,
        sessionId: targetSessionId,
      } = refreshSnapshot;
      if (targetSessionId === null) {
        return Promise.reject(new Error('Session metadata refresh unavailable'));
      }
      if (requestCoordinator.metadataInFlight !== null) {
        return requestCoordinator.metadataInFlight;
      }
      const rawQueryFn = target?.options.queryFn;
      const request = (async () => {
        try {
          const result = rawQueryFn
            ? await rawQueryFn(context as never)
            : await trpcClient.cliSessionsV2.getWithRuntimeState.query({
                session_id: targetSessionId,
              });
          if (
            refreshCoordinatorRef.current === requestCoordinator &&
            isCurrentOwner(ownerAtRequest)
          ) {
            for (const listener of sessionMetadataListenersRef.current?.listeners ?? []) {
              listener(result);
            }
          }
          return result;
        } finally {
          requestCoordinator.metadataInFlight = null;
        }
      })();
      requestCoordinator.metadataInFlight = request;
      return request;
    },
    [refreshSnapshot]
  );

  const refreshSessionMetadata = useCallback(
    (options?: { staleTime?: number }): Promise<SessionRuntimeStateResult> => {
      const { coordinator: refreshCoordinator, target } = refreshSnapshot;
      if (refreshCoordinator.refreshInFlight !== null) {
        return refreshCoordinator.refreshInFlight;
      }
      const request = (async () => {
        try {
          if (target !== null) {
            // Reuse the route's account-scoped query entry without a second
            // request: fetchQuery targets the same queryHash, shares the raw
            // read through the coordinator, and writes the result (or its
            // retryable error) into the route's metadata cache. Leaving
            // `staleTime` unset honors the route query's effective QueryClient
            // freshness policy, while the content's forced PR follow-up passes
            // `staleTime: 0` to bypass it. `retry: false` keeps the
            // pending-ingest NOT_FOUND budget out of foreground refreshes.
            return await queryClient.fetchQuery({
              ...foregroundMetadataRefreshOptions(target.options),
              ...(options?.staleTime === undefined ? {} : { staleTime: options.staleTime }),
              queryKey: target.queryKey,
              queryHash: target.queryHash,
              queryFn: fetchSessionMetadata,
            });
          }
          return await fetchSessionMetadata();
        } finally {
          refreshCoordinator.refreshInFlight = null;
        }
      })();
      refreshCoordinator.refreshInFlight = request;
      return request;
    },
    [fetchSessionMetadata, queryClient, refreshSnapshot]
  );

  const subscribeSessionMetadata = useCallback((listener: SessionMetadataRefreshListener) => {
    const listeners = sessionMetadataListenersRef.current?.listeners;
    if (listeners === undefined) {
      return () => undefined;
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const sessionQuery = useQuery({
    ...metadataQueryOptions,
    queryFn: fetchSessionMetadata,
    // Isolate account metadata while preserving the typed tRPC key and prefix invalidation.
    queryHash: metadataQueryHash,
    enabled: metadataQueryEnabled,
    // The route renders the session's own subtree; no suspense boundary.
  });

  const displayedProviderKey = useRef<string | null>(null);

  const displayScope = {
    organizationId: routeOrganizationId ?? sessionQuery.data?.organization_id ?? null,
    isResolved: routeOrganizationId !== undefined || sessionQuery.data != null,
  };

  // Only the resolved session preference query is refreshed. A broad
  // `modelPreferences` prefix would refetch every mounted organization and
  // personal scope when this session regains focus, and an exact match keeps
  // the personal key (which has no `input`) from matching organization scopes.
  const resolvedPreferenceQueryKey = displayScope.isResolved
    ? trpc.modelPreferences.get.queryKey(
        displayScope.organizationId ? { organizationId: displayScope.organizationId } : undefined
      )
    : null;
  const canRefreshMetadata =
    isAuthenticatedOwner(owner) && sessionId !== null && isAddressableStoredSessionId(sessionId);

  useRouteForegroundRefresh(
    resolvedPreferenceQueryKey
      ? [metadataQueryKey, resolvedPreferenceQueryKey]
      : [metadataQueryKey],
    {
      onRefresh: async () => {
        if (resolvedPreferenceQueryKey !== null) {
          void refreshForegroundQueryIfStale(queryClient, resolvedPreferenceQueryKey);
        }
        if (canRefreshMetadata) {
          try {
            await refreshSessionMetadata();
          } catch {
            // Keep the rendered session and cache state; the next foreground or
            // focus return retries.
          }
        }
      },
    }
  );

  // The live account confirmed the session; a pending metadata read only
  // decides the organization the provider mounts with, so the skeleton holds
  // while that read can still answer on its own. Two shapes cannot resolve, and
  // both must hand off to the session, which owns the retryable state and paints
  // the persisted transcript:
  //  - the scope came from the restored identity instead (the API is
  //    unreachable), so the metadata read cannot answer either;
  //  - the read will not run because the device is offline (React Query pauses
  //    it), or it has outlived the open's grace — the same threshold the session
  //    body applies to a stalled transport. Holding the skeleton there keeps an
  //    offline or stalled open spinning forever with a composer nobody can use.
  const scopeFromRestoredIdentity = owner.userId === null && sessionScopeUserId !== null;
  const metadataReadWaiting = !scopeFromRestoredIdentity && sessionQuery.fetchStatus !== 'paused';
  const metadataPhase = useSessionSlowLoadPhase({
    isLoading: metadataReadWaiting && routeOrganizationId === undefined && sessionQuery.isPending,
    hasContent: routeOrganizationId !== undefined || sessionQuery.data != null,
    hasError: sessionQuery.isError,
    hasStatusIndicator: false,
    openStartedAt: openStart.current.startedAt,
  });

  if (sessionId === null) {
    return <InvalidRouteState backTo={'/(app)' as Href} />;
  }

  // A param outside every id shape the store can address can never resolve, so
  // it takes the permanent not-found state below without starting a read or a
  // skeleton. This is only reachable from a hand-built destination: a link that
  // names a session is filtered before it is followed
  // (`deep-link-destination.ts`), and a stored row always carries an id the
  // store issued.
  const addressable = isAddressableStoredSessionId(sessionId);

  // The pending-ingest marker holds the composer for the opens the spawn
  // itself created for a writer (`kilo remote`, and the clone onto its live
  // CLI). Every other open here has no metadata row yet (this window implies
  // `sessionQuery` has no data) and no resolved kind, so its bottom slot
  // reserves the read-only footer's shape — the bar and the continue control a
  // stored session ends in — rather than painting a composer the session may
  // not get.
  const isPendingWritable = pendingIngest;

  if (
    !identityFailed &&
    addressable &&
    (identityPending ||
      (metadataPhase === 'loading' && displayedProviderKey.current !== providerKey))
  ) {
    // The bottom placeholder holds its own height: nothing may shift when
    // the query resolves. Route title hints are not bound to an account.
    // The loading header reserves the loaded header's context pill (the loaded
    // right cluster is that pill plus an optional PR badge) so the swap cannot
    // re-wrap the title. Copying the session link belongs to the context
    // details sheet, which mounts with SessionDetailContent below, so this
    // header deliberately renders no copy control while the session is
    // unresolved.
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('agentChat.session.title')}
          reserveTitleSpace
          titleNumberOfLines={SESSION_HEADER_TITLE_LINES}
          backFallback={AGENTS_SESSIONS_HREF}
          onBack={sessionHeaderBack}
          headerRight={
            <View className="min-w-0 shrink flex-row items-center gap-2">
              <SessionContextMetrics
                info={undefined}
                totalCostMicrodollars={null}
                hasMessages={false}
                loading
              />
            </View>
          }
          headerRightShrinks
        />
        <SessionSkeletonMessages sessionId={sessionId} />
        {isPendingWritable ? <SessionComposerSkeleton /> : <SessionReadOnlyFooterPlaceholder />}
      </View>
    );
  }

  const metadataErrorCode = sessionQuery.error?.data?.code;
  const metadataAccessDenied =
    metadataErrorCode === 'NOT_FOUND' ||
    metadataErrorCode === 'UNAUTHORIZED' ||
    metadataErrorCode === 'FORBIDDEN';
  // Arm the rendered-session guard BEFORE the denial branch: a fresh read's
  // data is already in place on the render that also carries a denial (a
  // background refetch failing on the same render its cached data sits
  // beside), and the guard must be armed from that data. A previous mount's
  // cached row carries an earlier `dataUpdatedAt`, so it never arms.
  if (sessionQuery.data != null && sessionQuery.dataUpdatedAt >= openStart.current.startedAt) {
    sessionRendered.current = providerKey;
  }
  // A failed background refresh does not invalidate owner-scoped cached
  // metadata. Keep its provider mounted; only an authoritative denial retires it.
  // A retryable metadata failure must not blank a session either: the device may
  // still hold its persisted transcript, so mount the session and let the SDK
  // paint the cached content and surface the retryable failure in place. Only a
  // denial replaces the screen with the error — and only when this open has not
  // rendered the session yet (see the `sessionRendered` ref above), so a
  // background-refetch denial never blanks a rendered session.
  if (
    identityFailed ||
    !addressable ||
    (routeOrganizationId === undefined &&
      sessionQuery.isError &&
      metadataAccessDenied &&
      sessionRendered.current !== providerKey)
  ) {
    // An identity failure stays retriable. An authoritative metadata denial
    // (NOT_FOUND / UNAUTHORIZED / FORBIDDEN) and an id the store cannot address
    // can't be recovered by retrying, so they show a permanent state with no
    // Retry. All of them get Back and Copy. A NOT_FOUND reaches this branch only
    // after the open spent its whole retry budget, so the read had its chance to
    // settle before the answer became final.
    displayedProviderKey.current = null;
    // An identity failure owns its own copy. An id the store cannot address
    // never reached a read, so it answers the same denial a missing session
    // does.
    let errorCode = sessionQuery.error?.data?.code;
    if (identityFailed) {
      errorCode = undefined;
    } else if (!addressable) {
      errorCode = 'NOT_FOUND';
    }
    const notFound = errorCode === 'NOT_FOUND';
    const unauthorized = errorCode === 'UNAUTHORIZED' || errorCode === 'FORBIDDEN';
    let title = t(
      identityFailed ? 'bootstrap.couldNotLoadAccount' : 'agentChat.session.couldNotLoad'
    );
    let message = t(
      identityFailed
        ? 'organization.boundary.loadErrorMessage'
        : 'agentChat.session.failedToLoadDetails'
    );
    let variant: 'neutral' | 'not-found' | 'permission' | 'server' = identityFailed
      ? 'neutral'
      : 'server';
    if (notFound) {
      title = t('common.notFound');
      message = t('queryError.notFoundDescription');
      variant = 'not-found';
    } else if (unauthorized) {
      title = t('common.accessDenied');
      message = t('queryError.permissionDescription');
      variant = 'permission';
    }
    const retry = identityFailed ? confirmation.retry : () => void sessionQuery.refetch();
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('agentChat.session.title')}
          reserveTitleSpace
          titleNumberOfLines={SESSION_HEADER_TITLE_LINES}
          backFallback={AGENTS_SESSIONS_HREF}
          onBack={sessionHeaderBack}
        />
        <SessionPermanentError
          variant={variant}
          title={title}
          message={message}
          retry={notFound || unauthorized ? undefined : retry}
          isRetrying={identityFailed ? confirmation.isPending : sessionQuery.isFetching}
          restoredRouteOpen={restoredOpen && (notFound || unauthorized)}
        />
      </View>
    );
  }

  const organizationId = routeOrganizationId ?? sessionQuery.data?.organization_id ?? undefined;
  // Same-scope metadata is background work once the transcript has mounted.
  // Confirmation/reconnection must not replace it with the initial skeleton.
  displayedProviderKey.current = providerKey;
  // Personal routes already fetched this session's metadata and runtime state
  // before mounting the provider; share it so the manager's first resolve does
  // not serialize a duplicate `cliSessionsV2.getWithRuntimeState`. Explicit
  // organization routes never run the route-level read, and a cold cached row
  // (`dataUpdatedAt <= 0`) is ignored.
  const initialCatalogSession =
    routeOrganizationId === undefined &&
    sessionQuery.data?.session_id === sessionId &&
    sessionQuery.dataUpdatedAt > 0
      ? {
          sessionId: sessionId as KiloSessionId,
          row: sessionQuery.data,
          updatedAt: sessionQuery.dataUpdatedAt,
        }
      : undefined;

  return (
    <AgentSessionProvider
      // Keyed on the resolved account scope, not the live owner: a cold start
      // mounts with `owner.userId === null` and the restored id, and the live
      // `getMe` confirmation arrives later. Confirming the same account must
      // not remount the session subtree — the manager, transcript and composer
      // text all live below this key — while a stale or different hint still
      // remounts because the resolved id changes.
      //
      // The metadata-derived organization is deliberately not part of the key:
      // the metadata read can be paused or stalled when this route mounts the
      // session on its persisted transcript (see `metadataPhase` above), and
      // the manager adopts the organization its own read resolves, so re-keying
      // on it would remount — new manager, transcript flash, composer text
      // lost — for a scope the manager applies in place. An explicit route
      // organization still re-keys, because it is authoritative from the first
      // frame.
      key={providerKey}
      organizationId={organizationId}
      restoredUserId={restoredUserId ?? undefined}
      clonedSessionId={cloned === '1' ? (sessionId as KiloSessionId) : undefined}
      initialCatalogSession={initialCatalogSession}
    >
      <SessionDetailContent
        sessionId={sessionId as KiloSessionId}
        cachedTitle={sessionDisplayTitle(sessionQuery.data?.title)}
        displayScope={displayScope}
        refreshSessionMetadata={refreshSessionMetadata}
        subscribeSessionMetadata={subscribeSessionMetadata}
        openedVia={via === 'push' ? 'push' : 'app'}
        shareId={shareId}
        autoSend={autoSendParam === '1'}
        spawnedMode={spawnedMode}
        openStartedAt={openStart.current.startedAt}
        resumeAt={resumeAt}
      />
    </AgentSessionProvider>
  );
}
