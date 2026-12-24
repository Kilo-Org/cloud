/* eslint-disable max-lines -- root layout bootstrap: auth/consent/update gating, notification wiring, theme readiness gate, the reveal render, and the Sentry error-boundary wrap are kept together */
import '../global.css';
import '@/lib/cloud-agent-runtime';
// Enter the local Android Live Update module's JS in the main process on both
// platforms: its import side effect registers the Live Update sink on the one
// platform that can load it, and the require is the capability gate (see the
// module's src/index.ts). Imported by path: the module is autolinked from
// modules/ and intentionally absent from dependencies.
import '../../modules/active-agents-live-update/src';
// Registers the iOS Live Activity and widget sink with the glanceable
// publisher. iOS-only by capability (WidgetKit/ActivityKit): the module loads
// on Android but registers nothing there.
import '@/glanceable-ios/register';

import { installE2EWebSocketLatency } from '@/lib/e2e-ws-latency';

// Deep imports of only the two weights this app renders. The package barrel
// (`@expo-google-fonts/jetbrains-mono`) require()s all 16 weights at module
// scope and Metro does not tree-shake, so importing it ships ~1.63MB of unused
// font bytes. The per-weight subpaths pull only the two used `.ttf` files.
import { JetBrainsMono_500Medium } from '@expo-google-fonts/jetbrains-mono/500Medium';
import { JetBrainsMono_600SemiBold } from '@expo-google-fonts/jetbrains-mono/600SemiBold';
import { RobotoMono_500Medium } from '@expo-google-fonts/roboto-mono/500Medium';
import { type StartupOutcome } from '@kilocode/app-shared/analytics';
import * as Sentry from '@sentry/react-native';
import { reloadAppAsync } from 'expo';
import { loadAsync, useFonts } from 'expo-font';
import {
  type ErrorBoundaryProps,
  type Href,
  Slot,
  ThemeProvider,
  useGlobalSearchParams,
  usePathname,
  useRouter,
  useSegments,
  useUnstableGlobalHref,
} from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { ShareIntentProvider } from 'expo-share-intent';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  createLoginRedirectLatch,
  loginRedirectDecision,
} from '@/lib/navigation/login-redirect-latch';
import { useRootNavigationReady } from '@/lib/navigation-ready';
import { useTranslation } from 'react-i18next';
import { View, type ViewInstance } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import { AnimatedSplashOverlay } from '@/components/animated-splash-overlay';
import { AppRootProviders } from '@/components/app-root-providers';
import { BlockedAccountSurface } from '@/components/blocked-account-surface';
import { BootstrapErrorScreen } from '@/components/bootstrap-error-screen';
import { BootstrapLoadingSurface } from '@/components/bootstrap-loading-surface';
import { DesignGateProbe } from '@/components/design-gate-probe';
import { OfflineBannerSpaceGate } from '@/components/offline-banner';
import { StateSurface } from '@/components/centered-state-surface';
import { LanguageReloadErrorScreen } from '@/components/language-reload-error-screen';
import { RuntimeErrorScreen } from '@/components/runtime-error-screen';
import { SettingsConfirmHost } from '@/components/settings-confirm-host';
import { splashContentScale } from '@/components/splash-reveal';
import { announceForA11y, requestA11yFocus } from '@/lib/a11y/announce';
import { MotionProvider } from '@/lib/a11y/motion';
import { isAppLandingSegments } from '@/lib/agent-attachments/picker-launch-restore';
import { useAppUnlock } from '@/lib/app-unlock-context';
import { useAuth } from '@/lib/auth/auth-context';
import { useBlockedAccountFromAccountRead } from '@/lib/auth/account-blocked-read';
import {
  getBlockedAccountExplanation,
  setBlockedAccountExplanation,
  subscribeBlockedAccount,
} from '@/lib/auth/blocked-account-state';
import { buildBlockedAccountSupportLink } from '@/lib/auth/blocked-account-support';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { openExternalUrl } from '@/lib/external-link';
import {
  resolveBootstrapDecision,
  shouldAnnounceContentReady,
  shouldShowBootstrapLoading,
  shouldShowBootstrapLoadingSurface,
} from '@/lib/bootstrap-decision';
import { consentModeForSearchParam } from '@/components/consent/consent-mode';
import { checkConsentGate } from '@/lib/consent-gate';
import { subscribeToConsentChanges } from '@/lib/consent';
import { shouldStartAnalytics } from '@/lib/analytics-consent';
import { isPostHogReady, subscribeToPostHogReady } from '@/lib/analytics/posthog';
import { drainStartupTimings } from '@/lib/startup-drain';
import { isStartupComplete, markStartup, markStartupComplete } from '@/lib/startup-timing';
import { prefetchCurrentUser } from '@/lib/startup-prefetch';
import { useAnalyticsConsentGate } from '@/lib/hooks/use-analytics-consent-gate';
import { useForceUpdate } from '@/lib/hooks/use-force-update';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useRestoredAccountId } from '@/lib/hooks/use-restored-account-id';
import { getAuthenticatedOwner, subscribeAuthenticatedOwner } from '@/lib/context-scope';
import { useRestoreErrorHold } from '@/lib/hooks/use-restore-error-hold';
import { useScreenTracking } from '@/lib/hooks/use-screen-tracking';
import { useSystemSearchOpenListener } from '@/lib/hooks/use-system-search-open-listener';
import { useNavigationTheme } from '@/lib/hooks/use-navigation-theme';
import { applyThemePreference, useThemePreference } from '@/lib/hooks/use-theme-preference';
import { i18n } from '@/i18n';
import { clearDirectionAttemptAsync } from '@/i18n/direction-attempt';
import { retryLanguageStartupDirectionAsync } from '@/i18n/startup-direction-run';
import { useLanguagePreference } from '@/lib/hooks/use-language-preference';
import { useTrackingPermissionPrompt } from '@/lib/hooks/use-tracking-permission-prompt';
import { useLanguageStartupPreparation } from '@/lib/hooks/use-language-startup-preparation';
import {
  applyConsumedPendingDeepLink,
  captureLaunchDeepLink,
  clearPendingDeepLink,
  consumePendingDeepLink,
  getPendingDeepLinkArrival,
  getPendingDeepLinkSnapshot,
  subscribeToPendingDeepLink,
  wasLaunchAppRouteCaptured,
  wasLaunchLinkHandled,
} from '@/lib/deep-link-launch';
import { usePendingDeepLinkRestore } from '@/lib/hooks/use-pending-deep-link-restore';
import { usePendingShareIntake } from '@/lib/hooks/use-pending-share-intake';
import { registerNeedsInputCategories } from '@/lib/notification-actions';
import { useOrganization } from '@/lib/organization-context';
import {
  checkInitialNotification,
  ensureAndroidNotificationChannels,
  setupNotificationBackgroundHandler,
  setupNotificationHandler,
  setupNotificationPermissionGate,
  setupNotificationResponseHandler,
} from '@/lib/notifications';
import { restorePersistedCacheOnColdStart } from '@/lib/persist/read-cache';
import { queryClient } from '@/lib/query-client';
import { useTRPC } from '@/lib/trpc';
import { readNotificationPreviewsIfLoaded } from '@/lib/hooks/agent-push-preference';
import {
  isSessionDestinationHref,
  shouldDeliverPendingDeepLink,
} from '@/lib/pending-deep-link-delivery';
import { resolvePendingNavigation } from '@/lib/pending-navigation';
import {
  isShellReadyForShare,
  resolvePendingShareNavigation,
  SHARE_INTENT_OPTIONS,
  type ShellReadyForShareInput,
} from '@/lib/pending-share-navigation';
import {
  consumeLastRouteForRepair,
  getLastRouteHydrationVersion,
  isLastRouteHydrated,
  noteRestoredRouteOpen,
  prepareLastRouteRepair,
  subscribeLastRoute,
} from '@/lib/last-route';
import { shouldRepairRestoredRoute } from '@/lib/last-route-repair';
import { lastRouteHrefFrom } from '@/lib/last-route-recordable';
import { useRecordLastRoute } from '@/lib/hooks/use-record-last-route';
import { setSharePersistUserId } from '@/lib/share-payload';
import { captureSystemSearchLaunch } from '@/lib/system-search-route';
import { setSentryContext } from '@/lib/sentry-context';
import { initSentry } from '@/lib/sentry-init';
import { installErrorReporting } from '@/lib/telemetry/install-error-reporting';
import { isKeychainInteractionRefused } from '@/lib/telemetry/secure-store-events';
import { useSentryConsentSync } from '@/lib/hooks/use-sentry-consent-sync';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { reapTempFiles } from '@/lib/temp-file-registry';

// No-op unless E2E_LATENCY_WS_MS is set at bundle time (see lib/e2e-ws-latency).
installE2EWebSocketLatency();

initSentry(false);
// Install the Sentry sink and the global fetch wrapper before any other
// module-scope side effect can start a request.
installErrorReporting();

// Kick the font load off at module scope so it overlaps JS bootstrap; the
// same family names make `loadAsync` dedupe with the `useFonts` call in
// RootLayoutNav. A failure here is ignored — `useFonts` stays the owner of
// `fontsError`.
function preloadStartupFonts(): void {
  void (async () => {
    try {
      await loadAsync({ JetBrainsMono_500Medium, JetBrainsMono_600SemiBold, RobotoMono_500Medium });
    } catch {
      // useFonts stays the owner of fontsError.
    }
  })();
}

void SplashScreen.preventAutoHideAsync();
void ensureAndroidNotificationChannels();
// The Approve / Reply / Open PR / Open session buttons a needs-input
// notification carries; idempotent, one pass per launch.
void registerNeedsInputCategories();
setupNotificationHandler();
// The Live Activity waits for the notification grant, so a fresh install never
// meets iOS's "Allow Live Activities?" prompt before the user asked for alerts.
setupNotificationPermissionGate();
// Applies the aggregate glanceable push while backgrounded/killed via a
// headless expo-notifications task; see setupNotificationBackgroundHandler.
setupNotificationBackgroundHandler();
checkInitialNotification();
captureLaunchDeepLink();
// A tap on a result in the phone's own search: capture the cold-launch payload
// now, before any screen mounts. The warm `onSystemSearchOpen` wake-up is held
// by the mounted layout (useSystemSearchOpenListener below). Both feed the
// pending deep-link slot the layout already consumes.
captureSystemSearchLaunch();
prefetchCurrentUser();
preloadStartupFonts();

function RootLayoutNav({
  languageReady,
  setLanguageReady,
}: Readonly<{
  languageReady: boolean;
  setLanguageReady: (ready: boolean) => void;
}>) {
  const {
    token,
    utsUserId,
    isLoading: authLoading,
    isSigningOut,
    signOut,
    restoreFailed,
    retryRestore,
  } = useAuth();
  const { status: appLockStatus } = useAppUnlock();
  const hasSession = token != null || utsUserId != null;
  const { updateRequired } = useForceUpdate();
  const [fontsLoaded, fontsError] = useFonts({
    JetBrainsMono_500Medium,
    JetBrainsMono_600SemiBold,
    RobotoMono_500Medium,
  });
  const segments = useSegments();
  const pathname = usePathname();
  const globalHref = useUnstableGlobalHref();
  const { mode } = useGlobalSearchParams<{ mode?: string }>();
  const router = useRouter();
  const trpc = useTRPC();
  const preferencesQueryKey = useMemo(
    () => trpc.user.getNotificationPreferences.queryOptions().queryKey,
    [trpc]
  );
  // The warm answer to one of the app's own notification actions. It lives here,
  // not at the layout root, because the notification it posts in place of the
  // acted-on one follows the user's message-preview choice, read from the
  // preferences query this tree holds. A response arriving before this mount is
  // still covered by the background task and by `checkInitialNotification`.
  useEffect(() => {
    const subscription = setupNotificationResponseHandler({
      readPreviews: () => readNotificationPreviewsIfLoaded(queryClient, preferencesQueryKey),
    });
    return () => {
      subscription.remove();
    };
  }, [preferencesQueryKey]);

  // The root navigation container's readiness. `store.assertIsReady()` throws
  // when `navigationRef.isReady()` is false — the exact crash
  // "Attempted to navigate before mounting the Root Layout component" — and
  // that bit is the container's focus adapter, true only after the root
  // navigator's mount effects. The navigation *state* exists earlier (it is
  // assigned during render), so every router call below gates on this hook
  // instead: none lands in the mount window.
  const navigationReady = useRootNavigationReady();
  // The gated pending-deep-link consumer below switches to the tapped
  // notification's organization through this provider before it navigates.
  const { setOrganizationId, retry: retryOrganization } = useOrganization();
  const { preference: themePreference, hasLoaded: themeHasLoaded } = useThemePreference();
  const { hasLoaded: languageHasLoaded } = useLanguagePreference();
  const { t } = useTranslation();
  const {
    userId: readUserId,
    email: readEmail,
    isLoading: userIdLoading,
    isError: userIdError,
    error: userIdQueryError,
    isUnreachable: userIdUnreachable,
    isFetching: userIdFetching,
    refetch: refetchUserId,
  } = useCurrentUserId({ enabled: hasSession });
  const otherAccount = utsUserId != null && readUserId != null && readUserId !== utsUserId;
  const userId = otherAccount ? undefined : readUserId;
  const email = otherAccount ? undefined : readEmail;
  // A cold start that cannot reach the API has no confirmed account once the
  // read cache holding the last confirmation has expired. The identity hint
  // names the account the restored credentials belong to (see
  // `useRestoredAccountId`), so the app opens on it and what runs on the device
  // — a chat with an on-device model — works with no connection. An answer
  // that refuses the credentials is not covered and still settles on the error.
  const authenticatedOwner = useSyncExternalStore(
    subscribeAuthenticatedOwner,
    getAuthenticatedOwner
  );
  const restoredUserId = useRestoredAccountId(
    authenticatedOwner.authEpoch,
    authenticatedOwner.restored
  );
  const offlineUserId = userId === undefined && userIdUnreachable ? restoredUserId : null;
  const accountUserId = userId ?? offlineUserId ?? undefined;
  const identityLoading = userIdLoading && offlineUserId === null;
  const identityError = otherAccount || (userIdError && offlineUserId === null);
  const blockedAccountExplanation = useSyncExternalStore(
    subscribeBlockedAccount,
    getBlockedAccountExplanation
  );
  // The current-user read is the first authenticated call a restored account
  // makes, so a blocked account's context-level refusal lands on it: the
  // envelope carries `accountBlocked`, which turns the generic "could not load
  // your account" surface into the block explanation. The same read is how the
  // explanation leaves again: a later attempt that reaches the account clears
  // it, and the overlay's Retry is exactly such an attempt. The hook reads the
  // raw query error, not the derived boolean: only the error object carries
  // the flag.
  useBlockedAccountFromAccountRead({
    error: userIdQueryError,
    userId,
    enabled: hasSession,
    fetching: userIdFetching,
    // Every query refused while the account was blocked holds a cached
    // failure, so the reveal would show stale error cards until each surface
    // is retried by hand. Refetch the tree instead: a lifted block makes those
    // reads answer. The identity read is the exception — it is the read that
    // just answered, so invalidating it would only refetch it. The stored
    // organization choice is not a query — its provider keeps the failed
    // restore in its own state — so it is retried through the same call its
    // own Retry makes.
    onAnswered: () => {
      const identityPath = trpc.user.getMe.pathKey()[0];
      void queryClient.invalidateQueries({
        predicate: query => {
          // tRPC stores the procedure path as the key's first element.
          const path = query.queryKey[0];
          return !(
            Array.isArray(path) &&
            path.length === identityPath.length &&
            path.every((segment, index) => segment === identityPath[index])
          );
        },
      });
      retryOrganization();
    },
  });
  const [consentChecked, setConsentChecked] = useState(false);
  const [needsConsent, setNeedsConsent] = useState(false);
  const [optionalConsent, setOptionalConsentState] = useState(false);
  const [consentCheckError, setConsentCheckError] = useState<unknown>(null);
  const [consentCheckRetryKey, setConsentCheckRetryKey] = useState(0);
  // A recreated activity has no splash once this runtime completed startup.
  const [startupFinished, setStartupFinished] = useState(isStartupComplete);
  // Reactive snapshot so the drain effect re-triggers when the PostHog
  // client becomes ready after async init.
  const postHogReady = useSyncExternalStore(subscribeToPostHogReady, isPostHogReady);

  useEffect(() => {
    if (fontsError) {
      Sentry.captureException(fontsError, {
        tags: { 'error.subsystem': 'startup', 'error.operation': 'load_fonts' },
      });
    }
  }, [fontsError]);

  useEffect(() => {
    let authState: 'error' | 'loading' | 'signed_in' | 'signed_out' = 'signed_out';
    if (isSigningOut) {
      authState = 'signed_out';
    } else if (authLoading || userIdLoading) {
      authState = 'loading';
    } else if (userIdError) {
      authState = 'error';
    } else if (hasSession && userId) {
      authState = 'signed_in';
    }
    setSentryContext({
      userId: authState === 'signed_in' ? (userId ?? null) : null,
      authState,
      telemetryMode: consentChecked && !needsConsent && optionalConsent ? 'optional' : 'mandatory',
    });
  }, [
    authLoading,
    consentChecked,
    isSigningOut,
    needsConsent,
    optionalConsent,
    hasSession,
    userId,
    userIdError,
    userIdLoading,
  ]);

  // Cold-start read-cache restore: best effort, never blocks startup. Starts
  // before the auth gate resolves so allowlisted queries can hydrate under
  // the splash; the authenticated mount abandons or rescopes it on identity.
  useEffect(() => {
    void restorePersistedCacheOnColdStart(queryClient);
  }, []);

  // Restore a deep-link destination persisted before process death. Waits for
  // auth bootstrap to settle into a state where the account binding is known:
  // a persisted record is account-bound, and the token owner publishes the
  // signed-in user id before `authLoading` clears. Restoring earlier compares
  // an account-bound record against a null user id, so a signed-in cold start
  // would delete its own destination — and a FAILED restore is not a
  // signed-out answer, so the hook also holds the restore through the
  // retryable error surface.
  usePendingDeepLinkRestore({ authLoading, restoreFailed });

  // Scope share persistence to the current account (DEC-01): null while signed
  // out, so a share captured signed out never persists (in-memory only, and a
  // same-process login can still open the gate).
  useEffect(() => {
    setSharePersistUserId(userId ?? null);
  }, [userId]);

  // Reactive hydration version so the relaunch repair below re-runs when the
  // restart read settles (a restored record lands, or reads as absent).
  const lastRouteHydratedVersion = useSyncExternalStore(
    subscribeLastRoute,
    getLastRouteHydrationVersion
  );

  // Record the focused in-app route on every navigation commit, so a process
  // death restores the screen the person had on screen instead of the base
  // Intent's stale deep link. Account-scoped: a signed-out launch records
  // nothing. The hook itself holds recording until the store's restart read
  // has settled, so the repair effect (declared later, same render pass) reads
  // the persisted record before this process's first commit can overwrite it.
  useRecordLastRoute({ userId: accountUserId });

  useSentryConsentSync(consentChecked && !needsConsent && optionalConsent, initSentry);

  const fontsReady = fontsLoaded || fontsError !== null;
  // The force-update check is deliberately absent: it is a live network round
  // trip that fails open in every branch (lib/hooks/use-force-update), so
  // holding first paint for it only ever costs time. `updateRequired` starts
  // false, first paint happens, and the effect below routes to /force-update
  // if the check later says an update is required.
  const isLoading =
    authLoading || !fontsReady || !themeHasLoaded || !languageHasLoaded || !languageReady;

  // Startup phase timings (lib/startup-timing). Idempotent per mark, so this
  // effect re-runs freely as gates settle. `identityLoading` is false while the
  // query is disabled, so it only counts once there is a token.
  useEffect(() => {
    if (!authLoading) {
      markStartup('auth_ready');
    }
    if (fontsReady) {
      markStartup('fonts_ready');
    }
    if (themeHasLoaded) {
      markStartup('theme_ready');
    }
    if (hasSession && !identityLoading) {
      markStartup('user_ready');
    }
    if (consentChecked) {
      markStartup('consent_ready');
    }
  }, [authLoading, fontsReady, themeHasLoaded, hasSession, identityLoading, consentChecked]);

  useEffect(() => {
    if (themeHasLoaded) {
      applyThemePreference(themePreference);
    }
  }, [themeHasLoaded, themePreference]);

  // The startup language preparation: one pass per preference load, plus the
  // deferred readiness-driven return navigation (both effects moved into the
  // hook). Its returned failure bit owns the Retry/Continue screen below.
  const { languageReloadFailed, dismissLanguageReloadFailure } = useLanguageStartupPreparation({
    navigationReady,
    setLanguageReady,
  });

  const inAuthGroup = segments[0] === '(auth)';
  const inForceUpdate = segments[0] === 'force-update';
  const onConsentRoute = pathname === '/consent' || pathname === '/consent-details';
  // Groups are not part of `pathname`, so both the (app) and the (auth)
  // legal screen answer to `/legal/<document>`.
  const onLegalRoute = pathname.startsWith('/legal/');
  const onConsentReviewRoute = onConsentRoute && consentModeForSearchParam(mode) === 'review';
  const onGateRoute = (segments as readonly string[]).includes('share-gate');

  // The bootstrap guards shared by the routing decision and the shell-readiness
  // check. App Lock, sign-out teardown, and the blocked overlay are layered on
  // only for the readiness check, so the decision keeps settling (and lets
  // those surfaces present) independently of them.
  const bootstrapGate = useMemo(
    () => ({
      hasToken: hasSession,
      isLoading,
      updateRequired,
      inAuthGroup,
      inForceUpdate,
      userIdLoading: identityLoading,
      userIdError: identityError,
      consentCheckError: consentCheckError != null,
      consentChecked,
      needsConsent,
      onConsentRoute,
      onConsentReviewRoute,
    }),
    [
      hasSession,
      isLoading,
      updateRequired,
      inAuthGroup,
      inForceUpdate,
      identityLoading,
      identityError,
      consentCheckError,
      consentChecked,
      needsConsent,
      onConsentRoute,
      onConsentReviewRoute,
    ]
  );
  const shellGate = useMemo<ShellReadyForShareInput>(
    () => ({
      ...bootstrapGate,
      appLockStatus,
      isSigningOut,
      accountBlocked: blockedAccountExplanation !== null,
      languageReloadFailed,
      restoreFailed,
    }),
    [
      bootstrapGate,
      appLockStatus,
      isSigningOut,
      blockedAccountExplanation,
      languageReloadFailed,
      restoreFailed,
    ]
  );
  const isShellReady = isShellReadyForShare(shellGate);
  const { pendingShareId, releasePendingShare } = usePendingShareIntake({ userId, isShellReady });

  useEffect(() => {
    let cancelled = false;

    async function checkConsent() {
      if (!hasSession || !accountUserId) {
        setConsentChecked(false);
        setNeedsConsent(false);
        setOptionalConsentState(false);
        setConsentCheckError(null);
        return;
      }

      const result = await checkConsentGate(accountUserId);
      if (cancelled) {
        return;
      }

      if (result.status === 'error') {
        // A locked device refusing the keychain read is that device state, not
        // a defect; the gate reports its own retry state below either way.
        if (!isKeychainInteractionRefused(result.error)) {
          Sentry.captureException(result.error, {
            tags: { 'error.subsystem': 'consent', 'error.operation': 'read_decision' },
          });
        }
        setNeedsConsent(false);
        setOptionalConsentState(false);
        setConsentChecked(false);
        setConsentCheckError(result.error);
        return;
      }

      if (result.status === 'accepted') {
        setOptionalConsentState(result.optional);
      } else {
        setOptionalConsentState(false);
      }
      setConsentCheckError(null);
      setNeedsConsent(result.status === 'needs-consent');
      setConsentChecked(true);
    }

    void checkConsent();

    return () => {
      cancelled = true;
    };
  }, [hasSession, token, utsUserId, accountUserId, consentCheckRetryKey]);

  useEffect(() => {
    if (!hasSession || !accountUserId) {
      return undefined;
    }

    const unsubscribe = subscribeToConsentChanges(change => {
      if (change.userId !== accountUserId) {
        return;
      }

      setNeedsConsent(!change.hasAccepted);
      setOptionalConsentState(change.optional);
      setConsentChecked(true);
    });

    return unsubscribe;
  }, [hasSession, token, utsUserId, accountUserId]);

  useTrackingPermissionPrompt(
    optionalConsent && shouldStartAnalytics({ hasToken: hasSession, consentChecked, needsConsent })
  );
  useAnalyticsConsentGate({
    authLoading,
    hasToken: hasSession,
    userIdLoading,
    consentChecked,
    consentCheckFailed: consentCheckError != null,
    needsConsent,
    email,
    accountId: userId,
    optionalConsent,
  });
  // Screen capture must wait for consent: analytics eligibility is decided
  // only after the account's consent decision has loaded without error.
  const bootstrapSettled = hasSession && consentChecked && !needsConsent && !consentCheckError;
  useScreenTracking(bootstrapSettled);

  // Memoized because the repair effect below keys on it: a plain call would
  // hand the effect a new object identity every render and re-run it each time.
  const decision = useMemo(
    () =>
      resolveBootstrapDecision({
        ...bootstrapGate,
        onLegalRoute,
        languageReloadFailed,
        restoreFailed,
      }),
    [bootstrapGate, onLegalRoute, languageReloadFailed, restoreFailed]
  );

  // The one-dispatch latch for the sign-out login redirect. The decision comes
  // from `useSegments()`, which only updates after the router commits, so a
  // sign-out re-emits `redirect-login` on every render while the segments still
  // name the group being left. A second replace replaces the login route again
  // — it unmounts and remounts, and the reader sees the destination arrive
  // twice. The latch is released by the first decision that leaves
  // `redirect-login`, so the next sign-out dispatches login afresh.
  const [loginRedirectLatch] = useState(createLoginRedirectLatch);

  useEffect(() => {
    // Every settled tag ends startup the same way: record the outcome once and
    // hand the splash over to the reveal.
    const settle = (reason: StartupOutcome) => {
      markStartupComplete(reason);
      setStartupFinished(true);
    };
    // Every redirecting tag navigates only once the root navigator accepts it.
    const redirect = (href: Href) => {
      if (!navigationReady) {
        return;
      }
      router.replace(href);
    };
    // Every decision passes through the latch: it admits one login dispatch, and
    // the decision that leaves `redirect-login` releases it for the next
    // sign-out. Waits hold it, because the tree has settled nowhere yet.
    const dispatchLoginRedirect = loginRedirectLatch.shouldDispatch({
      decision: loginRedirectDecision(decision.tag),
      navigationReady,
    });

    switch (decision.tag) {
      case 'settle-language-error': {
        settle('language-error');
        return;
      }
      case 'settle-restore-error': {
        settle('restore-error');
        return;
      }
      case 'wait-loading':
      case 'wait-user-consent': {
        return;
      }
      case 'redirect-force-update': {
        redirect('/force-update');
        return;
      }
      case 'settle-force-update': {
        settle('force-update');
        return;
      }
      case 'exit-force-update': {
        redirect('/(app)');
        return;
      }
      case 'settle-login': {
        settle('login');
        return;
      }
      case 'redirect-login': {
        if (dispatchLoginRedirect) {
          redirect('/(auth)/login');
        }
        return;
      }
      case 'settle-user-error': {
        settle('user-error');
        return;
      }
      case 'settle-consent-error': {
        settle('consent-error');
        return;
      }
      case 'settle-consent': {
        settle('consent');
        return;
      }
      case 'redirect-consent': {
        redirect('/(app)/consent' as Href);
        return;
      }
      case 'redirect-app': {
        redirect('/(app)');
        return;
      }
      case 'settle-app': {
        // The relaunch repair navigates to the recorded screen in this same
        // flush. Revealing the tree before the root navigator accepts
        // navigation, or before the record's restart read settles, would paint
        // the restored route first.
        if (!navigationReady || !isLastRouteHydrated()) {
          return;
        }
        settle('app');
        // Deep-link navigation is owned by the pendingDeepLink effect below.
        // Share-gate open is owned by the pendingShareId effect + isShellReadyForShare.
        break;
      }
      default: {
        const exhaustiveCheck: never = decision.tag;
        throw new Error(`Unhandled bootstrap decision: ${String(exhaustiveCheck)}`);
      }
    }
  }, [
    decision,
    navigationReady,
    router,
    setStartupFinished,
    lastRouteHydratedVersion,
    loginRedirectLatch,
  ]);

  // Reactive snapshot of the pending deep-link slot so a destination stashed
  // after the gate effect last ran (e.g. a notification tap while signed out,
  // or a restored persisted record) is consumed without waiting for an
  // unrelated dependency change.
  const pendingDeepLink = useSyncExternalStore(
    subscribeToPendingDeepLink,
    getPendingDeepLinkSnapshot
  );

  // Relaunch repair. When the process died, Android recreates the task with
  // its original base Intent, so a stale deep link (a notification or launcher
  // session link) replays as the initial route and the app reopens on a
  // session that may be long gone — the not-found screen. The last focused
  // in-app route was recorded on every navigation commit
  // (useRecordLastRoute); once bootstrap settles into the app and before the
  // hidden wrapper clears for the first frame, replace onto that route. A
  // missing, foreign-account, or gate route reads as no record: Home stays.
  //
  // The latch waits for the mirror read: `getLastRoute` hydrates
  // asynchronously, so a settle that runs before the read resolves would
  // otherwise read "no record", latch done, and never repair. The store is
  // observable (subscribeLastRoute notifies when the restored record lands),
  // so the effect re-runs on the read's completion and only then latches.
  // After that, one pass per process — a later navigation away from the
  // recorded route is never "repaired" back.
  const lastRouteRepairDone = useRef(false);
  useEffect(() => {
    if (lastRouteRepairDone.current) {
      return;
    }
    if (decision.tag !== 'settle-app') {
      return;
    }
    if (!navigationReady) {
      return;
    }
    if (!isLastRouteHydrated()) {
      return;
    }
    lastRouteRepairDone.current = true;
    // Consume-and-latch: the recorder holds writes until this ran, so the
    // cold start's first commit (the base Intent's restored route) cannot
    // overwrite the persisted record before it is read here.
    const recordedHref = consumeLastRouteForRepair(accountUserId ?? null);
    if (recordedHref === null) {
      return;
    }
    if (
      !shouldRepairRestoredRoute({
        recordedHref,
        // The tab group is part of the destination: `/profiles` and `/` are the
        // same path once groups are stripped, so the resolved href of the route
        // actually on screen is the comparison, not the bare pathname.
        restoredRoute: lastRouteHrefFrom(globalHref, pathname, segments) ?? pathname,
        // A launch that named one of the app's own routes is the screen this
        // process was started for: the pending-deep-link consumer below opens
        // it (with the layout anchors beneath it) instead of the record.
        launchOpenedAppRoute: wasLaunchAppRouteCaptured(),
      })
    ) {
      return;
    }
    // The launch-captured link is the stale replay this repair undoes: the
    // route it points at was not the screen the person had focused, so the
    // pending-deep-link consumer (declared below, same flush) must not
    // re-apply it after this navigation. The slot is dropped only when it
    // carries exactly the href the cold-start capture stashed — slot and
    // capture come from the same launch Intent, so a live tap (a notification
    // or search result delivering a different URL, or the same session via a
    // fresh resume link with a new anchor) never matches and is left for the
    // consumer below.
    const launchCaptured = wasLaunchLinkHandled();
    const slotHref = getPendingDeepLinkSnapshot();
    if (launchCaptured !== null && slotHref === launchCaptured) {
      clearPendingDeepLink();
    }
    // `navigate` (not `replace`): replacing the stack root leaves the target
    // screen with no back stack, the same reasoning as resolvePendingNavigation.
    // The mark lets the screen it lands on tell this automatic restore from a
    // destination the person chose, so a recorded session that no longer
    // resolves falls back to the start screen instead of a dead end.
    noteRestoredRouteOpen(recordedHref);
    router.navigate(recordedHref as Href, { withAnchor: true });
  }, [
    decision,
    accountUserId,
    pathname,
    segments,
    globalHref,
    router,
    navigationReady,
    lastRouteHydratedVersion,
  ]);

  // Declared after the auth effect so that on the same flush a pending
  // deep-link navigate runs first and the share gate opens on top.
  useEffect(() => {
    if (pendingDeepLink === null || !isShellReady || !navigationReady) {
      return;
    }
    // The arrival rides in the slot the consume below clears, so it is read
    // first.
    const pendingArrival = getPendingDeepLinkArrival();
    const pending = consumePendingDeepLink();
    if (!pending) {
      return;
    }
    // A destination the app recovered for itself (a replayed launch Intent, or
    // a record an earlier process persisted) is stale by construction and must
    // not open over a screen the person has since reached. The consume above
    // already cleared the slot and its persisted mirror, so a dropped
    // destination cannot come back on a later launch.
    //
    // At the landing route the two recovered producers part company: only a
    // launch into this href still opens, while a durable restart record written
    // by an earlier process is dropped there. Same comparison as the relaunch
    // repair above — slot and capture come from the same launch Intent.
    const launchCaptured = wasLaunchLinkHandled();
    if (
      !shouldDeliverPendingDeepLink({
        arrival: pendingArrival,
        href: pending.href,
        atLandingRoute: isAppLandingSegments(segments),
        segments,
        fromLaunchCapture: launchCaptured !== null && launchCaptured === pending.href,
      })
    ) {
      return;
    }
    // The shared step switches to the destination's organization before
    // navigating, in the same effect body with nothing awaited between: the
    // route reads the new organization on its first render instead of fetching
    // the old scope and showing an empty list. A destination with no
    // organization (Personal) leaves the selection unchanged.
    applyConsumedPendingDeepLink(pending, setOrganizationId, href => {
      const navigation = resolvePendingNavigation(href);
      if (navigation) {
        // An automatically recovered session the server no longer has must
        // leave instead of holding a dead end, the same mark the relaunch
        // repair sets for its restore. Only the session route takes that mark.
        if (pendingArrival === 'restored' && isSessionDestinationHref(href)) {
          noteRestoredRouteOpen(href);
        }
        router.navigate(navigation.href as Href, { withAnchor: navigation.withAnchor });
      }
    });
  }, [
    pendingDeepLink,
    isShellReady,
    navigationReady,
    router,
    setOrganizationId,
    segments,
    pathname,
  ]);

  useEffect(() => {
    if (pendingShareId === null || !isShellReady || !navigationReady) {
      return;
    }

    const navigation = resolvePendingShareNavigation({
      shareId: pendingShareId,
      onGateRoute,
    });
    if (!navigation) {
      return;
    }

    if (navigation.mode === 'replace') {
      router.replace(navigation.href as Href);
    } else {
      router.push(navigation.href as Href);
    }
    releasePendingShare();
  }, [pendingShareId, isShellReady, navigationReady, onGateRoute, releasePendingShare, router]);

  // One `app_startup` event per launch, delegated to a drain helper so
  // tests can drive the real guard logic without mounting the full layout.
  // Whichever gate settles last triggers the send. Because
  // `useSyncExternalStore` re-renders when the PostHog client becomes ready,
  // this effect re-triggers even after consent/startup has already resolved.
  //
  // Must stay the LAST effect here — `takeStartupTimings()` is one-shot.
  // Signed-out launches are never reported.
  useEffect(() => {
    if (!startupFinished) {
      return;
    }
    drainStartupTimings({
      hasToken: hasSession,
      consentChecked,
      needsConsent,
      optionalConsent,
      postHogReady,
    });
  }, [startupFinished, hasSession, consentChecked, needsConsent, optionalConsent, postHogReady]);

  // Always keep Slot mounted so Expo Router's navigation tree stays
  // initialised — returning null unmounts it and breaks router.replace.
  // The native splash screen covers everything during initial load, and
  // opacity 0 hides the wrong screen during redirects.
  const {
    hasUserBootstrapError,
    hasConsentBootstrapError,
    hasRestoreError,
    hasBootstrapError,
    hidden,
  } = decision;

  // Post-startup hidden windows (a sign-in's redirect + consent check, a
  // sign-out's redirect to login) have no splash over them, so the hidden
  // wrapper would otherwise paint an empty background. Keep one spinner up
  // for exactly those windows (app-blank-after-oauth). A sign-out is the same
  // exposed window for its teardown: the session is revoked over the network
  // while the signed-in tree is still published, and the profile it leaves
  // behind is already stale (explorer signout-loading).
  //
  // The teardown half is bounded by the token, not by `isSigningOut` alone:
  // that flag flips at the start of sign-out and only clears when a *later*
  // sign-in publishes credentials, so gating on it would hold the surface over
  // the login screen forever. Once the token clears, `hidden` owns the window
  // until the login route mounts, so the surface is continuous either way.
  const signingOutWindow = startupFinished && isSigningOut && hasSession;
  const showBootstrapLoading = shouldShowBootstrapLoading({
    startupFinished,
    hidden,
    signingOut: isSigningOut && hasSession,
  });

  // The wait surface owns the screen for a sign-out's whole teardown too, so
  // the tree leaves both accessibility trees and stops taking touches for
  // `wrapperObscured`, and the same signal drives the entry announcement: the
  // login screen is the deterministic entry context in both cases.
  const wrapperObscured = hidden || signingOutWindow;

  // The restore-error surface is settled, but a successful Retry does not
  // reveal the app immediately: the token publish, the user fetch, and the
  // consent check still run behind the loading gate, and the splash overlay
  // that covers a cold start's hidden window is already gone (startup
  // completed when the error settled). Dropping the error screen the moment
  // `restoreFailed` clears would expose that hidden window as a blank frame
  // before Home. `useRestoreErrorHold` latches the settled surface: it stays
  // mounted while the retried bootstrap finishes, and the layout effect
  // releases it only when the gate actually reveals the tree (`hidden` flips
  // false) or sign-out begins the escape hatch — released in a layout effect,
  // so the error screen and the revealed tree swap inside one paint.
  const showRestoreError = useRestoreErrorHold({
    hasRestoreError,
    hidden,
    isSigningOut,
  });

  // Sign-out from either error screen below outranks the error: the failure
  // belongs to the account being revoked, and its Sign out starts the teardown
  // behind the screen, so the branch would leave the stale error (and the
  // account copy on it) over the app for the whole revoke (explorer
  // signout-loading). While `signingOutWindow` owns the screen, the shared
  // render below paints its wait surface; the error flags below both require
  // the token, so clearing the token cannot bring the screen back, and the
  // fall-through also keeps Slot mounted for the login replace.
  const bootstrapErrorOwnsScreen = !signingOutWindow;

  // A blocked account is the answer behind the failed account read (and the
  // refresh route's `USER_BLOCKED`): the person learns why their every call
  // refuses instead of a bare session end. It is an absolute overlay like the
  // restore surface — never an early return — because the flag outlives the
  // refresh-path teardown that clears the token, and the bootstrap decision
  // that then settles (redirect-login) must be able to land in a mounted Slot.
  //
  // Two things dismiss it. While the session lives — the current-user read was
  // refused, so the session is still there — the overlay's Retry re-reads the
  // account, and an attempt that reaches it clears the explanation (a block
  // lifted server-side needs no sign-out). The refresh route's raise has no
  // session behind it, so no read can answer for it: the exit is then the only
  // way out, it clears the explanation and reveals whatever the tree has
  // settled on (login when signed out), and it is labelled Continue rather
  // than Sign out — there is nothing left to sign out of. A new sign-in clears
  // it too, since that is the one event that proves the block no longer
  // applies.
  //
  // The raised value is the refusal reason, and it picks the actions. Contact
  // support is the filled primary in every state: it is the only step that can
  // change a block, and the copy says a fresh sign-in cannot. It opens a mail
  // to the support address and leaves the explanation up. An account block
  // keeps Retry as the outlined secondary under it; a domain refusal offers
  // none (a re-read answers the same thing), so the exit takes that slot. The
  // overlay only renders with a non-null reason, so the surface always
  // receives one.
  const blockedAccountReason =
    blockedAccountExplanation !== null && bootstrapErrorOwnsScreen
      ? blockedAccountExplanation
      : null;
  const showBlockedAccountError = blockedAccountReason !== null;

  // The wait surface (or the held restore or blocked surface) covers the tree:
  // it leaves both accessibility trees, stops taking touches, and paints
  // nothing that would show through the opaque surface above it.
  const obscureTree = wrapperObscured || showRestoreError || showBlockedAccountError;

  // Hidden root-route entry contract (D17): while `hidden`, the wrapper leaves
  // both accessibility trees. On the hidden → visible transition,
  // `announceForA11y` is the deterministic entry context for screen-reader
  // users, and the wrapper focus is best-effort (`requestA11yFocus` returns false
  // only when the wrapper has no node yet or the native call throws — no retry),
  // deferred to the next frame so the revealed tree is measurable. Per-screen
  // heading/first-control focus is owned by the screens themselves; the gate
  // cannot know the active screen's heading.
  //
  // The transition is skipped while a bootstrap error is shown: the wrapper
  // is unmounted then (the error screen replaces it), so "Content ready"
  // would be a false announcement and the wrapper focus has no target. A
  // full-screen overlay that owns the screen (the blocked explanation) also
  // defers the entry announcement, because the wrapper it would focus stays
  // hidden from both accessibility trees. The cleanup cancels the pending
  // frame, which React runs before any later render's frame can fire, so an
  // interrupted reveal never focuses a stale wrapper.
  const wrapperRef = useRef<ViewInstance>(null);
  const wasHiddenRef = useRef(wrapperObscured);
  useEffect(() => {
    const wasHidden = wasHiddenRef.current;
    wasHiddenRef.current = wrapperObscured;
    if (
      !shouldAnnounceContentReady({
        wasHidden,
        wrapperObscured,
        hasBootstrapError,
        showBlockedAccountError,
      })
    ) {
      return undefined;
    }
    announceForA11y(i18n.t('bootstrap.contentReady'));
    const frame = requestAnimationFrame(() => {
      requestA11yFocus(wrapperRef);
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [wrapperObscured, hasBootstrapError, showBlockedAccountError]);

  // Both early returns below are guarded on `!showBlockedAccountError`: the
  // blocked overlay explains a "could not load your account" whose retry can
  // never succeed (every authenticated call refuses), and a blocked read can
  // also fail the consent check, so the consent surface must not outrank it.
  // Each visible error surface here is an early return that unmounts Slot, and
  // the blocked flag is raised mid-session by any procedure's blocked refusal
  // (the query and mutation caches' `onError`), so it can arrive while the app
  // tree is settled and in use. That is why it is an overlay and never one of
  // these branches: an early return would unmount the tree under the person,
  // while the overlay's Sign out actions clear the flag and let the bootstrap's
  // settled route show again.
  if (hasUserBootstrapError && bootstrapErrorOwnsScreen && !showBlockedAccountError) {
    return (
      <BootstrapErrorScreen
        title={t('bootstrap.couldNotLoadAccount')}
        description={t('organization.boundary.loadErrorMessage')}
        primaryLabel={t('common.retry')}
        primaryAccessibilityLabel={t('bootstrap.retryLoadingAccount')}
        onPrimaryPress={refetchUserId}
        secondaryLabel={t('common.signOut')}
        secondaryAccessibilityLabel={t('common.signOut')}
        onSecondaryPress={() => {
          void signOut();
        }}
      />
    );
  }

  if (hasConsentBootstrapError && bootstrapErrorOwnsScreen && !showBlockedAccountError) {
    return (
      <BootstrapErrorScreen
        title={t('bootstrap.couldNotLoadPrivacy')}
        description={t('bootstrap.couldNotLoadPrivacyDescription')}
        primaryLabel={t('common.retry')}
        primaryAccessibilityLabel={t('bootstrap.retryLoadingPrivacy')}
        onPrimaryPress={() => {
          setConsentCheckError(null);
          setConsentCheckRetryKey(key => key + 1);
        }}
        secondaryLabel={t('common.signOut')}
        secondaryAccessibilityLabel={t('common.signOut')}
        onSecondaryPress={() => {
          void signOut();
        }}
      />
    );
  }

  if (languageReloadFailed) {
    return (
      <LanguageReloadErrorScreen
        onRetry={() => {
          // A retry is the user asking for another attempt, not the automatic
          // relaunch the record guards against. The runner drops the record
          // first; a reload failure leaves this screen up so the user can retry
          // or continue.
          void retryLanguageStartupDirectionAsync({
            clearAttempt: clearDirectionAttemptAsync,
            reload: reloadAppAsync,
          });
        }}
        onContinue={() => {
          dismissLanguageReloadFailure();
        }}
      />
    );
  }

  // Placed after the language block so the render order matches the decision
  // tag chain. The user and consent errors above cannot co-occur with this
  // one: both require a token, and a failed credential read has none.
  //
  // The stored session could not be read, so it is not known to be gone: the
  // person is asked to retry, never presented as signed out. A retry holds
  // this settled surface until the fresh reads resolve (`restoreFailed`
  // stays true) AND through the post-restore gates (the hold), so the busy
  // state is the primary button's inline spinner — no blank frame and no
  // gate swap — and Sign out is the explicit escape hatch to the login
  // screen.
  //
  // The held surface is an absolute overlay ABOVE the wrapper, not an early
  // return: while it is up, the retried bootstrap settles into redirect tags
  // (redirect-login / redirect-consent / redirect-app) whose router.replace
  // must land. An early return unmounts Slot, so those replaces fire into a
  // torn-down navigation tree and the hold can dead-end on the error screen
  // (retry succeeds with the session deleted → login). With the overlay, Slot
  // stays mounted, the replace lands (login mounts, inAuthGroup flips), and
  // `hidden` clears — the hold releases in a layout effect, so the error
  // surface and the revealed tree swap inside one paint. Under the overlay
  // the wrapper is forced to the hidden presentation (opacity-0, no touch, no
  // a11y), so the settled state renders exactly like the early return it
  // replaces.
  return (
    <>
      <View
        ref={wrapperRef}
        // `opacity-0` + `pointerEvents` hide the redirecting tree visually and
        // from touch, but not from screen readers. Leave both accessibility
        // trees while hidden (iOS, then Android). The held error surface
        // forces the same presentation: it owns the screen above the wrapper.
        // `bg-background` keeps the root surface opaque: while a rotation
        // relayout runs, frames before React's first commit must show the
        // app's own background, never the window's foreign default.
        accessibilityElementsHidden={obscureTree}
        importantForAccessibility={obscureTree ? 'no-hide-descendants' : 'auto'}
        className={`flex-1 bg-background ${obscureTree ? 'opacity-0' : 'opacity-100'}`}
        pointerEvents={obscureTree ? 'none' : 'auto'}
      >
        <Slot />
      </View>
      {shouldShowBootstrapLoadingSurface({
        showBootstrapLoading,
        showRestoreError,
        showBlockedAccountError,
      }) ? (
        <BootstrapLoadingSurface />
      ) : null}
      {showRestoreError ? (
        <View className="absolute inset-0">
          <BootstrapErrorScreen
            title={t('bootstrap.couldNotLoadAccount')}
            description={t('common.somethingWentWrong')}
            primaryLabel={t('common.retry')}
            primaryAccessibilityLabel={t('bootstrap.retryLoadingAccount')}
            onPrimaryPress={retryRestore}
            primaryLoading={authLoading || userIdLoading}
            secondaryLabel={t('common.signOut')}
            secondaryAccessibilityLabel={t('common.signOut')}
            onSecondaryPress={() => {
              void signOut();
            }}
          />
        </View>
      ) : null}
      {showBlockedAccountError ? (
        <View className="absolute inset-0">
          <BlockedAccountSurface
            // `showBlockedAccountError` already required a non-null
            // explanation, so the overlay never renders without a reason.
            reason={blockedAccountReason}
            // A live token means the session that was refused is still there,
            // so the retry has an account to re-read. Without one the refresh
            // route's refusal already tore the session down.
            canRetry={hasSession}
            retrying={userIdFetching}
            onRetry={refetchUserId}
            onContactSupport={() => {
              // `email` is absent precisely when the identity read was refused,
              // which is the common blocked case: the builder omits the body
              // then rather than naming a placeholder account.
              const link = buildBlockedAccountSupportLink({
                subject: t('accountBlocked.title'),
                email,
              });
              void openExternalUrl(link, { label: SUPPORT_EMAIL });
            }}
            onSignOut={() => {
              // The escape hatch must actually reach the login screen: the
              // explanation outlives a refresh-path teardown, so this explicit
              // sign-out is what clears it and reveals the route the bootstrap
              // has already settled on (login once the token is gone).
              setBlockedAccountExplanation(null);
              void signOut();
            }}
          />
        </View>
      ) : null}
    </>
  );
}

/** Settles the app tree from the splash overlay's overscan back to 1. */
function AppContentReveal({ children }: Readonly<{ children: React.ReactNode }>) {
  const style = useAnimatedStyle(() => ({
    transform: [{ scale: splashContentScale.value }],
  }));
  return (
    // bg-background keeps the scaled wrapper opaque over the window: the
    // overscan frame and every relayout gap behind it render the app's own
    // background, never the platform default.
    <Animated.View className="flex-1 bg-background" style={style}>
      {children}
    </Animated.View>
  );
}

function RootLayout() {
  const navigationTheme = useNavigationTheme();
  // Share catalog readiness with native unlock without delaying the mounted tree.
  // A catalog failure still resolves readiness with the existing English fallback.
  const [languageReady, setLanguageReady] = useState(false);

  // The warm half of a tap on one of the app's own search results: the native
  // wake-up re-reads the pending slot, so registering it with this tree is
  // enough. Held here rather than at module scope so unmounting releases the
  // native listener instead of leaving it alive past the tree that uses it.
  useSystemSearchOpenListener();

  // Reap expired temp files at cold start, deferred past the current
  // interaction frame so a navigation never waits on it. AppState is already
  // `active` at launch, so the foreground edge alone never reaps in a
  // launch/use/kill cycle.
  useEffect(() => {
    scheduleCacheMaintenance(() => {
      reapTempFiles();
    });
  }, []);

  // The foreground half of the same reap. The app's shared `useAppLifecycle()`
  // store is the single foreground subscription for this work, so the edge
  // fires only on background -> active and never on an active -> active echo.
  // The reap is idempotent, so dropping the layout's own `AppState` listener
  // for this loses nothing.
  const { isActive } = useAppLifecycle();
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    if (!wasActiveRef.current && isActive) {
      scheduleCacheMaintenance(() => {
        reapTempFiles();
      });
    }
    wasActiveRef.current = isActive;
  }, [isActive]);

  return (
    <MotionProvider>
      <ShareIntentProvider options={SHARE_INTENT_OPTIONS}>
        <ThemeProvider value={navigationTheme}>
          <OfflineBannerSpaceGate>
            <AppRootProviders languageReady={languageReady}>
              <StatusBar style="auto" />
              {__DEV__ ? <DesignGateProbe /> : null}
              <AppContentReveal>
                <StateSurface className="flex-1">
                  <RootLayoutNav
                    languageReady={languageReady}
                    setLanguageReady={setLanguageReady}
                  />
                </StateSurface>
              </AppContentReveal>
              <AnimatedSplashOverlay />
              <SettingsConfirmHost />
            </AppRootProviders>
          </OfflineBannerSpaceGate>
        </ThemeProvider>
      </ShareIntentProvider>
    </MotionProvider>
  );
}

function RootErrorBoundary({ retry }: ErrorBoundaryProps) {
  return (
    <RuntimeErrorScreen
      onRetry={() => {
        prepareLastRouteRepair();
        void retry();
      }}
    />
  );
}

export const ErrorBoundary = Sentry.wrapExpoRouterErrorBoundary(RootErrorBoundary);

export default Sentry.wrap(RootLayout);
