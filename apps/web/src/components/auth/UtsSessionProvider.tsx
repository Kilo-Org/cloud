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
import { useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import { useUser } from '@/hooks/useUser';
import type { ClientUser } from '@/lib/user/client-user';
import {
  BrowserSessionModeContext,
  isPeerSignOutNotice,
  retryAfterSeconds,
} from '@/lib/auth/browser-sign-out';
import { invalidateSidebarAccessQueries } from '@/lib/sidebar-access-queries';
import { signedInDevicesRootQueryKey } from '@/lib/auth/signed-in-devices-query';
import {
  clearAgentProfileQueries,
  isAgentProfileQueryKey,
} from '@/lib/cloud-agent/profile-query-cache';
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

function matchesQueryKey(queryKey: readonly unknown[], key: readonly unknown[]): boolean {
  return queryKey.length === key.length && queryKey.every((part, index) => part === key[index]);
}

function isSidebarAccessQueryKey(queryKey: readonly unknown[]): boolean {
  return (
    (queryKey[0] === 'userExports' || queryKey[0] === 'kfactory') && queryKey[1] === 'uiAccess'
  );
}

/**
 * Cancel and remove every cached query except the session check itself and the sidebar access
 * entries, which stay invalidated so the next signed-in mount reads fresh access.
 */
function clearNonSessionQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  options?: { preserveAgentProfiles?: boolean; preserveViewerAttempt?: string | null }
): void {
  const preserveAgentProfiles = options?.preserveAgentProfiles === true;
  const preserveViewerAttempt = options?.preserveViewerAttempt ?? null;
  const predicate = (query: Query) =>
    !matchesQueryKey(query.queryKey, QUERY_KEY) &&
    !isSidebarAccessQueryKey(query.queryKey) &&
    !(preserveAgentProfiles && isAgentProfileQueryKey(query.queryKey)) &&
    !(
      preserveViewerAttempt !== null &&
      matchesQueryKey(query.queryKey, ['user', 'browser-session', preserveViewerAttempt])
    );
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
}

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
  const check = data?.check;
  const [seedRetired, setSeedRetired] = useState(false);
  const [identityReset, setIdentityReset] = useState(0);
  const identityResetRef = useRef(0);
  const [sessionEnded, setSessionEnded] = useState(false);
  const checkRef = useRef<BrowserSessionCheck | undefined>(undefined);
  const hadSessionRef = useRef<boolean | null>(null);
  const lastSignedInUserIdRef = useRef<string | null>(null);
  const seededUser = queryClient.getQueryData<ClientUser | null>(['user']);
  if (hadSessionRef.current === null) {
    hadSessionRef.current = seededUser != null;
  } else if (seededUser != null) {
    // A seed written after mount (for example by a child during its first render) still
    // records that this page started with a session.
    hadSessionRef.current = true;
  }
  if (lastSignedInUserIdRef.current === null && seededUser != null) {
    lastSignedInUserIdRef.current = seededUser.id;
  }
  const lastViewerUserRef = useRef<{
    user: ClientUser;
    identityReset: number;
    viewerSession: string;
  } | null>(null);

  useEffect(() => {
    checkRef.current = check;
    if (check?.kind === 'signed_in' || (check?.kind === 'unavailable' && check.signedIn !== null)) {
      hadSessionRef.current = true;
    }
  }, [check]);

  const hasSessionEvidence = useCallback(
    () =>
      hadSessionRef.current === true ||
      queryClient.getQueryData<ClientUser | null>(['user']) != null ||
      checkRef.current?.kind === 'signed_in' ||
      (checkRef.current?.kind === 'unavailable' && checkRef.current.signedIn !== null),
    [queryClient]
  );

  const endSession = useCallback(() => {
    setSessionEnded(true);
    // The analytics provider unmounts with the page tree, so clear the persisted identity here
    // before another browser user can inherit it.
    try {
      const analytics: typeof window.posthog | undefined = window.posthog;
      if (analytics?.__loaded) analytics.reset();
    } catch {
      // Analytics is best-effort; the signed-out boundary still replaces the page.
    }
  }, []);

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

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      // Replace the page immediately before the refetch settles: a peer sign-out must drop
      // cached page data and replace the mounted tree even if the session check later returns
      // 503 or fails offline. A tab that never showed a session stays as is.
      if (hasSessionEvidence()) {
        clearNonSessionQueries(queryClient);
        endSession();
      }
      clearSignedInDevices();
      clearAgentProfileQueries(queryClient);
      clearKiloPassQueries();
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
        // Re-key profile queries so mounted observers cannot keep rendering the previous view.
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
    clearKiloPassQueries,
    bumpIdentityReset,
    hasSessionEvidence,
    endSession,
  ]);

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
      if (hasSessionEvidence()) {
        clearNonSessionQueries(queryClient);
        endSession();
      }
      invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
      clearSignedInDevices();
      clearAgentProfileQueries(queryClient);
      clearKiloPassQueries();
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
    hasSessionEvidence,
    endSession,
  ]);

  useEffect(() => {
    const id = viewerUser?.id ?? null;
    if (id === null) return;
    const previousId = lastSignedInUserIdRef.current;
    if (previousId !== null && previousId !== id) {
      clearSignedInDevices();
      clearKiloPassQueries();
      clearNonSessionQueries(queryClient, {
        preserveAgentProfiles: true,
        preserveViewerAttempt: viewerAttempt,
      });
      clearAgentProfileQueries(queryClient, {
        keep: { viewer: id, reset: identityResetRef.current },
      });
      endSession();
    }
    lastSignedInUserIdRef.current = id;
  }, [
    viewerUser?.id,
    viewerAttempt,
    queryClient,
    clearSignedInDevices,
    clearKiloPassQueries,
    endSession,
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
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: currentViewerId, reset: nextReset },
          });
        } else if (currentViewerId !== null) {
          // Preserve queries already created for the replacement viewer during this commit.
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: currentViewerId, reset: identityResetRef.current },
          });
        } else if (previousViewerId === null) {
          // Both sessions lack a resolved viewer; bump the reset so no null-viewer cache survives.
          const nextReset = bumpIdentityReset();
          clearAgentProfileQueries(queryClient, {
            keep: { viewer: null, reset: nextReset },
          });
        } else {
          // The replacement viewer has not resolved yet; preserve only its pending scope.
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
    bumpIdentityReset,
  ]);

  useEffect(() => {
    if (!enabled || pendingSessionReplacementRef.current === null) return;
    if (!viewerSettled || viewerUser !== undefined) return;
    pendingSessionReplacementRef.current = null;
    clearNonSessionQueries(queryClient);
    endSession();
  }, [enabled, viewerSettled, viewerUser, queryClient, endSession]);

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
    sessionEnded,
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
        {!sessionEnded && check?.kind === 'unavailable' && (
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
        {!sessionEnded && viewerState.kind === 'unavailable' && (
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
