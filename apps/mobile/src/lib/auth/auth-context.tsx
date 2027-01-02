/* eslint-disable max-lines -- sign-out teardown ordering, stale sign-in fencing, and the consent-outcome clear are kept together with the provider mount */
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
import {
  clearChatsForSignOut,
  forgetMcpState,
  releaseChatsForAccountSwitch,
} from '@/lib/chat/sign-out';
import { clearPendingConsentOutcome } from '@/lib/consent';
import { resetAppsFlyerState } from '@/lib/appsflyer';
import {
  clearAccountBoundPendingDeepLink,
  getPendingDeepLinkSnapshot,
  setCurrentDeepLinkUserId,
  setPendingDeepLink,
} from '@/lib/deep-link-launch';
import { resolveIncomingUrl } from '@kilocode/app-shared/universal-links';
import { writeSignedOutSnapshotAndEnd } from '@/lib/glanceable/cleanup';
import { unregisterActivityTokensAndTombstone } from '@/lib/auth/logout-cleanup';
import { deleteAccountMetadata, setAccountMetadata } from '@/lib/auth/account-metadata-write';
import { clearOrganizationSelection } from '@/lib/organization-selection-storage';
import { tombstoneLegacyUpgradePushRegistration } from '@/lib/auth/legacy-upgrade-retire';
import { queryClient } from '@/lib/query-client';
import { bumpAuthEpoch, currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { deleteStoredValueWithRetry } from '@/lib/auth/secure-store-value';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { type MobileBrowserSignInHint } from '@/lib/auth/uts-login';
import { type MobileUtsSession } from '@/lib/auth/uts-session';
import { type AuthSignOutCause, reportAuthBranch } from '@/lib/auth/sign-out-telemetry';
import { chainSave } from '@/lib/hooks/save-chain';
import {
  isProtectedDataAvailable,
  ProtectedDataUnavailableError,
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
import { clearGitHubIdentityHintDismissed } from '@/lib/hooks/use-github-identity-hint-dismissed';
import { clearPrReviewFooterPreference } from '@/lib/hooks/use-pr-review-footer-preference';
import { clearReasoningPreference } from '@/lib/hooks/use-reasoning-preference';
import { clearHideThinkingPreference } from '@/lib/hooks/use-hide-thinking-preference';
import {
  clearSessionScopedState,
  clearSystemSearchIndexOnSignedOutLaunch,
  hasPendingNotificationDismissal,
  isNotificationDismissalFailure,
  retryPendingNotificationDismissal,
} from '@/lib/auth/session-scoped-state';
import { takeAccountIndependentLaunchUrl } from '@/lib/native-launcher-surfaces';
import { resetPurchaseErrorToastDedup } from '@/lib/credits/use-store-credit-purchase';
import {
  isSignOutActive,
  isSignOutTeardownActive,
  setSignOutActive,
  setSignOutTeardownActive,
  subscribeSignOutActive,
} from '@/lib/auth/sign-out-state';
import { setBlockedAccountExplanation } from '@/lib/auth/blocked-account-state';
import { clearCacheScopeForSignOut, readCachedUserId } from '@/lib/persist/read-cache';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
import {
  beginToolSummaryTranslationCleanupBarrier,
  clearToolSummaryTranslationMemoryForSignOut,
} from '@/lib/tool-summary-translation/tool-summary-translation-runtime';
import { clearToolSummaryTranslationPreference } from '@/lib/tool-summary-translation/tool-summary-translation-preference';
import { clearGatewayTranscriptionPreference } from '@/lib/voice-input/gateway/gateway-transcription-preference';
import { clearVoiceNetworkConsentCache } from '@/lib/voice-input/voice-network-consent';
import { clearSessionAttentionForSignOut } from '@/lib/session-attention';
import {
  getActiveAccountUserId,
  setActiveAccountUserId,
  subscribeActiveAccountUserId,
} from '@/lib/auth/active-account-state';
import {
  claimLegacySshRowsForAccount,
  clearSshRowsForSignOut,
  purgeLegacySshRowsForAccount,
} from '@/lib/ssh/store';
import { clearSshSessions } from '@/lib/ssh/session/teardown';
import {
  ACTIVE_USER_ID_KEY,
  ATTEST_KEY_ID_KEY,
  CHAT_BACKENDS_KEY,
  LIVE_SESSION_FILTERS_KEY,
  NOTIFICATION_PROMPT_SEEN_KEY,
  PENDING_DEEP_LINK_KEY,
  PICKER_LAUNCH_CONTEXT_KEY,
  PICKER_RESTORE_RECORD_KEY,
  SESSION_FILTERS_KEY,
} from '@/lib/storage-keys';
import { clearTelemetryDecision } from '@/lib/telemetry/controller';
import { deferEventUntilConsentDecision } from '@/lib/telemetry/deferred-event';
import { clearSentryUser } from '@/lib/sentry-context';
import { purgePostHogPersistence } from '@/lib/telemetry/posthog-storage';
import { Platform } from 'react-native';
import { beginAuthenticatedOwner, markRestoredAuthenticatedOwner } from '@/lib/context-scope';

/** The leaving account's stored choices, which no other account may read. */
const ACCOUNT_BOUND_METADATA_KEYS = [
  CHAT_BACKENDS_KEY,
  SESSION_FILTERS_KEY,
  LIVE_SESSION_FILTERS_KEY,
  NOTIFICATION_PROMPT_SEEN_KEY,
  PICKER_LAUNCH_CONTEXT_KEY,
  PICKER_RESTORE_RECORD_KEY,
] as const;

/** Attempts every account-bound delete, then rethrows the first failure. */
async function deleteAccountBoundMetadata(): Promise<void> {
  const results = await Promise.allSettled([
    ...ACCOUNT_BOUND_METADATA_KEYS.map(key => deleteAccountMetadata(key)),
    clearOrganizationSelection(),
  ]);
  const failed = results.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') {
    throw failed.reason;
  }
}

/** Resets every preference one account chose, at a sign-out and at a direct account switch. */
function clearAccountPreferences(): void {
  clearAgentModelPreference();
  clearRunOnDestinationPreference();
  clearEnvironmentChoices();
  clearReasoningPreference();
  clearHideThinkingPreference();
  clearKeepScreenOnPreference();
  clearLiveActivityPreference();
  clearTrackingPromptDismissed();
  clearGitHubIdentityHintDismissed();
  clearPrReviewFooterPreference();
  clearCondenseToolCallsPreference();
  clearCollapsedConnectCtasPreference();
  clearToolSummaryTranslationPreference();
  clearGatewayTranscriptionPreference();
  clearVoiceNetworkConsentCache();
}

/**
 * Clears the leaving account's telemetry identity, consent gate, and
 * best-effort analytics clients at every account boundary.
 */
async function clearAccountTelemetry(): Promise<void> {
  clearTelemetryDecision();
  clearPendingConsentOutcome();
  clearSentryUser();
  resetAppsFlyerState();
  try {
    await discardPostHog();
  } catch {
    // Optional analytics teardown is best effort.
  }
  try {
    await purgePostHogPersistence();
  } catch {
    // Optional telemetry storage purge is best effort.
  }
}

/** The longest an account boundary waits for the device-wide clears it started. */
const BOUNDARY_CLEAR_TIMEOUT_MS = 5000;

/**
 * Clears the session-scoped state and waits for its device-wide and durable
 * deletes, so the next account is published over an empty device. The wait is
 * bounded: a native clear that never answers must not hold the sign-in screen.
 * When the sign-in boundary asks to fail on timeout, an unanswered clear rejects
 * the wait so the incomplete-clear guard applies without hanging. The late
 * clear stays observed after a timeout wins the race, so a rejection that
 * arrives later is never unhandled.
 */
async function clearSessionScopedStateBounded(
  options: {
    readonly failOnTimeout?: boolean;
  } = {}
): Promise<void> {
  const { failOnTimeout = false } = options;
  const clearing = clearSessionScopedState();
  void Promise.allSettled([clearing]);
  const { promise: timeout, reject, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    if (failOnTimeout) {
      reject(new Error('Timed out clearing session-scoped state'));
    } else {
      resolve(undefined);
    }
  }, BOUNDARY_CLEAR_TIMEOUT_MS);
  try {
    await Promise.race([clearing, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function isSignInSuperseded(signal: AbortSignal, epoch: number): boolean {
  return signal.aborted || !isCurrentAuthEpoch(epoch);
}

/** Runs an optional account-boundary teardown step within the clear budget. */
async function boundAccountBoundary<T>(action: () => Promise<T>): Promise<T | undefined> {
  const { promise: timeout, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    resolve(undefined);
  }, BOUNDARY_CLEAR_TIMEOUT_MS);
  try {
    return await Promise.race([action(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drops the translated tool summaries, which hold the leaving account's tool
 * text. The memory goes first, so no pending write lands after the stored scope
 * is cleared. Both parts are time-bounded.
 */
async function clearToolSummaryTranslations(): Promise<void> {
  const releaseBarrier = beginToolSummaryTranslationCleanupBarrier();
  try {
    await clearToolSummaryTranslationMemoryForSignOut();
  } finally {
    try {
      await clearToolSummaryTranslationsForSignOut();
    } finally {
      releaseBarrier();
    }
  }
}

type AuthContextValue = {
  /** Whether any session exists. Gates use this; a UTS grant holds no single bearer. */
  hasSession: boolean;
  utsUserId: string | undefined;
  isLoading: boolean;
  sessionEnded: boolean;
  /** Reactive snapshot of the auth epoch; bumps when sign-in or sign-out
   *  advances it, so subscribers (e.g. the read-cache mount) can resubscribe. */
  authEpoch: number;
  /** Reactive view of the shared sign-out flag (`@/lib/auth/sign-out-state`):
   *  true from the synchronous start of sign-out until a sign-in's credential
   *  publication succeeds. */
  isSigningOut: boolean;
  /** True when every retried startup credential read still failed. */
  restoreFailed: boolean;
  /** Re-runs the startup credential read, holding the restore-error surface
   *  until the fresh reads resolve. */
  retryRestore: () => void;
  /** Completes the browser sign-in, optionally starting a named provider or SSO hint. */
  signInWithUts: (signal: AbortSignal, hint?: MobileBrowserSignInHint) => Promise<void>;
  /** Adopts a session a native sign-in already settled. */
  signInWithUtsSession: (session: MobileUtsSession, signal: AbortSignal) => Promise<void>;
  signOut: (ended?: boolean, cause?: AuthSignOutCause) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { readonly children: ReactNode }) {
  const utsUserId =
    useSyncExternalStore(subscribeActiveAccountUserId, getActiveAccountUserId) ?? undefined;
  const [isLoading, setIsLoading] = useState(true);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(() => currentAuthEpoch());
  const isSigningOut = useSyncExternalStore(subscribeSignOutActive, isSignOutActive);
  const isSignedOutReference = useRef(false);
  const restoreSequence = useRef(0);
  /** The Quick Action a sign-in took from the native slot and has not opened yet. */
  const parkedLaunchUrl = useRef<string | null>(null);

  const load = useCallback(async () => {
    restoreSequence.current += 1;
    const sequence = restoreSequence.current;
    if (!isProtectedDataAvailable()) {
      await whenProtectedDataAvailable();
    }
    let epoch = currentAuthEpoch();
    let lockedDuringRead = false;
    try {
      if (sequence !== restoreSequence.current) {
        return;
      }
      // A provider can remount while a prior form's nonabortable commit is
      // writing, and the restore learns and writes the grant id. Both run
      // inside the auth-transition queue, so a sign-out ordered behind the
      // step wins and one ordered before it is never overwritten.
      const restore = await chainSave('auth-transition', async () => {
        const store = await import('@/lib/auth/uts-session');
        const transitionEpoch = currentAuthEpoch();
        const currentInQueue = () =>
          sequence === restoreSequence.current &&
          isCurrentAuthEpoch(transitionEpoch) &&
          !isSignedOutReference.current &&
          !isSignOutActive();
        let restored: MobileUtsSession | null = null;
        let restoreEnded = false;
        if (currentInQueue()) {
          try {
            restored = await store.restoreMobileGrant(transitionEpoch, currentInQueue, {
              allowCachedIdentityHint: true,
            });
          } catch (error) {
            if (
              !(error instanceof MobileUtsError) ||
              (error.code !== 'invalid_grant' && error.code !== 'invalid_scope')
            ) {
              throw error;
            }
            restoreEnded = true;
          }
        }
        return { store, epoch: transitionEpoch, session: restored, ended: restoreEnded };
      });
      epoch = restore.epoch;
      const session = restore.session;
      const ended = restore.ended;
      const isRestoreCurrent = () =>
        sequence === restoreSequence.current &&
        isCurrentAuthEpoch(restore.epoch) &&
        !isSignedOutReference.current &&
        !isSignOutActive();
      if (!isRestoreCurrent()) {
        return;
      }
      setRestoreFailed(false);
      setSessionEnded(ended);
      setAuthEpoch(restore.epoch);
      if (session) {
        markRestoredAuthenticatedOwner();
        restore.store.publishMobileGrant(session, restore.epoch);
        void restore.store.warmMobileGrantTokens(restore.epoch);
        void retryPendingNotificationDismissal();
      } else {
        clearSystemSearchIndexOnSignedOutLaunch();
        // A process killed during sign-out can leave the previous account on the
        // Home widget and its activity tokens registered: blank them again.
        writeSignedOutSnapshotAndEnd();
        // A legacy-only install that upgraded to this build starts signed
        // out with its previous account's Expo push row still live. Tombstone
        // it (and retire the legacy credential) so the next sign-in of that
        // account unregisters the row instead of receiving its notifications
        // on a signed-out device indefinitely.
        void (async () => {
          try {
            await tombstoneLegacyUpgradePushRegistration(readCachedUserId(queryClient) ?? null);
          } catch {
            // Best-effort upgrade cleanup: a failure leaves the row for the
            // next sign-in's reconciliation.
          }
        })();
      }
      setCurrentDeepLinkUserId(session?.subject.userId ?? null);
      setActiveAccountUserId(session?.subject.userId ?? null);
      if (session) {
        // Already-signed-in users upgrading to account-scoped SSH tables keep
        // their legacy rows by claiming them for the restored session before
        // rehydration reads the account's hosts.
        await claimLegacySshRowsForAccount(session.subject.userId).catch(() => undefined);
        // A sign-in or sign-out may have superseded the restore while the SSH
        // cleanup was pending; leave the newer auth state untouched.
        if (!isRestoreCurrent()) {
          return;
        }
        // Offline identity: a cold start with no network names the restored account. The
        // write captures the epoch synchronously, so it stays fenced without blocking loading.
        // eslint-disable-next-line promise/prefer-await-to-then -- fire-and-forget best-effort hint
        void setAccountMetadata(ACTIVE_USER_ID_KEY, session.subject.userId).catch(() => undefined);
      } else {
        // A positively signed-out launch converges an interrupted sign-out by
        // removing every persisted SSH row.
        if (!isRestoreCurrent()) {
          return;
        }
        // Keep the same fence the sign-out teardown leaves behind, so a grant
        // left by an interrupted sign-out cannot be restored behind it.
        setSignOutActive(true);
        await clearSshRowsForSignOut(null).catch(() => undefined);
      }
    } catch (error) {
      if (sequence !== restoreSequence.current) {
        return;
      }
      if (!isProtectedDataAvailable() || error instanceof ProtectedDataUnavailableError) {
        // A lock interrupted the restore (or cleared its in-flight session): retry once the
        // keychain is available again instead of reading a locked pick as a lost session.
        lockedDuringRead = true;
      } else if (!isSignedOutReference.current && isCurrentAuthEpoch(epoch)) {
        // Every read exhausted its retries. The session is not known to be
        // gone, so NEVER fall through to the signed-out path.
        setRestoreFailed(true);
      }
    } finally {
      if (!lockedDuringRead && sequence === restoreSequence.current) {
        setIsLoading(false);
      }
    }
    if (lockedDuringRead) {
      await load();
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      restoreSequence.current += 1;
    };
  }, [load]);

  const retryRestore = useCallback(() => {
    setIsLoading(true);
    void load();
  }, [load]);

  const publishSignIn = useCallback(async (session: MobileUtsSession, signal: AbortSignal) => {
    // The ENTIRE sign-in body runs inside the FIFO auth-transition queue, so
    // a sign-in queued behind an in-flight sign-out lands only after the
    // full teardown.
    const utsStore = await import('@/lib/auth/uts-session');
    await chainSave('auth-transition', async () => {
      let restoreUtsFences: (() => void) | undefined = undefined;
      try {
        const epochAtStart = currentAuthEpoch();
        if (isSignInSuperseded(signal, epochAtStart)) {
          throw new MobileUtsError('superseded');
        }
        const previousSignOut = isSignOutActive();
        const previousSignOutTeardown = isSignOutTeardownActive();
        // Set the app-wide auth-transition fence synchronously before any wait,
        // including the leaving account's token cleanup.
        restoreUtsFences = () => {
          setSignOutActive(previousSignOut);
          setSignOutTeardownActive(previousSignOutTeardown);
        };
        setSignOutActive(true);
        setSignOutTeardownActive(true);
        if (!previousSignOut) {
          // A direct account switch still has the leaving grant, auth epoch, cache
          // user id, and active-user key intact, so unregister the scope's glanceable
          // tokens before any credential retire makes them unavailable.
          await boundAccountBoundary(() => unregisterActivityTokensAndTombstone('scope'));
          if (isSignInSuperseded(signal, epochAtStart)) {
            throw new MobileUtsError('superseded');
          }
        }
        await utsStore.persistMobileGrant(session, signal, async () => {
          // Blank the prior account's glanceable surface before any credential
          // persist, so a direct account switch never shows the previous account.
          // A direct switch already retired the scope tokens above while the
          // leaving account could still be named; only a sign-in that began
          // signed out still runs the terminal token cleanup here.
          if (previousSignOut) {
            writeSignedOutSnapshotAndEnd();
          } else {
            writeSignedOutSnapshotAndEnd({ skipTokenCleanup: true });
          }
          // Revoke the leaving account's ownership and clear its account-bound
          // deep link before any credential persist or clear can observe it.
          // The published active account id stays on the leaving account until
          // the incoming grant is published (or sign-out clears it), so an
          // in-session reauthorization never flips `hasSession` to false and
          // redirects to login mid-switch. SSH access is already fenced by the
          // auth-transition sign-out flag set above.
          beginAuthenticatedOwner();
          clearAccountBoundPendingDeepLink();
          setCurrentDeepLinkUserId(null);
          const leavingSshAccountId = getActiveAccountUserId();
          // Fence the leaving account's queued writes before any account-metadata
          // or session-scoped clears, so none of them can put a cleared value back.
          bumpAuthEpoch();
          await deleteAccountMetadata(ACTIVE_USER_ID_KEY);
          await deleteAccountBoundMetadata();
          // A fresh sign-in never claims legacy rows: clear the leaving
          // account's rows, or purge legacy rows when no account was active or
          // the same account is signing in again (its rows stay). Its failure
          // must block persisting the new grant, or a later cold start could
          // claim the still-stored legacy rows for this account.
          const sshRowsCleanup = await Promise.allSettled([
            releaseChatsForAccountSwitch(),
            clearSshSessions(),
            leavingSshAccountId === null || leavingSshAccountId === session.subject.userId
              ? purgeLegacySshRowsForAccount()
              : clearSshRowsForSignOut(leavingSshAccountId),
          ]);
          const failedSshRowsCleanup = sshRowsCleanup[2];
          if (failedSshRowsCleanup.status === 'rejected') {
            throw failedSshRowsCleanup.reason;
          }
          // A Quick Action tapped while the app was signed out parks its launch
          // URL natively. The clear below drops that slot, so it is read first.
          // It waits here until a sign-in succeeds, so a failed one does not lose it.
          parkedLaunchUrl.current = takeAccountIndependentLaunchUrl() ?? parkedLaunchUrl.current;
          // Clear the previous account's local state and wait for its durable
          // deletes to settle before the new grant is written, so a process
          // killed around the account switch cannot restore the new session over
          // the previous account's stored state.
          clearAccountPreferences();
          const sessionClears = await Promise.allSettled([
            clearToolSummaryTranslations(),
            clearSessionAttentionForSignOut(),
            clearCacheScopeForSignOut(readCachedUserId(queryClient)),
            clearAccountTelemetry(),
            clearSessionScopedStateBounded({ failOnTimeout: true }),
          ]);
          const failedSessionClear = sessionClears[4];
          if (failedSessionClear.status === 'rejected') {
            let shouldThrow = true;
            if (isNotificationDismissalFailure(failedSessionClear.reason)) {
              const crossAccountSwitch =
                !previousSignOut &&
                leavingSshAccountId !== null &&
                leavingSshAccountId !== session.subject.userId;
              if (!crossAccountSwitch && !(await hasPendingNotificationDismissal())) {
                shouldThrow = false;
              }
            }
            if (shouldThrow) {
              throw failedSessionClear.reason;
            }
          }
        });
        // Close admission before publishing the pending generation. The second bump
        // fences what was scheduled while the clears and the grant write ran.
        setSignOutActive(true);
        bumpAuthEpoch();
        beginAuthenticatedOwner();
        setAuthEpoch(currentAuthEpoch());
        const epoch = currentAuthEpoch();
        // A sign-in superseded by a newer sign-in or sign-out while its
        // credential write was fenced must not clear the signed-out guard.
        if (!isCurrentAuthEpoch(epoch)) {
          return;
        }
        isSignedOutReference.current = false;
        setSessionEnded(false);
        // The incoming account's consent decision has not loaded yet; the
        // consent gate emits this once that decision allows optional analytics.
        deferEventUntilConsentDecision('login');
        resetPurchaseErrorToastDedup();
        queryClient.clear();
        utsStore.publishMobileGrant(session, epoch);
        setCurrentDeepLinkUserId(session.subject.userId);
        setActiveAccountUserId(session.subject.userId);
        // Capture the epoch synchronously without holding the sign-in reveal on SecureStore.
        // eslint-disable-next-line promise/prefer-await-to-then -- fire-and-forget best-effort hint
        void setAccountMetadata(ACTIVE_USER_ID_KEY, session.subject.userId).catch(() => undefined);
        setBlockedAccountExplanation(null);
        setSignOutActive(false);
        restoreUtsFences = undefined;
        const launchUrl = parkedLaunchUrl.current;
        parkedLaunchUrl.current = null;
        const parkedLaunchHref = launchUrl === null ? null : resolveIncomingUrl(launchUrl);
        if (parkedLaunchHref !== null && getPendingDeepLinkSnapshot() === null) {
          setPendingDeepLink(parkedLaunchHref, 'universal-link');
        }
      } catch (error) {
        // The clears can have moved the epoch; the tree must not keep the old one.
        setAuthEpoch(currentAuthEpoch());
        // A grant that could not be published must not keep minting: revoke it and
        // delete its signing key, so the next attempt starts from nothing.
        const { discardMobileSession } = await import('@/lib/auth/uts-login');
        await discardMobileSession(session);
        throw error;
      } finally {
        restoreUtsFences?.();
      }
    });
  }, []);

  const signInWithUts = useCallback(
    async (signal: AbortSignal, hint?: MobileBrowserSignInHint) => {
      const epoch = currentAuthEpoch();
      // Only the native browser arm loads the Expo attestation and crypto modules.
      const { authorizeMobile } = await import('@/lib/auth/uts-login');
      const session = await authorizeMobile(signal, hint);
      if (!session) {
        return;
      }
      if (!isCurrentAuthEpoch(epoch)) {
        const { discardMobileSession } = await import('@/lib/auth/uts-login');
        await discardMobileSession(session);
        return;
      }
      try {
        await publishSignIn(session, signal);
      } catch (error) {
        const { discardMobileSession } = await import('@/lib/auth/uts-login');
        await discardMobileSession(session);
        if (!signal.aborted) {
          throw error;
        }
      }
    },
    [publishSignIn]
  );

  const signInWithUtsSession = useCallback(
    async (session: MobileUtsSession, signal: AbortSignal) => {
      await publishSignIn(session, signal);
    },
    [publishSignIn]
  );

  const signOut = useCallback(
    async (ended = false, cause: AuthSignOutCause = 'user', refusedEpoch?: number) => {
      await chainSave('auth-transition', async () => {
        if (refusedEpoch !== undefined && !isCurrentAuthEpoch(refusedEpoch)) {
          return;
        }
        if (isSignedOutReference.current) {
          return;
        }
        isSignedOutReference.current = true;
        setRestoreFailed(false);
        setIsLoading(false);
        // Fence the account synchronously before any teardown await.
        setSignOutActive(true);
        setSignOutTeardownActive(true);
        try {
          try {
            const { retireMobileGrant } = await import('@/lib/auth/uts-session');
            await retireMobileGrant(
              () => {
                // Blank the glanceable surface as soon as this device cannot use the
                // grant: the remote revocation that follows can take a network timeout,
                // and widgets, activities and links must not outlive the account.
                beginAuthenticatedOwner();
                writeSignedOutSnapshotAndEnd({ skipTokenCleanup: true });
                clearAccountBoundPendingDeepLink();
              },
              {
                onLocalRetireReady: async () => {
                  // Local retirement is staged and the held grant still has the auth
                  // epoch, cache user id, and active-user key: retire the scope's
                  // glanceable tokens before the grant is dropped. The wait is bounded
                  // so an offline network cannot hold sign-out open.
                  await boundAccountBoundary(() => unregisterActivityTokensAndTombstone('scope'));
                },
              }
            );
          } catch {
            isSignedOutReference.current = false;
            setSignOutActive(false);
            setRestoreFailed(true);
            return;
          }
          const leavingUserId = readCachedUserId(queryClient);
          const leavingSshAccountId = getActiveAccountUserId();
          try {
            reportAuthBranch({ cause });
          } catch {
            // Optional sign-out telemetry is best effort.
          }
          try {
            captureEvent(LOGOUT_EVENT);
          } catch {
            // Optional sign-out telemetry is best effort.
          }
          // Clear every in-memory trace of the account immediately after its
          // credential retires; durable cleanup and analytics flush run below.
          bumpAuthEpoch();
          beginAuthenticatedOwner();
          setAuthEpoch(currentAuthEpoch());
          setCurrentDeepLinkUserId(null);
          setActiveAccountUserId(null);
          queryClient.clear();
          setSessionEnded(ended);
          clearAccountPreferences();
          forgetMcpState();

          const analyticsTeardown = (async () => {
            try {
              await boundAccountBoundary(flushLastPostHogEvent);
            } catch {
              // Optional analytics flush is best effort.
            }
            try {
              await boundAccountBoundary(clearAccountTelemetry);
            } catch {
              // Optional analytics teardown is best effort.
            }
          })();

          // Start the session-scoped clear now: its in-memory clears must not
          // wait behind a durable native clear that may never answer.
          const sessionScopedTeardown = clearSessionScopedStateBounded();

          // Chat close and wipe have no teardown deadline: they stay on the
          // auth-transition queue until they settle, so a late wipe cannot delete
          // rows the next sign-in already wrote.
          const chatTeardown = clearChatsForSignOut(leavingUserId).catch(() => undefined);

          // Bound the device-wide clears so one unanswered native clear cannot
          // hold the auth-transition queue and block the next sign-in forever.
          const durableTeardown = boundAccountBoundary(async () => {
            const sshTeardown = clearSshSessions();
            const sshRowsTeardown = clearSshRowsForSignOut(leavingSshAccountId).catch(
              () => undefined
            );
            await Promise.allSettled([
              // The next sign-in can belong to a different account.
              cause === 'user' && Platform.OS === 'ios'
                ? deleteStoredValueWithRetry(ATTEST_KEY_ID_KEY)
                : undefined,
              deleteAccountMetadata(ACTIVE_USER_ID_KEY),
              deleteAccountBoundMetadata(),
              deleteAccountMetadata(PENDING_DEEP_LINK_KEY),
              clearCacheScopeForSignOut(leavingUserId),
              sshTeardown,
              sshRowsTeardown,
              clearSessionAttentionForSignOut(),
              clearToolSummaryTranslations(),
            ]);
          });

          await Promise.allSettled([
            analyticsTeardown,
            durableTeardown,
            sessionScopedTeardown,
            chatTeardown,
          ]);
        } finally {
          setSignOutTeardownActive(false);
        }
      });
    },
    []
  );

  // A grant refusal (the refresh no longer mints a scope) ends the session once.
  useEffect(() => {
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
  }, [signOut]);

  // A foreground return is a good moment to let the next request renew; the
  // grant refreshes lazily per scope, so nothing rotates on AppState.

  const value = useMemo<AuthContextValue>(
    () => ({
      hasSession: utsUserId != null,
      utsUserId,
      isLoading,
      sessionEnded,
      authEpoch,
      isSigningOut,
      restoreFailed,
      retryRestore,
      signInWithUts,
      signInWithUtsSession,
      signOut,
    }),
    [
      utsUserId,
      isLoading,
      sessionEnded,
      authEpoch,
      isSigningOut,
      restoreFailed,
      retryRestore,
      signInWithUts,
      signInWithUtsSession,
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
