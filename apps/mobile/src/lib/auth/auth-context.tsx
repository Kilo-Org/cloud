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
import { AppState } from 'react-native';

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
import { queryClient } from '@/lib/query-client';
import { bumpAuthEpoch, currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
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
import { mobileUtsConfig } from '@/lib/auth/uts-config';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { readRecord, resumeLegacyCredentialCleanup } from '@/lib/auth/uts-grant-store';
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
import { takeAccountIndependentLaunchUrl } from '@/lib/native-launcher-surfaces';
import { resetPurchaseErrorToastDedup } from '@/lib/credits/use-store-credit-purchase';
import {
  isSignOutActive,
  setSignOutActive,
  subscribeSignOutActive,
} from '@/lib/auth/sign-out-state';
import { setBlockedAccountExplanation } from '@/lib/auth/blocked-account-state';
import { clearCacheScopeForSignOut, readCachedUserId } from '@/lib/persist/read-cache';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
import { clearToolSummaryTranslationMemoryForSignOut } from '@/lib/tool-summary-translation/tool-summary-translation-runtime';
import { clearSessionAttentionForSignOut } from '@/lib/session-attention';
import { clearRecentPrs } from '@/lib/pr-review/recent-prs';
import { clearViewedFiles } from '@/lib/pr-review/viewed-files';
import {
  ACTIVE_USER_ID_KEY,
  AUTH_TOKEN_KEY,
  CHAT_BACKENDS_KEY,
  LIVE_SESSION_FILTERS_KEY,
  NOTIFICATION_PROMPT_SEEN_KEY,
  ORGANIZATION_PERSONAL_STORAGE_KEY,
  ORGANIZATION_STORAGE_KEY,
  PENDING_DEEP_LINK_KEY,
  PICKER_LAUNCH_CONTEXT_KEY,
  PICKER_RESTORE_RECORD_KEY,
  SESSION_FILTERS_KEY,
} from '@/lib/storage-keys';
import { clearTelemetryDecision } from '@/lib/telemetry/controller';
import { clearSentryUser } from '@/lib/sentry-context';
import { purgePostHogPersistence } from '@/lib/telemetry/posthog-storage';
import {
  beginAuthenticatedOwner,
  getAuthenticatedOwner,
  markRestoredAuthenticatedOwner,
} from '@/lib/context-scope';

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

type RefusedGrant = { epoch: number; refreshToken: string };
type SignOut = (ended?: boolean, cause?: AuthSignOutCause, refused?: RefusedGrant) => Promise<void>;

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
  signInWithUts: (signal: AbortSignal) => Promise<void>;
  reconnectWithUts: (signal: AbortSignal) => Promise<void>;
  reauthorizeWidget: (signal: AbortSignal) => Promise<boolean>;
  signOut: SignOut;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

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
  const load = useCallback(async () => {
    restoreSequence.current += 1;
    const sequence = restoreSequence.current;
    // A push or a background task can launch the app while the device is
    // locked, and the keychain then refuses every read. That is not an
    // unreadable session: hold the loading state until unlock and read afresh.
    if (!isProtectedDataAvailable()) {
      await whenProtectedDataAvailable();
    }
    // Capture the epoch before any asynchronous read: every later check —
    // including the catch below — fences against this moment, so a sign-out
    // or newer sign-in during bootstrap can never be followed by the
    // preloaded token being restored into React state or the token owner.
    let epoch = currentAuthEpoch();
    let lockedDuringRead = false;
    try {
      {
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
          await chainSave('auth-transition', async () => {
            const stored = await readRecord();
            if (
              isRestoreCurrent() &&
              stored?.kind === 'grant' &&
              stored.refreshToken === session.refreshToken
            ) {
              restore.store.publishMobileGrant(session, restore.epoch);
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
            markRestoredAuthenticatedOwner(result.session.subject.userId);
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
            setManagedAuthOwner({ kind: 'signedOut' });
            setOfflineUtsUserId(undefined);
            clearSystemSearchIndexOnSignedOutLaunch();
            setCurrentDeepLinkUserId(null);
            setUtsUserId(undefined);
          }
          return;
        }
        if (!isProtectedDataAvailable()) {
          throw new MobileUtsError('stored_grant_unavailable');
        }
      }
      // The managed store proved no grant. A stored legacy credential is read
      // only as the reconnect marker; it is never restored as a session.
      const stored = await readStoredValueWithRetry(AUTH_TOKEN_KEY);
      if (sequence !== restoreSequence.current || !isCurrentAuthEpoch(epoch) || isSignOutActive()) {
        return;
      }
      // The credential state is now known — a stored session restores below,
      // or genuinely none exists and login is the correct destination. Clear
      // a settled restore error here, not in `retryRestore`: a retry holds
      // the error surface until this point (success moves past it, failure
      // re-settles it in the catch), so the surface never blanks mid-retry.
      setRestoreFailed(false);

      if (stored) {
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
        setManagedAuthOwner({ kind: 'unresolved' });
        setOfflineUtsUserId(undefined);
        setReconnectRequired(true);
        setToken(undefined);
      } else if (isCurrentAuthEpoch(epoch) && !isSignOutActive()) {
        setManagedAuthOwner({ kind: 'signedOut' });
        setOfflineUtsUserId(undefined);
        clearActiveToken();
        setToken(undefined);
        setReconnectRequired(false);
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
      if (sequence !== restoreSequence.current) {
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
      if (!lockedDuringRead && sequence === restoreSequence.current) {
        setIsLoading(false);
      }
    }
    if (lockedDuringRead) {
      await load();
    }
  }, []);

  useEffect(() => {
    // Android can recreate the activity without restarting JavaScript. Later provider mounts
    // and root-boundary Retry remounts must read current credentials rather than the snapshot
    // from before sign-in or a credential change.
    void load();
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

  const publishSignIn = useCallback(
    async (credential: {
      readonly session: MobileUtsSession;
      readonly epoch: number;
      readonly signal: AbortSignal;
    }) => {
      // The ENTIRE sign-in body runs inside the FIFO auth-transition queue, so
      // a sign-in queued behind an in-flight sign-out lands only after the
      // full teardown, and a sign-out queued behind a sign-in signs that new
      // session out (documented, correct FIFO semantics).
      const utsStore = await import('@/lib/auth/uts-session');
      await chainSave('auth-transition', async () => {
        let restoreUtsFences: (() => void) | undefined = undefined;
        try {
          if (
            credential.signal.aborted ||
            !isCurrentAuthEpoch(credential.epoch) ||
            hasReconnectLegacyOwner()
          ) {
            throw new MobileUtsError('superseded');
          }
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
          // Close admission before publishing the pending generation.
          setSignOutTeardownActive(true);
          setSignOutActive(true);
          bumpAuthEpoch();
          beginAuthenticatedOwner();
          // Blank the prior account's glanceable surface before the new grant
          // is published, so a direct account switch never shows the previous
          // account.
          writeSignedOutSnapshotAndEnd();
          setAuthEpoch(currentAuthEpoch());
          setToken(undefined);
          clearActiveToken();
          const epoch = currentAuthEpoch();
          // Clear the guard so a later refused refresh can sign out again.
          isSignedOutReference.current = false;
          setSessionEnded(false);
          setRestoreFailed(false);
          trackEvent('login');
          resetPurchaseErrorToastDedup();
          // Resolve what an earlier sign-out of this account still owes before
          // this session registers anything a lookup could observe.
          utsStore.publishMobileGrant(credential.session, epoch);
          await resumeDeliveryCleanup({
            epoch,
            userId: credential.session.subject.userId,
            getToken: () => utsStore.mobileDeliveryRetirementToken(epoch),
            lookups: true,
          });
          // A direct account switch must not keep the prior account's query
          // cache: the org list is keyed account-independently, so a stale
          // list would otherwise drive a false lost-org blank in the org
          // fence.
          queryClient.clear();
          setOfflineUtsUserId(undefined);
          setCurrentDeepLinkUserId(credential.session.subject.userId);
          setUtsUserId(credential.session.subject.userId);
          setReconnectRequired(false);
          // The teardown window and the sign-out fence close only here, after
          // the new session is published: a request from the previous session
          // that settles between the await above and this block carries its
          // own refusal, and must not raise the blocked-account explanation
          // (or any other previous-session state) over the account just signed
          // in. React batches the same synchronous block into one render, so
          // the read-cache mount subscribes on the first new-session commit
          // exactly as before.
          setSignOutTeardownActive(false);
          // A successful sign-in is the one event that proves the block no
          // longer applies, so it clears the blocked-account explanation the
          // signed-out surface would otherwise keep showing.
          setBlockedAccountExplanation(null);
          // The sign-out fence opens so the read-cache mount can subscribe for
          // the new session, and the reactive `isSigningOut` follows the same
          // flag.
          setSignOutActive(false);
          setManagedAuthOwner({
            kind: 'account',
            userId: credential.session.subject.userId,
            epoch,
          });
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
          // Every account boundary drops the session-scoped local state:
          // trusted hosts, image confirms, media caches, temp copies, and the
          // device-wide records that belong to an account (the OS launcher
          // surfaces and the durable last-opened-session and last-route
          // records). It runs in the same synchronous block as the publish,
          // ahead of every read a derived surface performs.
          clearSessionScopedState();
        } finally {
          restoreUtsFences?.();
        }
      });
    },
    []
  );

  const signInWithUts = useCallback(
    async (signal: AbortSignal) => {
      if (hasReconnectLegacyOwner()) {
        throw new MobileUtsError('superseded');
      }
      const epoch = currentAuthEpoch();
      // Only the native browser arm loads the Expo attestation and crypto modules.
      const { authorizeMobile, discardMobileSession } = await import('@/lib/auth/uts-login');
      const session = await authorizeMobile(signal);
      if (!session) {
        return;
      }
      try {
        await publishSignIn({ session, epoch, signal });
      } catch (error) {
        await discardMobileSession(session);
        if (!signal.aborted) {
          throw error;
        }
      }
    },
    [publishSignIn]
  );

  const reauthorizeWidget = useCallback(async (signal: AbortSignal) => {
    const owner = getManagedAuthOwner();
    if (owner.kind !== 'account' || isSignOutActive()) {
      throw new MobileUtsError('superseded');
    }
    // The reauthorization uses native browser and widget key operations.
    const { reauthorizeMobileWidget } = await import('@/lib/auth/uts-widget-reauthorize');
    const replaced = await reauthorizeMobileWidget(owner.userId, owner.epoch, signal);
    return replaced;
  }, []);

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
    const { authorizeMobile, discardMobileSession } = await import('@/lib/auth/uts-login');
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
        await discardMobileSession(candidate);
      }
    }
  }, []);

  const signOut = useCallback<SignOut>(async (ended, reason, refused) => {
    // The ENTIRE sign-out body runs inside the FIFO auth-transition queue.
    // Dedupe inside the queued run, not at enqueue: a sign-out queued behind
    // an in-flight sign-out (or after a completed teardown) no-ops, so
    // double sign-out runs teardown exactly once.
    await chainSave('auth-transition', async () => {
      const epoch = refused?.epoch;
      if (isSignedOutReference.current || (epoch !== undefined && !isCurrentAuthEpoch(epoch))) {
        return;
      }
      if (refused !== undefined) {
        const stored = await readRecord();
        if (stored?.kind !== 'grant' || stored.refreshToken !== refused.refreshToken) {
          return;
        }
      }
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
      const managedOwner = getManagedAuthOwner();
      const signOutEpoch = currentAuthEpoch();
      const retiringUserId = retiringAccountOf(managedOwner);
      setManagedAuthOwner({ kind: 'unresolved' });
      try {
        const store = await import('@/lib/auth/uts-session');
        const release = pauseActivityUpserts(signOutEpoch);
        try {
          if (retiringUserId !== undefined && !ended) {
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
          }
          await store.retireMobileGrant();
          writeSignedOutSnapshotAndEnd();
        } finally {
          release();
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
      beginAuthenticatedOwner();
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
          // A failed account-local delete must not skip the other cleanup work.
          await Promise.allSettled([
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

  // The managed grant is the only session. Its refusal handler ends the
  // session, and the managed transport renews its own scoped access tokens, so
  // there is no legacy refresh path to drive here.
  useEffect(() => {
    const subscription = new AbortController();
    let unregister: (() => void) | undefined = undefined;
    void (async () => {
      const { setMobileGrantRefusedHandler } = await import('@/lib/auth/uts-session');
      if (!subscription.signal.aborted) {
        unregister = setMobileGrantRefusedHandler(async (epoch, refreshToken) => {
          await signOut(true, 'session_ended', { epoch, refreshToken });
        });
      }
    })();
    return () => {
      subscription.abort();
      unregister?.();
    };
  }, [signOut]);

  useEffect(() => {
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
      signInWithUts,
      reconnectWithUts,
      reauthorizeWidget,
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
      signInWithUts,
      reconnectWithUts,
      reauthorizeWidget,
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
