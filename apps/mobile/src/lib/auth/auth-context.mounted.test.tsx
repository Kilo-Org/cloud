/* eslint-disable max-lines -- the provider's sign-in/sign-out cleanup dependencies are mocked at its edges */
import { createElement } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from './auth-context';
import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { isSignOutActive, setSignOutActive } from '@/lib/auth/sign-out-state';
import { setPendingDeepLink } from '@/lib/deep-link-launch';
import { chainSave } from '@/lib/hooks/save-chain';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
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
    retireMobileGrant: vi.fn<(onLocallyRetired?: () => void) => Promise<void>>(),
    writeSignedOutSnapshotAndEnd: vi.fn<() => void>(),
    clearSessionScopedState: vi.fn<() => Promise<void>>(),
    clearToolSummaryTranslationPreference: vi.fn<() => void>(),
    setMobileGrantRefusedHandler: vi.fn((handler: (epoch: number) => Promise<void>) => {
      state.refusedHandler = handler;
      return () => {
        if (state.refusedHandler === handler) {
          state.refusedHandler = undefined;
        }
      };
    }),
    clearSshSessions: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    setActiveSshAccountUserId: vi.fn(),
    getActiveSshAccountUserId: vi.fn<() => string | null>(() => null),
    claimLegacySshDataForAccount: vi.fn<(accountId: string) => Promise<void>>(() =>
      Promise.resolve()
    ),
    clearSshAccountData: vi.fn<(accountId: string | null) => Promise<void>>(() =>
      Promise.resolve()
    ),
    captureTelemetry: vi.fn(),
    flushLastPostHogEvent: vi.fn(() => Promise.resolve(undefined)),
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
  retireMobileGrant: hoisted.retireMobileGrant,
  setMobileGrantRefusedHandler: hoisted.setMobileGrantRefusedHandler,
}));

vi.mock('@/lib/auth/uts-login', () => ({
  discardMobileSession: vi.fn(() => Promise.resolve(undefined)),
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
  releaseChatsForAccountSwitch: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/chat/remote-mcp', () => ({ forgetRemoteMcp: vi.fn() }));
vi.mock('@/lib/chat/remote-mcp-store', () => ({ clearRemoteMcpServers: vi.fn() }));
vi.mock('@/lib/consent', () => ({ clearPendingConsentOutcome: vi.fn() }));
vi.mock('@/lib/appsflyer', () => ({
  resetAppsFlyerState: vi.fn(),
  trackEvent: vi.fn(),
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
vi.mock('@/lib/auth/legacy-upgrade-retire', () => ({
  tombstoneLegacyUpgradePushRegistration: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/query-client', () => ({ queryClient: { clear: vi.fn() } }));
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
  readCachedUserId: () => null,
}));
vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  clearToolSummaryTranslationsForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/tool-summary-translation/tool-summary-translation-runtime', () => ({
  clearToolSummaryTranslationMemoryForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/tool-summary-translation/tool-summary-translation-preference', () => ({
  clearToolSummaryTranslationPreference: hoisted.clearToolSummaryTranslationPreference,
}));
vi.mock('@/lib/session-attention', () => ({
  clearSessionAttentionForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/ssh/session/teardown', () => ({
  clearSshSessions: hoisted.clearSshSessions,
}));
vi.mock('@/lib/ssh/session/owner', () => ({
  setActiveSshAccountUserId: hoisted.setActiveSshAccountUserId,
  getActiveSshAccountUserId: hoisted.getActiveSshAccountUserId,
}));
vi.mock('@/lib/ssh/store', () => ({
  claimLegacySshDataForAccount: hoisted.claimLegacySshDataForAccount,
  clearSshAccountData: hoisted.clearSshAccountData,
}));
vi.mock('@/lib/telemetry/controller', () => ({ clearTelemetryDecision: vi.fn() }));
vi.mock('@/lib/telemetry/error-sink', () => ({ captureTelemetry: hoisted.captureTelemetry }));
vi.mock('@/lib/sentry-context', () => ({ clearSentryUser: vi.fn() }));
vi.mock('@/lib/telemetry/posthog-storage', () => ({ purgePostHogPersistence: vi.fn() }));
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

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.getActiveSshAccountUserId.mockReturnValue(null);
  setSignOutActive(false);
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
  hoisted.retireMobileGrant.mockImplementation(async onLocallyRetired => {
    onLocallyRetired?.();
    await Promise.resolve();
  });
  hoisted.clearSessionScopedState.mockResolvedValue(undefined);
  hoisted.flushLastPostHogEvent.mockResolvedValue(undefined);
  hoisted.takeLaunchUrl.mockReturnValue(null);
  hoisted.claimLegacySshDataForAccount.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  for (const ui of mounted.splice(0)) {
    ui.unmount();
  }
  setSignOutActive(false);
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
    await mount();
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

  it('waits for durable session-scoped clears during a direct account switch', async () => {
    const auth = await mount();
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
    expect(hoisted.setActiveSshAccountUserId).toHaveBeenLastCalledWith(session.subject.userId);
  });

  it('clears both organization-selection keys on sign-out', async () => {
    const auth = await mount();
    hoisted.metadata.set(ORGANIZATION_STORAGE_KEY, 'org-current');
    hoisted.metadata.set(ORGANIZATION_PERSONAL_STORAGE_KEY, 'personal');
    hoisted.setActiveSshAccountUserId.mockClear();
    hoisted.clearSshSessions.mockClear();

    await act(async () => {
      await auth.signOut();
    });

    expect(hoisted.metadata.has(ORGANIZATION_STORAGE_KEY)).toBe(false);
    expect(hoisted.metadata.has(ORGANIZATION_PERSONAL_STORAGE_KEY)).toBe(false);
    expect(hoisted.clearSshSessions).toHaveBeenCalledTimes(1);
    expect(hoisted.setActiveSshAccountUserId).toHaveBeenLastCalledWith(null);
  });

  it('starts SSH session teardown before awaiting optional analytics flush on sign-out', async () => {
    const auth = await mount();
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
    expect(hoisted.setActiveSshAccountUserId).toHaveBeenCalledWith(null);

    await act(async () => {
      flushGate.resolve(undefined);
      await signingOut;
    });
  });

  it('fences an old-account selection save during a direct account switch', async () => {
    const auth = await mount();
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

  it('stops waiting for a clear that never answers', async () => {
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
        await started.promise;
        await vi.advanceTimersByTimeAsync(5000);
        await signingIn;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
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

  it('blanks the glanceable surface again when the app starts signed out', async () => {
    await mount();
    expect(hoisted.writeSignedOutSnapshotAndEnd).toHaveBeenCalledTimes(1);
  });

  it('claims legacy SSH rows when an existing session is restored', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
    await mount();
    expect(hoisted.claimLegacySshDataForAccount).toHaveBeenCalledExactlyOnceWith(
      session.subject.userId
    );
  });

  it('does not claim legacy SSH rows on a signed-out launch', async () => {
    await mount();
    expect(hoisted.claimLegacySshDataForAccount).not.toHaveBeenCalled();
  });

  it('reports a failed legacy SSH claim without blocking the restored session', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
    const failure = new Error('database busy');
    hoisted.claimLegacySshDataForAccount.mockRejectedValueOnce(failure);

    const auth = await mount();

    expect(auth.utsUserId).toBe(session.subject.userId);
    expect(hoisted.captureTelemetry).toHaveBeenCalledWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'ssh', 'error.operation': 'claim-account-scope' },
    });
  });

  it('does not publish a restored identity when sign-out lands while the claim waits', async () => {
    hoisted.restoreMobileGrant.mockResolvedValueOnce(session);
    const claimStarted = Promise.withResolvers<undefined>();
    const claimGate = Promise.withResolvers<undefined>();
    hoisted.claimLegacySshDataForAccount.mockImplementationOnce(() => {
      claimStarted.resolve(undefined);
      return claimGate.promise;
    });

    const ui = await renderWithProviders(createElement(Probe), { wrapper: AuthProvider });
    mounted.push(ui);
    await act(async () => {
      await claimStarted.promise;
    });
    const auth = captured;
    if (!auth) {
      throw new Error('auth context not captured');
    }

    await act(async () => {
      await auth.signOut();
    });
    hoisted.setAccountMetadata.mockClear();
    await act(async () => {
      claimGate.resolve(undefined);
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(captured?.utsUserId).toBeUndefined();
    expect(hoisted.metadata.has(ACTIVE_USER_ID_KEY)).toBe(false);
    expect(hoisted.setAccountMetadata).not.toHaveBeenCalled();
    expect(hoisted.setActiveSshAccountUserId).toHaveBeenLastCalledWith(null);
  });

  it('deletes the departing account’s SSH rows after sign-out teardown', async () => {
    const auth = await mount();
    hoisted.getActiveSshAccountUserId.mockReturnValue('user-departing');
    const events: string[] = [];
    hoisted.clearSshSessions.mockImplementationOnce(() => {
      events.push('teardown');
      return Promise.resolve();
    });
    hoisted.clearSshAccountData.mockImplementationOnce(() => {
      events.push('clear');
      return Promise.resolve();
    });

    await act(async () => {
      await auth.signOut();
    });

    expect(events).toEqual(['teardown', 'clear']);
    expect(hoisted.clearSshAccountData).toHaveBeenCalledWith('user-departing');
  });

  it('deletes the leaving account’s SSH rows when switching directly to another account', async () => {
    const auth = await mount();
    hoisted.getActiveSshAccountUserId.mockReturnValue('user-departing');

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.clearSshAccountData).toHaveBeenCalledWith('user-departing');
  });

  it('still deletes the departing account’s SSH rows when sign-out teardown rejects', async () => {
    const auth = await mount();
    hoisted.getActiveSshAccountUserId.mockReturnValue('user-departing');
    hoisted.clearSshSessions.mockRejectedValueOnce(new Error('native teardown failed'));

    await act(async () => {
      await auth.signOut();
    });

    expect(hoisted.clearSshAccountData).toHaveBeenCalledWith('user-departing');
  });

  it('still deletes the leaving account’s SSH rows when account-switch teardown rejects', async () => {
    const auth = await mount();
    hoisted.getActiveSshAccountUserId.mockReturnValue('user-departing');
    hoisted.clearSshSessions.mockRejectedValueOnce(new Error('native teardown failed'));

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });

    expect(hoisted.clearSshAccountData).toHaveBeenCalledWith('user-departing');
  });
});
