/// <reference lib="es2024.promise" />
/* oxlint-disable @typescript-eslint/no-unsafe-call @typescript-eslint/no-unsafe-member-access */
/* eslint-disable max-lines -- one cohesive auth-context suite: sign-out teardown ordering and stale sign-in fencing share the provider mount and the SecureStore mock */
import { createElement } from 'react';
import { type AppState } from 'react-native';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as AuthContextModule from './auth-context';
import type * as ContextScopeModule from '../context-scope';
import type * as TokenOwnerModule from './token-owner';
import type * as UtsLoginModule from './uts-login';
import type * as UtsProtocolModule from './uts-protocol';
import {
  ATTEST_KEY_ID_KEY,
  AUTH_TOKEN_KEY,
  CHAT_BACKENDS_KEY,
  ORGANIZATION_PERSONAL_STORAGE_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_EXPIRES_AT_KEY,
} from '@/lib/storage-keys';
import { DELIVERY_SCOPE, PROFILE_SCOPE } from './uts-config';
import { type AuthSignOutCause } from './sign-out-telemetry';
import { clearRecentPrs } from '@/lib/pr-review/recent-prs';

const uts = vi.hoisted(() => ({ authorize: vi.fn(), renew: vi.fn(), revoke: vi.fn() }));
vi.mock('./uts-login', () => ({ authorizeMobile: uts.authorize }));
vi.mock('./uts-protocol', async importOriginal => {
  const actual = await importOriginal<typeof UtsProtocolModule>();
  return { ...actual, requestUtsTokens: uts.renew, revokeMobileGrant: uts.revoke };
});

const fixtureAttestation = vi.hoisted(() => vi.fn().mockResolvedValue('other'));
vi.mock('./admission', () => ({ hasAttestationCapability: () => true }));
vi.mock('./uts-attestation', () => ({ addUtsAttestation: fixtureAttestation }));
vi.mock('./uts-browser', () => ({
  openMobileUtsBrowser: vi.fn().mockResolvedValue({ kind: 'code', code: 'fixture-code' }),
}));
vi.mock('./uts-dpop', () => ({
  createDpopKey: vi.fn().mockResolvedValue('a'.repeat(64)),
  dpopThumbprint: vi.fn().mockResolvedValue('fixture-thumbprint'),
  randomOAuthValue: vi.fn().mockResolvedValue('fixture-oauth-value'),
  sha256Base64url: vi.fn().mockResolvedValue('fixture-challenge'),
}));

const identityWire = vi.hoisted(() =>
  vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
);
vi.mock('expo/fetch', () => ({ fetch: identityWire }));
const retirement = vi.hoisted(() => ({ discovery: vi.fn(), clearWidget: vi.fn() }));
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));
vi.mock('@/lib/glanceable/legacy-widget-cleanup', () => ({
  detachLegacyWidgetCredential: retirement.clearWidget,
}));
vi.mock('expo-application', () => ({ nativeApplicationVersion: '1.2.3' }));
vi.mock('@/lib/notifications', () => ({
  getDevicePushTokenOutcome: retirement.discovery,
  getInstallationPushToken: vi.fn().mockResolvedValue('fixture-installation'),
  emitNotificationTokenUpdated: vi.fn(),
  getPlatform: () => 'ios',
}));
vi.mock('expo-router', () => ({
  Stack: Object.assign(
    ({
      screenLayout,
    }: {
      screenLayout: (scene: {
        route: { name: string };
        children: React.ReactElement;
      }) => React.ReactElement;
    }) =>
      screenLayout({
        route: { name: '(tabs)' },
        children: createElement('ManagedNavigator'),
      }),
    { Screen: () => null }
  ),
}));
vi.mock('@/components/app-screen-layout', () => ({
  appScreenLayout: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: vi.fn() }));
vi.mock('@/components/ui/button', () => ({ Button: vi.fn() }));
vi.mock('@/components/ui/text', () => ({ Text: vi.fn() }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({ useCurrentUserId: vi.fn() }));
vi.mock('@/components/event-service-provider', () => ({
  EventServiceProvider: ({ children }: { children: React.ReactNode }) => children,
}));

// The mobile-app gate runs `vitest related` over ~170 files concurrently with
// the device stack, so every real timer in this file stretches several-fold.
// Give each test room for the load-aware settle budget below instead of the
// 5 s default (the sibling intl-cache Hermes test carries the same node-load
// budget for the same reason).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// ---- hoisted mocks ----

const hoisted = vi.hoisted(() => {
  const callOrder: string[] = [];

  const secureStore = {
    getItem: vi.fn().mockReturnValue(null),
    getItemAsync: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockReturnValue(undefined),
    setItemAsync: vi.fn().mockResolvedValue(undefined),
    // eslint-disable-next-line require-await -- mock returning a resolved promise
    deleteItemAsync: vi.fn().mockImplementation(async (_key: string) => {
      // Track the call in callOrder for ordering checks.
      callOrder.push('SecureStore.deleteItemAsync');
    }),
  };

  const posthog = {
    // eslint-disable-next-line require-await -- mock returning a resolved promise
    discardPostHog: vi.fn().mockImplementation(async () => {
      callOrder.push('discardPostHog');
    }),
    captureEvent: vi.fn().mockImplementation(() => {
      callOrder.push('captureEvent');
    }),
    // eslint-disable-next-line require-await -- mock returning a resolved promise
    flushLastPostHogEvent: vi.fn().mockImplementation(async () => {
      callOrder.push('flushLastPostHogEvent');
    }),
  };

  const appsflyer = {
    resetAppsFlyerState: vi.fn().mockImplementation(() => {
      callOrder.push('resetAppsFlyerState');
    }),
    trackEvent: vi.fn(),
  };

  const controller = {
    clearTelemetryDecision: vi.fn().mockImplementation(() => {
      callOrder.push('clearTelemetryDecision');
    }),
  };

  const posthogStorage = {
    purgePostHogPersistence: vi.fn().mockImplementation(() => {
      callOrder.push('purgePostHogPersistence');
    }),
  };

  const sentry = {
    setUser: vi.fn().mockImplementation(() => {
      callOrder.push('Sentry.setUser');
    }),
    setTag: vi.fn(),
  };

  // Hoisted so the foreground tests can capture AppState listeners from the
  // same mock instance every module registry resolves to.
  const appState = {
    addEventListener: vi.fn<typeof AppState.addEventListener>(() => ({
      remove: vi.fn<() => void>(),
    })),
  };

  const deepLinkLaunch = {
    clearAccountBoundPendingDeepLink: vi.fn(),
    getPendingDeepLinkSnapshot: vi.fn<() => string | null>(() => null),
    setCurrentDeepLinkUserId: vi.fn(),
    setPendingDeepLink: vi.fn(),
  };

  // The legacy-exchange branch of the bootstrap load. Resolves null (a failed
  // or already-done exchange: the load falls through to the main restore)
  // unless a test overrides it, so tests that never take the legacy branch
  // keep today's behavior.
  const exchange = {
    exchangeLegacyToken: vi.fn().mockResolvedValue(null),
  };

  return {
    callOrder,
    secureStore,
    posthog,
    appsflyer,
    controller,
    posthogStorage,
    sentry,
    appState,
    deepLinkLaunch,
    exchange,
  };
});

// Hoisted so the sign-out regression test can make cache cleanup reject
// without loading the native-bound read-cache chain.
const readCacheMock = vi.hoisted(() => ({
  clearCacheScopeForSignOut: vi.fn().mockResolvedValue(undefined),
  readCachedUserId: vi.fn().mockReturnValue(null),
}));

// Hoisted so the sign-out test can assert the offline translation cache is
// cleared without loading the native-bound encrypted-KV chain.
const toolSummaryTranslationCacheMock = vi.hoisted(() => ({
  clearToolSummaryTranslationsForSignOut: vi.fn().mockResolvedValue(undefined),
}));

// Hoisted so the sign-out test can assert the runtime's in-memory retry memory
// is dropped with the disk scope, without loading the transcript graph.
const toolSummaryTranslationRuntimeMock = vi.hoisted(() => ({
  clearToolSummaryTranslationMemory: vi.fn(),
  clearToolSummaryTranslationMemoryForSignOut: vi.fn().mockResolvedValue(undefined),
}));

// Hoisted so the FIFO and failure-matrix tests can hold remote cleanup open or
// force it to reject without loading the tRPC/notifications chain.
const logoutCleanupMock = vi.hoisted(() => ({
  runLogoutCleanup: vi.fn().mockResolvedValue(undefined),
  unregisterActivityTokensAndTombstone: vi.fn().mockResolvedValue(undefined),
}));

// Hoisted so sign-out can assert the queued consent outcome is cleared during
// teardown without loading the consent module's SecureStore/PostHog chain.
const consentMock = vi.hoisted(() => ({
  clearPendingConsentOutcome: vi.fn(),
}));

// Hoisted so the sign-out case can seed the remote MCP server store and assert
// it is cleared, without loading the native-bound store chain (secure-store-
// preference -> sonner-native -> react-native) into the node test environment.
const remoteMcpMock = vi.hoisted(() => ({
  servers: [] as string[],
  forgetRemoteMcp: vi.fn(),
  clearRemoteMcpServers: vi.fn(() => {
    remoteMcpMock.servers.length = 0;
  }),
  clearSettingsToolsEnabled: vi.fn(),
}));

// Hoisted so the sign-out suite can assert the launcher-surface clears without
// loading the last-opened store's secure-store chain or the native module.
const lastOpenedSessionMock = vi.hoisted(() => ({
  clearLastOpenedSession: vi.fn(),
}));

const nativeLauncherSurfacesMock = vi.hoisted(() => ({
  clearLauncherSurfaces: vi.fn(),
  takeAccountIndependentLaunchUrl: vi.fn<() => string | null>(() => null),
}));

const lastRouteMock = vi.hoisted(() => ({
  clearLastRoute: vi.fn(),
}));

// Hoisted so the unauthorized-handler tests can capture the handler the
// provider registers, across the vi.resetModules() re-imports every mount
// performs: the mock factory closes over this object, so the captured handler
// is the one the latest mount registered.
const unauthorizedMock = vi.hoisted(() => {
  let handler: (() => Promise<void> | void) | null = null;
  return {
    setTrpcUnauthorizedHandler: vi.fn((next: () => Promise<void> | void) => {
      handler = next;
      return () => {
        handler = null;
      };
    }),
    getHandler: () => handler,
  };
});

// Hoisted so the unauthorized-handler tests can assert the branch record the
// provider writes without loading the telemetry transport chain.
const signOutTelemetryMock = vi.hoisted(() => ({
  reportAuthBranch: vi.fn(),
}));

const ownerProducer = vi.hoisted(() => ({
  getMe: vi.fn<() => Promise<{ id: string }>>().mockResolvedValue({ id: 'user-a' }),
  ticket: vi.fn().mockResolvedValue({ token: 'ingest-ticket' }),
  getAuthToken: undefined as (() => Promise<string>) | undefined,
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: { getMe: { query: ownerProducer.getMe } },
    activeSessions: { createWebTicket: { mutate: ownerProducer.ticket } },
  },
}));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: () => ({}),
}));
// Capture the real provider's credential callback. The mounted connection suite uses the real SDK.
vi.mock('@kilocode/cloud-agent-sdk/user-web-connection', () => ({
  createUserWebConnection: (config: { getAuthToken: () => Promise<string> }) => {
    ownerProducer.getAuthToken = config.getAuthToken;
    return { retain: () => vi.fn(), destroy: vi.fn() };
  },
}));

async function requestOwnerTicket() {
  const request = ownerProducer.getAuthToken;
  if (!request) {
    throw new Error('committed connection producer did not mount');
  }
  const token = await request();
  return token;
}

// ---- all vi.mock calls ----

vi.mock('expo-secure-store', () => ({
  getItem: hoisted.secureStore.getItem,
  getItemAsync: hoisted.secureStore.getItemAsync,
  setItem: hoisted.secureStore.setItem,
  setItemAsync: hoisted.secureStore.setItemAsync,
  deleteItemAsync: hoisted.secureStore.deleteItemAsync,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
}));

vi.mock('@sentry/react-native', () => ({
  setUser: hoisted.sentry.setUser,
  setTag: hoisted.sentry.setTag,
}));

vi.mock('@/lib/analytics/posthog', () => ({
  discardPostHog: hoisted.posthog.discardPostHog,
  captureEvent: hoisted.posthog.captureEvent,
  flushLastPostHogEvent: hoisted.posthog.flushLastPostHogEvent,
  LOGOUT_EVENT: 'logout',
}));

vi.mock('@/lib/appsflyer', () => ({
  resetAppsFlyerState: hoisted.appsflyer.resetAppsFlyerState,
  trackEvent: hoisted.appsflyer.trackEvent,
}));

vi.mock('@/lib/deep-link-launch', () => ({
  clearAccountBoundPendingDeepLink: hoisted.deepLinkLaunch.clearAccountBoundPendingDeepLink,
  getPendingDeepLinkSnapshot: hoisted.deepLinkLaunch.getPendingDeepLinkSnapshot,
  setCurrentDeepLinkUserId: hoisted.deepLinkLaunch.setCurrentDeepLinkUserId,
  setPendingDeepLink: hoisted.deepLinkLaunch.setPendingDeepLink,
}));

vi.mock('@/lib/auth/exchange-legacy-token', () => ({
  exchangeLegacyToken: hoisted.exchange.exchangeLegacyToken,
}));

vi.mock('@/lib/telemetry/controller', () => ({
  clearTelemetryDecision: hoisted.controller.clearTelemetryDecision,
}));

vi.mock('@/lib/telemetry/posthog-storage', () => ({
  purgePostHogPersistence: hoisted.posthogStorage.purgePostHogPersistence,
}));

const queryClientMock = vi.hoisted(() => ({ clear: vi.fn() }));
vi.mock('@/lib/query-client', () => ({ queryClient: queryClientMock }));

vi.mock('@/lib/persist/read-cache', () => readCacheMock);

vi.mock('@/lib/persist/tool-summary-translation-cache', () => toolSummaryTranslationCacheMock);

vi.mock(
  '@/lib/tool-summary-translation/tool-summary-translation-runtime',
  async importOriginal => ({
    ...(await importOriginal()),
    clearToolSummaryTranslationMemory:
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemory,
    clearToolSummaryTranslationMemoryForSignOut:
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut,
  })
);

// The sign-out teardown reaches the OS search bridge through
// `session-scoped-state`. That bridge imports the root `expo` entry, which
// reads `__DEV__` at import time and does not parse under the node test
// environment; the clear is a no-op here.
vi.mock('@/lib/native-system-search', () => ({
  clearSystemSearchIndex: vi.fn().mockResolvedValue(undefined),
}));

// The App Intents catalog clear reaches the same entry through the app-action
// bridge, so it is a no-op here too.
vi.mock('@/lib/app-actions/session-catalog', () => ({
  clearSessionCatalogBestEffort: vi.fn(),
}));

vi.mock('@/lib/auth/logout-cleanup', () => logoutCleanupMock);

vi.mock('@/lib/consent', () => ({
  clearPendingConsentOutcome: consentMock.clearPendingConsentOutcome,
}));

vi.mock('@/lib/last-opened-session', () => lastOpenedSessionMock);

vi.mock('@/lib/native-launcher-surfaces', () => nativeLauncherSurfacesMock);

vi.mock('@/lib/last-route', () => lastRouteMock);

vi.mock('@/lib/auth/trpc-unauthorized', () => ({
  setTrpcUnauthorizedHandler: unauthorizedMock.setTrpcUnauthorizedHandler,
}));

vi.mock('@/lib/auth/sign-out-telemetry', () => signOutTelemetryMock);

vi.mock('@/lib/hooks/use-persisted-agent-model', () => ({
  clearAgentModelPreference: vi.fn(),
}));

vi.mock('@/lib/hooks/use-persisted-run-on-destination', () => ({
  clearRunOnDestinationPreference: vi.fn(),
}));

vi.mock('@/lib/hooks/environment-choice', () => ({
  clearEnvironmentChoices: vi.fn(),
}));

const {
  clearHideThinkingPreference,
  clearKeepScreenOnPreference,
  clearReasoningPreference,
  clearPrReviewFooterPreference,
  clearCondenseToolCallsPreference,
  clearCollapsedConnectCtasPreference,
} = vi.hoisted(() => ({
  clearHideThinkingPreference: vi.fn(),
  clearKeepScreenOnPreference: vi.fn(),
  clearReasoningPreference: vi.fn(),
  clearPrReviewFooterPreference: vi.fn(),
  clearCondenseToolCallsPreference: vi.fn(),
  clearCollapsedConnectCtasPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-keep-screen-on-preference', () => ({ clearKeepScreenOnPreference }));
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  clearLiveActivityPreference: vi.fn(),
}));

// The tracking prompt module pulls expo-tracking-transparency -> expo, which
// needs `__DEV__` and cannot load in the node test environment. Mock it like
// the sibling SecureStore preference modules: this suite only asserts the
// teardown ordering.
vi.mock('@/lib/hooks/use-tracking-permission-prompt', () => ({
  clearTrackingPromptDismissed: vi.fn(),
}));

vi.mock('@/lib/hooks/use-reasoning-preference', () => ({ clearReasoningPreference }));

// Like use-trusted-hosts below: the real module pulls secure-store-preference
// -> sonner-native -> react-native (Flow `import typeof`), which crashes the
// node test environment. Mock it to keep sign-out teardown under test.
vi.mock('@/lib/hooks/use-hide-thinking-preference', () => ({ clearHideThinkingPreference }));

// These imported session-clear modules pull in native bindings that crash the
// node test environment: use-trusted-hosts -> secure-store-preference ->
// sonner-native -> react-native (Flow `import typeof`), and the cache/file
// modules -> expo-file-system / expo-clipboard / expo-crypto. Mock them the
// same way use-persisted-agent-model is, since this suite only asserts the
// teardown ordering of the modules it lists as tracked mocks.
vi.mock('@/lib/hooks/use-trusted-hosts', () => ({
  clearTrustedHosts: vi.fn(),
}));

// Image-host trust is a second SecureStore preference that pulls the same
// secure-store-preference -> sonner-native -> react-native chain, so the
// account-boundary clear needs the same mock as the link list above.
vi.mock('@/lib/hooks/use-trusted-image-hosts', () => ({
  clearTrustedImageHosts: vi.fn(),
}));

vi.mock('@/components/agents/markdown-image-confirm', () => ({
  clearMarkdownImageConfirmMemory: vi.fn(),
}));

vi.mock('@/components/agents/tool-card-image-cache', () => ({
  clearToolCardImageCache: vi.fn(),
}));

vi.mock('@/components/agents/file-part-cache', () => ({
  clearFilePartCache: vi.fn(),
}));

vi.mock('@/lib/agent-attachments/clipboard-image', () => ({
  clearClipboardImages: vi.fn(),
}));

// The staged share deliveries read expo-file-system / expo-crypto and the
// share-intent native module on import. This suite asserts the teardown
// ordering; the boundary behavior lives in `lib/share-*.test.ts`.
vi.mock('@/lib/share-payload', () => ({
  clearAccountStagedSharePayloads: vi.fn(),
}));

vi.mock('@/lib/share-navigation', () => ({
  clearAccountStagedShareNavigation: vi.fn(),
}));

vi.mock('@/lib/temp-file-registry', () => ({
  reapTempFiles: vi.fn(),
}));
vi.mock('@/lib/chat/backend-store', () => ({ clearChatBackends: vi.fn() }));

// The artifact mirror members of the same teardown read expo-file-system and
// the native provider bridge. This suite asserts the teardown ordering of the
// modules it tracks, and the mirror's own suite covers the wipe and its
// provider signal.
vi.mock('@/lib/artifacts/artifact-mirror', () => ({
  clearArtifactMirror: vi.fn(),
}));

vi.mock('@/lib/artifacts/artifact-mirror-sync', () => ({
  resetArtifactMirrorSyncState: vi.fn(),
}));

vi.mock('@/lib/artifacts/artifact-provider-native', () => ({
  notifyArtifactsChanged: vi.fn(),
}));

vi.mock('@/lib/hooks/use-pr-review-footer-preference', () => ({ clearPrReviewFooterPreference }));

vi.mock('@/lib/hooks/use-condense-tool-calls-preference', () => ({
  clearCondenseToolCallsPreference,
}));

// Same reason as use-condense-tool-calls-preference above: the real module
// pulls secure-store-preference -> sonner-native -> react-native.
vi.mock('@/lib/hooks/use-collapsed-connect-ctas-preference', () => ({
  clearCollapsedConnectCtasPreference,
}));

vi.mock('@/lib/credits/use-store-credit-purchase', () => ({
  resetPurchaseErrorToastDedup: vi.fn(),
}));

vi.mock('@/lib/chat/sign-out', () => ({
  clearChatsForSignOut: vi.fn().mockResolvedValue(undefined),
  releaseChatsForAccountSwitch: vi.fn().mockResolvedValue(undefined),
}));

// The remote MCP connection and the stored servers behind it ride on the
// native-bound secure-store preference chain (sonner-native -> react-native),
// so the sign-out body's clears are stubbed here and asserted by call.
vi.mock('@/lib/chat/remote-mcp', () => ({
  forgetRemoteMcp: remoteMcpMock.forgetRemoteMcp,
}));
vi.mock('@/lib/chat/remote-mcp-store', () => ({
  clearRemoteMcpServers: remoteMcpMock.clearRemoteMcpServers,
}));
vi.mock('@/lib/chat/settings-tools-switch', () => ({
  clearSettingsToolsEnabled: remoteMcpMock.clearSettingsToolsEnabled,
}));

vi.mock('@/lib/pr-review/recent-prs', () => ({
  clearRecentPrs: vi.fn().mockResolvedValue(undefined),
}));

// The account boundary also drops the retained merge intent keys, and their
// store mints through expo-crypto, whose expo root needs `__DEV__`. This suite
// asserts the teardown ordering, and the store's own suite covers the clear.
vi.mock('@/lib/pr-review/merge/pr-merge-operation-key', () => ({
  clearMergeOperationKeys: vi.fn(),
}));

vi.mock('@/lib/pr-review/viewed-files', () => ({
  clearViewedFiles: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  ATTEST_KEY_ID_KEY: 'auth-attest-key-id',
  AUTH_TOKEN_KEY: 'auth-token',
  CHAT_BACKENDS_KEY: 'chat-backends',
  KEEP_SCREEN_ON_KEY: 'keep-session-screen-on',
  LAST_ROUTE_KEY: 'last-route',
  LEGACY_EXCHANGE_DONE_KEY: 'legacy-exchange-done',
  LOGIN_EMAIL_DRAFT_KEY: 'login-email-draft',
  LOGIN_DRAFT_RECORD_KEY: 'login-draft-record',
  LOGIN_SSO_RECOVERY_DRAFT_KEY: 'login-sso-recovery-draft',
  NOTIFICATION_PROMPT_SEEN_KEY: 'notification-prompt-seen',
  ORGANIZATION_STORAGE_KEY: 'organization',
  ORGANIZATION_PERSONAL_STORAGE_KEY: 'selected-organization-personal',
  PENDING_DEEP_LINK_KEY: 'pending-deep-link',
  PICKER_LAUNCH_CONTEXT_KEY: 'picker-launch-context',
  PICKER_RESTORE_RECORD_KEY: 'picker-restore-record',
  REFRESH_TOKEN_KEY: 'refresh-token',
  LIVE_SESSION_FILTERS_KEY: 'live-session-filters',
  SESSION_FILTERS_KEY: 'session-filters',
  TOKEN_EXPIRES_AT_KEY: 'token-expires-at',
  USER_SESSION_TITLES_KEY: 'user-session-titles',
}));

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  get WEB_BASE_URL() {
    return process.env.FIXTURE_UTS_ORIGIN ?? 'https://web.fixture.invalid';
  },
  SESSION_INGEST_WS_URL: 'wss://ingest.example.com',
  // The E2E fault hook stays closed: these cases drive the failure through
  // the SecureStore mock instead.
  E2E_SECURE_STORE_FAULT_MS: 0,
}));

vi.mock('react-native', () => ({
  AppState: hoisted.appState,
  Platform: { OS: 'ios' },
}));

// ---- helpers ----

type AuthContextValue = {
  token: string | undefined;
  utsUserId: string | undefined;
  offlineUtsUserId?: string;
  isLoading: boolean;
  sessionEnded: boolean;
  authEpoch: number;
  isSigningOut: boolean;
  restoreFailed: boolean;
  retryRestore: () => void;
  reconnectRequired: boolean;
  signIn: (token: string, refreshToken?: string, expiresIn?: number) => Promise<void>;
  signInWithUts: (signal: AbortSignal) => Promise<void>;
  reconnectWithUts: (signal: AbortSignal) => Promise<void>;
  signOut: (ended?: boolean, cause?: AuthSignOutCause) => Promise<void>;
};

function base64url(input: string): string {
  return btoa(input).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Build a Kilo JWT whose payload carries `kiloUserId` (same shape as
 *  `generateApiToken` in apps/web/src/lib/auth/kilo-token-signing.ts). */
function makeToken(payload: Record<string, unknown>): string {
  return `${base64url('{"alg":"none"}')}.${base64url(JSON.stringify(payload))}.signature`;
}

/** Load the auth-context module from a fresh module registry so
 *  module-level state (preloadedToken) is clean. */
async function loadAuthModule() {
  vi.resetModules();
  const mod = await import('./auth-context');
  return mod;
}

/** Mount the AuthProvider and extract the auth context value via a
 *  consumer child. The context is captured synchronously once the
 *  component mounts inside act. */
async function mountAndGetContext(
  authModule?: typeof AuthContextModule,
  waitForBootstrap = true,
  showNavigator = false
): Promise<{
  ctx: AuthContextValue;
  getCtx: () => AuthContextValue;
  unmount: () => void;
  hasManagedNavigator: () => boolean;
}> {
  const mod = authModule ?? (await loadAuthModule());
  const shell = showNavigator ? await import('@/components/managed-session-shell') : null;

  let capturedCtx: AuthContextValue | undefined = undefined;
  // The consumer captures ctx before any act flush.
  function Consumer(): null {
    capturedCtx = mod.useAuth();
    return null;
  }

  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  await act(async () => {
    renderer = TestRenderer.create(
      createElement(
        mod.AuthProvider,
        null,
        createElement(Consumer),
        shell ? createElement(shell.MobileSessionShell, null, null) : null
      )
    );
    await Promise.resolve();
  });

  // Wait for the loading effect to complete. Bootstrap can now span the
  // bounded retry backoff of a transient SecureStore failure (250/500/1000 ms),
  // so settle on `isLoading` rather than on a single tick — a healthy read
  // still finishes on the first pass.
  if (waitForBootstrap) {
    await settleBootstrap(() => capturedCtx);
  }

  // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- safety net for test failures
  if (!capturedCtx) {
    throw new Error('auth context not captured');
  }

  const getCtx = (): AuthContextValue => {
    if (!capturedCtx) {
      throw new Error('auth context not captured');
    }
    return capturedCtx;
  };

  return {
    ctx: capturedCtx,
    getCtx,
    hasManagedNavigator: () =>
      renderer?.root.findAll(node => String(node.type) === 'ManagedNavigator').length === 1,
    unmount: () => {
      renderer?.unmount();
    },
  };
}

/** Let `ms` of timer time pass inside one act scope. The tests that drive the
 *  SecureStore retry backoff (250/500/1000 ms) run on fake timers, so there
 *  the clock jumps instead of waiting; every other test waits for real. */
async function elapse(ms: number): Promise<void> {
  await act(async () => {
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(ms);
      return;
    }
    await new Promise<void>(resolve => {
      void setTimeout(resolve, ms);
    });
  });
}

/** Install fake timers for the current test so the SecureStore retry backoff
 *  elapses without a real wait. */
function useFakeBackoffClock(): void {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/** Await `work` inside the caller's act scope while the fake clock moves in
 *  20 ms passes, so a retry backoff inside it elapses without a real wait.
 *  Bounded like `settleBootstrap` so a stuck `work` fails instead of hanging. */
async function awaitOnFakeClock(work: () => Promise<void> | void): Promise<void> {
  const progress = { settled: false };
  const tracked = (async () => {
    try {
      await work();
    } finally {
      progress.settled = true;
    }
  })();
  for (let pass = 0; pass < 1250 && !progress.settled; pass += 1) {
    // eslint-disable-next-line no-await-in-loop -- each pass must flush before the next advance
    await vi.advanceTimersByTimeAsync(20);
  }
  if (!progress.settled) {
    throw new Error('work never settled on the fake clock');
  }
  await tracked;
}

/** Flush act passes until bootstrap stops loading, bounded so a stuck provider
 *  fails as an error rather than hanging the suite.
 *
 *  Each pass lets 20 ms elapse (see `elapse`). 1250 passes is far more than
 *  the ~90 the 1.75 s backoff needs, so a healthy bootstrap still returns on
 *  its first pass. */
async function settleBootstrap(
  read: () => AuthContextValue | undefined,
  budgetPasses = 1250
): Promise<void> {
  for (let pass = 0; pass < budgetPasses; pass += 1) {
    // eslint-disable-next-line no-await-in-loop -- polling must flush and re-check sequentially between act cycles
    await elapse(20);
    if (read()?.isLoading === false) {
      return;
    }
  }
  throw new Error('bootstrap never settled');
}

// ---- tests ----

function invocationOrder(mock: { mock: { invocationCallOrder: number[] } }, index = 0): number {
  const order = mock.mock.invocationCallOrder[index];
  if (order === undefined) {
    throw new Error('Expected a recorded mock invocation');
  }
  return order;
}

describe('sign-out teardown ordering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.callOrder.length = 0;
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
  });

  it('orders capture, cleanup, flush, clearTelemetryDecision, then Sentry.setUser', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(hoisted.controller.clearTelemetryDecision).toHaveBeenCalled();
    expect(hoisted.sentry.setUser).toHaveBeenCalledWith(null);

    const capture = invocationOrder(hoisted.posthog.captureEvent);
    const cleanup = invocationOrder(logoutCleanupMock.runLogoutCleanup);
    const flush = invocationOrder(hoisted.posthog.flushLastPostHogEvent);
    const clear = invocationOrder(hoisted.controller.clearTelemetryDecision);
    const sentry = invocationOrder(hoisted.sentry.setUser);

    expect(capture).toBeLessThan(cleanup);
    expect(cleanup).toBeLessThan(flush);
    expect(flush).toBeLessThan(clear);
    expect(clear).toBeLessThan(sentry);

    unmount();
  });

  it('clears a queued consent outcome during sign-out before discarding PostHog', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(consentMock.clearPendingConsentOutcome).toHaveBeenCalledTimes(1);

    const clearConsent = invocationOrder(consentMock.clearPendingConsentOutcome);
    const discard = invocationOrder(hoisted.posthog.discardPostHog);
    expect(clearConsent).toBeLessThan(discard);

    unmount();
  });

  it('captures logout, then flushes, then discards PostHog', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(hoisted.posthog.captureEvent).toHaveBeenCalledWith('logout');
    expect(hoisted.posthog.flushLastPostHogEvent).toHaveBeenCalledTimes(1);

    const capture = invocationOrder(hoisted.posthog.captureEvent);
    const flush = invocationOrder(hoisted.posthog.flushLastPostHogEvent);
    const discard = invocationOrder(hoisted.posthog.discardPostHog);
    expect(capture).toBeLessThan(flush);
    expect(flush).toBeLessThan(discard);

    unmount();
  });

  it('calls AppsFlyer and PostHog teardown before SecureStore awaits', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(hoisted.appsflyer.resetAppsFlyerState).toHaveBeenCalled();
    expect(hoisted.posthog.discardPostHog).toHaveBeenCalled();
    expect(hoisted.posthogStorage.purgePostHogPersistence).toHaveBeenCalled();

    // Remote cleanup is awaited between these steps but pushes no callOrder
    // entry, so the pinned prefix is seven calls long.
    const expectedPreamble = hoisted.callOrder.slice(0, 7);
    expect(expectedPreamble).toEqual([
      'captureEvent',
      'flushLastPostHogEvent',
      'clearTelemetryDecision',
      'Sentry.setUser',
      'resetAppsFlyerState',
      'discardPostHog',
      'purgePostHogPersistence',
    ]);

    // All SDK teardown must complete before SecureStore deletion starts.
    // Verify through invocationCallOrder.
    const sdkInvocationOrders = [
      hoisted.controller.clearTelemetryDecision.mock.invocationCallOrder[0],
      hoisted.sentry.setUser.mock.invocationCallOrder[0],
      hoisted.appsflyer.resetAppsFlyerState.mock.invocationCallOrder[0],
      hoisted.posthog.discardPostHog.mock.invocationCallOrder[0],
      hoisted.posthogStorage.purgePostHogPersistence.mock.invocationCallOrder[0],
    ];
    const secureStoreOrder = invocationOrder(hoisted.secureStore.deleteItemAsync);
    expect(secureStoreOrder).toBeDefined();
    for (const order of sdkInvocationOrders) {
      expect(order).toBeLessThan(secureStoreOrder);
    }

    unmount();
  });

  it('tears down per-user SecureStore keys', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      'auth-token',
      expect.anything()
    );
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('organization');
    // The Personal-choice marker is account-scoped selection state too: if it
    // outlived the account, the next account on this device would inherit the
    // signed-out account's explicit Personal choice and skip its own default.
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      ORGANIZATION_PERSONAL_STORAGE_KEY
    );
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('session-filters');
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('live-session-filters');
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('notification-prompt-seen');
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('pending-deep-link');
    expect(hoisted.deepLinkLaunch.clearAccountBoundPendingDeepLink).toHaveBeenCalled();

    unmount();
  });

  it('clears the pending deep-link user id on sign-out', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).toHaveBeenCalledWith(null);

    unmount();
  });

  it.each([
    ['user', true],
    ['session_ended', false],
  ] as const)('handles the stored App Attest key on %s sign-out', async (cause, retiresKey) => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut(cause !== 'user', cause);
    });

    expect(
      hoisted.secureStore.deleteItemAsync.mock.calls.some(([key]) => key === ATTEST_KEY_ID_KEY)
    ).toBe(retiresKey);
    unmount();
  });

  it('retries a transient App Attest key deletion before sign-out completes', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    let storedAttestId: string | undefined = 'previous-account-key';
    let refused = false;

    await hoisted.secureStore.deleteItemAsync.withImplementation(
      (key: string) => {
        if (key === ATTEST_KEY_ID_KEY) {
          if (!refused) {
            refused = true;
            return Promise.reject(new Error('Keychain temporarily unavailable'));
          }
          storedAttestId = undefined;
        }
        return Promise.resolve();
      },
      async () => {
        await act(async () => {
          await ctx.signOut();
        });
      }
    );

    expect(storedAttestId).toBeUndefined();
    unmount();
  });

  it('binds the pending deep-link user id on sign-in from the token', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-1' }));
    });

    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).toHaveBeenCalledWith('user-1');

    unmount();
  });

  it('retires the sign-in form drafts once a sign-in publishes its token', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    // The mount loads auth-context from a fresh module registry, so the drafts
    // module the provider closes over is the one imported after it.
    const drafts = await import('@/lib/login-draft');
    drafts.beginLoginEmail('typed@example.com');
    drafts.holdSsoRecovery({ email: 'typed@example.com', ssoOrganizationId: 'org-1' });

    await act(async () => {
      await ctx.signIn('signed-in-token');
    });

    // Every provider ends in signIn, so a published token is the one place
    // that may drop what the form was holding: the next signed-out screen
    // must not pre-fill the previous attempt's address or SSO banner.
    await expect(drafts.restoreLoginDrafts()).resolves.toEqual({ email: '', ssoRecovery: null });

    unmount();
  });

  it('keeps the sign-in form drafts when the credential write fails', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const drafts = await import('@/lib/login-draft');
    drafts.beginLoginEmail('typed@example.com');
    drafts.holdSsoRecovery({ email: 'typed@example.com', ssoOrganizationId: 'org-1' });
    hoisted.secureStore.setItemAsync.mockRejectedValueOnce(new Error('keychain unavailable'));

    await act(async () => {
      await expect(ctx.signIn('signed-in-token')).rejects.toThrow('keychain unavailable');
    });

    // A failed attempt published nothing, so the person keeps what they typed.
    await expect(drafts.restoreLoginDrafts()).resolves.toEqual({
      email: 'typed@example.com',
      ssoRecovery: { email: 'typed@example.com', ssoOrganizationId: 'org-1' },
    });

    unmount();
  });

  it('completes the sign-in when the draft retirement cannot be written, and retires it on sign-out', async () => {
    const { ctx, getCtx, unmount } = await mountAndGetContext();
    const drafts = await import('@/lib/login-draft');
    const recordKey = 'login-draft-record';
    const stored = new Map<string, string>();
    let refusesRetirement = true;
    hoisted.secureStore.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(stored.get(key) ?? null)
    );
    hoisted.secureStore.setItemAsync.mockImplementation((key: string, value: string) => {
      if (key === recordKey && refusesRetirement) {
        return Promise.reject(new Error('keychain unavailable'));
      }
      stored.set(key, value);
      return Promise.resolve();
    });

    drafts.beginLoginEmail('typed@example.com');
    refusesRetirement = false;
    await drafts.persistLoginDrafts();
    // (a) The keychain refuses the tombstone, and the person is signed in anyway.
    refusesRetirement = true;
    await act(async () => {
      await ctx.signIn('signed-in-token');
    });
    expect(getCtx().token).toBe('signed-in-token');

    // (b) Sign-out retries the obligation, still before the login screen draws,
    // and its success retires the record the previous attempt wrote.
    refusesRetirement = false;
    await act(async () => {
      await ctx.signOut();
    });
    expect(JSON.parse(stored.get(recordKey) ?? '{}')).toEqual({ version: 2, state: 'retired' });
    await expect(drafts.restoreLoginDrafts()).resolves.toEqual({ email: '', ssoRecovery: null });

    unmount();
  });

  it('still signs in when the retirement fails both at sign-in and at sign-out', async () => {
    const { ctx, getCtx, unmount } = await mountAndGetContext();
    const drafts = await import('@/lib/login-draft');
    const recordKey = 'login-draft-record';
    const stored = new Map<string, string>();
    let refusesWrites = false;
    hoisted.secureStore.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(stored.get(key) ?? null)
    );
    hoisted.secureStore.setItemAsync.mockImplementation((key: string, value: string) => {
      if (key === recordKey && refusesWrites) {
        return Promise.reject(new Error('keychain unavailable'));
      }
      stored.set(key, value);
      return Promise.resolve();
    });

    drafts.beginLoginEmail('typed@example.com');
    await drafts.persistLoginDrafts();
    refusesWrites = true;

    // (c) Both retirements fail. This process still shows the signed-out screen
    // with nothing restored, because its own memory is retired; the held record
    // survives on disk, which is the window the report states.
    await act(async () => {
      await ctx.signIn('signed-in-token');
    });
    expect(getCtx().token).toBe('signed-in-token');
    await act(async () => {
      await ctx.signOut();
    });
    // The keychain kept refusing, so the record is still the held copy.
    expect(JSON.parse(stored.get(recordKey) ?? '{}')).toEqual({
      version: 2,
      state: 'held',
      email: 'typed@example.com',
    });
    await expect(drafts.restoreLoginDrafts()).resolves.toEqual({ email: '', ssoRecovery: null });

    unmount();
  });

  it('unregisters the prior account activity tokens on sign-in (account switch)', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    // The switch unregisters the prior scope's activity tokens (tombstone on
    // failure) without revoking the device session — runLogoutCleanup must not
    // run on a plain sign-in.
    expect(logoutCleanupMock.unregisterActivityTokensAndTombstone).toHaveBeenCalledTimes(1);
    expect(logoutCleanupMock.runLogoutCleanup).not.toHaveBeenCalled();

    unmount();
  });

  it('ends the prior account chats on sign-in, and signs in even when that fails', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const { releaseChatsForAccountSwitch } = await import('@/lib/chat/sign-out');
    const release = vi.mocked(releaseChatsForAccountSwitch);
    release.mockRejectedValueOnce(new Error('the store is locked'));

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    expect(release).toHaveBeenCalledTimes(1);
    // The rest of the switch ran: a chat that would not close cannot stop the
    // prior account's cache being cleared.
    expect(queryClientMock.clear).toHaveBeenCalled();

    unmount();
  });

  it('clears the prior account Personal-choice marker on sign-in (account switch)', async () => {
    const { ctx, unmount } = await mountAndGetContext();

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    // A direct account switch must resolve the new account's own organization
    // default; the prior account's explicit Personal choice must not leak.
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      ORGANIZATION_PERSONAL_STORAGE_KEY
    );

    unmount();
  });

  it('clears the session-scoped state on sign-in (account switch)', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const trustedHosts = await import('@/lib/hooks/use-trusted-hosts');
    const trustedImageHosts = await import('@/lib/hooks/use-trusted-image-hosts');
    const imageConfirm = await import('@/components/agents/markdown-image-confirm');
    const { getSessionAutoApproveEnabled, setSessionAutoApproveEnabled } =
      await import('@/components/agents/session-auto-approve');
    setSessionAutoApproveEnabled('switch-session-a', true);

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    expect(trustedHosts.clearTrustedHosts).toHaveBeenCalled();
    expect(trustedImageHosts.clearTrustedImageHosts).toHaveBeenCalled();
    expect(imageConfirm.clearMarkdownImageConfirmMemory).toHaveBeenCalled();
    // A per-session auto-approve flag must not survive the account boundary.
    expect(getSessionAutoApproveEnabled('switch-session-a')).toBe(false);

    unmount();
  });

  it('clears the launcher surfaces and the durable session records on sign-in (account switch)', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockClear();
    lastOpenedSessionMock.clearLastOpenedSession.mockClear();
    lastRouteMock.clearLastRoute.mockClear();

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    // The switch owns the device's own surfaces and records: the dynamic
    // shortcuts/tile are dropped natively and both durable records are deleted,
    // like the sign-out body.
    expect(nativeLauncherSurfacesMock.clearLauncherSurfaces).toHaveBeenCalledTimes(1);
    expect(lastOpenedSessionMock.clearLastOpenedSession).toHaveBeenCalledTimes(1);
    expect(lastRouteMock.clearLastRoute).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('keeps a parked account-independent launch destination on sign-in', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    // The signed-out launch of the mount cleared once already; this case counts
    // the account boundary's own clear.
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockClear();
    nativeLauncherSurfacesMock.takeAccountIndependentLaunchUrl.mockReturnValueOnce(
      'kiloapp:///cloud/sessions/new'
    );
    hoisted.deepLinkLaunch.setPendingDeepLink.mockClear();

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    expect(nativeLauncherSurfacesMock.takeAccountIndependentLaunchUrl).toHaveBeenCalled();
    expect(hoisted.deepLinkLaunch.setPendingDeepLink).toHaveBeenCalledWith(
      expect.stringContaining('/agent-chat/new'),
      'universal-link'
    );
    expect(nativeLauncherSurfacesMock.clearLauncherSurfaces).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('keeps the destination already in the pending slot over the parked one', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    // The signed-out launch of the mount cleared once already; this case counts
    // the account boundary's own clear.
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockClear();
    nativeLauncherSurfacesMock.takeAccountIndependentLaunchUrl.mockReturnValueOnce(
      'kiloapp:///cloud/sessions/new'
    );
    hoisted.deepLinkLaunch.getPendingDeepLinkSnapshot.mockReturnValue(
      '/(app)/pr-review/github/octocat/hello/7'
    );
    hoisted.deepLinkLaunch.setPendingDeepLink.mockClear();

    await act(async () => {
      await ctx.signIn(makeToken({ kiloUserId: 'user-2' }));
    });

    expect(hoisted.deepLinkLaunch.setPendingDeepLink).not.toHaveBeenCalled();
    expect(nativeLauncherSurfacesMock.clearLauncherSurfaces).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('clears the local preferences on sign-out', async () => {
    const { ctx } = await mountAndGetContext();

    await act(async () => {
      await ctx.signOut();
    });

    expect(clearKeepScreenOnPreference).toHaveBeenCalled();
    expect(clearReasoningPreference).toHaveBeenCalled();
    expect(clearHideThinkingPreference).toHaveBeenCalled();
    expect(clearPrReviewFooterPreference).toHaveBeenCalled();
    expect(clearCondenseToolCallsPreference).toHaveBeenCalled();
    expect(clearCollapsedConnectCtasPreference).toHaveBeenCalled();
    const { clearRunOnDestinationPreference } =
      await import('@/lib/hooks/use-persisted-run-on-destination');
    expect(clearRunOnDestinationPreference).toHaveBeenCalled();
  });

  it('clears the remote MCP connection, its stored servers and the group switch on sign-out', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    // The account added a remote server before signing out.
    remoteMcpMock.servers.push('alpha');

    await act(async () => {
      await ctx.signOut();
    });

    expect(remoteMcpMock.forgetRemoteMcp).toHaveBeenCalled();
    expect(remoteMcpMock.clearRemoteMcpServers).toHaveBeenCalled();
    expect(remoteMcpMock.clearSettingsToolsEnabled).toHaveBeenCalled();
    expect(remoteMcpMock.servers).toEqual([]);

    unmount();
  });

  it('clears the last-opened session and the launcher surfaces on sign-out', async () => {
    const { ctx } = await mountAndGetContext();
    // The signed-out launch of the mount cleared once already; this case counts
    // the sign-out body's own clear.
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockClear();
    lastOpenedSessionMock.clearLastOpenedSession.mockClear();
    lastRouteMock.clearLastRoute.mockClear();

    await act(async () => {
      await ctx.signOut();
    });

    // The dynamic shortcuts/tile are dropped natively and the durable records
    // are deleted locally, with the other account-scoped members.
    expect(nativeLauncherSurfacesMock.clearLauncherSurfaces).toHaveBeenCalledTimes(1);
    expect(lastOpenedSessionMock.clearLastOpenedSession).toHaveBeenCalledTimes(1);
    expect(lastRouteMock.clearLastRoute).toHaveBeenCalledTimes(1);
  });

  it('regression: sign-out deletes run through deleteAccountMetadata and land after in-flight metadata writes', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const amw = await import('@/lib/auth/account-metadata-write');
    const secureStore = hoisted.secureStore;

    // An in-flight write holds the filters key's chain open.
    const { promise: inFlightGate, resolve: releaseInFlight } = Promise.withResolvers<undefined>();
    let markStarted: (() => void) | undefined = undefined;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const inFlight = amw.writeAccountMetadata('session-filters', async () => {
      markStarted?.();
      await inFlightGate;
      await secureStore.setItemAsync('session-filters', 'stale-filters');
    });
    // A second, now-stale write is queued behind it before the user signs out.
    const staleWrite = amw.writeAccountMetadata('session-filters', async () => {
      await secureStore.setItemAsync('session-filters', 'stale-filters-2');
    });

    // Wait until the in-flight write has started and holds the chain.
    await started;

    const signOutPromise = ctx.signOut();
    // Let signOut reach the per-key metadata deletes while the filters write
    // is still in flight, so the filters delete must serialize behind it.
    await vi.waitFor(() => {
      expect(secureStore.deleteItemAsync).toHaveBeenCalledWith('organization');
    });
    releaseInFlight(undefined);
    await act(async () => {
      await signOutPromise;
    });
    await Promise.all([inFlight, staleWrite]);

    // The stale queued write was fenced by the sign-out epoch bump: only the
    // in-flight write landed on the key.
    expect(secureStore.setItemAsync).toHaveBeenCalledTimes(1);
    expect(secureStore.setItemAsync).toHaveBeenCalledWith('session-filters', 'stale-filters');

    // The sign-out delete for the filters key ran through the per-key chain,
    // so it landed after the in-flight write to the same key — a plain
    // SecureStore delete could have been overtaken by the queued stale write.
    expect(secureStore.deleteItemAsync).toHaveBeenCalledWith('session-filters');
    const deleteCalls = secureStore.deleteItemAsync.mock.calls;
    const deleteIndex = deleteCalls.findIndex((call: string[]) => call[0] === 'session-filters');
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    const deleteOrder = secureStore.deleteItemAsync.mock.invocationCallOrder[deleteIndex];
    expect(deleteOrder).toBeGreaterThan(invocationOrder(secureStore.setItemAsync));

    unmount();
  });

  it("takes the account's chats off the device, and survives a wipe that fails", async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const { clearChatsForSignOut } = await import('@/lib/chat/sign-out');
    const wipe = vi.mocked(clearChatsForSignOut);
    wipe.mockRejectedValueOnce(new Error('database locked'));

    await act(async () => {
      await ctx.signOut();
    });

    expect(wipe).toHaveBeenCalledWith(null);
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('active-user-id');

    unmount();
  });

  it('regression: a cache cleanup failure does not abort sign-out query or auth state reset', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const clearMock = vi.mocked(queryClientMock.clear);

    // The encrypted-kv clear rejects (storage failure): logout must still
    // attempt the cleanup before the query client clear, and the rejection
    // must not stop the clear, the credential deletes, or the state reset.
    readCacheMock.clearCacheScopeForSignOut.mockRejectedValueOnce(new Error('kv down'));

    await act(async () => {
      await ctx.signOut();
    });

    expect(readCacheMock.clearCacheScopeForSignOut).toHaveBeenCalledWith(null);
    const cleanupOrder = invocationOrder(readCacheMock.clearCacheScopeForSignOut);
    const clearOrder = invocationOrder(clearMock);
    expect(cleanupOrder).toBeLessThan(clearOrder);
    expect(clearMock).toHaveBeenCalledTimes(1);
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('active-user-id');

    unmount();
  });

  it('still clears disk translations when the sign-out memory reset rejects', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    onTestFinished(() => act(unmount));
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockRejectedValueOnce(
      new Error('reset subscriber failed')
    );

    await act(async () => {
      await ctx.signOut();
    });

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(queryClientMock.clear).toHaveBeenCalledTimes(1);
  });

  it('clears the offline translation cache exactly once, only after the runtime reset settles', async () => {
    const { ctx, unmount } = await mountAndGetContext();
    const clearMock = vi.mocked(queryClientMock.clear);

    // The runtime reset (generation bump + drain of the writes already
    // dispatched) is asynchronous. Hold it open: an invocation-order assertion
    // alone cannot see a dropped `await`, because both mocks are invoked
    // synchronously in that order either way.
    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );

    const signOutPromise = ctx.signOut();
    await vi.waitFor(() => {
      expect(
        toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
      ).toHaveBeenCalledTimes(1);
    });

    // The disk scope still holds the signed-out account's tool text, so the
    // clear must not run while the reset that settles its dispatched writes is
    // in flight: a persist that settled afterwards would outlive the scope.
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await act(async () => {
      await signOutPromise;
    });

    // The offline translation cache holds the signed-out account's tool text,
    // so sign-out drops it exactly once, as part of the same local cleanup
    // batch, before the query client is cleared.
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    // The runtime's in-memory retry memory and cache hold the same tool text:
    // without this reset the next account's retry re-sends it to the gateway.
    // It resolves only once the writes already dispatched have settled, so the
    // disk scope clear can never race one of them.
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    const runtimeResetOrder = invocationOrder(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    );
    const translationClearOrder = invocationOrder(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    );
    // The runtime reset (generation bump + dispatched-write drain) resolves
    // before the disk scope is cleared, so no fire-and-forget persist can land
    // after the scope is gone.
    expect(runtimeResetOrder).toBeLessThan(translationClearOrder);
    const clearOrder = invocationOrder(clearMock);
    expect(translationClearOrder).toBeLessThan(clearOrder);

    unmount();
  });
});

describe('stale sign-in continuation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.callOrder.length = 0;
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
  });

  /** Mount the provider with a consumer that re-captures the context on
   *  every render, and resolve the preload effect. getCtx reads the latest
   *  captured value so a test can assert post-operation state. */
  async function mountStaleTest(): Promise<{
    getCtx: () => AuthContextValue;
    unmount: () => void;
  }> {
    vi.resetModules();
    const mod = await import('./auth-context');

    let capturedCtx: AuthContextValue | undefined = undefined;
    function Consumer(): null {
      capturedCtx = mod.useAuth();
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    await act(async () => {
      renderer = TestRenderer.create(
        createElement(mod.AuthProvider, null, createElement(Consumer))
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    return {
      getCtx: () => {
        // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- safety net for test failures
        if (!capturedCtx) {
          throw new Error('auth context not captured');
        }
        return capturedCtx;
      },
      unmount: () => {
        renderer?.unmount();
      },
    };
  }

  it('signs the new session out when a sign-out is queued behind a sign-in (FIFO)', async () => {
    const { getCtx, unmount } = await mountStaleTest();

    // Whole-body FIFO: the sign-in completes first (its credentials publish
    // and its login side effects run), then the sign-out runs the full
    // teardown of that new session.
    const signInPromise = getCtx().signIn('stale-token');
    const signOutPromise = getCtx().signOut(true);

    await act(async () => {
      await Promise.all([signInPromise, signOutPromise]);
    });

    expect(hoisted.appsflyer.trackEvent).toHaveBeenCalledTimes(1);
    const { resetPurchaseErrorToastDedup } =
      await import('@/lib/credits/use-store-credit-purchase');
    expect(resetPurchaseErrorToastDedup).toHaveBeenCalledTimes(1);
    // The sign-out won the race to the final state.
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(true);
    expect(getCtx().isSigningOut).toBe(true);
    // The account-switch path in signIn clears once, and the sign-out teardown
    // clears a second time.
    expect(vi.mocked(queryClientMock.clear)).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('runs each queued sign-in as a whole body; the newer sign-in wins', async () => {
    const { getCtx, unmount } = await mountStaleTest();

    // FIFO serialization means the first sign-in is NOT fenced by the second:
    // both publish and run their login side effects in queue order, and the
    // newer sign-in owns the final token.
    const firstSignIn = getCtx().signIn('first-token');
    const secondSignIn = getCtx().signIn('second-token');

    await act(async () => {
      await Promise.all([firstSignIn, secondSignIn]);
    });

    expect(hoisted.appsflyer.trackEvent).toHaveBeenCalledTimes(2);
    const { resetPurchaseErrorToastDedup } =
      await import('@/lib/credits/use-store-credit-purchase');
    expect(resetPurchaseErrorToastDedup).toHaveBeenCalledTimes(2);
    expect(getCtx().token).toBe('second-token');

    unmount();
  });

  it('regression: sign-out activates the reactive sign-out state and keeps it set after teardown', async () => {
    const { getCtx, unmount } = await mountStaleTest();

    expect(getCtx().isSigningOut).toBe(false);

    await act(async () => {
      await getCtx().signOut();
    });

    // The fence is closed at the synchronous start of sign-out and stays
    // closed through the whole teardown and after it: the cache mount cannot
    // resubscribe while the old user id is still cached or after the cleanup.
    expect(getCtx().isSigningOut).toBe(true);
    // Same flag, not a mirror: the cache write fence reads this module.
    const { isSignOutActive } = await import('@/lib/auth/sign-out-state');
    expect(isSignOutActive()).toBe(true);

    unmount();
  });

  it('regression: a published sign-in clears the sign-out state, a queued sign-out re-closes it', async () => {
    const { getCtx, unmount } = await mountStaleTest();

    // Sign out, then sign in successfully: the sign-in publishes on the
    // winning epoch and opens the fence.
    await act(async () => {
      await getCtx().signOut();
    });
    await act(async () => {
      await getCtx().signIn('new-token');
    });
    expect(getCtx().isSigningOut).toBe(false);
    const { isSignOutActive } = await import('@/lib/auth/sign-out-state');
    expect(isSignOutActive()).toBe(false);

    // FIFO: the sign-in runs its whole body (the fence opens), then the
    // sign-out queued behind it runs the full teardown and closes the fence
    // again — the final state is signed out.
    const signInPromise = getCtx().signIn('stale-token');
    const signOutPromise = getCtx().signOut(true);
    await act(async () => {
      await Promise.all([signInPromise, signOutPromise]);
    });
    expect(getCtx().isSigningOut).toBe(true);
    expect(getCtx().sessionEnded).toBe(true);

    unmount();
  });

  it('regression: sign-out sets the teardown guard and a published sign-in clears it', async () => {
    const { getCtx, unmount } = await mountStaleTest();
    const { isSignOutTeardownActive } = await import('@/lib/auth/token-owner');

    expect(isSignOutTeardownActive()).toBe(false);

    await act(async () => {
      await getCtx().signOut();
    });
    // The guard stays closed after teardown until a sign-in publishes.
    expect(isSignOutTeardownActive()).toBe(true);

    await act(async () => {
      await getCtx().signIn('new-token');
    });
    // The published sign-in ends the teardown window: refresh may rotate the
    // new session again.
    expect(isSignOutTeardownActive()).toBe(false);

    unmount();
  });
});

describe('bootstrap and foreground race fencing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.callOrder.length = 0;
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
  });

  /** Reset the module registry and mount the provider so the bootstrap load
   *  runs against the caller-installed SecureStore mock queue. The queue is
   *  consumed in this order: preloadedToken, preloadedRefreshToken, the
   *  bootstrap expiry read, then the bootstrap credential re-read. */
  async function mountProvider(existingModule?: typeof AuthContextModule): Promise<{
    getCtx: () => AuthContextValue;
    unmount: () => void;
    mod: typeof AuthContextModule;
  }> {
    if (existingModule === undefined) {
      vi.resetModules();
    }
    const mod = existingModule ?? (await import('./auth-context'));

    let capturedCtx: AuthContextValue | undefined = undefined;
    function Consumer(): null {
      capturedCtx = mod.useAuth();
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    await act(async () => {
      renderer = TestRenderer.create(
        createElement(mod.AuthProvider, null, createElement(Consumer))
      );
      await Promise.resolve();
    });
    await elapse(0);

    return {
      getCtx: () => {
        // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- safety net for test failures
        if (!capturedCtx) {
          throw new Error('auth context not captured');
        }
        return capturedCtx;
      },
      unmount: () => {
        renderer?.unmount();
      },
      mod,
    };
  }

  it('restores the signed-in session when the provider remounts after a signed-out launch', async () => {
    const first = await mountProvider();
    await settleBootstrap(first.getCtx);
    expect(first.getCtx().token).toBeUndefined();
    const token = makeToken({ kiloUserId: 'user-1' });
    await act(async () => {
      await first.getCtx().signIn(token, 'current-refresh', 3600);
    });
    hoisted.secureStore.getItemAsync.mockImplementation((key: string) => {
      if (key === 'auth-token') {
        return Promise.resolve(token);
      }
      if (key === 'refresh-token') {
        return Promise.resolve('current-refresh');
      }
      return Promise.resolve(null);
    });
    act(first.unmount);
    // signIn already binds the user id; only the remount may satisfy the assertion below.
    hoisted.deepLinkLaunch.setCurrentDeepLinkUserId.mockClear();

    const recovered = await mountProvider(first.mod);
    onTestFinished(() => act(recovered.unmount));
    await settleBootstrap(recovered.getCtx);

    expect(recovered.getCtx().token).toBe(token);
    expect(recovered.getCtx().restoreFailed).toBe(false);
    expect(recovered.getCtx().sessionEnded).toBe(false);
    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).toHaveBeenLastCalledWith('user-1');
  });

  it('surfaces unreadable current credentials on remount instead of replaying an empty launch', async () => {
    useFakeBackoffClock();
    const first = await mountProvider();
    await settleBootstrap(first.getCtx);
    act(first.unmount);
    hoisted.secureStore.getItemAsync.mockRejectedValue(new Error('keychain unavailable'));

    const recovered = await mountProvider(first.mod);
    onTestFinished(() => act(recovered.unmount));
    await settleBootstrap(recovered.getCtx);

    expect(recovered.getCtx().restoreFailed).toBe(true);
    expect(recovered.getCtx().sessionEnded).toBe(false);
  });

  it('does not republish stored credentials when a provider mounts during sign-out teardown', async () => {
    const first = await mountProvider();
    await settleBootstrap(first.getCtx);
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    await act(async () => {
      await first.getCtx().signIn(storedToken, 'stored-refresh', 3600);
    });

    // Hold the remote cleanup open: the epoch bump that would fence a remount
    // waits for it, so the stored credentials stay readable in the window.
    const { promise: cleanupGate, resolve: releaseCleanup } = Promise.withResolvers<undefined>();
    logoutCleanupMock.runLogoutCleanup.mockImplementationOnce(async () => {
      await cleanupGate;
    });
    const signOutPromise = first.getCtx().signOut();
    await vi.waitFor(() => {
      expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalled();
    });
    hoisted.secureStore.getItemAsync.mockImplementation((key: string) => {
      if (key === 'auth-token') {
        return Promise.resolve(storedToken);
      }
      if (key === 'refresh-token') {
        return Promise.resolve('stored-refresh');
      }
      return Promise.resolve(null);
    });

    const mountedDuringTeardown = await mountProvider(first.mod);
    onTestFinished(() => act(mountedDuringTeardown.unmount));
    await settleBootstrap(mountedDuringTeardown.getCtx);

    expect(mountedDuringTeardown.getCtx().token).toBeUndefined();

    releaseCleanup(undefined);
    await act(async () => {
      await signOutPromise;
    });
    expect(mountedDuringTeardown.getCtx().token).toBeUndefined();
  });

  it('regression: sign-out during bootstrap does not restore the preloaded token into React state or the owner', async () => {
    const { promise: readGate, resolve: releaseRead } = Promise.withResolvers<undefined>();
    // Mock queue consumed by the bootstrap load: preloadedToken,
    // preloadedRefreshToken, then the expiry read (held), then the
    // credential re-read (unchanged, so only the epoch fence can stop it).
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce('stored-token')
      .mockResolvedValueOnce('stored-refresh')
      .mockImplementationOnce(async () => {
        // Bootstrap expiry read: hold open so a sign-out can land mid-read.
        await readGate;
        return '9999999999999';
      })
      .mockResolvedValueOnce('stored-token');

    const { getCtx, unmount } = await mountProvider();

    // Sign out while the bootstrap expiry read is in flight.
    await act(async () => {
      await getCtx().signOut(true);
    });

    releaseRead(undefined);
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The stale bootstrap never published — even with the stored credentials
    // unchanged, the epoch fence stops the preloaded token from being
    // resurrected into React state or the token owner.
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toBeNull();
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(true);

    unmount();
  });

  it('regression: a bootstrap success landing mid-sign-out-teardown never republishes the torn-down credentials', async () => {
    const { promise: readGate, resolve: releaseRead } = Promise.withResolvers<undefined>();
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    // Mock queue consumed by the bootstrap load: preloadedToken,
    // preloadedRefreshToken, then the expiry read (held), then the
    // credential re-read (unchanged, so only a fence can stop the publish).
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockImplementationOnce(async () => {
        // Bootstrap expiry read: hold open so a sign-out can land mid-read.
        await readGate;
        return '9999999999999';
      })
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();

    // Hold the sign-out's remote cleanup open: the teardown is mid-flight and
    // its epoch bump (which waits for the cleanup) has not happened when the
    // bootstrap read resolves — the epoch fence alone cannot stop the publish.
    const { promise: cleanupGate, resolve: releaseCleanup } = Promise.withResolvers<undefined>();
    logoutCleanupMock.runLogoutCleanup.mockImplementationOnce(async () => {
      await cleanupGate;
    });

    const signOutPromise = getCtx().signOut(true);
    await vi.waitFor(() => {
      expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalled();
    });

    // Release the bootstrap read while the teardown is still in flight.
    releaseRead(undefined);
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The success path must not republish what sign-out is tearing down: no
    // owner token, no React token, no deep-link binding for the old account.
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toBeNull();
    expect(getCtx().token).toBeUndefined();
    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).not.toHaveBeenCalledWith('user-1');

    // The teardown then finishes into the signed-out end state.
    releaseCleanup(undefined);
    await act(async () => {
      await signOutPromise;
    });
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(true);

    unmount();
  });

  it('regression: a legacy-exchange success landing mid-sign-out-teardown never republishes credentials', async () => {
    const { promise: exchangeGate, resolve: releaseExchange } = Promise.withResolvers<undefined>();
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    // No stored refresh token: bootstrap takes the legacy-exchange branch.
    // Mock queue consumed by the bootstrap load: preloadedToken,
    // preloadedRefreshToken (null), then — after the fenced exchange publish
    // is refused and the main restore path continues — the expiry read and
    // the credential re-read.
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);
    hoisted.exchange.exchangeLegacyToken.mockImplementationOnce(async () => {
      await exchangeGate;
      return { token: 'exchanged-token', refreshToken: 'exchanged-refresh', expiresIn: 3600 };
    });

    const { getCtx, unmount } = await mountProvider();

    // Hold the sign-out's remote cleanup open so the teardown is mid-flight
    // (epoch not yet bumped) when the exchange resolves: the exchange's own
    // epoch checks pass inside that window.
    const { promise: cleanupGate, resolve: releaseCleanup } = Promise.withResolvers<undefined>();
    logoutCleanupMock.runLogoutCleanup.mockImplementationOnce(async () => {
      await cleanupGate;
    });

    const signOutPromise = getCtx().signOut(true);
    await vi.waitFor(() => {
      expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalled();
    });

    // Release the exchange while the teardown is still in flight.
    releaseExchange(undefined);
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The fenced exchange must not publish the exchanged pair mid-teardown:
    // no React token and no deep-link binding for the account being signed out.
    expect(getCtx().token).toBeUndefined();
    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).not.toHaveBeenCalledWith('user-1');

    // The teardown then finishes into the signed-out end state.
    releaseCleanup(undefined);
    await act(async () => {
      await signOutPromise;
    });
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toBeNull();
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(true);
    unmount();
  });

  it('regression: bootstrap publishes the refreshed token when credentials change during the load', async () => {
    const { promise: readGate, resolve: releaseRead } = Promise.withResolvers<undefined>();
    // Mock queue consumed by the bootstrap load: preloadedToken,
    // preloadedRefreshToken, then the expiry read (held). The credential
    // re-read falls back to the null base mock, so it reports the preloaded
    // snapshot no longer matches the stored session.
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce('stored-token')
      .mockResolvedValueOnce('stored-refresh')
      .mockImplementationOnce(async () => {
        // Bootstrap expiry read: hold open while a same-session credential
        // write replaces the stored pair.
        await readGate;
        return '9999999999999';
      });

    const { getCtx, unmount } = await mountProvider();

    // A same-session refresh replaces the stored pair and publishes the owner
    // while the bootstrap expiry read is in flight.
    await act(async () => {
      const credentials = await import('@/lib/auth/credentials');
      await credentials.persistSignInCredentialsAtEpoch('newer-token', 'newer-refresh', {
        expiresIn: 3600,
      });
    });

    releaseRead(undefined);
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The refresh-owned session stands: the preloaded snapshot was not
    // republished over it, and bootstrap surfaced the refreshed token instead
    // of ending with none — publishing nothing sends a signed-in user to the
    // login screen until the next relaunch.
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toEqual({
      token: 'newer-token',
      expiresAtMs: expect.any(Number),
    });
    expect(getCtx().token).toBe('newer-token');

    unmount();
  });

  it('regression: sign-out during bootstrap wins over changed stored credentials', async () => {
    const { promise: readGate, resolve: releaseRead } = Promise.withResolvers<undefined>();
    // Mock queue consumed by the bootstrap load: preloadedToken,
    // preloadedRefreshToken, then the expiry read (held). The credential
    // re-read falls back to the null base mock, so the stored pair no longer
    // matches the preloaded snapshot — the sign-out deleted it.
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce('stored-token')
      .mockResolvedValueOnce('stored-refresh')
      .mockImplementationOnce(async () => {
        await readGate;
        return '9999999999999';
      });

    const { getCtx, unmount } = await mountProvider();

    // Sign out while the bootstrap expiry read is in flight.
    await act(async () => {
      await getCtx().signOut(true);
    });

    releaseRead(undefined);
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The changed-credentials branch publishes the session winner, but the
    // epoch fence stops it after sign-out: a torn-down session must never be
    // resurrected.
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toBeNull();
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(true);

    unmount();
  });

  it('binds the deep-link user id from the restored session during bootstrap', async () => {
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    // Mock queue consumed by the bootstrap load: preloadedToken,
    // preloadedRefreshToken, the bootstrap expiry read, then the bootstrap
    // credential re-read (unchanged, so the main restore publishes the token).
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();

    // The restored session owns the user id: a destination captured while this
    // account is signed in drops on sign-out because the pending slot's
    // stash-time user id is non-null.
    expect(getCtx().token).toBe(storedToken);
    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).toHaveBeenCalledWith('user-1');

    unmount();
  });

  it('regression: a foreground event from a stale epoch does not refresh or publish a token after sign-out', async () => {
    const { getCtx, unmount } = await mountProvider();

    // Sign in so the foreground effect re-subscribes with a token in scope.
    await act(async () => {
      await getCtx().signIn('active-token');
    });

    // Grab the listener registered by the token-bearing foreground effect.
    const listeners = hoisted.appState.addEventListener.mock.calls;
    const eventListener = listeners.at(-1)?.[1];

    // Hold the expiry read open so a sign-out can land inside the handler.
    const { promise: readGate, resolve: releaseRead } = Promise.withResolvers<undefined>();
    hoisted.secureStore.getItemAsync.mockImplementationOnce(async () => {
      await readGate;
      // An expiry inside the refresh margin: without the epoch fence the
      // handler would proceed to refresh.
      return String(Date.now() + 60_000);
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await act(async () => {
      eventListener?.('active');
      await Promise.resolve();
    });

    // Sign out while the foreground event's expiry read is in flight.
    await act(async () => {
      await getCtx().signOut(true);
    });

    releaseRead(undefined);
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The stale event never initiated a refresh and never published a token.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getCtx().token).toBeUndefined();
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toBeNull();

    fetchSpy.mockRestore();
    unmount();
  });

  it('regression: a refused refresh from a superseded epoch does not sign out the newer session', async () => {
    const { getCtx, unmount } = await mountProvider();

    await act(async () => {
      await getCtx().signIn('active-token', 'active-refresh', 3600);
    });

    const listeners = hoisted.appState.addEventListener.mock.calls;
    const eventListener = listeners.at(-1)?.[1];

    // Serve the foreground's expiry read and the refresh's refresh-token read.
    // eslint-disable-next-line require-await -- mock returning a resolved promise
    hoisted.secureStore.getItemAsync.mockImplementation(async (key: string) => {
      if (key === 'token-expires-at') {
        return String(Date.now() + 60_000);
      }
      if (key === 'refresh-token') {
        return 'active-refresh';
      }
      return null;
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ error: 'INVALID_REFRESH_TOKEN' }, { status: 401 }));

    // Hold the terminal clear open so the epoch can move inside it: this is the
    // window where the refresh still returns refused for the session that
    // owned it.
    const clearStarted = Promise.withResolvers<undefined>();
    const { promise: clearGate, resolve: releaseClear } = Promise.withResolvers<undefined>();
    hoisted.secureStore.deleteItemAsync.mockImplementationOnce(async () => {
      clearStarted.resolve(undefined);
      await clearGate;
    });

    await act(async () => {
      eventListener?.('active');
      await Promise.resolve();
    });

    // Wait until the clear is in flight, then move the epoch: a newer session
    // now owns the tree while the old refresh is still inside its clear.
    const authEpoch = await import('@/lib/auth/auth-epoch');
    await act(async () => {
      await clearStarted.promise;
    });
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalled();

    authEpoch.bumpAuthEpoch();
    releaseClear(undefined);

    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The stale refusal must not tear down the newer session.
    expect(getCtx().sessionEnded).toBe(false);
    expect(getCtx().token).toBe('active-token');

    fetchSpy.mockRestore();
    unmount();
  });

  it('regression: the refusal-triggered sign-out cleanup still authenticates with the owner token', async () => {
    const { getCtx, unmount } = await mountProvider();

    await act(async () => {
      await getCtx().signIn('active-token', 'active-refresh', 3600);
    });

    const listeners = hoisted.appState.addEventListener.mock.calls;
    const eventListener = listeners.at(-1)?.[1];

    // Serve the foreground's expiry read and the refresh's refresh-token read.
    // eslint-disable-next-line require-await -- mock returning a resolved promise
    hoisted.secureStore.getItemAsync.mockImplementation(async (key: string) => {
      if (key === 'token-expires-at') {
        return String(Date.now() + 60_000);
      }
      if (key === 'refresh-token') {
        return 'active-refresh';
      }
      return null;
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ error: 'INVALID_REFRESH_TOKEN' }, { status: 401 }));

    // The 401 clear runs before the refusal-triggered sign-out. The owner must
    // still serve the token to runLogoutCleanup's revoke/unregister, which run
    // before the epoch bump and read the Authorization header through
    // `getAuthTokenForRequest`.
    const tokens: typeof TokenOwnerModule = await import('./token-owner');
    let cleanupToken: string | null | 'unset' = 'unset';
    logoutCleanupMock.runLogoutCleanup.mockImplementationOnce(async () => {
      cleanupToken = await tokens.getAuthTokenForRequest();
    });

    await act(async () => {
      eventListener?.('active');
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalled();
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    // The remote cleanup authenticated with the session's own access token.
    expect(cleanupToken).toBe('active-token');

    fetchSpy.mockRestore();
    unmount();
  });

  it('regression: a signed-out launch re-runs the OS search clear the teardown cannot await', async () => {
    // The beforeEach leaves every read null: the launch positively restored no
    // session, which is the retry for a teardown-time clear that failed or a
    // process killed before it landed. No sign-out runs here, so the launch
    // re-clear is the only call.
    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().isLoading).toBe(false);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().restoreFailed).toBe(false);

    const search = await import('@/lib/native-system-search');
    expect(vi.mocked(search.clearSystemSearchIndex)).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('regression: a signed-out launch clears the OS launcher surfaces the teardown may not have reached', async () => {
    // The beforeEach leaves every read null: the launch positively restored no
    // session, so this is the retry for a sign-out killed during its awaited
    // teardown, before the account-boundary clear ran. The launcher shortcuts and
    // Quick Actions label themselves from the departing account's sessions, so
    // the launch must drop them too, not only the search index.
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockClear();
    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().isLoading).toBe(false);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().restoreFailed).toBe(false);

    expect(nativeLauncherSurfacesMock.clearLauncherSurfaces).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('a restore-failure bootstrap leaves the launcher surfaces alone', async () => {
    useFakeBackoffClock();
    // Every credential read rejects: the account may still own the surfaces, so
    // only a positively signed-out launch may drop them.
    hoisted.secureStore.getItemAsync.mockRejectedValue(new Error('keychain unavailable'));
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockClear();

    const { getCtx, unmount } = await mountProvider();
    await settleBootstrap(getCtx);
    expect(getCtx().restoreFailed).toBe(true);

    expect(nativeLauncherSurfacesMock.clearLauncherSurfaces).not.toHaveBeenCalled();

    unmount();
  }, 60_000);

  it('regression: a signed-out launch stages the parked New agent tap before it clears the launcher surfaces', async () => {
    // The launcher clear also drops the Quick Action URL a cold start parks
    // natively, and the sign-in path is that URL's only staging reader. A
    // launch that restored no session must stage the account-independent
    // destination first, or the tap is lost before the sign-in that follows.
    nativeLauncherSurfacesMock.takeAccountIndependentLaunchUrl.mockReturnValueOnce(
      'kiloapp:///cloud/sessions/new'
    );
    // The earlier cases in this file leave a destination in the pending slot;
    // this case starts with an empty slot so the parked tap is what is staged.
    hoisted.deepLinkLaunch.getPendingDeepLinkSnapshot.mockReturnValue(null);
    hoisted.deepLinkLaunch.setPendingDeepLink.mockClear();
    // The staged destination must land before the clear drops the parked URL.
    let stagedBeforeClear: boolean | null = null;
    nativeLauncherSurfacesMock.clearLauncherSurfaces.mockImplementationOnce(() => {
      stagedBeforeClear = hoisted.deepLinkLaunch.setPendingDeepLink.mock.calls.length > 0;
    });

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBeUndefined();

    expect(hoisted.deepLinkLaunch.setPendingDeepLink).toHaveBeenCalledWith(
      expect.stringContaining('/agent-chat/new'),
      'universal-link'
    );
    expect(stagedBeforeClear).toBe(true);
    // The take drops the parked value, so the clear afterwards has nothing left
    // to lose.
    expect(nativeLauncherSurfacesMock.takeAccountIndependentLaunchUrl).toHaveBeenCalled();

    unmount();
  });

  it('a restore-failure bootstrap never wipes the search index', async () => {
    useFakeBackoffClock();
    // Every credential read rejects: the session is not known to be gone, so
    // the account may still own the index and only a positively signed-out
    // launch may clear it.
    hoisted.secureStore.getItemAsync.mockRejectedValue(new Error('keychain unavailable'));

    const { getCtx, unmount } = await mountProvider();
    await settleBootstrap(getCtx);
    expect(getCtx().restoreFailed).toBe(true);

    const search = await import('@/lib/native-system-search');
    expect(vi.mocked(search.clearSystemSearchIndex)).not.toHaveBeenCalled();

    unmount();
  }, 60_000);

  it('ends a token-only session once when its token is refused instead of retrying forever', async () => {
    useFakeBackoffClock();
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    // Bootstrap consumes: preloadedToken, preloadedRefreshToken, the expiry
    // read, then the credential re-read — all healthy, so the session restores.
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBe(storedToken);
    expect(getCtx().sessionEnded).toBe(false);

    // A sign-in that carried no pair (the legacy long-lived credential) leaves
    // a token-only set: the stored access token is still there, and every read
    // of the refresh token — including `readStoredValueRetryingNull`'s
    // retries — answers null.
    hoisted.secureStore.getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return key === 'auth-token' ? storedToken : null;
    });

    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await awaitOnFakeClock(handler);
    });

    // Nothing can rotate this set, so the refused token ends the session: the
    // person lands on sign-in with the session-ended notice, and the repeated
    // restore error plus its repeated events stop.
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(true);
    expect(getCtx().restoreFailed).toBe(false);
    expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalledTimes(1);
    expect(hoisted.posthog.captureEvent).toHaveBeenCalledWith('logout');
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledTimes(1);
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledWith({
      cause: 'session_unrenewable',
    });

    // A later 401 belongs to the session the sign-out already ended: it ends
    // nothing a second time and files nothing.
    await act(async () => {
      await awaitOnFakeClock(handler);
    });
    expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalledTimes(1);
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledTimes(1);

    unmount();
  }, 30_000);

  it('keeps a token-only session when the refused request carried no bearer', async () => {
    useFakeBackoffClock();
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBe(storedToken);

    // No owner can serve a bearer, so the request that produced this 401 went
    // out unauthenticated and the refusal proves nothing about the stored
    // token. The set is token-only, which is what the refresh finds.
    // `afterEach` resets the module registry, so the owner is loaded from the
    // same graph as the provider rather than through a static import.
    const { clearActiveToken } = await import('@/lib/auth/token-owner');
    clearActiveToken();
    hoisted.secureStore.getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return key === 'auth-token' ? storedToken : null;
    });

    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await awaitOnFakeClock(handler);
    });

    // A session that may still be perfectly healthy is never ended on the
    // strength of a request that carried no credential.
    expect(getCtx().token).toBe(storedToken);
    expect(getCtx().sessionEnded).toBe(false);
    expect(logoutCleanupMock.runLogoutCleanup).not.toHaveBeenCalled();
    expect(signOutTelemetryMock.reportAuthBranch).not.toHaveBeenCalled();

    unmount();
  }, 30_000);

  it('regression: an unreadable read with an empty credential set raises no restore error and no sign-out', async () => {
    useFakeBackoffClock();
    // The launch positively restored no session: every read answers null, so
    // bootstrap left the person on the login route with no error surface.
    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().isLoading).toBe(false);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().restoreFailed).toBe(false);

    // The request settles with zero credential members present: no stored
    // token, no expiry, no active token. An empty set is genuinely no session,
    // not a failed read of one member.
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);

    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await awaitOnFakeClock(handler);
    });

    // No false restore error over the correct login destination, and no
    // teardown: the 401 belongs to no session.
    expect(getCtx().restoreFailed).toBe(false);
    expect(getCtx().sessionEnded).toBe(false);
    expect(getCtx().token).toBeUndefined();
    expect(signOutTelemetryMock.reportAuthBranch).not.toHaveBeenCalled();
    expect(logoutCleanupMock.runLogoutCleanup).not.toHaveBeenCalled();
    expect(hoisted.posthog.captureEvent).not.toHaveBeenCalledWith('logout');

    unmount();
  }, 30_000);

  it('a server-refused refresh signs out with the session-ended cause', async () => {
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    // Bootstrap consumes: preloadedToken, preloadedRefreshToken, the expiry
    // read, then the credential re-read — all healthy, so the session restores.
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBe(storedToken);

    // The refresh token is present and the server refuses it with a 401: a
    // genuine revocation, which must stay a sign-out.
    hoisted.secureStore.getItemAsync.mockResolvedValue('stored-refresh');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 401 }));
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });

    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await handler();
    });

    // A real 401 still signs out, is announced as a session end, and records
    // the ended-session cause.
    expect(getCtx().sessionEnded).toBe(true);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().restoreFailed).toBe(false);
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledTimes(1);
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledWith({
      cause: 'session_ended',
    });

    unmount();
  }, 30_000);

  it('a USER_BLOCKED refresh refusal raises the explanation before the session ends and keeps it afterwards', async () => {
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBe(storedToken);

    // `mountProvider` resets the module registry, so a static import would
    // read a different instance than the provider's: import after mount to
    // get the one the provider writes, and start this case from the cleared
    // state so the assertions below describe this refusal alone.
    const blockedAccount = await import('@/lib/auth/blocked-account-state');
    blockedAccount.setBlockedAccountExplanation(null);
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    // Prove the ordering the sign-out depends on, not only the final state:
    // the remote cleanup runs inside `signOut`, so reading the flag there
    // catches a teardown that starts before the explanation is raised.
    const blockedAtTeardown: boolean[] = [];
    logoutCleanupMock.runLogoutCleanup.mockImplementationOnce(() => {
      blockedAtTeardown.push(blockedAccount.isBlockedAccountActive());
      return Promise.resolve();
    });

    // The refresh route names the blocked account in its 401 body.
    hoisted.secureStore.getItemAsync.mockResolvedValue('stored-refresh');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ error: 'USER_BLOCKED' }, { status: 401 }));
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });

    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await handler();
    });

    // The explanation was already raised when the teardown reached sign-out…
    expect(blockedAtTeardown).toEqual([true]);
    // …and it outlives the session it explains: the credential is gone, the
    // session ended is recorded, and the reason stays on the signed-out surface.
    expect(blockedAccount.isBlockedAccountActive()).toBe(true);
    expect(getCtx().sessionEnded).toBe(true);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().restoreFailed).toBe(false);
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledTimes(1);
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledWith({
      cause: 'session_ended',
    });

    unmount();
  }, 30_000);

  it('regression: a refusal a proactive refresh discarded still ends the session on the next 401', async () => {
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBe(storedToken);

    // The request-header path rotates a token close to expiry before sending
    // and ignores the outcome. The server refuses (a revoked device session),
    // so the rotation clears the stored pair.
    hoisted.secureStore.getItemAsync.mockResolvedValue('stored-refresh');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ error: 'SESSION_REVOKED' }, { status: 401 }));
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });
    const { performRefresh } = await import('@/lib/auth/credentials');
    await act(async () => {
      await performRefresh();
    });
    expect(getCtx().token).toBe(storedToken);

    // The request then goes out with the dead token and fails with the
    // context-level 401. The store is empty now, so the handler's own refresh
    // finds no refresh token: it must still end the session it knows was refused.
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await handler();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getCtx().sessionEnded).toBe(true);
    expect(getCtx().token).toBeUndefined();
    expect(signOutTelemetryMock.reportAuthBranch).toHaveBeenCalledWith({
      cause: 'session_ended',
    });

    unmount();
  }, 30_000);

  it('a plain refused refresh does not raise the explanation', async () => {
    const storedToken = makeToken({ kiloUserId: 'user-1' });
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(storedToken)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(storedToken);

    const { getCtx, unmount } = await mountProvider();
    expect(getCtx().token).toBe(storedToken);

    const blockedAccount = await import('@/lib/auth/blocked-account-state');
    blockedAccount.setBlockedAccountExplanation(null);
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    // A 401 that names nothing but a rejected refresh token ends the session
    // silently: there is no restriction to explain.
    hoisted.secureStore.getItemAsync.mockResolvedValue('stored-refresh');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ error: 'INVALID_REFRESH_TOKEN' }, { status: 401 }));
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });

    const handler = unauthorizedMock.getHandler();
    if (!handler) {
      throw new Error('unauthorized handler was not registered');
    }
    await act(async () => {
      await handler();
    });

    // The refusal really did sign out — the flag below is the only thing that
    // stays unset.
    expect(getCtx().sessionEnded).toBe(true);
    expect(getCtx().token).toBeUndefined();
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    unmount();
  }, 30_000);

  it('a successful sign-in clears the explanation', async () => {
    const { getCtx, unmount } = await mountProvider();
    const blockedAccount = await import('@/lib/auth/blocked-account-state');
    blockedAccount.setBlockedAccountExplanation(null);

    // The explanation is showing from a blocked refusal the person has since
    // asked to sign in past: the published credentials prove it no longer
    // applies.
    blockedAccount.setBlockedAccountExplanation('account_blocked');
    expect(blockedAccount.isBlockedAccountActive()).toBe(true);

    await act(async () => {
      await getCtx().signIn('active-token', 'active-refresh', 3600);
    });

    expect(getCtx().token).toBe('active-token');
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    unmount();
  }, 30_000);

  it('a previous-session refusal cannot raise while a sign-in transition runs', async () => {
    const { getCtx, unmount } = await mountProvider();
    const blockedAccount = await import('@/lib/auth/blocked-account-state');
    const { isSignOutActive } = await import('@/lib/auth/sign-out-state');
    const { isSignOutTeardownActive } = await import('@/lib/auth/auth-transition-state');
    const { releaseChatsForAccountSwitch } = await import('@/lib/chat/sign-out');
    blockedAccount.setBlockedAccountExplanation(null);
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    // Park the sign-in inside its transition: the release await is the gap
    // where both fences were cleared before the token publishes, so a refusal
    // from the previous session settling there would raise over the new
    // account. The sample is taken only once the sign-in is parked there.
    const releaseGate = Promise.withResolvers<undefined>();
    const releasePark = Promise.withResolvers<undefined>();
    vi.mocked(releaseChatsForAccountSwitch).mockImplementationOnce(async () => {
      releaseGate.resolve(undefined);
      await releasePark.promise;
    });

    let signInDone = false;
    const trackSignIn = async (): Promise<void> => {
      try {
        await getCtx().signIn('active-token', 'active-refresh', 3600);
      } finally {
        signInDone = true;
      }
    };
    const signInSettled = trackSignIn();
    void signInSettled;
    const signInPromise = signInSettled;

    // Drive the sign-in to the parked release inside act, sample the fences
    // there (the clears happen only at credential publication after this
    // await), then let the release settle so the sign-in publishes.
    await act(async () => {
      await releaseGate.promise;
    });
    expect(signInDone).toBe(false);
    expect([isSignOutActive(), isSignOutTeardownActive()]).toEqual([true, true]);

    // The previous session's blocked refusal settles in this same gap; the
    // fences keep it from raising (no direct raise call here: the assertion
    // pins the fence state the raise reads, not a call made by hand).
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    releasePark.resolve(undefined);
    await act(async () => {
      await signInPromise;
    });

    expect(signInDone).toBe(true);
    expect(getCtx().token).toBe('active-token');
    expect(blockedAccount.isBlockedAccountActive()).toBe(false);

    unmount();
  }, 30_000);
});

describe('reactive auth epoch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.callOrder.length = 0;
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
  });

  /** Mount the provider with a consumer that re-captures the context on every
   *  render, so the test can read the epoch after sign-in or sign-out moved it. */
  async function mountEpochTest(withConnection = false): Promise<{
    getCtx: () => AuthContextValue;
    unmount: () => void;
  }> {
    vi.resetModules();
    ownerProducer.getAuthToken = undefined;
    ownerProducer.getMe.mockReset().mockResolvedValue({ id: 'user-a' });
    const mod = await import('./auth-context');
    const connectionModule = withConnection
      ? await import('../../components/agents/user-web-connection-provider')
      : null;
    const ConnectionProvider = connectionModule?.UserWebConnectionProvider;

    let capturedCtx: AuthContextValue | undefined = undefined;
    function Consumer(): null {
      capturedCtx = mod.useAuth();
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    await act(async () => {
      const consumer = createElement(Consumer);
      renderer = TestRenderer.create(
        createElement(
          mod.AuthProvider,
          null,
          consumer,
          ConnectionProvider ? createElement(ConnectionProvider, null, null) : null
        )
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    return {
      getCtx: () => {
        // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- safety net for test failures
        if (!capturedCtx) {
          throw new Error('auth context not captured');
        }
        return capturedCtx;
      },
      unmount: () => {
        renderer?.unmount();
      },
    };
  }

  it('publishes pending ownership before credential writes and confirms only the committed successor', async () => {
    const { getCtx, unmount } = await mountEpochTest(true);
    onTestFinished(() => act(unmount));
    const scope: typeof ContextScopeModule = await import('../context-scope');
    const tokens: typeof TokenOwnerModule = await import('./token-owner');
    await act(async () => {
      await getCtx().signIn('account-a-token');
    });
    await act(async () => {
      await requestOwnerTicket();
    });
    const previous = scope.getAuthenticatedOwner();
    expect(previous.userId).toBe('user-a');
    // Establish the restored state a cold start sets, so the assertion after the
    // switch proves `signIn` clears a previously-restored flag instead of
    // starting from the `false` a never-restored bootstrap already holds.
    act(() => {
      scope.markRestoredAuthenticatedOwner();
    });
    expect(scope.getAuthenticatedOwner().restored).toBe(true);
    // The old credentials remain readable on disk while the replacement write is held.
    hoisted.secureStore.getItemAsync.mockResolvedValue('account-a-token');

    const published: { userId: string | null; token: string | null }[] = [];
    const unsubscribe = scope.subscribeAuthenticatedOwner(() => {
      published.push({
        userId: scope.getAuthenticatedOwner().userId,
        token: tokens.getActiveToken()?.token ?? null,
      });
    });
    onTestFinished(unsubscribe);
    const write = Promise.withResolvers<undefined>();
    onTestFinished(() => {
      write.resolve(undefined);
    });
    hoisted.secureStore.setItemAsync.mockImplementationOnce(async () => {
      await write.promise;
    });
    const transition: { promise?: Promise<void> } = {};
    await act(async () => {
      transition.promise = getCtx().signIn('account-b-token');
      await Promise.resolve();
    });

    expect(published).toEqual([{ userId: null, token: null }]);
    expect(scope.isAuthenticatedOwner(previous)).toBe(false);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().isSigningOut).toBe(true);
    await expect(tokens.getAuthTokenForRequest()).resolves.toBeNull();
    await expect(requestOwnerTicket()).rejects.toThrow('Authenticated owner changed');

    await act(async () => {
      write.resolve(undefined);
      await transition.promise;
    });
    expect(scope.getAuthenticatedOwner().userId).toBeNull();
    // A fresh sign-in is not a restore: the previous account's persisted hint
    // must not scope local data while these credentials are unconfirmed.
    expect(scope.getAuthenticatedOwner().restored).toBe(false);
    const requestedTokens: (string | undefined)[] = [];
    ownerProducer.getMe.mockImplementationOnce(async () => {
      requestedTokens.push(tokens.getActiveToken()?.token);
      await Promise.resolve();
      return { id: 'user-b' };
    });
    await act(async () => {
      await requestOwnerTicket();
    });

    expect(requestedTokens).toEqual(['account-b-token']);
    expect(scope.getAuthenticatedOwner().userId).toBe('user-b');
    expect(scope.getAuthenticatedOwner().generation).toBeGreaterThan(previous.generation);
    expect(getCtx().token).toBe('account-b-token');
    expect(getCtx().isSigningOut).toBe(false);
  });

  it('removes the previous identity hint before new credentials can survive a restart', async () => {
    const { getCtx, unmount } = await mountEpochTest();
    onTestFinished(() => act(unmount));
    const metadata = await import('./account-metadata-write');
    const disk = new Map([['active-user-id', 'user-a']]);
    const oldWrite = Promise.withResolvers<undefined>();
    const previousSet = hoisted.secureStore.setItemAsync.getMockImplementation();
    const previousDelete = hoisted.secureStore.deleteItemAsync.getMockImplementation();
    onTestFinished(() => {
      if (previousSet) {
        hoisted.secureStore.setItemAsync.mockImplementation(previousSet);
      }
      if (previousDelete) {
        hoisted.secureStore.deleteItemAsync.mockImplementation(previousDelete);
      }
    });
    hoisted.secureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
      if (key === 'active-user-id') {
        await oldWrite.promise;
      }
      disk.set(key, value);
    });
    hoisted.secureStore.deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      disk.delete(key);
    });
    const pendingHint = metadata.setAccountMetadata('active-user-id', 'user-a');
    await Promise.resolve();
    const transition: { promise?: Promise<void> } = {};
    await act(async () => {
      transition.promise = getCtx().signIn('account-b-token');
      await Promise.resolve();
    });
    // A crash at any credential write must not leave B's token beside A's hint.
    expect.soft(disk.has('auth-token')).toBe(false);
    await act(async () => {
      oldWrite.resolve(undefined);
      await pendingHint;
      await transition.promise;
    });
    expect(disk.get('auth-token')).toBe('account-b-token');
    expect(disk.has('active-user-id')).toBe(false);
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('active-user-id');
  });

  it('cannot restore another account with the previous backend credentials after an interrupted sign-in', async () => {
    const { getCtx, unmount } = await mountEpochTest();
    onTestFinished(() => act(unmount));
    const priorBackends = JSON.stringify([{ apiKey: 'synthetic-backend-key-a' }]);
    const disk = new Map([
      ['auth-token', 'account-a-token'],
      [CHAT_BACKENDS_KEY, priorBackends],
    ]);
    const clearStarted = Promise.withResolvers<undefined>();
    const clearAllowed = Promise.withResolvers<undefined>();
    const credentialSnapshots: (string | undefined)[] = [];
    const previousSet = hoisted.secureStore.setItemAsync.getMockImplementation();
    const previousDelete = hoisted.secureStore.deleteItemAsync.getMockImplementation();
    onTestFinished(() => {
      clearAllowed.resolve(undefined);
      if (previousSet) {
        hoisted.secureStore.setItemAsync.mockImplementation(previousSet);
      }
      if (previousDelete) {
        hoisted.secureStore.deleteItemAsync.mockImplementation(previousDelete);
      }
    });
    hoisted.secureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
      await Promise.resolve();
      disk.set(key, value);
      if (key === 'auth-token') {
        credentialSnapshots.push(disk.get(CHAT_BACKENDS_KEY));
      }
    });
    hoisted.secureStore.deleteItemAsync.mockImplementation(async (key: string) => {
      if (key === CHAT_BACKENDS_KEY) {
        clearStarted.resolve(undefined);
        await clearAllowed.promise;
      }
      disk.delete(key);
    });
    const transition = getCtx().signIn('account-b-token');
    await act(async () => {
      await Promise.race([clearStarted.promise, transition]);
    });
    expect.soft(disk.get('auth-token')).toBe('account-a-token');
    expect.soft(disk.get(CHAT_BACKENDS_KEY)).toBe(priorBackends);
    await act(async () => {
      clearAllowed.resolve(undefined);
      await transition;
    });
    expect(disk.get('auth-token')).toBe('account-b-token');
    expect(disk.has(CHAT_BACKENDS_KEY)).toBe(false);
    expect(credentialSnapshots).toEqual([undefined]);
  });

  it('does not persist new credentials if removing the previous identity hint fails', async () => {
    const { getCtx, unmount } = await mountEpochTest();
    onTestFinished(() => act(unmount));
    hoisted.secureStore.deleteItemAsync.mockRejectedValueOnce(new Error('keychain unavailable'));
    await act(async () => {
      await expect(getCtx().signIn('account-b-token')).rejects.toThrow('keychain unavailable');
    });
    expect(hoisted.secureStore.setItemAsync).not.toHaveBeenCalled();
    expect(getCtx().isSigningOut).toBe(true);
    expect(getCtx().token).toBeUndefined();

    await act(async () => {
      await getCtx().signIn('account-b-token');
    });
    expect(getCtx().token).toBe('account-b-token');
    expect(getCtx().isSigningOut).toBe(false);
  });

  it('confirms a restored account from getMe rather than the decoded token hint', async () => {
    const token = makeToken({ kiloUserId: 'unconfirmed-hint' });
    hoisted.secureStore.getItemAsync
      .mockResolvedValueOnce(token)
      .mockResolvedValueOnce('stored-refresh')
      .mockResolvedValueOnce('9999999999999')
      .mockResolvedValueOnce(token);
    const { unmount } = await mountEpochTest(true);
    onTestFinished(() => act(unmount));
    const scope: typeof ContextScopeModule = await import('../context-scope');
    expect(scope.getAuthenticatedOwner().userId).toBeNull();
    // Credentials restored from storage on bootstrap: the persisted identity
    // hint may scope local data until getMe answers.
    expect(scope.getAuthenticatedOwner().restored).toBe(true);

    await act(async () => {
      await requestOwnerTicket();
    });

    expect(scope.getAuthenticatedOwner().userId).toBe('user-a');
    expect(scope.isAuthenticatedOwner(scope.getAuthenticatedOwner())).toBe(true);
  });

  it('rejects a prior account getMe completion after the current account confirms', async () => {
    const { getCtx, unmount } = await mountEpochTest(true);
    onTestFinished(() => act(unmount));
    await act(async () => {
      await getCtx().signIn('account-a-token');
    });
    const identity = Promise.withResolvers<{ id: string }>();
    ownerProducer.getMe.mockReturnValueOnce(identity.promise);
    const stale = requestOwnerTicket();
    const rejection = expect(stale).rejects.toThrow('Authenticated owner changed');

    await act(async () => {
      await getCtx().signIn('account-b-token');
    });
    ownerProducer.getMe.mockResolvedValueOnce({ id: 'user-b' });
    await act(async () => {
      await requestOwnerTicket();
      identity.resolve({ id: 'user-a' });
      await rejection;
    });

    const scope: typeof ContextScopeModule = await import('../context-scope');
    expect(scope.getAuthenticatedOwner().userId).toBe('user-b');
    expect(getCtx().token).toBe('account-b-token');
  });

  it('revokes the confirmed owner before remote logout cleanup or the epoch bump', async () => {
    const { getCtx, unmount } = await mountEpochTest(true);
    onTestFinished(() => act(unmount));
    await act(async () => {
      await getCtx().signIn('account-a-token');
    });
    await act(async () => {
      await requestOwnerTicket();
    });
    const scope: typeof ContextScopeModule = await import('../context-scope');
    const previous = scope.getAuthenticatedOwner();
    const cleanup = Promise.withResolvers<undefined>();
    onTestFinished(() => {
      cleanup.resolve(undefined);
    });
    logoutCleanupMock.runLogoutCleanup.mockReturnValueOnce(cleanup.promise);
    const transition: { promise?: Promise<void> } = {};
    await act(async () => {
      transition.promise = getCtx().signOut();
      await Promise.resolve();
    });

    expect(getCtx().authEpoch).toBe(previous.authEpoch);
    expect(getCtx().isSigningOut).toBe(true);
    expect(scope.getAuthenticatedOwner().userId).toBeNull();
    expect(scope.isAuthenticatedOwner(previous)).toBe(false);
    await expect(requestOwnerTicket()).rejects.toThrow('Authenticated owner changed');

    await act(async () => {
      cleanup.resolve(undefined);
      await transition.promise;
    });
    expect(getCtx().token).toBeUndefined();
  });

  it('keeps confirmed ownership stable during real request-time credential refresh', async () => {
    const { getCtx, unmount } = await mountEpochTest(true);
    onTestFinished(() => act(unmount));
    await act(async () => {
      await getCtx().signIn('account-a-token');
    });
    await act(async () => {
      await requestOwnerTicket();
    });
    const scope: typeof ContextScopeModule = await import('../context-scope');
    const owner = scope.getAuthenticatedOwner();
    const { performRefresh } = await import('@/lib/auth/credentials');
    const tokens: typeof TokenOwnerModule = await import('./token-owner');
    hoisted.secureStore.getItemAsync.mockResolvedValueOnce('refresh-a');
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ token: 'refreshed-token', refreshToken: 'refreshed-pair', expiresIn: 3600 })
      );
    onTestFinished(() => {
      fetch.mockRestore();
    });

    const outcome = await performRefresh();

    expect(outcome.kind).toBe('ok');
    expect(tokens.getActiveToken()?.token).toBe('refreshed-token');
    expect(scope.getAuthenticatedOwner()).toBe(owner);
    expect(scope.isAuthenticatedOwner(owner)).toBe(true);
  });

  it('exposes the current auth epoch in the context value', async () => {
    const { getCtx, unmount } = await mountEpochTest();
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');

    expect(getCtx().authEpoch).toBe(currentAuthEpoch());

    unmount();
  });

  it('advances the reactive auth epoch immediately when signIn bumps the epoch', async () => {
    const { getCtx, unmount } = await mountEpochTest();
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const before = getCtx().authEpoch;

    await act(async () => {
      await getCtx().signIn('new-token');
    });

    expect(getCtx().authEpoch).toBeGreaterThan(before);
    expect(getCtx().authEpoch).toBe(currentAuthEpoch());

    unmount();
  });

  it('advances the reactive auth epoch immediately when signOut bumps the epoch', async () => {
    const { getCtx, unmount } = await mountEpochTest();
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const before = getCtx().authEpoch;

    await act(async () => {
      await getCtx().signOut();
    });

    expect(getCtx().authEpoch).toBeGreaterThan(before);
    expect(getCtx().authEpoch).toBe(currentAuthEpoch());

    unmount();
  });
});

describe('auth-transition queue and sign-out failure matrix', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.callOrder.length = 0;
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
  });

  async function mountQueueTest(): Promise<{
    getCtx: () => AuthContextValue;
    unmount: () => void;
  }> {
    vi.resetModules();
    const mod = await import('./auth-context');

    let capturedCtx: AuthContextValue | undefined = undefined;
    function Consumer(): null {
      capturedCtx = mod.useAuth();
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    await act(async () => {
      renderer = TestRenderer.create(
        createElement(mod.AuthProvider, null, createElement(Consumer))
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });

    return {
      getCtx: () => {
        // oxlint-disable-next-line @typescript-eslint/no-unnecessary-condition -- safety net for test failures
        if (!capturedCtx) {
          throw new Error('auth context not captured');
        }
        return capturedCtx;
      },
      unmount: () => {
        renderer?.unmount();
      },
    };
  }

  it('queues a sign-in behind an in-flight sign-out so it lands after the full teardown', async () => {
    const { getCtx, unmount } = await mountQueueTest();

    // Hold the sign-out's remote cleanup open so the teardown is mid-flight
    // when the sign-in is queued.
    const { promise: cleanupGate, resolve: releaseCleanup } = Promise.withResolvers<undefined>();
    logoutCleanupMock.runLogoutCleanup.mockImplementationOnce(async () => {
      await cleanupGate;
    });

    const signOutPromise = getCtx().signOut();
    await vi.waitFor(() => {
      expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalled();
    });

    // The sign-in is queued behind the sign-out: while the cleanup is held it
    // must not run its credential write or any login side effect.
    const signInPromise = getCtx().signIn('queued-token');
    await act(async () => {
      await new Promise<void>(resolve => {
        void setTimeout(resolve, 0);
      });
    });
    expect(hoisted.secureStore.setItemAsync).not.toHaveBeenCalled();
    expect(hoisted.appsflyer.trackEvent).not.toHaveBeenCalled();

    const clearMock = vi.mocked(queryClientMock.clear);

    releaseCleanup(undefined);
    await act(async () => {
      await Promise.all([signOutPromise, signInPromise]);
    });

    // Whole-body FIFO: the sign-out's teardown (including the query-client
    // clear) settled before the sign-in's credential write ran; the sign-in
    // account-switch path then clears a second time after its credential write.
    expect(clearMock).toHaveBeenCalledTimes(2);
    const clearOrder = clearMock.mock.invocationCallOrder[0];
    const setOrder = invocationOrder(hoisted.secureStore.setItemAsync);
    expect(clearOrder).toBeLessThan(setOrder);
    expect(hoisted.appsflyer.trackEvent).toHaveBeenCalledTimes(1);
    expect(getCtx().token).toBe('queued-token');
    expect(getCtx().sessionEnded).toBe(false);
    expect(getCtx().isSigningOut).toBe(false);

    unmount();
  });

  it('runs a double sign-out teardown exactly once (in-run dedupe)', async () => {
    const { getCtx, unmount } = await mountQueueTest();

    const first = getCtx().signOut();
    const second = getCtx().signOut();

    await act(async () => {
      await Promise.all([first, second]);
    });

    // The second queued sign-out no-ops: teardown ran exactly once.
    expect(hoisted.posthog.discardPostHog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(queryClientMock.clear)).toHaveBeenCalledTimes(1);
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      'auth-token',
      expect.anything()
    );
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(false);

    unmount();
  });

  it('still runs cleanup, the epoch bump, the deletion batch, and state reset when PostHog teardown throws', async () => {
    const { getCtx, unmount } = await mountQueueTest();
    hoisted.posthog.discardPostHog.mockRejectedValueOnce(new Error('posthog down'));

    await act(async () => {
      await getCtx().signOut();
    });

    // Cleanup still ran, the deletion batch still ran, and auth state reset.
    expect(logoutCleanupMock.runLogoutCleanup).toHaveBeenCalledTimes(1);
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      'auth-token',
      expect.anything()
    );
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('organization');
    expect(vi.mocked(queryClientMock.clear)).toHaveBeenCalledTimes(1);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(false);

    unmount();
  });

  it('still bumps the epoch, clears the token, runs the batch, and resets state when runLogoutCleanup throws', async () => {
    const { getCtx, unmount } = await mountQueueTest();
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const before: number = currentAuthEpoch();
    // Contract violation (runLogoutCleanup never throws): the outer finally
    // must still run the epoch bump and the local teardown.
    logoutCleanupMock.runLogoutCleanup.mockRejectedValueOnce(new Error('cleanup exploded'));

    const signOutPromise = getCtx().signOut();
    await act(async () => {
      await signOutPromise.catch(() => {
        // The rejection is the forced contract violation; only the finally
        // ordering matters here.
      });
    });

    expect(currentAuthEpoch()).toBeGreaterThan(before);
    const tokenOwner = await import('@/lib/auth/token-owner');
    expect(tokenOwner.getActiveToken()).toBeNull();
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      'auth-token',
      expect.anything()
    );
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('active-user-id');
    expect(vi.mocked(queryClientMock.clear)).toHaveBeenCalledTimes(1);
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(false);

    unmount();
  });

  it('runs every other batch member, the preference clears, and state reset when one batch member rejects', async () => {
    const { getCtx, unmount } = await mountQueueTest();
    vi.mocked(clearRecentPrs).mockRejectedValueOnce(new Error('storage down'));

    await act(async () => {
      await getCtx().signOut();
    });

    // All independent batch members still ran despite the one rejection.
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith(
      'auth-token',
      expect.anything()
    );
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('organization');
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('session-filters');
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('live-session-filters');
    expect(hoisted.secureStore.deleteItemAsync).toHaveBeenCalledWith('active-user-id');
    const { clearAgentModelPreference } = await import('@/lib/hooks/use-persisted-agent-model');
    expect(clearAgentModelPreference).toHaveBeenCalled();
    expect(vi.mocked(queryClientMock.clear)).toHaveBeenCalledTimes(1);
    expect(getCtx().token).toBeUndefined();

    unmount();
  });

  it('resets auth state even when the deletion batch phase throws synchronously', async () => {
    const { getCtx, unmount } = await mountQueueTest();
    // A synchronous throw while the allSettled batch is being built: the
    // batch never runs, the preference clears are skipped, and the inner
    // finally still resets query and auth state.
    readCacheMock.readCachedUserId.mockImplementationOnce(() => {
      throw new Error('cache read exploded');
    });

    const signOutPromise = getCtx().signOut();
    await act(async () => {
      await signOutPromise.catch(() => {
        // The synchronous batch-phase throw propagates after the finally.
      });
    });

    expect(vi.mocked(queryClientMock.clear)).toHaveBeenCalledTimes(1);
    const { clearAgentModelPreference } = await import('@/lib/hooks/use-persisted-agent-model');
    expect(clearAgentModelPreference).not.toHaveBeenCalled();
    expect(getCtx().token).toBeUndefined();
    expect(getCtx().sessionEnded).toBe(false);

    unmount();
  });
});

describe('startup credential read failure', () => {
  // Every case here waits on the 250/500/1000 ms SecureStore retry backoff or
  // a lock-hold window; the fake clock elapses them without a real wait.
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.callOrder.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The environmental keychain failure: reads of `auth-token` reject for the
   *  first `failures` attempts and then report the stored session (or
   *  `recoveredValue`, for the genuinely-no-session case). The refresh and
   *  expiry reads stay healthy, so only the credential read is faulty. */
  function failTokenReads(failures: number, recoveredValue: string | null = 'stored-token') {
    let tokenReads = 0;
    // eslint-disable-next-line require-await -- mock returning a resolved or rejected promise
    hoisted.secureStore.getItemAsync.mockImplementation(async (key: string) => {
      if (key === 'auth-token') {
        tokenReads += 1;
        if (tokenReads <= failures) {
          throw new Error('keychain unavailable');
        }
        return recoveredValue;
      }
      if (key === 'refresh-token') {
        return 'stored-refresh';
      }
      if (key === 'token-expires-at') {
        return '9999999999999';
      }
      return null;
    });
    return () => tokenReads;
  }

  // No `unhandledRejection` listener is scoped in this suite on purpose: the
  // fix is that the rejection never escapes `load()`, so an escape must fail
  // the file rather than be swallowed.

  it('repro: a rejected startup credential read keeps the person signed in', async () => {
    failTokenReads(1);

    // Fresh module registry: preloadedAuthToken is recreated and rejects.
    const { ctx, unmount } = await mountAndGetContext();

    // A transient keychain failure at startup must never sign the person
    // out: the retried read finds the stored session, so bootstrap settles
    // signed in instead of leaving the app on the login screen.
    expect(ctx.isLoading).toBe(false);
    expect(ctx.token).toBe('stored-token');
    expect(ctx.restoreFailed).toBe(false);

    unmount();
  });

  it('reports a retryable restore failure when every retry fails, without signing out', async () => {
    // Four attempts (the first plus three retries) all reject.
    const readCount = failTokenReads(4);

    const { ctx, unmount } = await mountAndGetContext();

    expect(readCount()).toBe(4);
    // No token is fabricated and no signed-out path is taken: the session is
    // not known to be gone, so the person is asked to retry.
    expect(ctx.isLoading).toBe(false);
    expect(ctx.restoreFailed).toBe(true);
    expect(ctx.token).toBeUndefined();
    expect(hoisted.deepLinkLaunch.setCurrentDeepLinkUserId).not.toHaveBeenCalled();

    unmount();
  }, 30_000);

  it('restores the session when retryRestore runs after the storage recovers', async () => {
    // Every attempt of the first bootstrap fails; the retry's reads succeed.
    failTokenReads(4);

    const { getCtx, unmount } = await mountAndGetContext();
    expect(getCtx().restoreFailed).toBe(true);

    act(() => {
      getCtx().retryRestore();
    });
    // The retry holds the settled error surface: the flag clears only once
    // `load()`'s primary reads resolve, never synchronously on tap, so the
    // surface never blanks behind a hidden loading gate.
    expect(getCtx().restoreFailed).toBe(true);
    expect(getCtx().isLoading).toBe(true);

    await settleBootstrap(getCtx);

    // The recovered read restored the session and cleared the flag.
    expect(getCtx().restoreFailed).toBe(false);
    expect(getCtx().token).toBe('stored-token');

    unmount();
  }, 30_000);

  it('a failed retry settles back onto the restore error surface', async () => {
    // Four reads for the first bootstrap, four for the retry: every attempt
    // of both runs rejects.
    failTokenReads(8);

    const { getCtx, unmount } = await mountAndGetContext();
    expect(getCtx().restoreFailed).toBe(true);

    act(() => {
      getCtx().retryRestore();
    });
    // The surface holds while the retry's reads are failing.
    expect(getCtx().restoreFailed).toBe(true);
    expect(getCtx().isLoading).toBe(true);

    await settleBootstrap(getCtx);

    // The failed retry re-settled the same surface: still flagged, still no
    // token, and the gate is gone again so Retry (and Sign out) are live.
    expect(getCtx().restoreFailed).toBe(true);
    expect(getCtx().isLoading).toBe(false);
    expect(getCtx().token).toBeUndefined();

    unmount();
  }, 30_000);

  it('sends the person to login when the retry finds no stored session', async () => {
    // Every attempt of the first bootstrap fails; the retry's reads resolve
    // null, so the session is genuinely gone and login is the destination.
    failTokenReads(4, null);

    const { getCtx, unmount } = await mountAndGetContext();
    expect(getCtx().restoreFailed).toBe(true);

    act(() => {
      getCtx().retryRestore();
    });
    expect(getCtx().restoreFailed).toBe(true);
    expect(getCtx().isLoading).toBe(true);

    await settleBootstrap(getCtx);

    // The known-empty answer clears the flag: no error surface and no token —
    // the login route is the correct destination.
    expect(getCtx().restoreFailed).toBe(false);
    expect(getCtx().isLoading).toBe(false);
    expect(getCtx().token).toBeUndefined();

    unmount();
  }, 30_000);

  describe('on a locked device', () => {
    /** Mount without settling: a locked launch holds the loading state. The
     *  gate is imported from the same fresh registry as the provider, so both
     *  share one module instance. */
    async function mountWithGate(
      lockedAtLaunch: boolean,
      beforeImport?: (setAvailable: (available: boolean) => void) => void
    ) {
      vi.resetModules();
      // A registry reset per mount needs the dynamic imports: the provider's
      // module state (the preloads) must be fresh for each case.
      const gate = await import('@/lib/protected-data');
      gate.setProtectedDataAvailable(!lockedAtLaunch);
      beforeImport?.(gate.setProtectedDataAvailable);
      const mod = await import('./auth-context');
      let captured: AuthContextValue | undefined = undefined;
      function Consumer(): null {
        captured = mod.useAuth();
        return null;
      }
      let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
      await act(async () => {
        renderer = TestRenderer.create(
          createElement(mod.AuthProvider, null, createElement(Consumer))
        );
        await Promise.resolve();
      });
      const getCtx = (): AuthContextValue => {
        if (!captured) {
          throw new Error('auth context not captured');
        }
        return captured;
      };
      return { gate, getCtx, unmount: () => renderer?.unmount() };
    }

    it('waits for unlock, without a keychain call or the restore error, then restores', async () => {
      failTokenReads(0);

      const { gate, getCtx, unmount } = await mountWithGate(true);
      await elapse(2000);

      expect(hoisted.secureStore.getItemAsync).not.toHaveBeenCalled();
      expect(getCtx().isLoading).toBe(true);
      expect(getCtx().restoreFailed).toBe(false);

      gate.setProtectedDataAvailable(true);
      await settleBootstrap(getCtx);

      expect(getCtx().restoreFailed).toBe(false);
      expect(getCtx().token).toBe('stored-token');
      unmount();
    });

    it('reads again after unlock when the device locks during the startup reads', async () => {
      failTokenReads(0);
      const healthyRead = hoisted.secureStore.getItemAsync.getMockImplementation();
      let lockedOnce = false;
      const { gate, getCtx, unmount } = await mountWithGate(false, setAvailable => {
        // The preloads read the token pair. The device locks on the expiry
        // read that follows, and the keychain refuses it.
        hoisted.secureStore.getItemAsync.mockImplementation(async (key: string) => {
          if (key === 'token-expires-at' && !lockedOnce) {
            lockedOnce = true;
            setAvailable(false);
            throw new Error('User interaction is not allowed.');
          }
          return (await healthyRead?.(key)) ?? null;
        });
      });
      await elapse(2000);

      expect(lockedOnce).toBe(true);
      expect(getCtx().isLoading).toBe(true);
      expect(getCtx().restoreFailed).toBe(false);

      gate.setProtectedDataAvailable(true);
      await settleBootstrap(getCtx);

      expect(getCtx().restoreFailed).toBe(false);
      expect(getCtx().token).toBe('stored-token');
      unmount();
    });
  });

  it('does not resurrect the restore error surface when signOut lands mid-retry', async () => {
    // Four reads for the first bootstrap, four for the in-flight retry: the
    // abandoned retry's catch fires only after sign-out has begun.
    const readCount = failTokenReads(8);

    const { getCtx, unmount } = await mountAndGetContext();
    expect(getCtx().restoreFailed).toBe(true);

    act(() => {
      getCtx().retryRestore();
    });
    expect(getCtx().isLoading).toBe(true);

    // Sign out while the retry's reads are still failing inside their backoff
    // window: the escape hatch clears the surface and routes to login before
    // the abandoned load settles.
    await act(async () => {
      await getCtx().signOut();
    });
    expect(getCtx().restoreFailed).toBe(false);
    expect(getCtx().token).toBeUndefined();

    // Let the abandoned retry's remaining reads exhaust (1.75 s of backoff on
    // the fake clock) and flush its catch. Resurrecting the flag here would
    // repaint the error screen over the login route, where the sign-out dedupe
    // makes a second tap a no-op — the escape hatch would be permanently dead.
    for (let pass = 0; pass < 1250 && readCount() < 8; pass += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling must flush and re-check sequentially between act cycles
      await elapse(20);
    }
    expect(readCount()).toBe(8);
    await act(async () => {
      await Promise.resolve();
    });

    // The abandoned load settled onto the sign-out, not onto the error
    // surface: still false, still no token, still on the signed-out route.
    expect(getCtx().restoreFailed).toBe(false);
    expect(getCtx().isLoading).toBe(false);
    expect(getCtx().token).toBeUndefined();

    unmount();
  }, 30_000);

  it('clears the restore failure when signOut is used as the escape hatch', async () => {
    failTokenReads(4);

    const { getCtx, unmount } = await mountAndGetContext();
    expect(getCtx().restoreFailed).toBe(true);

    await act(async () => {
      await getCtx().signOut();
    });

    // The explicit teardown lands on login: the flag is cleared so the error
    // screen gives way to the login route.
    expect(getCtx().restoreFailed).toBe(false);
    expect(getCtx().token).toBeUndefined();

    unmount();
  }, 30_000);
});

describe('session restoration after provider remount', () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    hoisted.secureStore.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(store.get(key) ?? null)
    );
    hoisted.secureStore.setItemAsync.mockImplementation((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    });
    hoisted.secureStore.deleteItemAsync.mockImplementation((key: string) => {
      store.delete(key);
      return Promise.resolve();
    });
  });

  afterEach(() => {
    hoisted.secureStore.getItemAsync.mockResolvedValue(null);
    hoisted.secureStore.setItemAsync.mockResolvedValue(undefined);
    hoisted.secureStore.deleteItemAsync.mockImplementation(() => {
      hoisted.callOrder.push('SecureStore.deleteItemAsync');
      return Promise.resolve();
    });
  });

  it('restores a session signed in after the initial signed-out bootstrap', async () => {
    const mod = await loadAuthModule();
    const first = await mountAndGetContext(mod);
    expect(first.getCtx().token).toBeUndefined();

    await act(async () => {
      await first.getCtx().signIn('signed-in-token', 'signed-in-refresh', 3600);
    });
    expect(first.getCtx().token).toBe('signed-in-token');
    await act(() => {
      first.unmount();
    });

    const restored = await mountAndGetContext(mod);
    onTestFinished(() => {
      restored.unmount();
    });
    expect(restored.getCtx().token).toBe('signed-in-token');
    expect(restored.getCtx().restoreFailed).toBe(false);
  });

  it('reads secure storage again on every later mount, not only the second one', async () => {
    const mod = await loadAuthModule();
    const first = await mountAndGetContext(mod);
    await act(async () => {
      await first.getCtx().signIn('first-token', 'first-refresh', 3600);
    });
    await act(() => {
      first.unmount();
    });

    const second = await mountAndGetContext(mod);
    expect(second.getCtx().token).toBe('first-token');
    await act(() => {
      second.unmount();
    });

    // A token written while the second mount was alive must win over every
    // snapshot: the preload from JavaScript start and the second mount's read.
    store.set(AUTH_TOKEN_KEY, 'second-token');
    store.set(REFRESH_TOKEN_KEY, 'second-refresh');
    const third = await mountAndGetContext(mod);
    expect(third.getCtx().token).toBe('second-token');
    await act(() => {
      third.unmount();
    });

    // Remounting repeatedly keeps using secure storage rather than a
    // one-time refresh snapshot from an earlier provider.
    store.set(AUTH_TOKEN_KEY, 'third-token');
    store.set(REFRESH_TOKEN_KEY, 'third-refresh');
    const fourth = await mountAndGetContext(mod);
    onTestFinished(() => {
      fourth.unmount();
    });
    expect(fourth.getCtx().token).toBe('third-token');
    expect(fourth.getCtx().restoreFailed).toBe(false);
  });

  it('does not restore an initial session after explicit sign-out', async () => {
    store.set(AUTH_TOKEN_KEY, 'initial-token');
    store.set(REFRESH_TOKEN_KEY, 'initial-refresh');
    const mod = await loadAuthModule();
    const first = await mountAndGetContext(mod);
    expect(first.getCtx().token).toBe('initial-token');

    await act(async () => {
      await first.getCtx().signOut();
    });
    expect(first.getCtx().token).toBeUndefined();
    await act(() => {
      first.unmount();
    });

    const restored = await mountAndGetContext(mod);
    onTestFinished(() => {
      restored.unmount();
    });
    expect(restored.getCtx().token).toBeUndefined();
    expect(restored.getCtx().restoreFailed).toBe(false);
  });
});

const utsStorageKey = 'mobile.uts.credentials.v1.development';
const deliveryJournalKey = 'mobile.uts.delivery-journal.v1.development';

function mockUtsCredentialStore(beforeWrite?: (write: number) => Promise<void>) {
  vi.stubEnv('EXPO_PUBLIC_MOBILE_TOKEN_ISSUER', 'uts');
  vi.stubEnv('FIXTURE_UTS_ORIGIN', 'http://localhost:3000');
  const originalRead = hoisted.secureStore.getItemAsync.getMockImplementation();
  const originalWrite = hoisted.secureStore.setItemAsync.getMockImplementation();
  const originalDelete = hoisted.secureStore.deleteItemAsync.getMockImplementation();
  onTestFinished(() => {
    vi.unstubAllEnvs();
    if (originalRead) {
      hoisted.secureStore.getItemAsync.mockImplementation(originalRead);
    }
    if (originalWrite) {
      hoisted.secureStore.setItemAsync.mockImplementation(originalWrite);
    }
    if (originalDelete) {
      hoisted.secureStore.deleteItemAsync.mockImplementation(originalDelete);
    }
  });
  uts.authorize.mockReset();
  uts.renew.mockReset();
  uts.revoke.mockReset().mockResolvedValue(undefined);
  const records = new Map<string, string>();
  hoisted.secureStore.getItemAsync.mockImplementation(async (name: string) => {
    await Promise.resolve();
    return records.get(name) ?? null;
  });
  let writes = 0;
  hoisted.secureStore.setItemAsync.mockImplementation(async (name: string, value: string) => {
    if (name === utsStorageKey) {
      writes += 1;
      await beforeWrite?.(writes);
    }
    records.set(name, value);
  });
  hoisted.secureStore.deleteItemAsync.mockImplementation(async (name: string) => {
    await Promise.resolve();
    records.delete(name);
  });
  return { records, writes: () => writes };
}

function mockUtsAuthorization(userId: string, marker = 'A') {
  const refreshToken = `kilo_rt_${marker.repeat(65)}`;
  const subject = { userId, grantId: '00000000-0000-8000-8000-000000000001' };
  uts.authorize.mockResolvedValue({
    key: 'a'.repeat(64),
    refreshToken,
    subject,
    tokens: new Map([
      [PROFILE_SCOPE, { value: `fixture-profile-${marker}`, expiresAt: Date.now() + 60_000 }],
      [DELIVERY_SCOPE, { value: `fixture-delivery-${marker}`, expiresAt: Date.now() + 60_000 }],
    ]),
  });
  return { refreshToken, subject };
}

it('keeps an aborted UTS sign-in unrestorable when retirement and revoke cannot complete', async () => {
  const staged = Promise.withResolvers<undefined>();
  const unblock = Promise.withResolvers<undefined>();
  const storage = mockUtsCredentialStore(async write => {
    if (write > 1) {
      throw new Error('keychain unavailable after the first write');
    }
    staged.resolve(undefined);
    await unblock.promise;
  });
  const { refreshToken } = mockUtsAuthorization('owned-fixture');
  uts.revoke.mockRejectedValue(new Error('offline'));

  const first = await mountAndGetContext();
  const controller = new AbortController();
  await act(async () => {
    const signIn = first.ctx.signInWithUts(controller.signal);
    await staged.promise;
    controller.abort();
    unblock.resolve(undefined);
    await signIn;
  });
  expect(first.getCtx()).toMatchObject({ isSigningOut: false, utsUserId: undefined });
  expect(storage.writes()).toBe(1);
  expect(uts.revoke).toHaveBeenCalledWith(refreshToken);
  first.unmount();

  const restarted = await mountAndGetContext();
  expect(restarted.getCtx()).toMatchObject({
    isLoading: false,
    restoreFailed: false,
    utsUserId: undefined,
  });
  expect(uts.renew).not.toHaveBeenCalled();
  restarted.unmount();
});

function pauseSecondUtsWrite() {
  const writingCommit = Promise.withResolvers<undefined>();
  const finishCommit = Promise.withResolvers<undefined>();
  const storage = mockUtsCredentialStore(async write => {
    if (write === 2) {
      writingCommit.resolve(undefined);
      await finishCommit.promise;
    }
  });
  return { writingCommit, finishCommit, storage };
}

it('reconciles a provider remount while the second UTS sign-in write completes', async () => {
  const { writingCommit, finishCommit, storage } = pauseSecondUtsWrite();
  const { subject } = mockUtsAuthorization('committed-fixture');
  const now = Math.floor(Date.now() / 1000);
  uts.renew.mockResolvedValue({
    issued_tokens: [
      {
        audience: 'kilo-api',
        scope: 'kilo-api:profile.read',
        expires_in: 600,
        access_token: makeToken({
          iss: 'http://localhost:8800',
          sub: subject.userId,
          sid: subject.grantId,
          aud: 'kilo-api',
          scope: 'kilo-api:profile.read',
          env: 'development',
          client_id: 'kilo-mobile',
          jti: '00000000-0000-4000-8000-000000000002',
          iat: now,
          exp: now + 600,
        }),
      },
    ],
  });
  const mod = await loadAuthModule();
  const first = await mountAndGetContext(mod);
  const controller = new AbortController();
  const signIn = first.ctx.signInWithUts(controller.signal);
  await act(async () => {
    await writingCommit.promise;
    controller.abort();
    first.unmount();
  });
  const remounted = await mountAndGetContext(mod, false);
  const initialEpoch = remounted.getCtx().authEpoch;
  expect(remounted.getCtx()).toMatchObject({ isLoading: true, utsUserId: undefined });
  expect(uts.renew).not.toHaveBeenCalled();
  await act(async () => {
    finishCommit.resolve(undefined);
    await signIn;
  });
  await settleBootstrap(remounted.getCtx);
  const { currentAuthEpoch } = await import('./auth-epoch');
  expect(remounted.getCtx()).toMatchObject({
    authEpoch: currentAuthEpoch(),
    isSigningOut: false,
    utsUserId: subject.userId,
  });
  expect(remounted.getCtx().authEpoch).toBeGreaterThan(initialEpoch);
  expect(storage.writes()).toBe(2);
  expect(uts.renew).toHaveBeenCalledTimes(1);
  expect(uts.revoke).not.toHaveBeenCalled();
  remounted.unmount();
});

it('does not restore the committed account when sign-out is queued ahead of the remount', async () => {
  const { writingCommit, finishCommit, storage } = pauseSecondUtsWrite();
  const { refreshToken } = mockUtsAuthorization('signed-out-fixture');
  const mod = await loadAuthModule();
  const first = await mountAndGetContext(mod);
  const controller = new AbortController();
  const signIn = first.ctx.signInWithUts(controller.signal);
  await act(async () => {
    await writingCommit.promise;
    controller.abort();
    first.unmount();
  });
  const signOut = first.ctx.signOut();
  const remounted = await mountAndGetContext(mod, false);
  expect(remounted.getCtx()).toMatchObject({ isLoading: true, utsUserId: undefined });
  await act(async () => {
    finishCommit.resolve(undefined);
    await Promise.all([signIn, signOut]);
  });
  await settleBootstrap(remounted.getCtx);
  expect(remounted.getCtx()).toMatchObject({ restoreFailed: false, utsUserId: undefined });
  expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(refreshToken);
  expect(uts.renew).not.toHaveBeenCalled();
  expect(storage.records.get(utsStorageKey)).toBe(JSON.stringify({ kind: 'retired' }));
  remounted.unmount();
});

it('permits fresh sign-in after a same-module remount finds a revoked UTS grant', async () => {
  const { records } = mockUtsCredentialStore();
  const old = mockUtsAuthorization('revoked-fixture');
  const mod = await loadAuthModule();
  const first = await mountAndGetContext(mod);
  await act(async () => {
    await first.ctx.signInWithUts(new AbortController().signal);
  });
  expect(first.getCtx().utsUserId).toBe(old.subject.userId);
  first.unmount();

  // Use the constructor from the provider's fresh module registry.
  const { MobileUtsError } = await import('./uts-error');
  uts.renew.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));
  const remounted = await mountAndGetContext(mod);
  expect(remounted.getCtx()).toMatchObject({ sessionEnded: true, utsUserId: undefined });
  const replacement = mockUtsAuthorization('replacement-fixture', 'B');
  await act(async () => {
    await remounted.getCtx().signInWithUts(new AbortController().signal);
  });
  expect(remounted.getCtx()).toMatchObject({
    sessionEnded: false,
    utsUserId: replacement.subject.userId,
  });
  expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(old.refreshToken);
  expect(records.get(utsStorageKey)).toContain(replacement.refreshToken);
  remounted.unmount();
});

it('ends the restored session when its grant cannot mint the scope the restore asks for', async () => {
  mockUtsCredentialStore();
  mockUtsAuthorization('scope-refused-fixture');
  const mod = await loadAuthModule();
  const first = await mountAndGetContext(mod);
  await act(async () => {
    await first.ctx.signInWithUts(new AbortController().signal);
  });
  first.unmount();

  const { MobileUtsError } = await import('./uts-error');
  uts.renew.mockRejectedValueOnce(new MobileUtsError('invalid_scope'));
  const remounted = await mountAndGetContext(mod);
  expect(remounted.getCtx()).toMatchObject({
    isLoading: false,
    restoreFailed: false,
    sessionEnded: true,
    utsUserId: undefined,
  });
  remounted.unmount();
});

const incumbentUserId = 'incumbent-fixture';
const incumbentToken = makeToken({ kiloUserId: incumbentUserId });

function fixtureReconnect({
  beforeWrite,
}: {
  beforeWrite?: (write: number) => Promise<void>;
} = {}) {
  const storage = mockUtsCredentialStore(beforeWrite);
  vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED', 'false');
  storage.records.set(AUTH_TOKEN_KEY, incumbentToken);
  storage.records.set(REFRESH_TOKEN_KEY, 'fixture-incumbent-refresh');
  return storage;
}

/**
 * Answers the hosted profile read the reconnect verifier makes. The stored
 * legacy bearer must never appear on a request; a test that sees it fails.
 */
function fixtureIdentity(assignedUser: string, expoConflict = false) {
  retirement.discovery
    .mockReset()
    .mockResolvedValue({ kind: 'token', token: 'fixture-installation' });
  retirement.clearWidget.mockReset().mockResolvedValue(undefined);
  identityWire.mockReset().mockImplementation(async (input, init) => {
    await Promise.resolve();
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('error');
    const target = new URL(input);
    const headers = new Headers(init?.headers);
    const token = headers.get('authorization');
    if (token === `Bearer ${incumbentToken}`) {
      throw new Error('The stored legacy credential was sent');
    }
    expect(headers.get('x-kilo-client')).toBe('mobile');
    expect(headers.get('x-kilo-app-platform')).toBe('ios');
    expect(headers.get('x-kilo-app-version')).toBe('1.2.3');
    if (
      target.pathname === '/api/trpc/user.getMe' &&
      target.origin === 'http://localhost:3000' &&
      token === 'Bearer fixture-profile-A'
    ) {
      return Response.json({ result: { data: { id: assignedUser } } });
    }
    if (
      target.pathname === '/api/trpc/user.lookupDeliveryRegistrations' &&
      token === 'Bearer fixture-delivery-A' &&
      init?.body === JSON.stringify({ expoToken: 'fixture-installation' })
    ) {
      return Response.json({
        result: { data: { expo: { id: 'fixture-expo-row', updatedAt: '1' }, activity: [] } },
      });
    }
    if (
      target.pathname === '/api/trpc/user.unregisterPushToken' &&
      token === 'Bearer fixture-delivery-A'
    ) {
      expect(init?.body).toBe(
        JSON.stringify({ registration: { id: 'fixture-expo-row', updatedAt: '1' } })
      );
      return Response.json({
        result: {
          data: {
            success: !expoConflict,
            pendingRegistrationIds: expoConflict ? ['fixture-expo-row'] : [],
          },
        },
      });
    }
    if (
      target.pathname === '/api/trpc/user.lookupDeliveryRegistrations' &&
      token === 'Bearer fixture-delivery-A'
    ) {
      expect(init?.body).toBe(JSON.stringify({ activityTokens: ['fixture-activity'] }));
      return Response.json({
        result: {
          data: {
            expo: null,
            activity: [{ id: 'fixture-activity-row', updatedAt: '2', token: 'fixture-activity' }],
          },
        },
      });
    }
    if (
      target.pathname === '/api/trpc/user.unregisterActivityToken' &&
      token === 'Bearer fixture-delivery-A'
    ) {
      expect(init?.body).toBe(
        JSON.stringify({ registrations: [{ id: 'fixture-activity-row', updatedAt: '2' }] })
      );
      return Response.json({ result: { data: { success: true } } });
    }
    throw new Error('Unexpected reconnect request');
  });
}

function restoreResponse(userId: string, grantId: string) {
  const now = Math.floor(Date.now() / 1000);
  return {
    issued_tokens: [
      {
        audience: 'kilo-api',
        scope: PROFILE_SCOPE,
        expires_in: 600,
        access_token: makeToken({
          iss: 'http://localhost:8800',
          sub: userId,
          sid: grantId,
          aud: 'kilo-api',
          scope: PROFILE_SCOPE,
          env: 'development',
          client_id: 'kilo-mobile',
          jti: '00000000-0000-4000-8000-000000000002',
          iat: now,
          exp: now + 600,
        }),
      },
    ],
  };
}

describe('guided same-account reconnect', () => {
  it('restores a stored legacy credential as a reconnect marker, never as a session', async () => {
    const storage = fixtureReconnect();
    const owner = await import('./token-owner');
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    expect(mounted.getCtx()).toMatchObject({
      token: undefined,
      utsUserId: undefined,
      reconnectRequired: true,
      restoreFailed: false,
    });
    await expect(owner.getAuthTokenForRequest()).resolves.toBeNull();
    expect(identityWire).not.toHaveBeenCalled();
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(incumbentToken);
  });

  it('reconnects the same account, deletes the legacy credential and never falls back', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity(incumbentUserId);
    const { subject } = mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    expect(first.getCtx()).toMatchObject({ token: undefined, reconnectRequired: true });
    await act(async () => {
      await first.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(first.getCtx()).toMatchObject({
      token: undefined,
      utsUserId: incumbentUserId,
      reconnectRequired: false,
    });
    expect(storage.records.get(utsStorageKey)).toContain(incumbentUserId);
    expect(storage.records.has(AUTH_TOKEN_KEY)).toBe(false);
    expect(storage.records.has(REFRESH_TOKEN_KEY)).toBe(false);
    expect(storage.records.has(TOKEN_EXPIRES_AT_KEY)).toBe(false);
    // The candidate retires exactly the matched Expo row after the durable local cutover.
    expect(identityWire.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      '/api/trpc/user.getMe',
      '/api/trpc/user.lookupDeliveryRegistrations',
      '/api/trpc/user.unregisterPushToken',
    ]);
    expect(uts.revoke).not.toHaveBeenCalled();
    first.unmount();

    // Simulate a process killed before the legacy deletion. The managed record
    // restores and the legacy credential is never read as a session.
    storage.records.set(AUTH_TOKEN_KEY, incumbentToken);
    uts.renew.mockResolvedValueOnce(restoreResponse(subject.userId, subject.grantId));
    const restored = await mountAndGetContext();
    onTestFinished(restored.unmount);
    expect(restored.getCtx()).toMatchObject({
      token: undefined,
      utsUserId: incumbentUserId,
      reconnectRequired: false,
    });
  });

  it('does not retire the activity until the account grant and its retirement obligation are stored', async () => {
    const storage = fixtureReconnect({
      beforeWrite: async write => {
        await Promise.resolve();
        if (write === 1) {
          expect(
            identityWire.mock.calls.some(
              ([input]) => new URL(input).pathname === '/api/trpc/user.unregisterActivityToken'
            )
          ).toBe(false);
        }
      },
    });
    fixtureIdentity(incumbentUserId);
    mockUtsAuthorization(incumbentUserId);
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    const { getGlanceableDelivery, setGlanceableDelivery } =
      await import('@/lib/glanceable/sink-registry');
    const base = getGlanceableDelivery();
    setGlanceableDelivery({
      ...base,
      async unregisterTokens(_lifetime, _activityToken, attempt) {
        if (!attempt) {
          throw new Error('Reconnect did not authorize its activity retirement');
        }
        await attempt.deleteTokens(['fixture-activity'], new Set());
        return { ok: true, tokens: [] };
      },
    });
    onTestFinished(() => {
      setGlanceableDelivery(base);
    });
    await act(async () => {
      await mounted.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(storage.records.has(AUTH_TOKEN_KEY)).toBe(false);
    expect(mounted.getCtx().utsUserId).toBe(incumbentUserId);
    expect(
      identityWire.mock.calls.some(
        ([input]) => new URL(input).pathname === '/api/trpc/user.unregisterActivityToken'
      )
    ).toBe(true);
  });

  it('signs in despite Expo being unreachable and retains the unresolved cleanup', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity(incumbentUserId);
    retirement.discovery.mockResolvedValueOnce({ kind: 'lookup-failed' });
    mockUtsAuthorization(incumbentUserId);
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await act(async () => {
      await mounted.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(mounted.getCtx()).toMatchObject({
      utsUserId: incumbentUserId,
      reconnectRequired: false,
    });
    // The unresolved push lookup stays owed to this account in its journal.
    expect(JSON.parse(storage.records.get(deliveryJournalKey) ?? '{}')).toMatchObject({
      [incumbentUserId]: { expoLookup: true },
    });
    expect(identityWire.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      '/api/trpc/user.getMe',
    ]);
  });

  it.each([true, false])(
    'only closes a permissionless Expo cleanup if no server registration exists (%s)',
    async hasRegistration => {
      const storage = fixtureReconnect();
      fixtureIdentity(incumbentUserId);
      retirement.discovery.mockResolvedValueOnce({ kind: 'none' });
      const wire = identityWire.getMockImplementation();
      identityWire.mockImplementation(async (input, init) => {
        if (new URL(input).pathname === '/api/trpc/user.getMyPushTokens') {
          await Promise.resolve();
          return Response.json({
            result: {
              data: hasRegistration
                ? [{ token: 'other-device-token', platform: 'ios', locale: null, appVersion: null }]
                : [],
            },
          });
        }
        const response = await wire?.(input, init);
        if (response === undefined) {
          throw new Error('Missing response fixture');
        }
        return response;
      });
      mockUtsAuthorization(incumbentUserId);
      const mounted = await mountAndGetContext();
      onTestFinished(mounted.unmount);
      await act(async () => {
        await mounted.ctx.reconnectWithUts(new AbortController().signal);
      });
      expect(mounted.getCtx().utsUserId).toBe(incumbentUserId);
      // Only a lookup that proved no registration exists resolves the push part.
      expect(storage.records.get(deliveryJournalKey)?.includes('"expoLookup":true') ?? false).toBe(
        hasRegistration
      );
    }
  );

  it('uses a recorded Expo registration without contacting the token service', async () => {
    const storage = fixtureReconnect();
    storage.records.set('mobile-installation-push-registration', 'fixture-installation');
    fixtureIdentity(incumbentUserId);
    mockUtsAuthorization(incumbentUserId);
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await act(async () => {
      await mounted.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(retirement.discovery).not.toHaveBeenCalled();
    expect(
      identityWire.mock.calls.some(
        ([input]) => new URL(input).pathname === '/api/trpc/user.unregisterPushToken'
      )
    ).toBe(true);
  });

  it('keeps the original Expo row version pending when a newer registration wins', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity(incumbentUserId, true);
    mockUtsAuthorization(incumbentUserId);
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await act(async () => {
      await mounted.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(mounted.getCtx().utsUserId).toBe(incumbentUserId);
    expect(JSON.parse(storage.records.get(deliveryJournalKey) ?? '{}')).toMatchObject({
      [incumbentUserId]: { expo: [{ id: 'fixture-expo-row', updatedAt: '1' }] },
    });
  });

  it('keeps native legacy detachment pending across a relaunch until the widget can clear it', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity(incumbentUserId);
    retirement.clearWidget.mockRejectedValueOnce(new Error('Widget keychain unavailable'));
    const { subject } = mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    await act(async () => {
      await first.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(storage.records.get(utsStorageKey)).toContain('legacyCleanupPending');
    first.unmount();
    uts.renew.mockResolvedValueOnce(restoreResponse(subject.userId, subject.grantId));
    const restored = await mountAndGetContext();
    onTestFinished(restored.unmount);
    expect(retirement.clearWidget).toHaveBeenCalledTimes(2);
    expect(storage.records.get(utsStorageKey)).not.toContain('legacyCleanupPending');
  });

  it('does not start sign-in when the incumbent marker cannot name an account', async () => {
    const storage = fixtureReconnect();
    const unreadable = makeToken({});
    storage.records.set(AUTH_TOKEN_KEY, unreadable);
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await expect(mounted.ctx.reconnectWithUts(new AbortController().signal)).rejects.toMatchObject({
      code: 'account_mismatch',
    });
    expect(mounted.getCtx().reconnectRequired).toBe(true);
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(unreadable);
    expect(uts.authorize).not.toHaveBeenCalled();
  });

  it('resumes deletion of the stale credentials after a failed delete and a relaunch', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity(incumbentUserId);
    const { subject } = mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    hoisted.secureStore.deleteItemAsync.mockRejectedValueOnce(
      new Error('Fixture keychain failure')
    );
    await act(async () => {
      await first.ctx.reconnectWithUts(new AbortController().signal);
    });
    expect(storage.records.get(utsStorageKey)).toContain('"legacyCleanupPending":true');
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(incumbentToken);
    first.unmount();
    uts.renew.mockResolvedValueOnce(restoreResponse(subject.userId, subject.grantId));
    const restored = await mountAndGetContext();
    onTestFinished(restored.unmount);
    expect(restored.getCtx()).toMatchObject({
      utsUserId: incumbentUserId,
      reconnectRequired: false,
    });
    expect(storage.records.has(AUTH_TOKEN_KEY)).toBe(false);
    expect(storage.records.has(REFRESH_TOKEN_KEY)).toBe(false);
    expect(storage.records.has(TOKEN_EXPIRES_AT_KEY)).toBe(false);
    expect(storage.records.get(utsStorageKey)).not.toContain('legacyCleanupPending');
  });

  it('retires the managed Expo registration before revoking the session on sign-out', async () => {
    mockUtsCredentialStore();
    fixtureIdentity(incumbentUserId);
    const { refreshToken } = mockUtsAuthorization(incumbentUserId);
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await act(async () => {
      await mounted.ctx.signInWithUts(new AbortController().signal);
      await mounted.getCtx().signOut();
    });
    expect(identityWire.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      '/api/trpc/user.lookupDeliveryRegistrations',
      '/api/trpc/user.unregisterPushToken',
    ]);
    expect(identityWire).toHaveBeenCalledBefore(uts.revoke);
    expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(refreshToken);
    expect(mounted.getCtx().utsUserId).toBeUndefined();
  });

  it('keeps the account signed in when sign-out cannot record its delivery obligation', async () => {
    const storage = mockUtsCredentialStore();
    fixtureIdentity(incumbentUserId);
    mockUtsAuthorization(incumbentUserId);
    const write = hoisted.secureStore.setItemAsync.getMockImplementation();
    hoisted.secureStore.setItemAsync.mockImplementation(async (name: string, value: string) => {
      if (name === deliveryJournalKey) {
        throw new Error('Fixture keychain failure');
      }
      await write?.(name, value);
    });
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await act(async () => {
      await mounted.ctx.signInWithUts(new AbortController().signal);
      await mounted.getCtx().signOut();
    });
    expect(identityWire).not.toHaveBeenCalled();
    expect(uts.revoke).not.toHaveBeenCalled();
    expect(mounted.getCtx().utsUserId).toBe(incumbentUserId);
    expect(storage.records.get(utsStorageKey)).toBeDefined();
  });

  it('owes the delivery cleanup of an account signed out from an offline start', async () => {
    const storage = mockUtsCredentialStore();
    mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    await act(async () => {
      await first.ctx.signInWithUts(new AbortController().signal);
    });
    first.unmount();
    const module = await loadAuthModule();
    const { MobileUtsError: RestoreError } = await import('./uts-error');
    uts.renew.mockRejectedValueOnce(new RestoreError('network_unavailable'));
    const restored = await mountAndGetContext(module);
    onTestFinished(restored.unmount);
    expect(restored.getCtx().offlineUtsUserId).toBe(incumbentUserId);
    await act(async () => {
      await restored.getCtx().signOut();
    });
    expect(JSON.parse(storage.records.get(deliveryJournalKey) ?? '{}')).toMatchObject({
      [incumbentUserId]: { expoLookup: true, activityLookup: true },
    });
    expect(restored.getCtx().utsUserId).toBeUndefined();
  });

  it('resolves what an earlier sign-out still owes when the account signs in again', async () => {
    const storage = mockUtsCredentialStore();
    fixtureIdentity(incumbentUserId);
    mockUtsAuthorization(incumbentUserId);
    storage.records.set(
      deliveryJournalKey,
      JSON.stringify({ [incumbentUserId]: { expoLookup: true, expo: [], activity: [] } })
    );
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    await act(async () => {
      await mounted.ctx.signInWithUts(new AbortController().signal);
    });
    expect(mounted.getCtx().utsUserId).toBe(incumbentUserId);
    expect(identityWire.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      '/api/trpc/user.lookupDeliveryRegistrations',
      '/api/trpc/user.unregisterPushToken',
    ]);
    expect(storage.records.has(deliveryJournalKey)).toBe(false);
  });

  it('opens the managed navigator offline using the durable owner, without publishing an account for delivery', async () => {
    mockUtsCredentialStore();
    mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    await act(async () => {
      await first.ctx.signInWithUts(new AbortController().signal);
    });
    first.unmount();
    const module = await loadAuthModule();
    const { MobileUtsError: RestoreError } = await import('./uts-error');
    uts.renew.mockRejectedValueOnce(new RestoreError('network_unavailable'));
    const restored = await mountAndGetContext(module, true, true);
    onTestFinished(restored.unmount);
    expect(restored.getCtx()).toMatchObject({
      utsUserId: incumbentUserId,
      offlineUtsUserId: incumbentUserId,
    });
    expect(restored.hasManagedNavigator()).toBe(true);
    const { getManagedAuthOwner } = await import('./managed-owner');
    expect(getManagedAuthOwner()).toEqual({ kind: 'unresolved' });
  });

  it('does not reopen local chat offline after the issuer refused the grant', async () => {
    mockUtsCredentialStore();
    mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    await act(async () => {
      await first.ctx.signInWithUts(new AbortController().signal);
    });
    first.unmount();

    const online = await loadAuthModule();
    const { MobileUtsError } = await import('./uts-error');
    uts.renew.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));
    const refused = await mountAndGetContext(online);
    expect(refused.getCtx().sessionEnded).toBe(true);
    refused.unmount();

    const offline = await loadAuthModule();
    const { MobileUtsError: OfflineError } = await import('./uts-error');
    uts.renew.mockClear().mockRejectedValueOnce(new OfflineError('network_unavailable'));
    const restored = await mountAndGetContext(offline);
    onTestFinished(restored.unmount);
    expect(restored.getCtx()).toMatchObject({ utsUserId: undefined, restoreFailed: false });
    expect(uts.renew).not.toHaveBeenCalled();
  });

  it('refuses a candidate for another account and keeps the legacy credential', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity('other-fixture');
    const { refreshToken } = mockUtsAuthorization('other-fixture');
    const first = await mountAndGetContext();
    onTestFinished(first.unmount);
    await expect(first.ctx.reconnectWithUts(new AbortController().signal)).rejects.toMatchObject({
      code: 'account_mismatch',
    });
    expect(first.getCtx()).toMatchObject({ token: undefined, reconnectRequired: true });
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(incumbentToken);
    expect(storage.records.has(utsStorageKey)).toBe(false);
    expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(refreshToken);
  });

  it('revokes the candidate when the profile identity disagrees with its subject', async () => {
    const storage = fixtureReconnect();
    fixtureIdentity('other-fixture');
    const { refreshToken } = mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    onTestFinished(first.unmount);
    await expect(first.ctx.reconnectWithUts(new AbortController().signal)).rejects.toMatchObject({
      code: 'invalid_response',
    });
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(incumbentToken);
    expect(storage.records.has(utsStorageKey)).toBe(false);
    expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(refreshToken);
  });

  it('keeps the incumbent when the browser cancels or the issuer rejects attestation', async () => {
    const storage = fixtureReconnect();
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    const { MobileUtsError } = await import('./uts-error');
    const actual = await vi.importActual<typeof UtsLoginModule>('./uts-login');
    uts.authorize.mockResolvedValueOnce(null).mockImplementationOnce(actual.authorizeMobile);
    uts.renew.mockRejectedValueOnce(new MobileUtsError('attestation_required'));
    await mounted.ctx.reconnectWithUts(new AbortController().signal);
    await expect(mounted.ctx.reconnectWithUts(new AbortController().signal)).rejects.toMatchObject({
      code: 'attestation_required',
    });
    expect(fixtureAttestation).toHaveBeenCalledWith(expect.any(URLSearchParams), 'fixture-code');
    expect(mounted.getCtx()).toMatchObject({ token: undefined, reconnectRequired: true });
    expect(storage.writes()).toBe(0);
    expect(uts.revoke).not.toHaveBeenCalled();
  });

  it('keeps the incumbent restorable after a failed credential write', async () => {
    const storage = fixtureReconnect({
      beforeWrite: async () => {
        await Promise.resolve();
        throw new Error('Fixture storage failure');
      },
    });
    fixtureIdentity(incumbentUserId);
    const { refreshToken } = mockUtsAuthorization(incumbentUserId);
    const first = await mountAndGetContext();
    await expect(first.ctx.reconnectWithUts(new AbortController().signal)).rejects.toThrow(
      'Fixture storage failure'
    );
    expect(first.getCtx()).toMatchObject({ token: undefined, reconnectRequired: true });
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(incumbentToken);
    expect(storage.records.has(utsStorageKey)).toBe(false);
    expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(refreshToken);
    first.unmount();
    const restarted = await mountAndGetContext();
    onTestFinished(restarted.unmount);
    expect(restarted.getCtx()).toMatchObject({ token: undefined, reconnectRequired: true });
  });

  it.each(['abort', 'sign-out'])(
    'revokes a late candidate after %s without touching a newer owner',
    async action => {
      const storage = fixtureReconnect();
      const { refreshToken } = mockUtsAuthorization(incumbentUserId);
      const response = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<undefined>();
      uts.authorize.mockImplementationOnce(async () => {
        started.resolve(undefined);
        const candidate = await response.promise;
        return candidate;
      });
      const first = await mountAndGetContext();
      onTestFinished(first.unmount);
      const controller = new AbortController();
      const result = expect(first.ctx.reconnectWithUts(controller.signal)).rejects.toMatchObject({
        code: 'superseded',
      });
      await Promise.race([started.promise, result]);
      if (action === 'abort') {
        controller.abort();
      } else {
        await act(async () => {
          await first.ctx.signOut();
        });
        mockUtsAuthorization('new-fixture-account', 'B');
        await act(async () => {
          await first.getCtx().signInWithUts(new AbortController().signal);
        });
      }
      response.resolve({ refreshToken });
      await result;
      expect(uts.revoke).toHaveBeenCalledExactlyOnceWith(refreshToken);
      if (action === 'abort') {
        expect(first.getCtx()).toMatchObject({ token: undefined, reconnectRequired: true });
        expect(storage.records.has(utsStorageKey)).toBe(false);
      } else {
        expect(first.getCtx()).toMatchObject({
          token: undefined,
          utsUserId: 'new-fixture-account',
          reconnectRequired: false,
        });
        expect(storage.records.get(utsStorageKey)).not.toContain(refreshToken);
      }
    }
  );

  it('restores ordinary legacy sessions while hosted sign-in is not selected', async () => {
    const storage = fixtureReconnect();
    vi.stubEnv('EXPO_PUBLIC_MOBILE_TOKEN_ISSUER', 'legacy');
    const mounted = await mountAndGetContext();
    onTestFinished(mounted.unmount);
    expect(mounted.getCtx()).toMatchObject({
      token: incumbentToken,
      utsUserId: undefined,
      restoreFailed: false,
    });
    await expect(mounted.ctx.reconnectWithUts(new AbortController().signal)).rejects.toMatchObject({
      code: 'superseded',
    });
    expect(uts.authorize).not.toHaveBeenCalled();
    expect(storage.records.get(AUTH_TOKEN_KEY)).toBe(incumbentToken);
  });
});
