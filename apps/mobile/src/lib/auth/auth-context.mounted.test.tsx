/* eslint-disable max-lines -- the provider's sign-in/sign-out cleanup dependencies are mocked at its edges */
import { createElement } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getActiveAccountUserId, setActiveAccountUserId } from './active-account-state';
import { AuthProvider, useAuth } from './auth-context';
import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import {
  isSignOutActive,
  isSignOutTeardownActive,
  setSignOutActive,
} from '@/lib/auth/sign-out-state';
import { discardMobileSession } from '@/lib/auth/uts-login';
import { getAuthenticatedOwner, subscribeAuthenticatedOwner } from '@/lib/context-scope';
import {
  clearAccountBoundPendingDeepLink,
  setCurrentDeepLinkUserId,
  setPendingDeepLink,
} from '@/lib/deep-link-launch';
import { chainSave } from '@/lib/hooks/save-chain';
import { clearGitHubIdentityHintDismissed } from '@/lib/hooks/use-github-identity-hint-dismissed';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
import { discardPostHog } from '@/lib/analytics/posthog';
import { clearPendingConsentOutcome } from '@/lib/consent';
import { resetAppsFlyerState } from '@/lib/appsflyer';
import { clearCacheScopeForSignOut } from '@/lib/persist/read-cache';
import { clearChatsForSignOut } from '@/lib/chat/sign-out';
import { clearSessionAttentionForSignOut } from '@/lib/session-attention';
import { clearTelemetryDecision } from '@/lib/telemetry/controller';
import { deferEventUntilConsentDecision } from '@/lib/telemetry/deferred-event';
import { clearSentryUser } from '@/lib/sentry-context';
import { purgePostHogPersistence } from '@/lib/telemetry/posthog-storage';
import { clearToolSummaryTranslationMemoryForSignOut } from '@/lib/tool-summary-translation/tool-summary-translation-runtime';
import { writeOrganizationSelection } from '@/lib/organization-selection-storage';
import {
  ACTIVE_USER_ID_KEY,
  LIVE_SESSION_FILTERS_KEY,
  ORGANIZATION_PERSONAL_STORAGE_KEY,
  ORGANIZATION_STORAGE_KEY,
  SESSION_FILTERS_KEY,
} from '@/lib/storage-keys';

const hoisted = vi.hoisted(() => {
  class ProtectedDataUnavailableError extends Error {}
  const state = { refusedHandler: undefined as ((epoch: number) => Promise<void>) | undefined };
  return {
    state,
    metadata: new Map<string, string>(),
    setAccountMetadata: vi.fn(),
    deleteAccountMetadata: vi.fn(),
    restoreMobileGrant: vi.fn(),
    persistMobileGrant: vi.fn(),
    publishMobileGrant: vi.fn(),
    discardMobileSession: vi.fn<(session: unknown) => Promise<void>>(() =>
      Promise.resolve(undefined)
    ),
    warmMobileGrantTokens: vi.fn(() => Promise.resolve(undefined)),
    retireMobileGrant:
      vi.fn<
        (
          onLocallyRetired?: () => void,
          options?: { onLocalRetireReady?: () => Promise<void> }
        ) => Promise<void>
      >(),
    unregisterActivityTokensAndTombstone:
      vi.fn<(lifetime?: 'scope' | 'activity') => Promise<void>>(),
    writeSignedOutSnapshotAndEnd: vi.fn<(options?: { skipTokenCleanup?: boolean }) => void>(),
    clearSessionScopedState: vi.fn<() => Promise<void>>(),
    hasPendingNotificationDismissal: vi.fn<() => Promise<boolean>>(() => Promise.resolve(false)),
    isNotificationDismissalFailure: vi.fn<(error: unknown) => boolean>(() => false),
    retryPendingNotificationDismissal: vi.fn<() => Promise<void>>(() => Promise.resolve(undefined)),
    clearToolSummaryTranslationPreference: vi.fn<() => void>(),
    clearGatewayTranscriptionPreference: vi.fn<() => void>(),
    clearVoiceNetworkConsentCache: vi.fn<() => void>(),
    setMobileGrantRefusedHandler: vi.fn((handler: (epoch: number) => Promise<void>) => {
      state.refusedHandler = handler;
      return () => {
        if (state.refusedHandler === handler) {
          state.refusedHandler = undefined;
        }
      };
    }),
    clearSshSessions: vi.fn(() => Promise.resolve(undefined)),
    clearSshRowsForSignOut: vi.fn(() => Promise.resolve(undefined)),
    claimLegacySshRowsForAccount: vi.fn(() => Promise.resolve(undefined)),
    purgeLegacySshRowsForAccount: vi.fn(() => Promise.resolve(undefined)),
    flushLastPostHogEvent: vi.fn(() => Promise.resolve(undefined)),
    clearQueryCache: vi.fn<() => void>(),
    readCachedUserId: vi.fn<() => string | null>(() => null),
    takeLaunchUrl: vi.fn<() => string | null>(),
    protectedData: {
      available: true,
      whenAvailable: vi.fn(() => Promise.resolve(undefined)),
      ProtectedDataUnavailableError,
    },
  };
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve(undefined)),
  deleteItemAsync: vi.fn(() => Promise.resolve(undefined)),
}));

vi.mock('@/lib/auth/account-metadata-write', () => ({
  setAccountMetadata: hoisted.setAccountMetadata,
  deleteAccountMetadata: hoisted.deleteAccountMetadata,
}));

vi.mock('@/lib/auth/uts-session', () => ({
  restoreMobileGrant: hoisted.restoreMobileGrant,
  persistMobileGrant: hoisted.persistMobileGrant,
  publishMobileGrant: hoisted.publishMobileGrant,
  warmMobileGrantTokens: hoisted.warmMobileGrantTokens,
  retireMobileGrant: hoisted.retireMobileGrant,
  setMobileGrantRefusedHandler: hoisted.setMobileGrantRefusedHandler,
}));

vi.mock('@/lib/auth/uts-login', () => ({
  discardMobileSession: hoisted.discardMobileSession,
  authorizeMobile: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('@/lib/analytics/posthog', () => ({
  captureEvent: vi.fn(),
  discardPostHog: vi.fn(() => Promise.resolve(undefined)),
  flushLastPostHogEvent: hoisted.flushLastPostHogEvent,
  LOGOUT_EVENT: 'logout',
}));
vi.mock('@/lib/chat/sign-out', () => ({
  clearChatsForSignOut: vi.fn(() => Promise.resolve(undefined)),
  forgetMcpState: vi.fn(),
  releaseChatsForAccountSwitch: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/consent', () => ({ clearPendingConsentOutcome: vi.fn() }));
vi.mock('@/lib/appsflyer', () => ({
  resetAppsFlyerState: vi.fn(),
}));
vi.mock('@/lib/deep-link-launch', () => ({
  clearAccountBoundPendingDeepLink: vi.fn(),
  getPendingDeepLinkSnapshot: () => null,
  setCurrentDeepLinkUserId: vi.fn(),
  setPendingDeepLink: vi.fn(),
}));
vi.mock('@kilocode/app-shared/universal-links', () => ({
  resolveIncomingUrl: (url: string) => url,
}));
vi.mock('@/lib/glanceable/cleanup', () => ({
  writeSignedOutSnapshotAndEnd: hoisted.writeSignedOutSnapshotAndEnd,
}));
vi.mock('@/lib/auth/logout-cleanup', () => ({
  unregisterActivityTokensAndTombstone: hoisted.unregisterActivityTokensAndTombstone,
}));
vi.mock('@/lib/auth/legacy-upgrade-retire', () => ({
  tombstoneLegacyUpgradePushRegistration: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/query-client', () => ({ queryClient: { clear: hoisted.clearQueryCache } }));
vi.mock('@/lib/auth/secure-store-value', () => ({
  deleteStoredValueWithRetry: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/auth/sign-out-telemetry', () => ({ reportAuthBranch: vi.fn() }));
vi.mock('@/lib/protected-data', () => ({
  assertProtectedDataAvailable: () => {
    if (!hoisted.protectedData.available) {
      throw new hoisted.protectedData.ProtectedDataUnavailableError();
    }
  },
  isProtectedDataAvailable: () => hoisted.protectedData.available,
  ProtectedDataUnavailableError: hoisted.protectedData.ProtectedDataUnavailableError,
  whenProtectedDataAvailable: hoisted.protectedData.whenAvailable,
  subscribeToProtectedDataChange: vi.fn(() => () => undefined),
}));
vi.mock('@/lib/hooks/use-persisted-agent-model', () => ({
  clearAgentModelPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-collapsed-connect-ctas-preference', () => ({
  clearCollapsedConnectCtasPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-condense-tool-calls-preference', () => ({
  clearCondenseToolCallsPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/environment-choice', () => ({ clearEnvironmentChoices: vi.fn() }));
vi.mock('@/lib/hooks/use-persisted-run-on-destination', () => ({
  clearRunOnDestinationPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-keep-screen-on-preference', () => ({
  clearKeepScreenOnPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  clearLiveActivityPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-tracking-permission-prompt', () => ({
  clearTrackingPromptDismissed: vi.fn(),
}));
vi.mock('@/lib/hooks/use-github-identity-hint-dismissed', () => ({
  clearGitHubIdentityHintDismissed: vi.fn(),
}));
vi.mock('@/lib/hooks/use-pr-review-footer-preference', () => ({
  clearPrReviewFooterPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-reasoning-preference', () => ({
  clearReasoningPreference: vi.fn(),
}));
vi.mock('@/lib/hooks/use-hide-thinking-preference', () => ({
  clearHideThinkingPreference: vi.fn(),
}));
vi.mock('@/lib/auth/session-scoped-state', () => ({
  clearSessionScopedState: hoisted.clearSessionScopedState,
  clearSystemSearchIndexOnSignedOutLaunch: vi.fn(),
  hasPendingNotificationDismissal: hoisted.hasPendingNotificationDismissal,
  isNotificationDismissalFailure: hoisted.isNotificationDismissalFailure,
  retryPendingNotificationDismissal: hoisted.retryPendingNotificationDismissal,
}));
vi.mock('@/lib/native-launcher-surfaces', () => ({
  takeAccountIndependentLaunchUrl: hoisted.takeLaunchUrl,
}));
vi.mock('@/lib/credits/use-store-credit-purchase', () => ({
  resetPurchaseErrorToastDedup: vi.fn(),
}));
vi.mock('@/lib/auth/blocked-account-state', () => ({
  setBlockedAccountExplanation: vi.fn(),
}));
vi.mock('@/lib/persist/read-cache', () => ({
  clearCacheScopeForSignOut: vi.fn(() => Promise.resolve(undefined)),
  readCachedUserId: hoisted.readCachedUserId,
}));
vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  clearToolSummaryTranslationsForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/tool-summary-translation/tool-summary-translation-runtime', () => ({
  beginToolSummaryTranslationCleanupBarrier: vi.fn(() => vi.fn()),
  clearToolSummaryTranslationMemoryForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/tool-summary-translation/tool-summary-translation-preference', () => ({
  clearToolSummaryTranslationPreference: hoisted.clearToolSummaryTranslationPreference,
}));
vi.mock('@/lib/voice-input/gateway/gateway-transcription-preference', () => ({
  clearGatewayTranscriptionPreference: hoisted.clearGatewayTranscriptionPreference,
}));
vi.mock('@/lib/voice-input/voice-network-consent', () => ({
  clearVoiceNetworkConsentCache: hoisted.clearVoiceNetworkConsentCache,
}));
vi.mock('@/lib/session-attention', () => ({
  clearSessionAttentionForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/ssh/session/teardown', () => ({
  clearSshSessions: hoisted.clearSshSessions,
}));
vi.mock('@/lib/ssh/store', () => ({
  clearSshRowsForSignOut: hoisted.clearSshRowsForSignOut,
  claimLegacySshRowsForAccount: hoisted.claimLegacySshRowsForAccount,
  purgeLegacySshRowsForAccount: hoisted.purgeLegacySshRowsForAccount,
}));
vi.mock('@/lib/telemetry/controller', () => ({ clearTelemetryDecision: vi.fn() }));
vi.mock('@/lib/telemetry/deferred-event', () => ({
  deferEventUntilConsentDecision: vi.fn(),
  flushDeferredEvent: vi.fn(),
  discardDeferredEvent: vi.fn(),
}));
vi.mock('@/lib/sentry-context', () => ({ clearSentryUser: vi.fn() }));
vi.mock('@/lib/telemetry/posthog-storage', () => ({
  purgePostHogPersistence: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

type AuthContext = ReturnType<typeof useAuth>;
let captured: AuthContext | undefined = undefined;
const mounted: Awaited<ReturnType<typeof renderWithProviders>>[] = [];

function Probe() {
  captured = useAuth();
  return null;
}

async function mount(): Promise<AuthContext> {
  const ui = await renderWithProviders(createElement(Probe), { wrapper: AuthProvider });
  mounted.push(ui);
  await waitFor(() => captured?.isLoading === false);
  if (!captured) {
    throw new Error('auth context not captured');
  }
  return captured;
}

const session = {
  key: 'a'.repeat(64),
  refreshToken: 'refresh',
  subject: { userId: 'user-1', grantId: 'grant-1' },
  tokens: new Map(),
};

/** Mounts with an already-restored account, so the test exercises an in-session switch. */
async function mountSignedIn(): Promise<AuthContext> {
  hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
  const auth = await mount();
  hoisted.publishMobileGrant.mockClear();
  return auth;
}

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  setActiveAccountUserId(null);
  hoisted.metadata.clear();
  hoisted.protectedData.available = true;
  hoisted.protectedData.whenAvailable.mockReset().mockResolvedValue(undefined);
  hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
    hoisted.metadata.set(key, value);
    return Promise.resolve();
  });
  hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
    hoisted.metadata.delete(key);
    return Promise.resolve();
  });
  captured = undefined;
  hoisted.state.refusedHandler = undefined;
  hoisted.restoreMobileGrant.mockResolvedValue(null);
  hoisted.persistMobileGrant.mockImplementation(
    async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
      await prepare?.();
    }
  );
  hoisted.retireMobileGrant.mockImplementation(async (onLocallyRetired, options) => {
    await options?.onLocalRetireReady?.();
    onLocallyRetired?.();
    await Promise.resolve();
  });
  hoisted.unregisterActivityTokensAndTombstone.mockResolvedValue(undefined);
  hoisted.clearSessionScopedState.mockResolvedValue(undefined);
  hoisted.hasPendingNotificationDismissal.mockReset().mockResolvedValue(false);
  hoisted.isNotificationDismissalFailure.mockReset().mockReturnValue(false);
  hoisted.retryPendingNotificationDismissal.mockReset().mockResolvedValue(undefined);
  hoisted.flushLastPostHogEvent.mockResolvedValue(undefined);
  hoisted.readCachedUserId.mockReturnValue(null);
  hoisted.takeLaunchUrl.mockReturnValue(null);
});

afterEach(() => {
  for (const ui of mounted.splice(0)) {
    ui.unmount();
  }
  setSignOutActive(false);
  setActiveAccountUserId(null);
});

describe('AuthProvider protected-data restore', () => {
  it('retries a restore interrupted by a lock and publishes the restored session', async () => {
    hoisted.restoreMobileGrant
      .mockRejectedValueOnce(new hoisted.protectedData.ProtectedDataUnavailableError())
      .mockResolvedValueOnce(session);

    const auth = await mount();

    expect(hoisted.restoreMobileGrant).toHaveBeenCalledTimes(2);
    expect(auth.hasSession).toBe(true);
    expect(auth.utsUserId).toBe(session.subject.userId);
    expect(auth.restoreFailed).toBe(false);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledExactlyOnceWith(session, expect.any(Number));
  });

  it('retries a pending notification dismissal when restoring a session', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);

    await mount();

    expect(hoisted.retryPendingNotificationDismissal).toHaveBeenCalledTimes(1);
  });

  it('does not retry a notification dismissal on a signed-out launch', async () => {
    await mount();

    expect(hoisted.retryPendingNotificationDismissal).not.toHaveBeenCalled();
  });

  it('restores with the cached identity fast path and warms tokens after publishing', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);

    const auth = await mount();

    expect(auth.hasSession).toBe(true);
    expect(hoisted.restoreMobileGrant).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Function),
      { allowCachedIdentityHint: true }
    );
    const epoch = hoisted.publishMobileGrant.mock.calls[0]?.[1];
    expect(epoch).toEqual(expect.any(Number));
    expect(hoisted.warmMobileGrantTokens).toHaveBeenCalledExactlyOnceWith(epoch);
  });

  it('releases cold-start loading while persisting the restored identity hint', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
    const hintWrite = Promise.withResolvers<undefined>();
    hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
      hoisted.metadata.set(key, value);
      if (key === ACTIVE_USER_ID_KEY) {
        return hintWrite.promise;
      }
      return Promise.resolve();
    });

    const ui = await renderWithProviders(createElement(Probe), { wrapper: AuthProvider });
    mounted.push(ui);
    await waitFor(() => {
      if (captured === undefined) {
        return false;
      }
      return !captured.isLoading && captured.hasSession;
    });

    expect(hoisted.setAccountMetadata).toHaveBeenCalledWith(
      ACTIVE_USER_ID_KEY,
      session.subject.userId
    );
    await act(async () => {
      hintWrite.resolve(undefined);
      await hintWrite.promise;
    });
  });

  it('waits for protected data to unlock before restoring', async () => {
    hoisted.protectedData.available = false;
    const unlock = Promise.withResolvers<undefined>();
    hoisted.protectedData.whenAvailable.mockReturnValueOnce(unlock.promise);
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);

    const ui = await renderWithProviders(createElement(Probe), { wrapper: AuthProvider });
    mounted.push(ui);
    await act(async () => {
      await Promise.resolve();
    });
    expect(hoisted.protectedData.whenAvailable).toHaveBeenCalledTimes(1);
    expect(hoisted.restoreMobileGrant).not.toHaveBeenCalled();
    expect(captured?.isLoading).toBe(true);

    hoisted.protectedData.available = true;
    await act(() => {
      unlock.resolve(undefined);
    });
    await waitFor(() => captured?.hasSession === true);
    expect(hoisted.restoreMobileGrant).toHaveBeenCalledTimes(1);
    expect(captured?.isLoading).toBe(false);
  });
});

describe('AuthProvider refused-grant teardown', () => {
  it('keeps a newer auth transition ahead of a stale refusal from signing it out', async () => {
    await mountSignedIn();
    await vi.waitFor(() => {
      expect(hoisted.state.refusedHandler).toBeDefined();
    });
    const handler = hoisted.state.refusedHandler;
    if (!handler) {
      throw new Error('Expected refused handler');
    }

    const refusedEpoch = currentAuthEpoch();
    const gate = Promise.withResolvers<undefined>();
    const blocker = chainSave('auth-transition', () => gate.promise);
    const newerTransition = chainSave('auth-transition', () => {
      bumpAuthEpoch();
      return Promise.resolve();
    });

    // The refusal still sees its epoch as current, while the sign-out it requests waits behind
    // the newer auth transition and must not retire that transition's session.
    const handling = handler(refusedEpoch);

    await act(async () => {
      gate.resolve(undefined);
      await Promise.all([blocker, newerTransition, handling]);
    });

    expect(hoisted.retireMobileGrant).not.toHaveBeenCalled();
    expect(isSignOutActive()).toBe(false);
  });
});

describe('AuthProvider durable session-scoped clear awaiting', () => {
  it('completes sign-out when the session-scoped clear rejects', async () => {
    const auth = await mount();
    hoisted.clearSessionScopedState.mockRejectedValueOnce(new Error('search clear failed'));
    let signedOut = false;

    await act(async () => {
      await auth.signOut();
      signedOut = true;
    });

    expect(signedOut).toBe(true);
    expect(hoisted.clearSessionScopedState).toHaveBeenCalledTimes(1);
    expect(isSignOutTeardownActive()).toBe(false);
  });

  it('releases sign-out when the session-scoped clear never answers', async () => {
    const auth = await mount();
    const started = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    hoisted.clearSessionScopedState.mockImplementationOnce(() => {
      started.resolve(undefined);
      return unanswered.promise;
    });
    let signedOut = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingOut = (async () => {
          await auth.signOut();
          signedOut = true;
        })();
        await started.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await signingOut;
      });
    } finally {
      vi.useRealTimers();
    }

    expect(signedOut).toBe(true);
    expect(hoisted.clearSessionScopedState).toHaveBeenCalledTimes(1);
    expect(isSignOutTeardownActive()).toBe(false);
  });

  it('waits for durable session-scoped clears before sign-out completes', async () => {
    const auth = await mount();
    const gate = Promise.withResolvers<undefined>();
    hoisted.clearSessionScopedState.mockImplementationOnce(() => gate.promise);
    let settled = false;

    const signingOut = (async () => {
      await auth.signOut();
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(hoisted.clearSessionScopedState).toHaveBeenCalledTimes(1);
    });
    expect(settled).toBe(false);

    await act(async () => {
      gate.resolve(undefined);
      await signingOut;
    });
    expect(settled).toBe(true);
  });

  it('waits for async PostHog purge before sign-out completes', async () => {
    const auth = await mount();
    const purgeGate = Promise.withResolvers<undefined>();
    vi.mocked(purgePostHogPersistence).mockImplementationOnce(async () => {
      await purgeGate.promise;
    });
    let settled = false;

    const signingOut = (async () => {
      await auth.signOut();
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(purgePostHogPersistence).toHaveBeenCalledTimes(1);
    });
    expect(discardPostHog).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    await act(async () => {
      purgeGate.resolve(undefined);
      await signingOut;
    });
    expect(settled).toBe(true);
  });

  it('waits for durable session-scoped clears during a direct account switch', async () => {
    const auth = await mountSignedIn();
    const gate = Promise.withResolvers<undefined>();
    const events: string[] = [];
    hoisted.clearSessionScopedState.mockImplementationOnce(async () => {
      await gate.promise;
      events.push('cleared');
    });
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        events.push('persisted');
      }
    );
    let settled = false;

    const switching = (async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(hoisted.clearSessionScopedState).toHaveBeenCalledTimes(1);
    });
    expect(settled).toBe(false);
    // Admission stays closed while the previous account's durable clears settle:
    // neither the new grant nor the signed-in session may be published yet.
    expect(events).toEqual([]);
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
    expect(isSignOutActive()).toBe(true);

    await act(async () => {
      gate.resolve(undefined);
      await switching;
    });
    expect(settled).toBe(true);
    expect(events).toEqual(['cleared', 'persisted']);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledExactlyOnceWith(session, expect.any(Number));
    expect(isSignOutActive()).toBe(false);
    // The clear drops the parked Quick Action, so it is read before.
    expect(hoisted.takeLaunchUrl.mock.invocationCallOrder[0]).toBeLessThan(
      hoisted.clearSessionScopedState.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('blocks a direct account switch when session-scoped clearing rejects', async () => {
    const auth = await mountSignedIn();
    const failure = new Error('notification dismissal failed');
    hoisted.clearSessionScopedState.mockRejectedValueOnce(failure);
    hoisted.hasPendingNotificationDismissal.mockResolvedValueOnce(false);
    let storedSession: typeof session | null = null;
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (incoming: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        storedSession = incoming as typeof session;
      }
    );
    const incoming = {
      ...session,
      subject: { userId: 'user-2', grantId: 'grant-2' },
    };

    await act(async () => {
      await expect(auth.signInWithUtsSession(incoming, new AbortController().signal)).rejects.toBe(
        failure
      );
    });

    expect(storedSession).toBeNull();
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
  });

  it('blocks a same-account reauthorization when clearing rejects with a pending dismissal marker', async () => {
    const auth = await mountSignedIn();
    const failure = new Error('notification dismissal failed');
    hoisted.clearSessionScopedState.mockRejectedValueOnce(failure);
    hoisted.hasPendingNotificationDismissal.mockResolvedValueOnce(true);
    let storedSession: typeof session | null = null;
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (incoming: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        storedSession = incoming as typeof session;
      }
    );

    await act(async () => {
      await expect(auth.signInWithUtsSession(session, new AbortController().signal)).rejects.toBe(
        failure
      );
    });

    expect(storedSession).toBeNull();
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
  });

  it('allows a same-account reauthorization when a stale notification dismissal fails without a pending marker', async () => {
    const auth = await mountSignedIn();
    hoisted.clearSessionScopedState.mockRejectedValueOnce(new Error('clear failed'));
    hoisted.isNotificationDismissalFailure.mockReturnValueOnce(true);
    hoisted.hasPendingNotificationDismissal.mockResolvedValueOnce(false);

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('allows a fresh signed-out sign-in when a stale notification dismissal fails without a pending marker', async () => {
    const auth = await mount();
    hoisted.clearSessionScopedState.mockRejectedValueOnce(new Error('clear failed'));
    hoisted.isNotificationDismissalFailure.mockReturnValueOnce(true);
    hoisted.hasPendingNotificationDismissal.mockResolvedValueOnce(false);

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('suppresses a late session-scoped clear rejection after the boundary timeout', async () => {
    const auth = await mount();
    vi.clearAllMocks();
    const clearGate = Promise.withResolvers<undefined>();
    hoisted.clearSessionScopedState.mockReturnValueOnce(clearGate.promise);
    const unhandled = vi.fn();
    const onUnhandled = () => {
      unhandled();
    };
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingOut = auth.signOut();
        await vi.advanceTimersByTimeAsync(5000);
        await signingOut;
      });
      clearGate.reject(new Error('late clear failure'));
      await new Promise<undefined>(resolve => {
        setImmediate(() => {
          resolve(undefined);
        });
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }

    expect(hoisted.retireMobileGrant).toHaveBeenCalledTimes(1);
    expect(hoisted.writeSignedOutSnapshotAndEnd).toHaveBeenCalled();
  });

  it('finishes sign-out when session-scoped clearing rejects', async () => {
    const auth = await mountSignedIn();
    hoisted.clearSessionScopedState.mockRejectedValueOnce(
      new Error('notification dismissal failed')
    );

    await act(async () => {
      await expect(auth.signOut()).resolves.toBeUndefined();
    });

    expect(hoisted.retireMobileGrant).toHaveBeenCalledTimes(1);
    expect(hoisted.clearSessionScopedState).toHaveBeenCalledTimes(1);
    expect(hoisted.writeSignedOutSnapshotAndEnd).toHaveBeenCalled();
    expect(getActiveAccountUserId()).toBeNull();
  });

  it('waits for async PostHog purge before persisting an incoming direct-switch grant', async () => {
    const auth = await mount();
    const purgeGate = Promise.withResolvers<undefined>();
    const events: string[] = [];
    vi.mocked(purgePostHogPersistence).mockImplementationOnce(async () => {
      await purgeGate.promise;
      events.push('purge');
    });
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        events.push('persisted');
      }
    );
    let settled = false;

    const switching = (async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(purgePostHogPersistence).toHaveBeenCalledTimes(1);
    });
    expect(discardPostHog).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(settled).toBe(false);

    await act(async () => {
      purgeGate.resolve(undefined);
      await switching;
    });
    expect(events).toEqual(['purge', 'persisted']);
    expect(settled).toBe(true);
  });
});

describe('AuthProvider organization-selection cleanup', () => {
  it('clears both organization-selection keys on a direct account switch', async () => {
    const auth = await mount();
    hoisted.metadata.set(ORGANIZATION_STORAGE_KEY, 'org-previous');
    hoisted.metadata.set(ORGANIZATION_PERSONAL_STORAGE_KEY, 'personal');

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.metadata.has(ORGANIZATION_STORAGE_KEY)).toBe(false);
    expect(hoisted.metadata.has(ORGANIZATION_PERSONAL_STORAGE_KEY)).toBe(false);
    expect(hoisted.clearSshSessions).toHaveBeenCalledTimes(1);
    expect(getActiveAccountUserId()).toBe(session.subject.userId);
  });

  it('clears both organization-selection keys on sign-out', async () => {
    const auth = await mount();
    hoisted.metadata.set(ORGANIZATION_STORAGE_KEY, 'org-current');
    hoisted.metadata.set(ORGANIZATION_PERSONAL_STORAGE_KEY, 'personal');
    setActiveAccountUserId('user-current');
    hoisted.clearSshSessions.mockClear();

    await act(async () => {
      await auth.signOut();
    });

    expect(hoisted.metadata.has(ORGANIZATION_STORAGE_KEY)).toBe(false);
    expect(hoisted.metadata.has(ORGANIZATION_PERSONAL_STORAGE_KEY)).toBe(false);
    expect(hoisted.clearSshSessions).toHaveBeenCalledTimes(1);
    expect(getActiveAccountUserId()).toBeNull();
    expect(hoisted.clearGatewayTranscriptionPreference).toHaveBeenCalledTimes(1);
    expect(hoisted.clearVoiceNetworkConsentCache).toHaveBeenCalledTimes(1);
    expect(clearGitHubIdentityHintDismissed).toHaveBeenCalledTimes(1);
  });

  it('starts SSH session teardown before awaiting optional analytics flush on sign-out', async () => {
    const auth = await mountSignedIn();
    vi.clearAllMocks();
    const flushGate = Promise.withResolvers<undefined>();
    const flushStarted = Promise.withResolvers<undefined>();
    hoisted.flushLastPostHogEvent.mockImplementationOnce(() => {
      flushStarted.resolve(undefined);
      return flushGate.promise;
    });

    const signingOut = auth.signOut();
    await flushStarted.promise;

    expect(hoisted.clearSshSessions).toHaveBeenCalledTimes(1);
    expect(getActiveAccountUserId()).toBeNull();

    await act(async () => {
      flushGate.resolve(undefined);
      await signingOut;
    });
  });

  it('clears in-memory auth state and starts durable cleanup while flush and durable clears are pending', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
    const auth = await mount();
    expect(auth.hasSession).toBe(true);
    expect(auth.utsUserId).toBe(session.subject.userId);
    vi.clearAllMocks();
    hoisted.readCachedUserId.mockReturnValue('user-leaving');

    const flushGate = Promise.withResolvers<undefined>();
    const flushStarted = Promise.withResolvers<undefined>();
    hoisted.flushLastPostHogEvent.mockImplementationOnce(() => {
      flushStarted.resolve(undefined);
      return flushGate.promise;
    });
    const durableGate = Promise.withResolvers<undefined>();
    vi.mocked(clearCacheScopeForSignOut).mockImplementationOnce(() => durableGate.promise);
    let settled = false;

    const signingOut = (async () => {
      await auth.signOut(true);
      settled = true;
    })();
    await flushStarted.promise;
    await waitFor(() => {
      const current = captured;
      return (
        current !== undefined &&
        hoisted.clearQueryCache.mock.calls.length > 0 &&
        hoisted.clearSshSessions.mock.calls.length > 0 &&
        vi.mocked(clearCacheScopeForSignOut).mock.calls.length > 0 &&
        current.utsUserId === undefined &&
        !current.hasSession &&
        current.sessionEnded
      );
    });

    expect(hoisted.clearQueryCache).toHaveBeenCalledTimes(1);
    expect(hoisted.clearSshSessions).toHaveBeenCalledTimes(1);
    expect(clearCacheScopeForSignOut).toHaveBeenCalledWith('user-leaving');
    expect(settled).toBe(false);

    await act(async () => {
      flushGate.resolve(undefined);
      durableGate.resolve(undefined);
      await signingOut;
    });
    expect(settled).toBe(true);
  });

  it('captures the leaving user id before clearing the query cache', async () => {
    const auth = await mount();
    vi.clearAllMocks();
    let cacheCleared = false;
    hoisted.readCachedUserId.mockImplementation(() => (cacheCleared ? null : 'user-leaving'));
    hoisted.clearQueryCache.mockImplementationOnce(() => {
      cacheCleared = true;
    });

    await act(async () => {
      await auth.signOut();
    });

    expect(clearCacheScopeForSignOut).toHaveBeenCalledWith('user-leaving');
    expect(clearChatsForSignOut).toHaveBeenCalledWith('user-leaving');
  });

  it('releases sign-out when the analytics flush never answers', async () => {
    const auth = await mount();
    vi.clearAllMocks();
    const flushStarted = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    hoisted.flushLastPostHogEvent.mockImplementationOnce(() => {
      flushStarted.resolve(undefined);
      return unanswered.promise;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingOut = auth.signOut();
        await flushStarted.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await signingOut;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(hoisted.clearQueryCache).toHaveBeenCalledTimes(1);
  });

  it('starts session-scoped clears before a durable clear that never answers', async () => {
    const auth = await mount();
    vi.clearAllMocks();
    const durableGate = Promise.withResolvers<undefined>();
    vi.mocked(clearCacheScopeForSignOut).mockImplementationOnce(() => durableGate.promise);
    const sessionClearStarted = Promise.withResolvers<undefined>();
    hoisted.clearSessionScopedState.mockImplementationOnce(() => {
      sessionClearStarted.resolve(undefined);
      return Promise.resolve();
    });

    const signingOut = auth.signOut();
    await sessionClearStarted.promise;
    expect(hoisted.clearSessionScopedState).toHaveBeenCalledTimes(1);

    await act(async () => {
      durableGate.resolve(undefined);
      await signingOut;
    });
  });

  it('waits for a slow chat teardown and holds the next sign-in behind it', async () => {
    const auth = await mount();
    vi.clearAllMocks();
    const chatStarted = Promise.withResolvers<undefined>();
    const chatGate = Promise.withResolvers<undefined>();
    vi.mocked(clearChatsForSignOut).mockImplementationOnce(() => {
      chatStarted.resolve(undefined);
      return chatGate.promise;
    });
    let signedOut = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const signingOut = (async () => {
        await auth.signOut();
        signedOut = true;
      })();
      await chatStarted.promise;
      await vi.advanceTimersByTimeAsync(5000);
      expect(signedOut).toBe(false);

      const signingIn = auth.signInWithUtsSession(session, new AbortController().signal);
      await Promise.resolve();
      await Promise.resolve();
      expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();

      chatGate.resolve(undefined);
      await act(async () => {
        await signingOut;
        await signingIn;
      });
    } finally {
      vi.useRealTimers();
    }

    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('releases the auth transition queue when a durable clear never answers', async () => {
    const auth = await mount();
    vi.clearAllMocks();
    const durableStarted = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    vi.mocked(clearCacheScopeForSignOut).mockImplementationOnce(() => {
      durableStarted.resolve(undefined);
      return unanswered.promise;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingOut = auth.signOut();
        await durableStarted.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await signingOut;
      });
    } finally {
      vi.useRealTimers();
    }

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('fences an old-account selection save during a direct account switch', async () => {
    const auth = await mountSignedIn();
    hoisted.metadata.set(ORGANIZATION_STORAGE_KEY, 'org-previous');
    hoisted.metadata.set(ORGANIZATION_PERSONAL_STORAGE_KEY, 'personal');
    let fencedBeforeClear = false;
    let oldSaveSettled = false;
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        fencedBeforeClear = isSignOutActive();
        await prepare?.();
        await writeOrganizationSelection('org-previous', () => true);
        oldSaveSettled = true;
      }
    );

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(fencedBeforeClear).toBe(true);
    expect(oldSaveSettled).toBe(true);
    expect(hoisted.metadata.has(ORGANIZATION_STORAGE_KEY)).toBe(false);
    expect(hoisted.metadata.has(ORGANIZATION_PERSONAL_STORAGE_KEY)).toBe(false);
  });

  it('fences an old-account selection save while sign-out clears the pair', async () => {
    const auth = await mount();
    hoisted.metadata.set(ORGANIZATION_STORAGE_KEY, 'org-current');
    hoisted.metadata.set(ORGANIZATION_PERSONAL_STORAGE_KEY, 'personal');
    let fencedDuringClear = false;
    let oldSaveScheduled = false;
    let oldSave: Promise<void> = Promise.resolve();
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      hoisted.metadata.delete(key);
      if (key === ORGANIZATION_STORAGE_KEY) {
        fencedDuringClear = isSignOutActive();
        oldSaveScheduled = true;
        oldSave = writeOrganizationSelection('org-current', () => true);
      }
      return Promise.resolve();
    });

    await act(async () => {
      await auth.signOut();
    });
    await oldSave;

    expect(fencedDuringClear).toBe(true);
    expect(oldSaveScheduled).toBe(true);
    expect(hoisted.metadata.has(ORGANIZATION_STORAGE_KEY)).toBe(false);
    expect(hoisted.metadata.has(ORGANIZATION_PERSONAL_STORAGE_KEY)).toBe(false);
  });
});

describe('AuthProvider account boundary', () => {
  it('drops the previous account’s session filters and preferences on a direct switch', async () => {
    const auth = await mount();
    hoisted.metadata.set(SESSION_FILTERS_KEY, 'previous');
    hoisted.metadata.set(LIVE_SESSION_FILTERS_KEY, 'previous');

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.metadata.has(SESSION_FILTERS_KEY)).toBe(false);
    expect(hoisted.metadata.has(LIVE_SESSION_FILTERS_KEY)).toBe(false);
    expect(hoisted.clearToolSummaryTranslationPreference).toHaveBeenCalledTimes(1);
    expect(hoisted.clearGatewayTranscriptionPreference).toHaveBeenCalledTimes(1);
    expect(hoisted.clearVoiceNetworkConsentCache).toHaveBeenCalledTimes(1);
  });

  it('drops the previous account’s translated tool text before the new grant is stored', async () => {
    const auth = await mount();
    const events: string[] = [];
    vi.mocked(clearToolSummaryTranslationMemoryForSignOut).mockImplementationOnce(async () => {
      await Promise.resolve();
      events.push('memory');
      throw new Error('drain failed');
    });
    vi.mocked(clearToolSummaryTranslationsForSignOut).mockImplementationOnce(async () => {
      await Promise.resolve();
      events.push('stored');
    });
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        events.push('persisted');
      }
    );

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(events).toEqual(['memory', 'stored', 'persisted']);
  });

  it('clears leaving-account attention, cache, telemetry, and ownership before persisting the incoming grant', async () => {
    const auth = await mount();
    const events: string[] = [];
    const push = (name: string) => {
      events.push(name);
    };
    const pushAsync = (name: string) => async () => {
      await Promise.resolve();
      push(name);
    };

    vi.mocked(clearSessionAttentionForSignOut).mockImplementationOnce(
      pushAsync('session-attention')
    );
    vi.mocked(clearCacheScopeForSignOut).mockImplementationOnce(pushAsync('cache-scope'));
    vi.mocked(clearTelemetryDecision).mockImplementationOnce(() => {
      push('telemetry-decision');
    });
    vi.mocked(clearPendingConsentOutcome).mockImplementationOnce(() => {
      push('pending-consent');
    });
    vi.mocked(clearSentryUser).mockImplementationOnce(() => {
      push('sentry');
    });
    vi.mocked(resetAppsFlyerState).mockImplementationOnce(() => {
      push('appsflyer');
    });
    vi.mocked(discardPostHog).mockImplementationOnce(pushAsync('posthog-discard'));
    vi.mocked(purgePostHogPersistence).mockImplementationOnce(pushAsync('posthog-purge'));
    vi.mocked(clearAccountBoundPendingDeepLink).mockImplementationOnce(() => {
      push('deep-link-clear');
    });
    vi.mocked(setCurrentDeepLinkUserId)
      .mockImplementationOnce(() => {
        push('deep-link-user-clear');
      })
      .mockImplementationOnce(() => undefined);
    setActiveAccountUserId('user-leaving');
    const unsubscribeOwnerClear = subscribeAuthenticatedOwner(() => {
      if (getAuthenticatedOwner().userId === null) {
        push('ssh-owner-clear');
      }
    });
    vi.mocked(deferEventUntilConsentDecision).mockImplementationOnce(() => {
      push('login-event');
    });
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        push('persisted');
      }
    );

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });
    unsubscribeOwnerClear();

    const persistedAt = events.indexOf('persisted');
    expect(persistedAt).toBeGreaterThan(-1);
    for (const name of [
      'session-attention',
      'cache-scope',
      'telemetry-decision',
      'pending-consent',
      'sentry',
      'appsflyer',
      'posthog-discard',
      'posthog-purge',
      'deep-link-clear',
      'deep-link-user-clear',
      'ssh-owner-clear',
    ]) {
      const index = events.indexOf(name);
      expect(index, name).toBeGreaterThan(-1);
      expect(index, name).toBeLessThan(persistedAt);
    }
    expect(events.indexOf('login-event')).toBeGreaterThan(persistedAt);
    expect(events.indexOf('login-event')).toBeGreaterThan(events.indexOf('posthog-purge'));
    expect(clearSessionAttentionForSignOut).toHaveBeenCalledTimes(1);
    expect(clearCacheScopeForSignOut).toHaveBeenCalledTimes(1);
    expect(clearAccountBoundPendingDeepLink).toHaveBeenCalledTimes(1);
    expect(setCurrentDeepLinkUserId).toHaveBeenCalledWith(null);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('fences the leaving account’s queued writes before the clears run', async () => {
    const auth = await mount();
    const epoch = currentAuthEpoch();
    const epochsAtClear: number[] = [];
    hoisted.clearSessionScopedState.mockImplementationOnce(() => {
      epochsAtClear.push(currentAuthEpoch());
      return Promise.resolve();
    });

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(epochsAtClear).toHaveLength(1);
    expect(epochsAtClear).not.toContain(epoch);
  });

  it('keeps the published account identity while an in-session reauthorization prepares', async () => {
    const auth = await mountSignedIn();
    const prepareStarted = Promise.withResolvers<undefined>();
    const releasePrepare = Promise.withResolvers<undefined>();
    const incoming = {
      ...session,
      subject: { userId: 'user-2', grantId: 'grant-2' },
    };
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        prepareStarted.resolve(undefined);
        await releasePrepare.promise;
      }
    );
    let switching: Promise<void> = Promise.resolve();

    await act(async () => {
      switching = auth.signInWithUtsSession(incoming, new AbortController().signal);
      await prepareStarted.promise;
    });

    expect(isSignOutActive()).toBe(true);
    expect(getActiveAccountUserId()).toBe('user-1');
    expect(captured?.hasSession).toBe(true);
    expect(captured?.utsUserId).toBe('user-1');

    await act(async () => {
      releasePrepare.resolve(undefined);
      await switching;
    });

    expect(getActiveAccountUserId()).toBe('user-2');
    expect(captured?.hasSession).toBe(true);
    expect(captured?.utsUserId).toBe('user-2');
  });

  it('restores the published account identity when publishing an incoming grant fails', async () => {
    const auth = await mountSignedIn();
    const incoming = {
      ...session,
      subject: { userId: 'user-2', grantId: 'grant-2' },
    };
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        throw new Error('keychain refused');
      }
    );

    await act(async () => {
      await expect(
        auth.signInWithUtsSession(incoming, new AbortController().signal)
      ).rejects.toThrow('keychain refused');
    });

    expect(isSignOutActive()).toBe(false);
    expect(getActiveAccountUserId()).toBe('user-1');
    expect(captured?.hasSession).toBe(true);
    expect(captured?.utsUserId).toBe('user-1');
  });

  it('opens a parked Quick Action after a sign-in that follows a failed one', async () => {
    const auth = await mount();
    hoisted.takeLaunchUrl.mockReturnValueOnce('kiloapp:///cloud/sessions/new');
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        throw new Error('keychain refused');
      }
    );

    await act(async () => {
      await expect(
        auth.signInWithUtsSession(session, new AbortController().signal)
      ).rejects.toThrow('keychain refused');
    });
    expect(setPendingDeepLink).not.toHaveBeenCalled();

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });
    expect(setPendingDeepLink).toHaveBeenCalledExactlyOnceWith(
      'kiloapp:///cloud/sessions/new',
      'universal-link'
    );
  });

  it('refuses a sign-in whose session-scoped clear never answers', async () => {
    const auth = await mount();
    const started = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    hoisted.clearSessionScopedState.mockImplementationOnce(() => {
      started.resolve(undefined);
      return unanswered.promise;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingIn = auth.signInWithUtsSession(session, new AbortController().signal);
        const refusal = expect(signingIn).rejects.toThrow(
          'Timed out clearing session-scoped state'
        );
        await started.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await refusal;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
  });

  it('blocks sign-in when the session-scoped clear rejects, discards the session, and keeps the parked link', async () => {
    const auth = await mount();
    const failure = new Error('system search index clear failed');
    hoisted.clearSessionScopedState.mockRejectedValueOnce(failure);
    hoisted.takeLaunchUrl.mockReturnValueOnce('kiloapp:///cloud/sessions/new');

    await act(async () => {
      await expect(auth.signInWithUtsSession(session, new AbortController().signal)).rejects.toBe(
        failure
      );
    });

    expect(discardMobileSession).toHaveBeenCalledWith(session);
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
    expect(setPendingDeepLink).not.toHaveBeenCalled();

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
    expect(setPendingDeepLink).toHaveBeenCalledWith(
      'kiloapp:///cloud/sessions/new',
      'universal-link'
    );
  });

  it('blocks a direct account switch when the bounded clear times out', async () => {
    const auth = await mountSignedIn();
    const started = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    hoisted.clearSessionScopedState.mockImplementationOnce(() => {
      started.resolve(undefined);
      return unanswered.promise;
    });
    const incoming = {
      ...session,
      subject: { userId: 'user-2', grantId: 'grant-2' },
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingIn = auth.signInWithUtsSession(incoming, new AbortController().signal);
        const rejection = expect(signingIn).rejects.toThrow(
          'Timed out clearing session-scoped state'
        );
        await started.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await rejection;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
  });

  it('completes sign-in while persisting the identity hint is still pending', async () => {
    const auth = await mount();
    const hintWrite = Promise.withResolvers<undefined>();
    hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
      hoisted.metadata.set(key, value);
      if (key === ACTIVE_USER_ID_KEY) {
        return hintWrite.promise;
      }
      return Promise.resolve();
    });

    const outcome = await Promise.race([
      auth
        .signInWithUtsSession(session, new AbortController().signal)
        .then(() => 'signed-in' as const),
      new Promise<'blocked'>(resolve => {
        setTimeout(() => {
          resolve('blocked');
        }, 1000);
      }),
    ]);

    expect(outcome).toBe('signed-in');
    expect(hoisted.setAccountMetadata).toHaveBeenCalledWith(
      ACTIVE_USER_ID_KEY,
      session.subject.userId
    );
    expect(isSignOutActive()).toBe(false);

    await act(async () => {
      hintWrite.resolve(undefined);
      await hintWrite.promise;
    });
  });

  it('blanks the glanceable surface while the leaving account can still be named', async () => {
    const auth = await mount();
    hoisted.metadata.set(ACTIVE_USER_ID_KEY, 'user-previous');
    const namedAtBlank: (string | undefined)[] = [];
    hoisted.writeSignedOutSnapshotAndEnd.mockReset();
    hoisted.writeSignedOutSnapshotAndEnd.mockImplementation(() => {
      namedAtBlank.push(hoisted.metadata.get(ACTIVE_USER_ID_KEY));
    });

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(namedAtBlank).toEqual(['user-previous']);
  });

  it('blanks the glanceable surface at sign-out before the remote revocation answers', async () => {
    const auth = await mount();
    hoisted.writeSignedOutSnapshotAndEnd.mockClear();
    const revocation = Promise.withResolvers<undefined>();
    const retired = Promise.withResolvers<undefined>();
    hoisted.retireMobileGrant.mockImplementationOnce(async onLocallyRetired => {
      onLocallyRetired?.();
      retired.resolve(undefined);
      await revocation.promise;
    });

    const signingOut = auth.signOut();
    await retired.promise;
    expect(hoisted.writeSignedOutSnapshotAndEnd).toHaveBeenCalledTimes(1);

    await act(async () => {
      revocation.resolve(undefined);
      await signingOut;
    });
  });

  it('unregisters glanceable activity tokens before dropping the grant on sign-out', async () => {
    const auth = await mount();
    hoisted.metadata.set(ACTIVE_USER_ID_KEY, 'user-leaving');
    const epochBefore = currentAuthEpoch();
    const events: string[] = [];
    let unregisterState:
      | {
          readonly signingOut: boolean;
          readonly teardownActive: boolean;
          readonly epoch: number;
          readonly activeUserId?: string;
        }
      | undefined = undefined;
    hoisted.unregisterActivityTokensAndTombstone.mockImplementationOnce(() => {
      events.push('unregister');
      unregisterState = {
        signingOut: isSignOutActive(),
        teardownActive: isSignOutTeardownActive(),
        epoch: currentAuthEpoch(),
        activeUserId: hoisted.metadata.get(ACTIVE_USER_ID_KEY),
      };
      return Promise.resolve();
    });
    hoisted.retireMobileGrant.mockImplementationOnce(async (onLocallyRetired, options) => {
      events.push('stage');
      await options?.onLocalRetireReady?.();
      events.push('retire');
      onLocallyRetired?.();
    });
    hoisted.writeSignedOutSnapshotAndEnd.mockImplementationOnce(options => {
      events.push('blank');
      expect(options).toEqual({ skipTokenCleanup: true });
    });

    await act(async () => {
      await auth.signOut();
    });

    expect(hoisted.unregisterActivityTokensAndTombstone).toHaveBeenCalledExactlyOnceWith('scope');
    expect(unregisterState).toEqual({
      signingOut: true,
      teardownActive: true,
      epoch: epochBefore,
      activeUserId: 'user-leaving',
    });
    expect(events.slice(0, 4)).toEqual(['stage', 'unregister', 'retire', 'blank']);
    expect(isSignOutTeardownActive()).toBe(false);
  });

  it('does not unregister glanceable activity tokens when local retirement rejects', async () => {
    const auth = await mountSignedIn();
    hoisted.retireMobileGrant.mockRejectedValueOnce(new Error('store refused'));
    hoisted.unregisterActivityTokensAndTombstone.mockClear();

    await act(async () => {
      await auth.signOut();
    });

    expect(hoisted.unregisterActivityTokensAndTombstone).not.toHaveBeenCalled();
    expect(isSignOutActive()).toBe(false);
    expect(isSignOutTeardownActive()).toBe(false);
    expect(captured?.hasSession).toBe(true);
    expect(captured?.restoreFailed).toBe(true);
  });

  it('settles the telemetry teardown window when sign-out rejects unexpectedly', async () => {
    const auth = await mountSignedIn();
    hoisted.clearVoiceNetworkConsentCache.mockImplementationOnce(() => {
      throw new Error('preference clear failed');
    });

    await act(async () => {
      await expect(auth.signOut()).rejects.toThrow('preference clear failed');
    });

    expect(isSignOutTeardownActive()).toBe(false);
  });

  it('unregisters glanceable activity tokens after fencing a direct account switch', async () => {
    const auth = await mountSignedIn();
    hoisted.metadata.set(ACTIVE_USER_ID_KEY, 'user-previous');
    const epochBefore = currentAuthEpoch();
    const events: string[] = [];
    let unregisterState:
      | { readonly signingOut: boolean; readonly epoch: number; readonly activeUserId?: string }
      | undefined = undefined;
    hoisted.unregisterActivityTokensAndTombstone.mockImplementationOnce(() => {
      events.push('unregister');
      unregisterState = {
        signingOut: isSignOutActive(),
        epoch: currentAuthEpoch(),
        activeUserId: hoisted.metadata.get(ACTIVE_USER_ID_KEY),
      };
      return Promise.resolve();
    });
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        events.push('persist');
        await prepare?.();
      }
    );
    hoisted.writeSignedOutSnapshotAndEnd.mockImplementationOnce(options => {
      events.push('blank');
      expect(options).toEqual({ skipTokenCleanup: true });
    });

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.unregisterActivityTokensAndTombstone).toHaveBeenCalledExactlyOnceWith('scope');
    expect(unregisterState).toEqual({
      signingOut: true,
      epoch: epochBefore,
      activeUserId: 'user-previous',
    });
    expect(events.slice(0, 3)).toEqual(['unregister', 'persist', 'blank']);
  });

  it('fences a direct account switch before awaiting activity-token cleanup', async () => {
    const auth = await mountSignedIn();
    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    let signingOutAtStart = false;
    hoisted.unregisterActivityTokensAndTombstone.mockImplementationOnce(() => {
      signingOutAtStart = isSignOutActive();
      started.resolve(undefined);
      return gate.promise;
    });

    await act(async () => {
      const signingIn = auth.signInWithUtsSession(session, new AbortController().signal);
      await started.promise;
      expect(signingOutAtStart).toBe(true);
      gate.resolve(undefined);
      await signingIn;
    });

    expect(isSignOutActive()).toBe(false);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('skips pre-fence token cleanup when signing in from a cold signed-out launch', async () => {
    const auth = await mount();
    expect(isSignOutActive()).toBe(true);
    hoisted.writeSignedOutSnapshotAndEnd.mockClear();

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.unregisterActivityTokensAndTombstone).not.toHaveBeenCalled();
    expect(hoisted.persistMobileGrant).toHaveBeenCalledTimes(1);
    expect(hoisted.writeSignedOutSnapshotAndEnd.mock.calls).toEqual([[]]);
  });

  it('bounds activity-token cleanup so an unanswered unregister cannot block sign-out', async () => {
    const auth = await mount();
    const started = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    hoisted.unregisterActivityTokensAndTombstone.mockImplementationOnce(() => {
      started.resolve(undefined);
      return unanswered.promise;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingOut = auth.signOut();
        await started.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await signingOut;
      });
    } finally {
      vi.useRealTimers();
    }

    expect(hoisted.retireMobileGrant).toHaveBeenCalledTimes(1);
    expect(isSignOutActive()).toBe(true);
  });

  it('bounds activity-token cleanup so an unanswered unregister cannot block a direct switch', async () => {
    const auth = await mountSignedIn();
    hoisted.metadata.set(ACTIVE_USER_ID_KEY, 'user-previous');
    const started = Promise.withResolvers<undefined>();
    const unanswered = Promise.withResolvers<undefined>();
    hoisted.unregisterActivityTokensAndTombstone.mockImplementationOnce(() => {
      started.resolve(undefined);
      return unanswered.promise;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        const signingIn = auth.signInWithUtsSession(session, new AbortController().signal);
        await started.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await signingIn;
      });
    } finally {
      vi.useRealTimers();
    }

    expect(hoisted.persistMobileGrant).toHaveBeenCalledTimes(1);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
    expect(isSignOutActive()).toBe(false);
  });

  it('discards an incoming session aborted while waiting for activity-token cleanup', async () => {
    const auth = await mountSignedIn();
    hoisted.metadata.set(ACTIVE_USER_ID_KEY, 'user-previous');
    hoisted.deleteAccountMetadata.mockClear();
    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    hoisted.unregisterActivityTokensAndTombstone.mockImplementationOnce(() => {
      started.resolve(undefined);
      return gate.promise;
    });
    const controller = new AbortController();

    await act(async () => {
      const signingIn = auth.signInWithUtsSession(session, controller.signal);
      await started.promise;
      controller.abort();
      gate.resolve(undefined);
      await expect(signingIn).rejects.toMatchObject({ code: 'superseded' });
    });

    expect(hoisted.persistMobileGrant).not.toHaveBeenCalled();
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
    expect(hoisted.deleteAccountMetadata).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    expect(hoisted.metadata.get(ACTIVE_USER_ID_KEY)).toBe('user-previous');
    expect(isSignOutActive()).toBe(false);
  });

  it('blanks the glanceable surface again when the app starts signed out', async () => {
    await mount();
    expect(hoisted.writeSignedOutSnapshotAndEnd).toHaveBeenCalledTimes(1);
    expect(isSignOutActive()).toBe(true);
    expect(isSignOutTeardownActive()).toBe(false);
  });
});

describe('AuthProvider SSH row cleanup', () => {
  it('clears every SSH row on a positively signed-out cold launch', async () => {
    await mount();
    expect(hoisted.clearSshRowsForSignOut).toHaveBeenCalledExactlyOnceWith(null);
    expect(hoisted.claimLegacySshRowsForAccount).not.toHaveBeenCalled();
  });

  it('claims legacy SSH rows when restoring an active session', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
    await mount();
    expect(hoisted.claimLegacySshRowsForAccount).toHaveBeenCalledExactlyOnceWith(
      session.subject.userId
    );
    expect(hoisted.clearSshRowsForSignOut).not.toHaveBeenCalled();
  });

  it('clears the leaving account SSH rows on sign-out', async () => {
    const auth = await mount();
    hoisted.clearSshRowsForSignOut.mockClear();
    setActiveAccountUserId('user-leaving');
    await act(async () => {
      await auth.signOut();
    });
    expect(hoisted.clearSshRowsForSignOut).toHaveBeenCalledExactlyOnceWith('user-leaving');
  });

  it('purges legacy SSH rows before persisting a fresh sign-in grant', async () => {
    const auth = await mount();
    hoisted.purgeLegacySshRowsForAccount.mockClear();
    const events: string[] = [];
    hoisted.purgeLegacySshRowsForAccount.mockImplementationOnce(async () => {
      await Promise.resolve();
      events.push('purged');
    });
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        events.push('persisted');
      }
    );
    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });
    expect(hoisted.purgeLegacySshRowsForAccount).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['purged', 'persisted']);
  });

  it('blocks a fresh sign-in grant when legacy SSH cleanup rejects, so a restart cannot claim the rows', async () => {
    const auth = await mount();
    hoisted.purgeLegacySshRowsForAccount.mockRejectedValueOnce(new Error('ssh rows not cleared'));
    let storedSession: typeof session | null = null;
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        storedSession = session;
      }
    );

    await act(async () => {
      await expect(
        auth.signInWithUtsSession(session, new AbortController().signal)
      ).rejects.toThrow('ssh rows not cleared');
    });

    expect(storedSession).toBeNull();
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();

    mounted.pop()?.unmount();
    // A fresh process starts with the sign-out fence cleared.
    setSignOutActive(false);
    hoisted.claimLegacySshRowsForAccount.mockClear();
    hoisted.clearSshRowsForSignOut.mockClear();
    hoisted.restoreMobileGrant.mockResolvedValueOnce(storedSession);
    const restarted = await mount();

    expect(restarted.hasSession).toBe(false);
    expect(hoisted.claimLegacySshRowsForAccount).not.toHaveBeenCalled();
    expect(hoisted.clearSshRowsForSignOut).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('blocks a direct account switch when clearing the leaving account SSH rows rejects', async () => {
    const auth = await mountSignedIn();
    hoisted.clearSshRowsForSignOut.mockClear();
    hoisted.clearSshRowsForSignOut.mockRejectedValueOnce(new Error('ssh wipe timed out'));
    setActiveAccountUserId('user-leaving');
    let storedSession: typeof session | null = null;
    hoisted.persistMobileGrant.mockImplementationOnce(
      async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
        await prepare?.();
        storedSession = session;
      }
    );

    await act(async () => {
      await expect(
        auth.signInWithUtsSession(session, new AbortController().signal)
      ).rejects.toThrow('ssh wipe timed out');
    });

    expect(hoisted.clearSshRowsForSignOut).toHaveBeenCalledExactlyOnceWith('user-leaving');
    expect(storedSession).toBeNull();
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();

    mounted.pop()?.unmount();
    hoisted.claimLegacySshRowsForAccount.mockClear();
    hoisted.clearSshRowsForSignOut.mockClear();
    hoisted.restoreMobileGrant.mockResolvedValueOnce(storedSession);
    const restarted = await mount();

    expect(restarted.hasSession).toBe(false);
    expect(hoisted.claimLegacySshRowsForAccount).not.toHaveBeenCalled();
    expect(hoisted.clearSshRowsForSignOut).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('keeps the active account SSH rows when the same account signs in again', async () => {
    const auth = await mount();
    hoisted.clearSshRowsForSignOut.mockClear();
    hoisted.purgeLegacySshRowsForAccount.mockClear();
    setActiveAccountUserId(session.subject.userId);

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.clearSshRowsForSignOut).not.toHaveBeenCalled();
    expect(hoisted.purgeLegacySshRowsForAccount).toHaveBeenCalledTimes(1);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('leaves a newer sign-in untouched when the restored session claim finishes late', async () => {
    const restoredSession = {
      ...session,
      subject: { userId: 'user-restored', grantId: 'grant-restored' },
    };
    const signedInSession = {
      ...session,
      subject: { userId: 'user-signed-in', grantId: 'grant-signed-in' },
    };
    hoisted.restoreMobileGrant.mockResolvedValueOnce(restoredSession);
    const claimGate = Promise.withResolvers<undefined>();
    hoisted.claimLegacySshRowsForAccount.mockImplementationOnce(() => claimGate.promise);

    const ui = await renderWithProviders(createElement(Probe), { wrapper: AuthProvider });
    mounted.push(ui);
    await vi.waitFor(() => {
      expect(hoisted.claimLegacySshRowsForAccount).toHaveBeenCalledWith(
        restoredSession.subject.userId
      );
    });

    await act(async () => {
      await captured?.signInWithUtsSession(signedInSession, new AbortController().signal);
    });
    expect(captured?.utsUserId).toBe(signedInSession.subject.userId);

    await act(async () => {
      claimGate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => captured?.isLoading === false);

    expect(captured?.utsUserId).toBe(signedInSession.subject.userId);
    expect(hoisted.metadata.get(ACTIVE_USER_ID_KEY)).toBe(signedInSession.subject.userId);
  });

  it('leaves a newer sign-in untouched when the signed-out launch wipe finishes late', async () => {
    const wipeGate = Promise.withResolvers<undefined>();
    hoisted.clearSshRowsForSignOut.mockImplementationOnce(() => wipeGate.promise);

    const ui = await renderWithProviders(createElement(Probe), { wrapper: AuthProvider });
    mounted.push(ui);
    await vi.waitFor(() => {
      expect(hoisted.clearSshRowsForSignOut).toHaveBeenCalledWith(null);
    });

    await act(async () => {
      await captured?.signInWithUtsSession(session, new AbortController().signal);
    });
    expect(captured?.utsUserId).toBe(session.subject.userId);

    await act(async () => {
      wipeGate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => captured?.isLoading === false);

    expect(captured?.utsUserId).toBe(session.subject.userId);
  });
});
