'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useUser } from '@/hooks/useUser';
import type { ClientUser } from '@/lib/user/client-user';
import {
  BrowserSessionModeContext,
  isPeerSignOutNotice,
  retryAfterSeconds,
} from '@/lib/auth/browser-sign-out';
import { invalidateSidebarAccessQueries } from '@/lib/sidebar-access-queries';
import { signedInDevicesRootQueryKey } from '@/lib/auth/signed-in-devices-query';
import { clearAgentProfileQueries } from '@/lib/cloud-agent/profile-query-cache';
import {
  shouldClearWebhookTriggerQuery,
  type WebhookTriggerViewerScope,
} from '@/lib/webhook-triggers/query-scope';
import {
  BROWSER_SESSION_CHECK_HEADER,
  browserSessionAnswerSchema,
  browserSessionViewerAnswerSchema,
  type BrowserSessionCheckReason,
  type BrowserSessionSignedIn,
} from '@/lib/auth/browser-session-check';
import {
  UtsBrowserStatusContext,
  useUtsBrowserStatus,
  type UtsBrowserStatus,
} from './uts-browser-status-context';

export { UtsBrowserStatusContext, useUtsBrowserStatus };

const SESSION_PATH = '/api/auth/uts/session';
const SESSION_VIEWER_PATH = '/api/auth/uts/session/viewer';
const QUERY_KEY = ['browser-session'] as const;
const KILO_PASS_ROOT_QUERY_KEY = [['kiloPass']] as const;
/** When the server names no `Retry-After`, and the most a named one may delay a check. */
const DEFAULT_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 60;

type BrowserStatusAttempt = {
  check: BrowserSessionCheck;
  attempt: string;
};

/**
 * The viewer read that follows a signed-in session check: `waiting` until it answers (or while no
 * signed-in check has settled), `resolved` with the account, and `unavailable` when the read
 * failed or named no account. Only `resolved` names an identity; the provider offers a retry for
 * `unavailable` instead of leaving every identity-bound control waiting forever.
 */
type BrowserViewerState =
  | { kind: 'waiting' }
  | { kind: 'resolved'; user: ClientUser }
  | { kind: 'unavailable' };

const UtsBrowserViewerContext = createContext<BrowserViewerState>({ kind: 'waiting' });

export function useBrowserStatus() {
  return useUtsBrowserStatus()?.status ?? 'loading';
}

export function useBrowserViewer() {
  const uts = useUtsBrowserStatus();
  const viewer = useContext(UtsBrowserViewerContext);
  const user = viewer.kind === 'resolved' ? viewer.user : undefined;
  return {
    status: uts?.status ?? 'loading',
    identityPending: user === undefined,
    identityUnavailable: viewer.kind === 'unavailable',
    id: user?.id,
    kiloUserId: user?.id,
    name: user?.google_user_name,
    email: user?.google_user_email,
    // Staff admission is the server's: the role is the account's own, and the server still checks
    // network, session, and step-up on every staff request.
    isAdmin: user?.is_admin === true,
    isNewUser: uts?.isNewUser === true,
  };
}

/**
 * The account an identity-bound control rendered for, pinned at its first identity: an explicit
 * `expectedUserId` wins, otherwise the canonical Kilo account the provider resolved for this page
 * (`kiloUserId`; in NextAuth `id` is the OAuth provider's `sub`, which names no account). A later
 * sign-in as another account never rebinds it, so a sign-out is refused instead of ending the
 * newer session. `identityPending` keeps the control closed until it knows the account: `status`
 * loading is the session check, `identityPending` the viewer read that follows it.
 */
export function usePinnedViewerUserId(expectedUserId: string | undefined): {
  pinnedUserId: string | undefined;
  identityPending: boolean;
} {
  const viewer = useBrowserViewer();
  const [pinnedUserId, setPinnedUserId] = useState(expectedUserId);
  if (pinnedUserId === undefined && viewer.kiloUserId !== undefined) {
    setPinnedUserId(viewer.kiloUserId);
  }
  return {
    pinnedUserId,
    identityPending:
      pinnedUserId === undefined && (viewer.status === 'loading' || viewer.identityPending),
  };
}

export type BrowserSessionCheck =
  | { kind: 'signed_in'; signedIn: BrowserSessionSignedIn; user?: ClientUser }
  | { kind: 'signed_out' }
  | {
      kind: 'unavailable';
      retryAfterSeconds: number | null;
      signedIn: BrowserSessionSignedIn | null;
    };

/**
 * One check of the browser's session. Only an answer the server gave for the session itself moves
 * the page to signed out; an unavailable, unreadable or failed answer keeps the last known status.
 */
export async function checkBrowserSession(
  previous: BrowserSessionCheck | undefined,
  fetchImpl: typeof fetch = fetch,
  /** Marks the check so the server can count this caller's outcome. */
  reason?: BrowserSessionCheckReason
): Promise<BrowserSessionCheck> {
  const unavailable = (seconds: number | null): BrowserSessionCheck => ({
    kind: 'unavailable',
    retryAfterSeconds: seconds,
    signedIn: previous === undefined || previous.kind === 'signed_out' ? null : previous.signedIn,
  });
  let response: Response;
  try {
    response = await fetchImpl(SESSION_PATH, {
      cache: 'no-store',
      ...(reason === undefined ? {} : { headers: { [BROWSER_SESSION_CHECK_HEADER]: reason } }),
    });
  } catch {
    return unavailable(null);
  }
  if (response.status === 503) return unavailable(retryAfterSeconds(response));
  if (response.status !== 200 && response.status !== 401 && response.status !== 403) {
    return unavailable(null);
  }
  const answer = browserSessionAnswerSchema.safeParse(await response.json().catch(() => null));
  if (!answer.success) return unavailable(null);
  if (answer.data.status !== 'signed_in') return { kind: 'signed_out' };
  return response.status === 200 ? { kind: 'signed_in', signedIn: answer.data } : unavailable(null);
}

/**
 * One check of the browser's session that also carries the sanitized client user when the
 * server resolved it from the same session read. A signed-in answer without a user keeps the
 * status and falls back to the account request.
 */
export async function checkBrowserSessionWithViewer(
  previous: BrowserSessionCheck | undefined,
  fetchImpl: typeof fetch = fetch,
  reason?: BrowserSessionCheckReason
): Promise<BrowserSessionCheck> {
  const unavailable = (seconds: number | null): BrowserSessionCheck => ({
    kind: 'unavailable',
    retryAfterSeconds: seconds,
    signedIn: previous === undefined || previous.kind === 'signed_out' ? null : previous.signedIn,
  });
  let response: Response;
  try {
    response = await fetchImpl(SESSION_VIEWER_PATH, {
      cache: 'no-store',
      ...(reason === undefined ? {} : { headers: { [BROWSER_SESSION_CHECK_HEADER]: reason } }),
    });
  } catch {
    return unavailable(null);
  }
  if (response.status === 503) return unavailable(retryAfterSeconds(response));
  if (response.status !== 200 && response.status !== 401 && response.status !== 403) {
    return unavailable(null);
  }
  const answer = browserSessionViewerAnswerSchema.safeParse(
    await response.json().catch(() => null)
  );
  if (!answer.success) return unavailable(null);
  if (answer.data.status !== 'signed_in') return { kind: 'signed_out' };
  if (response.status !== 200) return unavailable(null);
  const { user, ...signedIn } = answer.data;
  return {
    kind: 'signed_in',
    signedIn,
    ...(user === undefined ? {} : { user: user as unknown as ClientUser }),
  };
}

function retryDelayMs(check: BrowserSessionCheck | undefined): number | false {
  if (check?.kind !== 'unavailable') return false;
  const seconds = check.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS;
  return Math.min(Math.max(seconds, 1), MAX_RETRY_SECONDS) * 1000;
}

export function UtsSessionProvider({ children }: PropsWithChildren) {
  const mode = 'uts' as const;
  const enabled = true;
  const queryClient = useQueryClient();
  const { data, fetchStatus, refetch } = useQuery({
    queryKey: QUERY_KEY,
    enabled,
    queryFn: async ({ signal }): Promise<BrowserStatusAttempt> => ({
      check: await checkBrowserSessionWithViewer(
        queryClient.getQueryData<BrowserStatusAttempt>(QUERY_KEY)?.check,
        (input, init) => fetch(input, { ...init, signal })
      ),
      attempt: crypto.randomUUID(),
    }),
    retry: false,
    refetchInterval: query => retryDelayMs(query.state.data?.check),
  });
  const [seedRetired, setSeedRetired] = useState(false);
  const [identityReset, setIdentityReset] = useState(0);
  const identityResetRef = useRef(0);
  const lastViewerUserRef = useRef<{
    user: ClientUser;
    identityReset: number;
    viewerSession: string;
  } | null>(null);

  const retireSeededUser = useCallback(() => {
    setSeedRetired(true);
    void queryClient.cancelQueries({ queryKey: ['user'], exact: true });
    queryClient.removeQueries({ queryKey: ['user'], exact: true });
  }, [queryClient]);

  const bumpIdentityReset = useCallback(() => {
    identityResetRef.current += 1;
    setIdentityReset(identityResetRef.current);
    return identityResetRef.current;
  }, []);

  const clearSignedInDevices = useCallback(() => {
    // Cached device lists are session-scoped; a sign-out, session end, or back-forward cache
    // restore must not let a later mount reuse them, even when no devices card is mounted.
    queryClient.removeQueries({ queryKey: signedInDevicesRootQueryKey() });
  }, [queryClient]);

  const clearKiloPassQueries = useCallback(() => {
    // Personal Kilo Pass state and history belong to the previous viewer. Cancel in-flight reads
    // before removing them so a late reply cannot repopulate the cache.
    void queryClient.cancelQueries({ queryKey: KILO_PASS_ROOT_QUERY_KEY });
    queryClient.removeQueries({ queryKey: KILO_PASS_ROOT_QUERY_KEY });
  }, [queryClient]);

  const clearWebhookTriggerQueries = useCallback(
    (keep?: WebhookTriggerViewerScope) => {
      // Trigger lists name repositories and inbound webhook URLs, so they are session-scoped too.
      const predicate = (query: { queryKey: readonly unknown[] }) =>
        shouldClearWebhookTriggerQuery(query.queryKey, keep);
      void queryClient.cancelQueries({ predicate });
      for (const query of queryClient.getQueryCache().findAll({ predicate })) {
        query.reset();
      }
      queryClient.removeQueries({ predicate });
    },
    [queryClient]
  );

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      clearSignedInDevices();
      clearAgentProfileQueries(queryClient);
      clearKiloPassQueries();
      clearWebhookTriggerQueries();
      if (!enabled) {
        // Legacy NextAuth mode owns a bare ['user'] query. Cancel any in-flight read, then
        // publish null so mounted observers drop stale identity immediately. Meanwhile keep the
        // entry (removing an active query rebuilds it and fetches again on the next render) but
        // mark the sign-out snapshot stale so a later refresh or focus reads fresh identity.
        void queryClient.cancelQueries({ queryKey: ['user'], exact: true });
        queryClient.setQueryData(['user'], null, { updatedAt: 0 });
        invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
        return;
      }
      // The SSR seed and bare ['user'] fallback must not survive a peer sign-out: retire the
      // seed so bare useUser() consumers stop surfacing it before the new session check settles.
      retireSeededUser();
      lastViewerUserRef.current = null;
      bumpIdentityReset();
      invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
      // Clear the active viewer query as well; the refetched session check below decides whether
      // a viewer attempt exists again, and its new attempt key cannot accept the old reply.
      void queryClient.cancelQueries({ queryKey: ['user', 'browser-session'] });
      queryClient.removeQueries({ queryKey: ['user', 'browser-session'] });
      // TanStack's `Query.fetch` reuses an in-flight request while the query has no data, so
      // `refetch()` alone would drop this check until the mount answer arrived. Cancel the exact
      // query first: that ends the in-flight retryer (and aborts its request through the signal
      // above), so the check below always issues its own request. `cancelQueries` cancels
      // synchronously, so the refetch after it already sees an idle query.
      void queryClient.cancelQueries({ queryKey: QUERY_KEY, exact: true });
      void refetch();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearSignedInDevices();
        clearAgentProfileQueries(queryClient);
        clearKiloPassQueries();
        clearWebhookTriggerQueries();
        // Re-key identity-scoped queries so mounted observers cannot keep rendering the previous
        // view.
        bumpIdentityReset();
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [
    enabled,
    queryClient,
    refetch,
    retireSeededUser,
    clearSignedInDevices,
    clearWebhookTriggerQueries,
    clearKiloPassQueries,
    bumpIdentityReset,
  ]);

  const check = data?.check;
  const signedIn = check?.kind === 'signed_out' ? null : (check?.signedIn ?? null);
  const bundledViewer = check?.kind === 'signed_in' ? check.user : undefined;
  const bundledViewerSettled =
    enabled && bundledViewer !== undefined && check?.kind === 'signed_in' && fetchStatus === 'idle';
  const resolvedBundledViewer = bundledViewerSettled ? bundledViewer : undefined;
  const viewerAttempt =
    check?.kind === 'signed_in' && bundledViewer === undefined && fetchStatus === 'idle'
      ? (data?.attempt ?? null)
      : null;
  const viewer = useUser(enabled ? viewerAttempt : null);
  const viewerPending =
    bundledViewer === undefined &&
    viewerAttempt !== null &&
    (viewer.isPending || viewer.fetchStatus === 'fetching');
  // A fresh sign-in for another account gets a new verified expiry, so binding retention to it
  // keeps the previous session's viewer identity from surfacing across the account change.
  const viewerSession =
    check?.kind === 'signed_in' ? `${check.signedIn.family}:${check.signedIn.expires}` : null;
  const viewerSettled =
    enabled &&
    (bundledViewerSettled ||
      (viewerAttempt !== null && !viewer.isPending && viewer.fetchStatus !== 'fetching'));
  const resolvedViewerUser =
    enabled && resolvedBundledViewer !== undefined
      ? resolvedBundledViewer
      : enabled && viewerAttempt !== null && !viewerPending
        ? (viewer.data ?? undefined)
        : undefined;
  const retained = lastViewerUserRef.current;
  const retainedViewerUser =
    enabled &&
    viewerSession !== null &&
    (viewerAttempt === null || viewerPending) &&
    retained !== null &&
    retained.identityReset === identityReset &&
    retained.viewerSession === viewerSession
      ? retained.user
      : undefined;
  const viewerUser = resolvedViewerUser ?? retainedViewerUser;

  const previouslySignedOutRef = useRef(false);
  const previousViewerSessionRef = useRef<string | null | undefined>(undefined);
  const lastSignedInViewerSessionRef = useRef<string | null>(null);
  const lastSignedInViewerIdRef = useRef<string | null>(null);
  const pendingSessionReplacementRef = useRef<{ previousViewerId: string | null } | null>(null);

  useEffect(() => {
    if (!enabled) {
      previouslySignedOutRef.current = false;
      return;
    }
    const signedOut = check?.kind === 'signed_out';
    if (signedOut && !previouslySignedOutRef.current) {
      invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
      clearSignedInDevices();
      clearAgentProfileQueries(queryClient);
      clearKiloPassQueries();
      clearWebhookTriggerQueries();
      lastSignedInViewerSessionRef.current = null;
      lastSignedInViewerIdRef.current = null;
      pendingSessionReplacementRef.current = null;
    }
    previouslySignedOutRef.current = signedOut;
  }, [
    enabled,
    check,
    queryClient,
    clearSignedInDevices,
    clearKiloPassQueries,
    clearWebhookTriggerQueries,
  ]);

  useEffect(() => {
    const previous = previousViewerSessionRef.current;
    previousViewerSessionRef.current = viewerSession;
    // Only an established signed-in session can be replaced: the initial resolution and a
    // transient unavailable check both read as null, and must not evict a prefetched list.
    if (viewerSession !== null) {
      const currentViewerId = viewerUser?.id ?? null;
      const lastSignedIn = lastSignedInViewerSessionRef.current;
      if (lastSignedIn !== null && lastSignedIn !== viewerSession) {
        const previousViewerId = lastSignedInViewerIdRef.current;
        const sameViewer =
          previousViewerId !== null &&
          currentViewerId !== null &&
          previousViewerId === currentViewerId;
        clearSignedInDevices();
        clearKiloPassQueries();
        if (sameViewer && currentViewerId !== null) {
          // The same viewer keeps its key, so bump the reset to isolate the next reads.
          const nextReset = bumpIdentityReset();
          clearWebhookTriggerQueries({
            viewerId: currentViewerId,
            viewerSession,
            identityReset: nextReset,
          });
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: currentViewerId, reset: nextReset },
          });
        } else if (currentViewerId !== null) {
          // Preserve queries already created for the replacement viewer during this commit.
          clearWebhookTriggerQueries({
            viewerId: currentViewerId,
            viewerSession,
            identityReset: identityResetRef.current,
          });
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: currentViewerId, reset: identityResetRef.current },
          });
        } else if (previousViewerId === null) {
          // Both sessions lack a resolved viewer; bump the reset so no null-viewer cache survives.
          const nextReset = bumpIdentityReset();
          clearWebhookTriggerQueries({
            viewerId: '',
            viewerSession,
            identityReset: nextReset,
          });
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: null, reset: nextReset },
          });
        } else {
          // The replacement viewer has not resolved yet; preserve only its pending scope.
          clearWebhookTriggerQueries({
            viewerId: '',
            viewerSession,
            identityReset: identityResetRef.current,
          });
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: null, reset: identityResetRef.current },
          });
        }
        if (currentViewerId !== null) {
          lastSignedInViewerIdRef.current = currentViewerId;
          pendingSessionReplacementRef.current = null;
        } else {
          pendingSessionReplacementRef.current = { previousViewerId };
        }
      } else if (currentViewerId !== null) {
        const pending = pendingSessionReplacementRef.current;
        if (pending !== null) {
          pendingSessionReplacementRef.current = null;
          if (pending.previousViewerId === currentViewerId) {
            const nextReset = bumpIdentityReset();
            clearAgentProfileQueries(queryClient, {
              keep: { viewer: currentViewerId, reset: nextReset },
            });
          }
        }
        lastSignedInViewerIdRef.current = currentViewerId;
      }
      // Track the session even before its viewer resolves so a later replacement never skips
      // clearing session-scoped caches.
      lastSignedInViewerSessionRef.current = viewerSession;
    }
    if (previous !== undefined && previous !== viewerSession) {
      invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
    }
  }, [
    viewerSession,
    viewerUser?.id,
    queryClient,
    clearSignedInDevices,
    clearKiloPassQueries,
    clearWebhookTriggerQueries,
    bumpIdentityReset,
  ]);

  useEffect(() => {
    if (
      lastViewerUserRef.current !== null &&
      (lastViewerUserRef.current.identityReset !== identityReset ||
        lastViewerUserRef.current.viewerSession !== viewerSession)
    ) {
      lastViewerUserRef.current = null;
    }
    if (!enabled || signedIn === null || (check !== undefined && check.kind !== 'signed_in')) {
      lastViewerUserRef.current = null;
      return;
    }
    if (viewerSession === null) return;
    if (resolvedBundledViewer !== undefined) {
      lastViewerUserRef.current = { user: resolvedBundledViewer, identityReset, viewerSession };
      return;
    }
    if (viewerAttempt === null) return;
    if (viewer.data !== undefined) {
      lastViewerUserRef.current =
        viewer.data === null ? null : { user: viewer.data, identityReset, viewerSession };
    } else if (viewerSettled) {
      lastViewerUserRef.current = null;
    }
  }, [
    enabled,
    signedIn,
    check,
    resolvedBundledViewer,
    viewer.data,
    viewerAttempt,
    viewerSettled,
    identityReset,
    viewerSession,
  ]);

  useEffect(() => {
    if (!enabled || data === undefined) return;
    if (data.check.kind === 'signed_in' && !viewerSettled) return;
    retireSeededUser();
  }, [enabled, data, viewerSettled, retireSeededUser]);

  const value: UtsBrowserStatus = {
    status:
      signedIn !== null
        ? 'authenticated'
        : check?.kind === 'signed_out'
          ? 'unauthenticated'
          : 'loading',
    family: signedIn?.family ?? null,
    isNewUser: signedIn?.isNewUser === true,
    viewerAttempt,
    checkSettled: data !== undefined,
    seedRetired,
    viewerRetained: check?.kind === 'signed_in',
    identityReset,
    viewerSession,
    viewerUser,
  };
  // One stable value per outcome, so identity consumers re-render only when it changes.
  const viewerState = useMemo<BrowserViewerState>(
    () =>
      viewerUser
        ? { kind: 'resolved', user: viewerUser }
        : viewerSettled
          ? { kind: 'unavailable' }
          : { kind: 'waiting' },
    [viewerUser, viewerSettled]
  );

  return (
    <BrowserSessionModeContext.Provider value={mode}>
      <UtsBrowserStatusContext.Provider value={value}>
        {check?.kind === 'unavailable' && (
          <div
            role="status"
            className="bg-muted text-foreground flex items-center justify-center gap-3 px-4 py-2 text-sm"
          >
            <span>We couldn&apos;t check your sign-in. Nothing was signed out.</span>
            <button type="button" className="underline" onClick={() => void refetch()}>
              Try again
            </button>
          </div>
        )}
        {viewerState.kind === 'unavailable' && (
          <div
            role="status"
            className="bg-muted text-foreground flex items-center justify-center gap-3 px-4 py-2 text-sm"
          >
            <span>We couldn&apos;t load your account. Nothing was signed out.</span>
            <button
              type="button"
              className="underline"
              onClick={() => void (viewer.isError ? viewer.refetch() : refetch())}
            >
              Try again
            </button>
          </div>
        )}
        <UtsBrowserViewerContext.Provider value={viewerState}>
          {children}
        </UtsBrowserViewerContext.Provider>
      </UtsBrowserStatusContext.Provider>
    </BrowserSessionModeContext.Provider>
  );
}
