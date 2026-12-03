/* eslint-disable max-lines -- sign-out teardown ordering, stale sign-in fencing, and the consent-outcome clear are kept together with the provider mount */
import { z } from 'zod';
import { onlineManager } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {
  captureEvent,
  discardPostHog,
  flushLastPostHogEvent,
  LOGOUT_EVENT,
} from '@/lib/analytics/posthog';
import { clearChatsForSignOut, releaseChatsForAccountSwitch } from '@/lib/chat/sign-out';
import { forgetRemoteMcp } from '@/lib/chat/remote-mcp';
import { clearRemoteMcpServers } from '@/lib/chat/remote-mcp-store';
import { clearPendingConsentOutcome } from '@/lib/consent';
import { resetAppsFlyerState, trackEvent } from '@/lib/appsflyer';
import {
  clearAccountBoundPendingDeepLink,
  getPendingDeepLinkSnapshot,
  setCurrentDeepLinkUserId,
  setPendingDeepLink,
} from '@/lib/deep-link-launch';
import { resolveIncomingUrl } from '@kilocode/app-shared/universal-links';
import { writeSignedOutSnapshotAndEnd } from '@/lib/glanceable/cleanup';
import { pauseActivityUpserts } from '@/lib/glanceable/token-mutation-queue';
import { retireSignedOutDelivery } from '@/lib/auth/managed-delivery-retirement';
import { deleteAccountMetadata } from '@/lib/auth/account-metadata-write';
import { runLogoutCleanup, unregisterActivityTokensAndTombstone } from '@/lib/auth/logout-cleanup';
import { queryClient } from '@/lib/query-client';
import { setTrpcUnauthorizedHandler } from '@/lib/auth/trpc-unauthorized';
import { exchangeLegacyToken } from '@/lib/auth/exchange-legacy-token';
import { bumpAuthEpoch, currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  IOS_BEARER_SECURE_STORE_OPTIONS,
  performRefresh,
  persistSignInCredentialsAtEpoch,
  REFRESH_MARGIN_MS,
  withRecordedRefusal,
  writeCredentials,
} from '@/lib/auth/credentials';
import { readLegacyOwnership } from '@/lib/auth/legacy-retirement';
import {
  getManagedAuthOwner,
  type ManagedAuthOwner,
  setManagedAuthOwner,
} from '@/lib/auth/managed-owner';
import {
  clearActiveToken,
  getActiveToken,
  hasReconnectLegacyOwner,
  isSignOutTeardownActive,
  setActiveToken,
  setSignOutTeardownActive,
} from '@/lib/auth/token-owner';
import { readStoredValueWithRetry } from '@/lib/auth/secure-store-read';
import {
  deleteStoredValue,
  deleteStoredValueWithRetry,
  readStoredValue,
  readStoredValueSafe,
} from '@/lib/auth/secure-store-value';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { mobileUtsConfig } from '@/lib/auth/uts-config';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { resumeLegacyCredentialCleanup } from '@/lib/auth/uts-grant-store';
import { resumeDeliveryCleanup } from '@/lib/auth/resume-delivery-cleanup';
import { type GrantRestore, type MobileUtsSession } from '@/lib/auth/uts-session';
import { type AuthSignOutCause, reportAuthBranch } from '@/lib/auth/sign-out-telemetry';
import { chainSave } from '@/lib/hooks/save-chain';
import {
  isProtectedDataAvailable,
  subscribeToProtectedDataAvailable,
  whenProtectedDataAvailable,
} from '@/lib/protected-data';
import { clearAgentModelPreference } from '@/lib/hooks/use-persisted-agent-model';
import { clearCollapsedConnectCtasPreference } from '@/lib/hooks/use-collapsed-connect-ctas-preference';
import { clearCondenseToolCallsPreference } from '@/lib/hooks/use-condense-tool-calls-preference';
import { clearEnvironmentChoices } from '@/lib/hooks/environment-choice';
import { clearRunOnDestinationPreference } from '@/lib/hooks/use-persisted-run-on-destination';
import { clearKeepScreenOnPreference } from '@/lib/hooks/use-keep-screen-on-preference';
import { clearLiveActivityPreference } from '@/lib/hooks/use-live-activity-preference';
import { clearTrackingPromptDismissed } from '@/lib/hooks/use-tracking-permission-prompt';
import { clearPrReviewFooterPreference } from '@/lib/hooks/use-pr-review-footer-preference';
import { clearReasoningPreference } from '@/lib/hooks/use-reasoning-preference';
import { clearHideThinkingPreference } from '@/lib/hooks/use-hide-thinking-preference';
import {
  clearSessionScopedState,
  clearSystemSearchIndexOnSignedOutLaunch,
} from '@/lib/auth/session-scoped-state';
import { retireLoginAttempt } from '@/lib/login-draft';
import { takeAccountIndependentLaunchUrl } from '@/lib/native-launcher-surfaces';
import { resetPurchaseErrorToastDedup } from '@/lib/credits/use-store-credit-purchase';
import {
  isSignOutActive,
  setSignOutActive,
  subscribeSignOutActive,
} from '@/lib/auth/sign-out-state';
import { setBlockedAccountExplanation } from '@/lib/auth/blocked-account-state';
import { raiseBlockedAccountExplanationFromRefresh } from '@/lib/auth/blocked-account-raise';
import { clearCacheScopeForSignOut, readCachedUserId } from '@/lib/persist/read-cache';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
import { clearToolSummaryTranslationMemoryForSignOut } from '@/lib/tool-summary-translation/tool-summary-translation-runtime';
import { clearSessionAttentionForSignOut } from '@/lib/session-attention';
import { clearRecentPrs } from '@/lib/pr-review/recent-prs';
import { clearViewedFiles } from '@/lib/pr-review/viewed-files';
import {
  ACTIVE_USER_ID_KEY,
  ATTEST_KEY_ID_KEY,
  AUTH_TOKEN_KEY,
  CHAT_BACKENDS_KEY,
  LEGACY_EXCHANGE_DONE_KEY,
  LIVE_SESSION_FILTERS_KEY,
  NOTIFICATION_PROMPT_SEEN_KEY,
  ORGANIZATION_PERSONAL_STORAGE_KEY,
  ORGANIZATION_STORAGE_KEY,
  PENDING_DEEP_LINK_KEY,
  PICKER_LAUNCH_CONTEXT_KEY,
  PICKER_RESTORE_RECORD_KEY,
  REFRESH_TOKEN_KEY,
  SESSION_FILTERS_KEY,
  TOKEN_EXPIRES_AT_KEY,
} from '@/lib/storage-keys';
import { clearTelemetryDecision } from '@/lib/telemetry/controller';
import { clearSentryUser } from '@/lib/sentry-context';
import { purgePostHogPersistence } from '@/lib/telemetry/posthog-storage';
import { AppState, Platform } from 'react-native';
import {
  beginAuthenticatedOwner,
  getAuthenticatedOwner,
  markRestoredAuthenticatedOwner,
} from '@/lib/context-scope';

// Pre-load tokens at module level so they're available before React mounts.
// The raw throwing read is deliberate: a rejection here must reach the
// bootstrap read below, not settle as "nothing stored", so the retry helper —
// not this preload — owns the failure outcome (it reports the exhausted read at
// warning level with the stable read fingerprint).
const rawPreloadedAuthToken = MOBILE_USES_UTS
  ? Promise.resolve(null)
  : readStoredValue(AUTH_TOKEN_KEY);
async function preloadAllowedLegacyToken(): Promise<string | null> {
  const token = await rawPreloadedAuthToken;
  return token && (await readLegacyOwnership()) === 'retired' ? null : token;
}
// oxlint-disable-next-line unicorn/prefer-top-level-await -- awaiting SecureStore at module load would block app startup
export const preloadedAuthToken = preloadAllowedLegacyToken();
const preloadedRefreshToken = MOBILE_USES_UTS
  ? Promise.resolve(null)
  : readStoredValue(REFRESH_TOKEN_KEY);
let authPreloadAvailable = true;
// A keychain failure at process start rejects these before any consumer can
// await them, and the runtime would report that as an unhandled rejection
// before AuthProvider even mounts. Observe it here; the bootstrap read below
// still awaits the same promise as its first attempt, and it — not this
// observer — decides whether the session can be restored.
async function observePreloadRejection(preload: Promise<string | null>): Promise<void> {
  try {
    await preload;
  } catch {
    // Observed only. The bootstrap read owns the outcome.
  }
}
void observePreloadRejection(preloadedAuthToken);
void observePreloadRejection(preloadedRefreshToken);

/** The account a sign-out owes delivery cleanup for: the signed-in one, or an offline start's. */
function retiringAccountOf(owner: ManagedAuthOwner): string | undefined {
  if (owner.kind === 'account') {
    return owner.userId;
  }
  return owner.kind === 'unresolved' ? getAuthenticatedOwner().offlineUserId : undefined;
}

const jwtPayloadSchema = z.object({ kiloUserId: z.string().optional() });

/**
 * Best-effort read of the signed-in user id from a Kilo bearer token. The
 * token is a JWT whose payload carries `kiloUserId` (see `generateApiToken`
 * in apps/web/src/lib/auth/kilo-token-signing.ts). Decode-only: the server already accepted
 * the token, so the id is read without verifying the signature (the app has
 * no signing secret). Returns null for a non-JWT or malformed token so a
 * decode failure can never break sign-in.
 */
function readUserIdFromToken(token: string): string | null {
  try {
    const segments = token.split('.');
    if (segments.length !== 3) {
      return null;
    }
    const payloadSegment = segments[1];
    if (payloadSegment === undefined) {
      return null;
    }
    const base64 = payloadSegment.replaceAll('-', '+').replaceAll('_', '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const parsed = jwtPayloadSchema.safeParse(JSON.parse(atob(padded)));
    return parsed.success && parsed.data.kiloUserId ? parsed.data.kiloUserId : null;
  } catch {
    return null;
  }
}

type SignOut = (ended?: boolean, cause?: AuthSignOutCause, epoch?: number) => Promise<void>;

type AuthContextValue = {
  token: string | undefined;
  utsUserId: string | undefined;
  isLoading: boolean;
  offlineUtsUserId?: string;
  sessionEnded: boolean;
  /** Reactive snapshot of the auth epoch; bumps when sign-in or sign-out
   *  advances it, so subscribers (e.g. the read-cache mount) can resubscribe. */
  authEpoch: number;
  /** Reactive view of the shared sign-out flag (`@/lib/auth/sign-out-state`):
   *  true from the synchronous start of sign-out until a sign-in's credential
   *  publication succeeds. The read-cache mount refuses to subscribe while it
   *  is set, and the persister fence reads the same flag at write time. */
  isSigningOut: boolean;
  /** True when every retried startup credential read still failed. The stored
   *  session is NOT known to be gone, so bootstrap shows a retryable error
   *  surface instead of presenting the person as signed out. */
  restoreFailed: boolean;
  /** Re-runs the startup credential read, holding the restore-error surface
   *  until the fresh reads resolve. */
  retryRestore: () => void;
  /** True when this install still holds a legacy credential that predates the
   *  hosted move. It is detected, never sent; the login surface offers a
   *  one-tap hosted reconnect instead of a session. */
  reconnectRequired: boolean;
  signIn: (token: string, refreshToken?: string, expiresIn?: number) => Promise<void>;
  signInWithUts: (signal: AbortSignal) => Promise<void>;
  reconnectWithUts: (signal: AbortSignal) => Promise<void>;
  signOut: SignOut;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

type SignInCredential =
  | {
      kind: 'legacy';
      token: string;
      refreshToken: string | undefined;
      expiresIn: number | undefined;
    }
  | { kind: 'uts'; session: MobileUtsSession; epoch: number; signal: AbortSignal };

export function AuthProvider({ children }: { readonly children: ReactNode }) {
  const [token, setToken] = useState<string | undefined>();
  const [utsUserId, setUtsUserId] = useState<string | undefined>();
  const [offlineUtsUserId, setOfflineUtsUserId] = useState<string | undefined>();
  const [isLoading, setIsLoading] = useState(true);
  const [sessionEnded, setSessionEnded] = useState(false);
  // Set only when the bounded retry read gave up: the credentials could not be
  // read, which is not the same as there being none.
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [reconnectRequired, setReconnectRequired] = useState(false);
  // Reactive snapshot of the module auth epoch, advanced synchronously at the
  // start of sign-in and sign-out so a subscriber can resubscribe on the bump.
  const [authEpoch, setAuthEpoch] = useState(() => currentAuthEpoch());
  const isSigningOut = useSyncExternalStore(subscribeSignOutActive, isSignOutActive);
  const isSignedOutReference = useRef(false);
  const restoreSequence = useRef(0);

  // Declared outside the mount effect so the restore-error screen's Retry can
  // re-run the exact same bootstrap. `preload` is passed only on the first
  // run: a retry must never reuse the module-scope promise that already
  // rejected, and re-awaiting a resolved one would answer from a stale read.
  const load = useCallback(
    async (preload?: {
      readonly token: Promise<string | null>;
      readonly refresh: Promise<string | null>;
    }) => {
      restoreSequence.current += 1;
      const sequence = restoreSequence.current;
      // A push or a background task can launch the app while the device is
      // locked, and the keychain then refuses every read. That is not an
      // unreadable session: hold the loading state until unlock, and read
      // afresh instead of awaiting the preloads the lock refused.
      let firstAttempt = preload;
      if (!isProtectedDataAvailable()) {
        await whenProtectedDataAvailable();
        firstAttempt = undefined;
      }
      // Capture the epoch before any asynchronous read: every later check —
      // including the catch below — fences against this moment, so a sign-out
      // or newer sign-in during bootstrap can never be followed by the
      // preloaded token being restored into React state or the token owner.
      let epoch = currentAuthEpoch();
      let lockedDuringRead = false;
      try {
        if (MOBILE_USES_UTS) {
          if (sequence !== restoreSequence.current) {
            return;
          }
          // A provider can remount while a prior form's nonabortable commit is
          // writing. Wait for the transition to settle before taking its epoch.
          const restore = await chainSave('auth-transition', async () => {
            const store = await import('@/lib/auth/uts-session');
            await resumeLegacyCredentialCleanup();
            return { store, epoch: currentAuthEpoch() };
          });
          epoch = restore.epoch;
          const isRestoreCurrent = () =>
            sequence === restoreSequence.current &&
            isCurrentAuthEpoch(restore.epoch) &&
            !isSignedOutReference.current &&
            !isSignOutActive();
          if (!isRestoreCurrent()) {
            return;
          }
          let result: GrantRestore = { kind: 'retired' };
          let ended = false;
          try {
            result = await restore.store.restoreMobileGrant(restore.epoch, isRestoreCurrent);
          } catch (error) {
            if (
              !(error instanceof MobileUtsError) ||
              (error.code !== 'invalid_grant' && error.code !== 'invalid_scope')
            ) {
              throw error;
            }
            ended = true;
          }
          if (!isRestoreCurrent()) {
            return;
          }
          if (result.kind === 'superseded') {
            return;
          }
          if (result.kind === 'grant') {
            const { session } = result;
            restore.store.publishMobileGrant(session, restore.epoch);
            await chainSave('auth-transition', async () => {
              if (isRestoreCurrent()) {
                await resumeDeliveryCleanup({
                  epoch: restore.epoch,
                  userId: session.subject.userId,
                  getToken: () => restore.store.mobileDeliveryRetirementToken(restore.epoch),
                  lookups: true,
                });
              }
            });
            if (!isRestoreCurrent()) {
              return;
            }
          }
          if (result.kind !== 'absent') {
            clearActiveToken();
            setToken(undefined);
            setReconnectRequired(false);
            setRestoreFailed(false);
            setSessionEnded(ended);
            setAuthEpoch(restore.epoch);
            if (result.kind === 'grant') {
              setOfflineUtsUserId(undefined);
              markRestoredAuthenticatedOwner();
              setCurrentDeepLinkUserId(result.session.subject.userId);
              setManagedAuthOwner({
                kind: 'account',
                userId: result.session.subject.userId,
                epoch: restore.epoch,
              });
              setUtsUserId(result.session.subject.userId);
            } else if (result.kind === 'offline') {
              setManagedAuthOwner({ kind: 'unresolved' });
              markRestoredAuthenticatedOwner(result.userId);
              setCurrentDeepLinkUserId(null);
              setUtsUserId(undefined);
              setOfflineUtsUserId(result.userId);
            } else {
              beginAuthenticatedOwner();
              clearSystemSearchIndexOnSignedOutLaunch();
              setManagedAuthOwner({ kind: 'signedOut' });
              setCurrentDeepLinkUserId(null);
              setUtsUserId(undefined);
              setOfflineUtsUserId(undefined);
            }
            return;
          }
          if (!isProtectedDataAvailable()) {
            throw new MobileUtsError('stored_grant_unavailable');
          }
          // In hosted mode the module preload is intentionally empty. Read
          // the incumbent only after the managed store proved it was absent.
          firstAttempt = undefined;
        }
        let stored = await readStoredValueWithRetry(AUTH_TOKEN_KEY, undefined, firstAttempt?.token);
        if (!MOBILE_USES_UTS && stored) {
          const ownership = await readLegacyOwnership();
          if (ownership === 'retired') {
            stored = null;
          } else if (ownership === 'retiring') {
            void (async () => {
              try {
                await chainSave('auth-transition', async () => {
                  if ((await readLegacyOwnership()) === 'retiring') {
                    const { retireMobileGrant } = await import('@/lib/auth/uts-session');
                    await retireMobileGrant(true);
                  }
                });
              } catch {
                // The pending revocation remains available to retry on the next launch.
              }
            })();
          }
        }
        const storedRefresh = MOBILE_USES_UTS
          ? null
          : await readStoredValueWithRetry(REFRESH_TOKEN_KEY, undefined, firstAttempt?.refresh);
        if (
          MOBILE_USES_UTS &&
          (sequence !== restoreSequence.current || !isCurrentAuthEpoch(epoch) || isSignOutActive())
        ) {
          return;
        }
        // The credential state is now known — a stored session restores below,
        // or genuinely none exists and login is the correct destination. Clear
        // a settled restore error here, not in `retryRestore`: a retry holds
        // the error surface until this point (success moves past it, failure
        // re-settles it in the catch), so the surface never blanks mid-retry.
        setRestoreFailed(false);

        if (stored && MOBILE_USES_UTS) {
          // A stored legacy credential from before the hosted move is not a
          // session: the bearer is never sent. Hold it as the reconnect marker
          // and let the login surface offer the one-tap hosted reconnect.
          if (
            !isCurrentAuthEpoch(epoch) ||
            isSignedOutReference.current ||
            isSignOutActive() ||
            sequence !== restoreSequence.current
          ) {
            return;
          }
          setActiveToken(stored, null);
          setOfflineUtsUserId(undefined);
          setManagedAuthOwner({ kind: 'unresolved' });
          setReconnectRequired(true);
          setToken(undefined);
        } else if (stored) {
          // Legacy exchange: if we have a token but no refresh token, upgrade once.
          if (!storedRefresh) {
            const pair = await exchangeLegacyToken();
            // The same teardown window the fence below covers: a sign-out that
            // began while the exchange was in flight has not bumped the epoch
            // yet, so the exchange's own epoch checks pass — the sign-out flag
            // must stop this publish, exactly like the one below.
            if (
              pair &&
              isCurrentAuthEpoch(epoch) &&
              !isSignedOutReference.current &&
              !isSignOutActive()
            ) {
              markRestoredAuthenticatedOwner();
              setToken(pair.token);
              setCurrentDeepLinkUserId(readUserIdFromToken(pair.token));
              setIsLoading(false);
              return;
            }
          }

          // The session moved while the preload or legacy exchange was in
          // flight: never resurrect the preloaded token.
          if (!isCurrentAuthEpoch(epoch)) {
            return;
          }

          const expiresAtStr = await readStoredValueWithRetry(TOKEN_EXPIRES_AT_KEY);

          // Fence the asynchronous expiry read: a sign-out or newer sign-in
          // during the reads owns the session, so the stale snapshot must not
          // be republished and nothing may be surfaced for the torn-down
          // session.
          const currentStored = await readStoredValueWithRetry(AUTH_TOKEN_KEY);
          // A sign-out teardown closes the epoch fence only at its bump, which
          // waits for the remote cleanup — so inside the teardown window the
          // epoch is still current while the sign-out flag is already set. The
          // flag is the fence for that window, exactly as in the catch below:
          // without it a success landing mid-teardown republishes the stored
          // credentials (owner, React state, deep-link binding) that sign-out
          // is tearing down.
          // The sign-out flag is module-scoped, so a provider remount starts
          // with a fresh ref while the teardown is still before its own fence:
          // both must stop this publish, or the remounted tree stays signed in
          // after the teardown finishes.
          if (!isCurrentAuthEpoch(epoch) || isSignedOutReference.current || isSignOutActive()) {
            return;
          }
          if (sequence !== restoreSequence.current) {
            return;
          }
          // A same-session refresh replaced the stored pair while the reads
          // were in flight. The preloaded snapshot is stale, but the session
          // is alive: publish the winner the refresh already put in the owner,
          // or the provider ends bootstrap with no token and sends a
          // signed-in user to the login screen.
          if (currentStored !== stored) {
            const published = getActiveToken()?.token ?? currentStored ?? undefined;
            if (published) {
              markRestoredAuthenticatedOwner();
            }
            setToken(published);
            setCurrentDeepLinkUserId(published ? readUserIdFromToken(published) : null);
            return;
          }
          markRestoredAuthenticatedOwner();
          setActiveToken(stored, expiresAtStr ? Number(expiresAtStr) : null);
          setToken(stored);
          setCurrentDeepLinkUserId(readUserIdFromToken(stored));
        } else if (isCurrentAuthEpoch(epoch) && !isSignOutActive()) {
          if (MOBILE_USES_UTS) {
            setManagedAuthOwner({ kind: 'signedOut' });
            clearActiveToken();
            setOfflineUtsUserId(undefined);
            setToken(undefined);
            setReconnectRequired(false);
          }
          // A launch that positively restored no session owns the index: the
          // sign-out teardown's clear is fire-and-forget and the process can
          // be killed before it lands, so a failure there would leave the
          // previous account's titles searchable for the whole signed-out
          // window with nothing to retry it. Re-run the idempotent clear; the
          // index sync is gated off while signed out, and the next sign-in
          // re-indexes its own account from its own cache. A sign-out or
          // sign-in in flight owns the index instead and fires its own clear,
          // so the epoch and sign-out fences hold here as for every other
          // publish in this bootstrap.
          // The clear of the launcher surfaces also drops the Quick Action URL
          // a cold start parks natively, and the sign-in path is that URL's
          // only staging reader. Take the destination that names no account
          // first and stage it for the sign-in that follows, so a tap on the
          // New agent action while signed out still lands where it points; the
          // same take drops an account-bound URL the clear would have dropped.
          const parkedLaunchUrl = takeAccountIndependentLaunchUrl();
          const parkedLaunchHref =
            parkedLaunchUrl === null ? null : resolveIncomingUrl(parkedLaunchUrl);
          if (parkedLaunchHref !== null && getPendingDeepLinkSnapshot() === null) {
            setPendingDeepLink(parkedLaunchHref, 'universal-link');
          }
          clearSystemSearchIndexOnSignedOutLaunch();
          // The account is now known to be none: a system-search destination
          // captured before this point is not this process's to open, so the
          // settle drops it instead of holding it for whoever signs in next.
          setCurrentDeepLinkUserId(null);
        }
      } catch {
        if (MOBILE_USES_UTS && sequence !== restoreSequence.current) {
          return;
        }
        if (isProtectedDataAvailable()) {
          // Every read exhausted its retries. The session is not known to be
          // gone, so NEVER fall through to the signed-out path and never set a
          // token here: surface a retryable error and let the person retry or
          // sign out explicitly.
          // But never resurrect the surface over a transition that began while
          // this load was in flight. A sign-out's escape hatch already cleared
          // it synchronously (and the dedupe makes a second sign-out a no-op,
          // so a resurrected flag would dead-end the hatch on the login route);
          // a newer sign-in moved the epoch and owns the tree.
          if (!isSignedOutReference.current && isCurrentAuthEpoch(epoch)) {
            setRestoreFailed(true);
          }
        } else {
          // The device locked while the reads ran: read again after unlock.
          lockedDuringRead = true;
        }
      } finally {
        if (!lockedDuringRead && (!MOBILE_USES_UTS || sequence === restoreSequence.current)) {
          setIsLoading(false);
        }
      }
      if (lockedDuringRead) {
        await load();
      }
    },
    []
  );

  useEffect(() => {
    // Android can recreate the activity without restarting JavaScript. Later provider mounts
    // and root-boundary Retry remounts must read current credentials rather than the snapshot
    // from before sign-in or a credential change.
    const preload = authPreloadAvailable
      ? { token: rawPreloadedAuthToken, refresh: preloadedRefreshToken }
      : undefined;
    authPreloadAvailable = false;
    void load(preload);
    return () => {
      restoreSequence.current += 1;
    };
  }, [load]);

  const retryRestore = useCallback(() => {
    // Hold the settled error surface for the whole retry: `restoreFailed`
    // stays true until `load()`'s primary reads resolve, so this surface
    // stays mounted instead of blanking behind the loading gate (the native
    // splash never returns once startup finished).
    setIsLoading(true);
    void load();
  }, [load]);

  const publishSignIn = useCallback(async (credential: SignInCredential) => {
    // The ENTIRE sign-in body runs inside the FIFO auth-transition queue, so
    // a sign-in queued behind an in-flight sign-out lands only after the
    // full teardown, and a sign-out queued behind a sign-in signs that new
    // session out (documented, correct FIFO semantics).
    const utsStore = credential.kind === 'uts' ? await import('@/lib/auth/uts-session') : null;
    await chainSave('auth-transition', async () => {
      let restoreUtsFences: (() => void) | undefined = undefined;
      try {
        if (
          credential.kind === 'uts' &&
          (credential.signal.aborted ||
            !isCurrentAuthEpoch(credential.epoch) ||
            hasReconnectLegacyOwner())
        ) {
          throw new MobileUtsError('superseded');
        }
        if (credential.kind === 'uts' && utsStore) {
          const previousTeardown = isSignOutTeardownActive();
          const previousSignOut = isSignOutActive();
          restoreUtsFences = () => {
            setSignOutTeardownActive(previousTeardown);
            setSignOutActive(previousSignOut);
          };
          setSignOutTeardownActive(true);
          setSignOutActive(true);
          await utsStore.persistMobileGrant(credential.session, credential.signal, async () => {
            await deleteAccountMetadata(ACTIVE_USER_ID_KEY);
            await deleteAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY);
            await deleteAccountMetadata(CHAT_BACKENDS_KEY);
            await Promise.allSettled([releaseChatsForAccountSwitch()]);
          });
        }
        // Close admission before publishing the pending generation or writing credentials.
        setSignOutTeardownActive(true);
        setSignOutActive(true);
        bumpAuthEpoch();
        beginAuthenticatedOwner();
        // Blank the prior account's glanceable surface before any credential
        // persist, so a direct account switch never shows the previous account.
        writeSignedOutSnapshotAndEnd();
        // Unregister the prior account's activity tokens (Live Activity /
        // push-to-start) BEFORE persisting the new credentials, so the
        // unregister runs under the old token owner's auth. This never revokes
        // the device session or unregisters the Expo push token (logout-only).
        if (credential.kind === 'legacy') {
          await unregisterActivityTokensAndTombstone();
        }
        setAuthEpoch(currentAuthEpoch());
        setToken(undefined);
        clearActiveToken();
        // Clear behind any in-flight hint write before persisting new credentials.
        if (credential.kind === 'legacy') {
          const ownership = await readLegacyOwnership(true);
          if (ownership !== 'untouched') {
            await writeCredentials(async () => {
              await deleteStoredValue(REFRESH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
              await deleteStoredValue(AUTH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
              await deleteStoredValue(TOKEN_EXPIRES_AT_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
              const { retireMobileGrant } = await import('@/lib/auth/uts-session');
              await retireMobileGrant(true);
            });
          }
          await deleteAccountMetadata(ACTIVE_USER_ID_KEY);
          await deleteAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY);
          await deleteAccountMetadata(CHAT_BACKENDS_KEY);
          setCurrentDeepLinkUserId(readUserIdFromToken(credential.token));
        }
        const epoch = currentAuthEpoch();
        const published =
          credential.kind === 'uts' ||
          (await persistSignInCredentialsAtEpoch(credential.token, credential.refreshToken, {
            expiresIn: credential.expiresIn,
          }));
        // A sign-in superseded by a newer sign-in or sign-out while its
        // credential write was fenced must not clear the signed-out guard,
        // update React auth state, or run login side effects.
        if (!published || !isCurrentAuthEpoch(epoch)) {
          return;
        }
        // Clear the guard so a later refused refresh can sign out again.
        isSignedOutReference.current = false;
        setSessionEnded(false);
        setRestoreFailed(false);
        trackEvent('login');
        resetPurchaseErrorToastDedup();
        // A direct account switch must not keep the prior account's query
        // cache: the org list is keyed account-independently, so a stale list
        // would otherwise drive a false lost-org blank in the org fence.
        // A direct account switch must not keep the prior account's running
        // chats, which outlive any screen. A release that fails can never hold
        // up the account signing in.
        if (credential.kind === 'legacy') {
          await Promise.allSettled([releaseChatsForAccountSwitch()]);
        }
        if (credential.kind === 'uts' && utsStore) {
          // Resolve what an earlier sign-out of this account still owes before
          // this session registers anything a lookup could observe.
          utsStore.publishMobileGrant(credential.session, epoch);
          await resumeDeliveryCleanup({
            epoch,
            userId: credential.session.subject.userId,
            getToken: () => utsStore.mobileDeliveryRetirementToken(epoch),
            lookups: true,
          });
        }
        queryClient.clear();
        if (credential.kind === 'uts') {
          setOfflineUtsUserId(undefined);
          setCurrentDeepLinkUserId(credential.session.subject.userId);
          setUtsUserId(credential.session.subject.userId);
        } else {
          setToken(credential.token);
        }
        // The teardown window and the sign-out fence close only here, after
        // the new credentials are published: a request from the previous
        // session that settles between the await above and this block carries
        // its own refusal, and must not raise the blocked-account explanation
        // (or any other previous-session state) over the account just signed
        // in. React batches the same synchronous block into one render, so the
        // read-cache mount subscribes on the first new-session commit exactly
        // as before.
        setSignOutTeardownActive(false);
        // A successful sign-in is the one event that proves the block no
        // longer applies, so it clears the blocked-account explanation the
        // signed-out surface would otherwise keep showing.
        setBlockedAccountExplanation(null);
        // The sign-out fence opens so the read-cache mount can subscribe for
        // the new session, and the reactive `isSigningOut` follows the same
        // flag.
        setSignOutActive(false);
        if (credential.kind === 'uts') {
          setManagedAuthOwner({
            kind: 'account',
            userId: credential.session.subject.userId,
            epoch,
          });
        }
        restoreUtsFences = undefined;
        // A Quick Action tapped while the app was signed out parks its launch
        // URL natively, and the signed-in launcher mount is its only reader.
        // Take the account-independent destination before the teardown below
        // clears the launcher surfaces, and stage it for the account that just
        // signed in, so the tap still lands where it points. The parked URL has
        // no deadline while a captured link is live, so an occupied slot keeps
        // the destination the person actually opened.
        const parkedLaunchUrl = takeAccountIndependentLaunchUrl();
        const parkedLaunchHref =
          parkedLaunchUrl === null ? null : resolveIncomingUrl(parkedLaunchUrl);
        if (parkedLaunchHref !== null && getPendingDeepLinkSnapshot() === null) {
          setPendingDeepLink(parkedLaunchHref, 'universal-link');
        }
        // Every account boundary drops the session-scoped local state: trusted
        // hosts, image confirms, media caches, temp copies, and the device-wide
        // records that belong to an account (the OS launcher surfaces and the
        // durable last-opened-session and last-route records). It runs in the
        // same synchronous block as the token publish, ahead of every read a
        // derived surface performs.
        clearSessionScopedState();
        // The sign-in form's drafts belong to the attempt that just succeeded,
        // whatever provider finished it; a later signed-out screen must not
        // prefill the previous attempt's address or SSO banner. The token is
        // already published, so a keychain write that fails here may not undo
        // the sign-in: the retirement is left as an obligation, reported, and
        // retried on the sign-out path before that screen can draw.
        if (credential.kind === 'legacy') {
          await retireLoginAttempt();
        }
      } finally {
        restoreUtsFences?.();
      }
    });
  }, []);

  const signIn = useCallback(
    async (legacyToken: string, refreshToken?: string, expiresIn?: number) => {
      if (MOBILE_USES_UTS) {
        throw new MobileUtsError('legacy_disabled');
      }
      await publishSignIn({ kind: 'legacy', token: legacyToken, refreshToken, expiresIn });
    },
    [publishSignIn]
  );

  const signInWithUts = useCallback(
    async (signal: AbortSignal) => {
      if (!MOBILE_USES_UTS) {
        throw new MobileUtsError('uts_disabled');
      }
      if (hasReconnectLegacyOwner()) {
        throw new MobileUtsError('superseded');
      }
      const epoch = currentAuthEpoch();
      // Only the native browser arm loads the Expo attestation and crypto modules.
      const { authorizeMobile } = await import('@/lib/auth/uts-login');
      const session = await authorizeMobile(signal);
      if (!session) {
        return;
      }
      try {
        await publishSignIn({ kind: 'uts', session, epoch, signal });
      } catch (error) {
        const { revokeMobileGrant } = await import('@/lib/auth/uts-protocol');
        await revokeMobileGrant(session.refreshToken).catch(() => undefined);
        if (!signal.aborted) {
          throw error;
        }
      }
    },
    [publishSignIn]
  );

  const reconnectWithUts = useCallback(async (signal: AbortSignal) => {
    const epoch = currentAuthEpoch();
    const sequence = restoreSequence.current;
    const assertIncumbent = () => {
      if (
        signal.aborted ||
        sequence !== restoreSequence.current ||
        !isCurrentAuthEpoch(epoch) ||
        isSignOutActive() ||
        !hasReconnectLegacyOwner()
      ) {
        throw new MobileUtsError('superseded');
      }
    };
    assertIncumbent();
    const incumbentToken = getActiveToken()?.token;
    const incumbentUserId =
      incumbentToken === undefined ? null : readUserIdFromToken(incumbentToken);
    if (incumbentUserId === null) {
      throw new MobileUtsError('account_mismatch');
    }
    if (mobileUtsConfig().unattestedLoopback) {
      throw new MobileUtsError('attestation_unavailable');
    }
    // Only the browser flow needs the native attestation and crypto modules.
    const { authorizeMobile } = await import('@/lib/auth/uts-login');
    const candidate = await authorizeMobile(signal);
    if (!candidate) {
      return;
    }

    const transition = { committed: false };
    try {
      assertIncumbent();
      const { verifyReconnectAccount } = await import('@/lib/auth/uts-reconnect');
      const userId = await verifyReconnectAccount(candidate, incumbentUserId, signal);
      const store = await import('@/lib/auth/uts-session');
      await chainSave('auth-transition', async () => {
        const assertVerifiedIncumbent = () => {
          assertIncumbent();
          if (getActiveToken()?.token !== incumbentToken) {
            throw new MobileUtsError('superseded');
          }
        };
        await store.persistReconnectedMobileGrant(candidate, userId, assertVerifiedIncumbent);
        transition.committed = true;
        bumpAuthEpoch();
        beginAuthenticatedOwner();
        clearActiveToken();
        queryClient.clear();
        store.publishMobileGrant(candidate, currentAuthEpoch());
        const managedEpoch = currentAuthEpoch();
        await resumeDeliveryCleanup({
          epoch: managedEpoch,
          userId,
          getToken: () => store.mobileDeliveryRetirementToken(managedEpoch),
          lookups: true,
        });
        setManagedAuthOwner({ kind: 'account', userId, epoch: managedEpoch });
        setCurrentDeepLinkUserId(userId);
        setAuthEpoch(currentAuthEpoch());
        setToken(undefined);
        setOfflineUtsUserId(undefined);
        setUtsUserId(userId);
        setReconnectRequired(false);
        setSessionEnded(false);
        setRestoreFailed(false);
        setBlockedAccountExplanation(null);
        await resumeLegacyCredentialCleanup();
      });
    } finally {
      if (!transition.committed) {
        const { revokeMobileGrant } = await import('@/lib/auth/uts-protocol');
        await revokeMobileGrant(candidate.refreshToken).catch(() => undefined);
      }
    }
  }, []);

  const signOut = useCallback<SignOut>(async (ended, reason, epoch) => {
    // The ENTIRE sign-out body runs inside the FIFO auth-transition queue.
    // Dedupe inside the queued run, not at enqueue: a sign-out queued behind
    // an in-flight sign-out (or after a completed teardown) no-ops, so
    // double sign-out runs teardown exactly once.
    await chainSave('auth-transition', async () => {
      if (isSignedOutReference.current || (epoch !== undefined && !isCurrentAuthEpoch(epoch))) {
        return;
      }
      const legacySession = !MOBILE_USES_UTS;
      // A detected legacy credential is deleted with the session even though no
      // legacy cleanup may run: its bearer is never sent.
      const reconnectLegacy =
        MOBILE_USES_UTS && getActiveToken() !== null && hasReconnectLegacyOwner();
      const cause = reason ?? 'user';
      isSignedOutReference.current = true;
      // A sign-out from the restore-error surface is the explicit escape
      // hatch: clear the restore flag and the loading flag before the first
      // await so the tree leaves the error screen for the login route
      // immediately — even when a retry load is still in flight — instead of
      // holding the settled surface (or a hidden blank) until teardown
      // finishes.
      setRestoreFailed(false);
      setIsLoading(false);
      // Close the teardown guard synchronously, before the first await: a
      // refresh or request-token cold read must not touch the old credentials
      // while the remote cleanup runs and the deletion batch is queued. The
      // in-memory owner still serves the cleanup's auth headers until the
      // epoch bump below.
      setSignOutTeardownActive(true);
      // Close the cache publication fence synchronously, before the epoch
      // bump and before any await, so a write can never land in the scope
      // that the cleanup below clears. The same flag drives the reactive
      // `isSigningOut`, which flips in the same render as the epoch bump, so
      // the read-cache mount unsubscribes and cannot resubscribe while the old
      // user id is still cached.
      setSignOutActive(true);
      if (MOBILE_USES_UTS) {
        const managedOwner = getManagedAuthOwner();
        const signOutEpoch = currentAuthEpoch();
        const retiringUserId = retiringAccountOf(managedOwner);
        setManagedAuthOwner({ kind: 'unresolved' });
        try {
          const store = await import('@/lib/auth/uts-session');
          if (retiringUserId !== undefined && !ended) {
            const release = pauseActivityUpserts(signOutEpoch);
            try {
              // Journaled first, so the account's next start retries what this
              // leaves; a journal that cannot record it fails the sign-out.
              await retireSignedOutDelivery({
                userId: retiringUserId,
                getToken: () => store.mobileDeliveryRetirementToken(signOutEpoch),
                assertCurrent: () => {
                  if (!isCurrentAuthEpoch(signOutEpoch)) {
                    throw new MobileUtsError('superseded');
                  }
                },
              });
              await store.retireMobileGrant();
              writeSignedOutSnapshotAndEnd();
            } finally {
              release();
            }
          } else {
            await store.retireMobileGrant();
            writeSignedOutSnapshotAndEnd();
          }
          setManagedAuthOwner({ kind: 'signedOut' });
          await resumeLegacyCredentialCleanup();
        } catch {
          isSignedOutReference.current = false;
          setSignOutTeardownActive(false);
          setSignOutActive(false);
          setManagedAuthOwner(managedOwner);
          setRestoreFailed(true);
          return;
        }
      }
      beginAuthenticatedOwner();
      if (legacySession) {
        writeSignedOutSnapshotAndEnd();
      }
      // Drop an account-bound pending deep-link destination synchronously,
      // before the first await, so a different account signed in later in this
      // process cannot navigate to the previous account's destination. A
      // destination captured while signed out is account-independent and
      // survives the sign-out (a redundant sign-out, or a signed-out link
      // opened just before sign-in, must not lose it). The in-memory clear is
      // synchronous; the persisted delete chains behind any in-flight persist.
      clearAccountBoundPendingDeepLink();
      try {
        // Record the branch that fired immediately before the logout event,
        // so exactly one row lands per actual sign-out — a deduped sign-out
        // returned above and writes nothing — and it is attributed to the
        // user.
        reportAuthBranch({ cause });
        // Capture the logout event before any telemetry teardown step.
        captureEvent(LOGOUT_EVENT);
        // Remote cleanup (session revoke + push unregister + tombstone)
        // runs BEFORE the epoch bump while the token owner still serves auth
        // headers, and while optional telemetry is still allowed so the
        // unregister emit in logout-cleanup can capture. Never throws by
        // contract.
        if (legacySession) {
          await runLogoutCleanup();
        }
        // Flush the logout and any cleanup-captured events, then tear the SDK
        // down — drop queues, do not flush them. Must happen before any
        // SecureStore or cache awaits so optional analytics cannot transmit
        // during the teardown window. Each step is individually caught: a
        // telemetry failure must never block sign-out.
        await flushLastPostHogEvent();
        clearTelemetryDecision();
        // A consent outcome queued before PostHog became ready must not
        // survive sign-out and drain onto a later account's client.
        clearPendingConsentOutcome();
        clearSentryUser();
        resetAppsFlyerState();
        try {
          await discardPostHog();
        } catch {
          // Optional analytics teardown is best effort.
        }
        try {
          purgePostHogPersistence();
        } catch {
          // Optional telemetry storage purge is best effort.
        }
      } finally {
        // The epoch bumps after remote cleanup (cleanup requests pass the
        // fence) and before any local deletion (no deferred save can land
        // after it).
        bumpAuthEpoch();
        beginAuthenticatedOwner();
        setAuthEpoch(currentAuthEpoch());
        // The signed-out session owns no user id: a destination captured
        // during teardown is recorded as "captured while signed out".
        setCurrentDeepLinkUserId(null);
        clearActiveToken();
        try {
          // Independent local cleanup, concurrent via allSettled: a
          // rejection in any member must never stop the others or the
          // preference clears. The credential deletion and the identity-hint
          // deletion are members of the same always-attempted batch.
          await Promise.allSettled([
            legacySession || reconnectLegacy
              ? writeCredentials(async () => {
                  await deleteStoredValue(AUTH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
                  await deleteStoredValue(REFRESH_TOKEN_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
                  await deleteStoredValue(TOKEN_EXPIRES_AT_KEY, IOS_BEARER_SECURE_STORE_OPTIONS);
                  await deleteStoredValue(LEGACY_EXCHANGE_DONE_KEY);
                })
              : undefined,
            // The next sign-in can belong to a different account.
            legacySession && cause === 'user' && Platform.OS === 'ios'
              ? deleteStoredValueWithRetry(ATTEST_KEY_ID_KEY)
              : undefined,
            deleteAccountMetadata(ACTIVE_USER_ID_KEY),
            deleteAccountMetadata(CHAT_BACKENDS_KEY),
            deleteAccountMetadata(ORGANIZATION_STORAGE_KEY),
            // The Personal-choice marker is account-scoped selection state
            // beside the organization key. Clearing it here (and never on the
            // token-less cold-launch render, which has no account yet) means
            // the next account on this device resolves its own default
            // instead of inheriting the signed-out account's explicit
            // Personal choice.
            deleteAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY),
            deleteAccountMetadata(SESSION_FILTERS_KEY),
            deleteAccountMetadata(LIVE_SESSION_FILTERS_KEY),
            deleteAccountMetadata(NOTIFICATION_PROMPT_SEEN_KEY),
            deleteAccountMetadata(PENDING_DEEP_LINK_KEY),
            deleteAccountMetadata(PICKER_LAUNCH_CONTEXT_KEY),
            deleteAccountMetadata(PICKER_RESTORE_RECORD_KEY),
            // Phase 4b read-cache cleanup: capture the authoritative user
            // id from the getMe cache while it is still present (the batch
            // expression runs before queryClient.clear()), then remove that
            // user's cache scope (or every `cache:` scope when the id is
            // unknown — privacy wins). Best effort: a failed cleanup can
            // never abort sign-out.
            clearCacheScopeForSignOut(readCachedUserId(queryClient)),
            // The chats on the device are read from the same cached user id,
            // and an unknown one takes every chat rather than leaving one
            // account's conversations for the next person to sign in.
            clearChatsForSignOut(readCachedUserId(queryClient)),
            clearRecentPrs(),
            clearViewedFiles(),
            clearSessionAttentionForSignOut(),
            // The offline translation cache holds the signed-out account's tool
            // text (paths, commands, descriptions) and is refetchable, so it is
            // a cache row that must not outlive the account. The runtime reset
            // runs first and drains the writes it already dispatched (bounded,
            // so a hung write cannot hold teardown); the write fence in the
            // store then keeps a persist that settles after this clear from
            // recreating its entry. The scope clear itself is bounded too, so a
            // native clear that never answers still lets the batch settle.
            // Best effort: both helpers swallow a storage failure.
            (async () => {
              try {
                await clearToolSummaryTranslationMemoryForSignOut();
              } finally {
                // The allSettled batch contains a reset rejection, but the
                // independent disk clear must still run before it settles.
                await clearToolSummaryTranslationsForSignOut();
              }
            })(),
          ]);
          // Synchronous preference clears (best-effort) so nothing leaks to
          // the next signed-in account.
          clearAgentModelPreference();
          clearRunOnDestinationPreference();
          clearEnvironmentChoices();
          clearReasoningPreference();
          clearHideThinkingPreference();
          clearKeepScreenOnPreference();
          clearLiveActivityPreference();
          clearTrackingPromptDismissed();
          clearSessionScopedState();
          // The remote MCP connection and the servers stored behind it (which
          // hold bearer tokens) belong to the account that is leaving. The
          // settings-tools group switch is account-scoped and cleared by
          // `clearSessionScopedState` above, on this path and the switch alike.
          forgetRemoteMcp();
          clearRemoteMcpServers();
          clearPrReviewFooterPreference();
          clearCondenseToolCallsPreference();
          clearCollapsedConnectCtasPreference();
        } finally {
          /* Still inside the auth-transition run and ahead of the token
             clearing below, so the signed-out login screen cannot mount, let
             alone restore, before a retirement this process owes is retried.
             It never rejects: a sign-out may not fail on a keychain write. */
          if (legacySession) {
            await retireLoginAttempt();
          }
          queryClient.clear();
          setSessionEnded(ended ?? false);
          setToken(undefined);
          setUtsUserId(undefined);
          setOfflineUtsUserId(undefined);
          setReconnectRequired(false);
        }
      }
    });
  }, []);

  // Unauthorized handler: try refresh first, sign out only on a refused 401.
  // A transient failure (network error, 5xx) keeps the active token.
  // performRefresh handles concurrent callers via its own single-flight lock.
  useEffect(() => {
    if (MOBILE_USES_UTS) {
      const subscription = new AbortController();
      let unregister: (() => void) | undefined = undefined;
      void (async () => {
        const { setMobileGrantRefusedHandler } = await import('@/lib/auth/uts-session');
        if (!subscription.signal.aborted) {
          unregister = setMobileGrantRefusedHandler(async epoch => {
            if (isCurrentAuthEpoch(epoch)) {
              await signOut(true, 'session_ended', epoch);
            }
          });
        }
      })();
      return () => {
        subscription.abort();
        unregister?.();
      };
    }
    async function handler() {
      // A refusal another caller's rotation discarded still ends this session.
      const outcome = withRecordedRefusal(await performRefresh());

      if (outcome.kind === 'ok' && isCurrentAuthEpoch(outcome.sessionVersion)) {
        setToken(outcome.token);
        // Invalidate all queries so failed authenticated work recovers
        // with the new token. UNAUTHORIZED errors have retry=0, so a
        // concurrent 401 will not auto-refetch without explicit invalidation.
        void queryClient.invalidateQueries();
        return;
      }

      // A reliable credential read found an access token and no refresh token:
      // the set can never rotate, so the 401 ends the session for good, and
      // ending it here once is what stops the retry loop. A 401 from a request
      // that carried no bearer proves nothing about the stored token — the
      // keychain could not supply one — so it leaves the session alone and the
      // next authenticated request decides. An empty credential set is no
      // session at all: the bootstrap gate already routes it to login, so it
      // reaches neither branch here.
      if (
        outcome.kind === 'unrenewable' &&
        isCurrentAuthEpoch(outcome.sessionVersion) &&
        !isSignedOutReference.current
      ) {
        if (getActiveToken() === null) {
          return;
        }
        await signOut(
          true,
          'session_unrenewable',
          MOBILE_USES_UTS ? outcome.sessionVersion : undefined
        );
        return;
      }

      // A refusal belongs to the session that owned the refresh. The epoch can
      // move while the refresh awaited — or this call can join an in-flight
      // refresh from an older session — so re-check before tearing down: a
      // newer session must not be signed out by an older refusal.
      if (
        outcome.kind === 'refused' &&
        isCurrentAuthEpoch(outcome.sessionVersion) &&
        !isSignedOutReference.current
      ) {
        if (MOBILE_USES_UTS && isSignOutActive()) {
          return;
        }
        if (outcome.userBlocked === true) {
          // The refusal explains the session it ends, so the explanation is
          // raised before the teardown and deliberately outlives it: sign-out
          // clears the credential, not the reason, and the signed-out surface
          // must still say why once the token is gone. Only a successful
          // sign-in clears it. The refresh route's frozen body names only a
          // block, so the raise falls back to the account explanation and never
          // replaces a reason an answered procedure already published (that
          // path has no session left, so it already offers no retry).
          raiseBlockedAccountExplanationFromRefresh();
        }
        await signOut(true, 'session_ended', MOBILE_USES_UTS ? outcome.sessionVersion : undefined);
      }
    }

    return setTrpcUnauthorizedHandler(handler);
  }, [signOut]);

  // Proactive refresh: when the app returns to foreground and the token is
  // expiring within the margin, rotate before the next request hits a 401.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState !== 'active' || !token) {
        return;
      }

      // Capture the epoch that owns this foreground event. A sign-out or
      // newer sign-in that lands while the expiry read is in flight makes
      // the event stale: it must not refresh on the old session or publish
      // a token after sign-out.
      const epoch = currentAuthEpoch();

      void (async () => {
        try {
          const expiresAtStr = await readStoredValueSafe(TOKEN_EXPIRES_AT_KEY);
          if (!expiresAtStr) {
            return;
          }

          const expiresAt = Number(expiresAtStr);
          if (Date.now() <= expiresAt - REFRESH_MARGIN_MS) {
            return;
          }

          // The epoch moved while the expiry read was in flight: the event is
          // stale, so do not initiate a refresh for the old session.
          if (!isCurrentAuthEpoch(epoch)) {
            return;
          }

          const outcome = withRecordedRefusal(await performRefresh());

          if (outcome.kind === 'ok' && isCurrentAuthEpoch(outcome.sessionVersion)) {
            setToken(outcome.token);
            return;
          }
          // A refused refresh means the stored pair is gone. The proactive path
          // used to keep the dead token and wait for "the next real 401", which
          // is exactly the retry the refresh refused: every foreground asked
          // again. Stop the loop here and send the person to sign in. A
          // transient failure leaves the session alone. The refusal is scoped
          // to the session that owned it: the epoch can move while the clear
          // inside the refresh awaits, so a refusal from a superseded session
          // must not sign out the newer one.
          if (
            outcome.kind === 'refused' &&
            isCurrentAuthEpoch(outcome.sessionVersion) &&
            !isSignedOutReference.current
          ) {
            if (outcome.userBlocked === true) {
              // Same refusal the unauthorized handler explains: the
              // explanation is raised before the teardown and outlives it, so
              // the signed-out surface says why instead of a bare session end.
              // The frozen refresh body names only a block, so the raise falls
              // back to the account explanation without replacing a more
              // specific reason already published, and this path already has no
              // session left to retry over.
              raiseBlockedAccountExplanationFromRefresh();
            }
            await signOut(
              true,
              'session_ended',
              MOBILE_USES_UTS ? outcome.sessionVersion : undefined
            );
          }
          // A set that cannot rotate is a session that cannot outlive this
          // token. End it now, once, instead of letting every later request
          // fail against a token nothing can renew.
          if (
            outcome.kind === 'unrenewable' &&
            isCurrentAuthEpoch(outcome.sessionVersion) &&
            !isSignedOutReference.current
          ) {
            await signOut(
              true,
              'session_unrenewable',
              MOBILE_USES_UTS ? outcome.sessionVersion : undefined
            );
          }
        } catch {
          // A rejected expiry read (or refresh) must not escape as an
          // unhandled rejection. Return silently, exactly as the null-expiry
          // branch above does: the active token stands and the next real 401
          // drives the refresh.
        }
      })();
    });
    return () => {
      subscription.remove();
    };
  }, [signOut, token]);

  useEffect(() => {
    if (!MOBILE_USES_UTS) {
      return undefined;
    }
    const resume = () => {
      if (isProtectedDataAvailable()) {
        void chainSave('auth-transition', async () => {
          await resumeLegacyCredentialCleanup();
          const owner = getManagedAuthOwner();
          if (owner.kind === 'account') {
            const store = await import('@/lib/auth/uts-session');
            await resumeDeliveryCleanup({
              ...owner,
              getToken: () => store.mobileDeliveryRetirementToken(owner.epoch),
              lookups: false,
            });
          }
        });
      }
    };
    const unsubscribe = subscribeToProtectedDataAvailable(resume);
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') {
        resume();
      }
    });
    return () => {
      unsubscribe();
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (offlineUtsUserId === undefined) {
      return undefined;
    }
    const unsubscribe = onlineManager.subscribe(online => {
      if (online) {
        void load();
      }
    });
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active' && onlineManager.isOnline()) {
        void load();
      }
    });
    return () => {
      unsubscribe();
      subscription.remove();
    };
  }, [load, offlineUtsUserId]);

  const value = useMemo<AuthContextValue>(
    () => ({
      token,
      utsUserId: utsUserId ?? offlineUtsUserId,
      offlineUtsUserId,
      isLoading,
      sessionEnded,
      authEpoch,
      isSigningOut,
      restoreFailed,
      retryRestore,
      reconnectRequired,
      signIn,
      signInWithUts,
      reconnectWithUts,
      signOut,
    }),
    [
      token,
      utsUserId,
      offlineUtsUserId,
      isLoading,
      sessionEnded,
      authEpoch,
      isSigningOut,
      restoreFailed,
      retryRestore,
      reconnectRequired,
      signIn,
      signInWithUts,
      reconnectWithUts,
      signOut,
    ]
  );

  return <AuthContext value={value}>{children}</AuthContext>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
