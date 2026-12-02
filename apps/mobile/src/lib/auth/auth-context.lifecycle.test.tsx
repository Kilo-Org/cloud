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
import { PROFILE_SCOPE } from './uts-config';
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
vi.mock('expo-application', () => ({ nativeApplicationVersion: '1.2.3' }));
vi.mock('@/lib/notifications', () => ({
  getDevicePushTokenOutcome: vi.fn().mockResolvedValue({ kind: 'none' }),
  getInstallationPushToken: vi.fn().mockResolvedValue('fixture-installation'),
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
  isLoading: boolean;
  sessionEnded: boolean;
  authEpoch: number;
  isSigningOut: boolean;
  restoreFailed: boolean;
  retryRestore: () => void;
  reconnectRequired: boolean;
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

function mockUtsAuthorization(userId: string, marker = 'A') {
  const refreshToken = `kilo_rt_${marker.repeat(65)}`;
  const subject = { userId, grantId: '00000000-0000-8000-8000-000000000001' };
  uts.authorize.mockResolvedValue({
    key: 'a'.repeat(64),
    refreshToken,
    subject,
    tokens: new Map([
      [PROFILE_SCOPE, { value: `fixture-profile-${marker}`, expiresAt: Date.now() + 60_000 }],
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
const utsStorageKey = 'mobile.uts.credentials.v1.development';

function mockUtsCredentialStore(beforeWrite?: (write: number) => Promise<void>) {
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
function fixtureIdentity(assignedUser: string) {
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
    // One profile read with the candidate credential; the stored legacy bearer
    // never leaves the device.
    expect(identityWire.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      '/api/trpc/user.getMe',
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
