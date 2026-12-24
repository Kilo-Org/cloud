/* eslint-disable max-lines -- the provider's sign-in/sign-out cleanup dependencies are mocked at its edges */
import { createElement } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { AuthProvider, useAuth } from './auth-context';
import { isSignOutActive, setSignOutActive } from '@/lib/auth/sign-out-state';
import { writeOrganizationSelection } from '@/lib/organization-selection-storage';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

const hoisted = vi.hoisted(() => {
  class ProtectedDataUnavailableError extends Error {}
  return {
    metadata: new Map<string, string>(),
    setAccountMetadata: vi.fn(),
    deleteAccountMetadata: vi.fn(),
    restoreMobileGrant: vi.fn(),
    persistMobileGrant: vi.fn(),
    publishMobileGrant: vi.fn(),
    retireMobileGrant: vi.fn(),
    setMobileGrantRefusedHandler: vi.fn(() => () => undefined),
    clearSshSessions: vi.fn(() => Promise.resolve(undefined)),
    setActiveSshAccountUserId: vi.fn(),
    flushLastPostHogEvent: vi.fn(() => Promise.resolve(undefined)),
    clearCacheScopeForSignOut: vi.fn(() => Promise.resolve(undefined)),
    clearToolSummaryTranslationsForSignOut: vi.fn(() => Promise.resolve(undefined)),
    clearToolSummaryTranslationMemoryForSignOut: vi.fn(() => Promise.resolve(undefined)),
    readCachedUserId: vi.fn((): string | null => 'user-a'),
    sessionScoped: {
      clearSessionScopedState: vi.fn(),
      clearSystemSearchIndexOnSignedOutLaunch: vi.fn(),
      waitForSessionScopedStateClears: vi.fn<() => Promise<void>>(() => Promise.resolve(undefined)),
    },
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
  resolveIncomingUrl: () => null,
}));
vi.mock('@/lib/glanceable/cleanup', () => ({ writeSignedOutSnapshotAndEnd: vi.fn() }));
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
vi.mock('@/lib/auth/session-scoped-state', () => hoisted.sessionScoped);
vi.mock('@/lib/native-launcher-surfaces', () => ({
  takeAccountIndependentLaunchUrl: () => null,
}));
vi.mock('@/lib/credits/use-store-credit-purchase', () => ({
  resetPurchaseErrorToastDedup: vi.fn(),
}));
vi.mock('@/lib/auth/blocked-account-state', () => ({
  setBlockedAccountExplanation: vi.fn(),
}));
vi.mock('@/lib/persist/read-cache', () => ({
  clearCacheScopeForSignOut: hoisted.clearCacheScopeForSignOut,
  readCachedUserId: hoisted.readCachedUserId,
}));
vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  clearToolSummaryTranslationsForSignOut: hoisted.clearToolSummaryTranslationsForSignOut,
}));
vi.mock('@/lib/tool-summary-translation/tool-summary-translation-runtime', () => ({
  clearToolSummaryTranslationMemoryForSignOut: hoisted.clearToolSummaryTranslationMemoryForSignOut,
}));
vi.mock('@/lib/session-attention', () => ({
  clearSessionAttentionForSignOut: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/pr-review/recent-prs', () => ({
  clearRecentPrs: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/pr-review/viewed-files', () => ({
  clearViewedFiles: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/ssh/session/teardown', () => ({
  clearSshSessions: hoisted.clearSshSessions,
}));
vi.mock('@/lib/ssh/session/owner', () => ({
  setActiveSshAccountUserId: hoisted.setActiveSshAccountUserId,
}));
vi.mock('@/lib/telemetry/controller', () => ({ clearTelemetryDecision: vi.fn() }));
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
  hoisted.restoreMobileGrant.mockResolvedValue(null);
  hoisted.persistMobileGrant.mockImplementation(
    async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
      await prepare?.();
    }
  );
  hoisted.retireMobileGrant.mockResolvedValue(undefined);
  hoisted.flushLastPostHogEvent.mockResolvedValue(undefined);
  hoisted.sessionScoped.waitForSessionScopedStateClears.mockResolvedValue(undefined);
  hoisted.clearCacheScopeForSignOut.mockReset().mockResolvedValue(undefined);
  hoisted.clearToolSummaryTranslationMemoryForSignOut.mockReset().mockResolvedValue(undefined);
  hoisted.clearToolSummaryTranslationsForSignOut.mockReset().mockResolvedValue(undefined);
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

describe('AuthProvider durable session-scoped clear awaiting', () => {
  it('waits for durable session-scoped clears before sign-out completes', async () => {
    const auth = await mount();
    const gate = Promise.withResolvers<undefined>();
    hoisted.sessionScoped.waitForSessionScopedStateClears.mockImplementationOnce(
      () => gate.promise
    );
    let settled = false;

    const signingOut = (async () => {
      await auth.signOut();
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(hoisted.sessionScoped.clearSessionScopedState).toHaveBeenCalledTimes(1);
      expect(hoisted.sessionScoped.waitForSessionScopedStateClears).toHaveBeenCalledTimes(1);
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
    hoisted.sessionScoped.waitForSessionScopedStateClears.mockImplementationOnce(async () => {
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
      expect(hoisted.sessionScoped.clearSessionScopedState).toHaveBeenCalledTimes(1);
      expect(hoisted.sessionScoped.waitForSessionScopedStateClears).toHaveBeenCalledTimes(1);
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
    expect(hoisted.sessionScoped.clearSessionScopedState.mock.invocationCallOrder[0]).toBeLessThan(
      hoisted.publishMobileGrant.mock.invocationCallOrder[0] ?? 0
    );
  });
});

describe('AuthProvider direct account-switch cache cleanup', () => {
  it.each(['read-cache-first', 'translations-first'] as const)(
    'awaits read-cache and gated translation cleanup before persisting and again in the bumped epoch before publishing (%s)',
    async releaseFirst => {
      const auth = await mount();
      const initialEpoch = currentAuthEpoch();
      const clearGates = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
      const memoryGates = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
      const diskGates = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
      const clearEpochs: number[] = [];
      const memoryEpochs: number[] = [];
      const diskEpochs: number[] = [];
      const events: string[] = [];
      let clearCall = 0;
      let memoryCall = 0;
      let diskCall = 0;
      let publishedEpoch: number | undefined = undefined;

      hoisted.readCachedUserId.mockReturnValue('user-a');
      hoisted.clearCacheScopeForSignOut.mockImplementation(async () => {
        const call = clearCall;
        clearCall += 1;
        clearEpochs.push(currentAuthEpoch());
        events.push(`clear-${call}`);
        await clearGates[call]?.promise;
      });
      hoisted.clearToolSummaryTranslationMemoryForSignOut.mockImplementation(async () => {
        const call = memoryCall;
        memoryCall += 1;
        memoryEpochs.push(currentAuthEpoch());
        events.push(`memory-${call}`);
        await memoryGates[call]?.promise;
      });
      hoisted.clearToolSummaryTranslationsForSignOut.mockImplementation(async () => {
        const call = diskCall;
        diskCall += 1;
        diskEpochs.push(currentAuthEpoch());
        events.push(`disk-${call}`);
        await diskGates[call]?.promise;
      });
      hoisted.persistMobileGrant.mockImplementationOnce(
        async (_session: unknown, _signal: unknown, prepare?: () => Promise<void>) => {
          await prepare?.();
          events.push('persisted');
        }
      );
      hoisted.publishMobileGrant.mockImplementationOnce((_session: unknown, epoch: number) => {
        publishedEpoch = epoch;
        events.push('published');
      });

      async function releaseGate(gate: PromiseWithResolvers<undefined> | undefined): Promise<void> {
        await act(async () => {
          gate?.resolve(undefined);
          // Drain every continuation the resolution unlocks so a missing await
          // lets persistence or publication advance before the assertion.
          await new Promise<void>(resolve => {
            setTimeout(() => {
              resolve();
            }, 0);
          });
        });
      }

      async function releaseFirstGate(phase: number): Promise<void> {
        await releaseGate(
          releaseFirst === 'read-cache-first' ? clearGates[phase] : diskGates[phase]
        );
      }

      async function releaseRemainingGate(phase: number): Promise<void> {
        await releaseGate(
          releaseFirst === 'read-cache-first' ? diskGates[phase] : clearGates[phase]
        );
      }

      let settled = false;
      const switching = (async () => {
        await auth.signInWithUtsSession(session, new AbortController().signal);
        settled = true;
      })();
      await vi.waitFor(() => {
        expect(hoisted.clearCacheScopeForSignOut).toHaveBeenCalledTimes(1);
        expect(memoryEpochs).toEqual([initialEpoch]);
      });
      // The memory reset settles dispatched writes before disk cleanup may start.
      expect(events).toEqual(['clear-0', 'memory-0']);
      expect(hoisted.clearToolSummaryTranslationsForSignOut).not.toHaveBeenCalled();
      expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
      expect(isSignOutActive()).toBe(true);

      await releaseGate(memoryGates[0]);
      await vi.waitFor(() => {
        expect(diskEpochs).toEqual([initialEpoch]);
      });
      expect(events).toEqual(['clear-0', 'memory-0', 'disk-0']);

      // Releasing either independent cleanup gate first must not let
      // persistence advance while the other is still pending.
      await releaseFirstGate(0);
      expect(events).toEqual(['clear-0', 'memory-0', 'disk-0']);
      expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
      expect(isSignOutActive()).toBe(true);
      expect(settled).toBe(false);

      await releaseRemainingGate(0);
      await vi.waitFor(() => {
        expect(events).toEqual([
          'clear-0',
          'memory-0',
          'disk-0',
          'persisted',
          'clear-1',
          'memory-1',
        ]);
      });
      // Persistence finished and the epoch was bumped before the second cleanup.
      expect(memoryEpochs).toEqual([initialEpoch, initialEpoch + 1]);
      expect(hoisted.clearCacheScopeForSignOut).toHaveBeenCalledTimes(2);
      expect(clearEpochs).toEqual([initialEpoch, initialEpoch + 1]);
      expect(hoisted.clearToolSummaryTranslationsForSignOut).toHaveBeenCalledTimes(1);
      expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
      expect(isSignOutActive()).toBe(true);
      expect(settled).toBe(false);
      expect(hoisted.clearCacheScopeForSignOut).toHaveBeenNthCalledWith(1, 'user-a');
      expect(hoisted.clearCacheScopeForSignOut).toHaveBeenNthCalledWith(2, 'user-a');

      await releaseGate(memoryGates[1]);
      await vi.waitFor(() => {
        expect(diskEpochs).toEqual([initialEpoch, initialEpoch + 1]);
      });
      expect(events).toEqual([
        'clear-0',
        'memory-0',
        'disk-0',
        'persisted',
        'clear-1',
        'memory-1',
        'disk-1',
      ]);
      expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
      expect(isSignOutActive()).toBe(true);
      expect(settled).toBe(false);

      // Either independent bumped-epoch gate settling first must not let
      // publication advance while the other is still pending.
      await releaseFirstGate(1);
      expect(events).toEqual([
        'clear-0',
        'memory-0',
        'disk-0',
        'persisted',
        'clear-1',
        'memory-1',
        'disk-1',
      ]);
      expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
      expect(isSignOutActive()).toBe(true);
      expect(settled).toBe(false);

      await releaseRemainingGate(1);
      await act(async () => {
        await switching;
      });
      expect(settled).toBe(true);
      expect(events).toEqual([
        'clear-0',
        'memory-0',
        'disk-0',
        'persisted',
        'clear-1',
        'memory-1',
        'disk-1',
        'published',
      ]);
      expect(memoryEpochs).toEqual([initialEpoch, publishedEpoch]);
      expect(diskEpochs).toEqual([initialEpoch, publishedEpoch]);
      expect(publishedEpoch).toBe(initialEpoch + 1);
      expect(hoisted.publishMobileGrant).toHaveBeenCalledExactlyOnceWith(session, initialEpoch + 1);
      expect(isSignOutActive()).toBe(false);
    }
  );

  it('still clears disk translations when the memory reset rejects on a direct switch and sign-out', async () => {
    const auth = await mount();
    hoisted.readCachedUserId.mockReturnValue('user-a');
    hoisted.clearToolSummaryTranslationMemoryForSignOut
      .mockRejectedValueOnce(new Error('reset subscriber failed'))
      .mockRejectedValueOnce(new Error('reset subscriber failed'));

    await act(async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    });
    expect(hoisted.clearToolSummaryTranslationsForSignOut).toHaveBeenCalledTimes(2);
    expect(hoisted.publishMobileGrant).toHaveBeenCalledTimes(1);
    expect(
      hoisted.clearToolSummaryTranslationMemoryForSignOut.mock.invocationCallOrder[0]
    ).toBeLessThan(hoisted.clearToolSummaryTranslationsForSignOut.mock.invocationCallOrder[0] ?? 0);
    expect(
      hoisted.clearToolSummaryTranslationMemoryForSignOut.mock.invocationCallOrder[1]
    ).toBeLessThan(hoisted.clearToolSummaryTranslationsForSignOut.mock.invocationCallOrder[1] ?? 0);

    vi.clearAllMocks();
    hoisted.clearToolSummaryTranslationMemoryForSignOut.mockRejectedValueOnce(
      new Error('reset subscriber failed')
    );
    await act(async () => {
      await auth.signOut();
    });
    expect(hoisted.clearToolSummaryTranslationsForSignOut).toHaveBeenCalledTimes(1);
  });

  it('does not publish or reopen admission when a newer transition bumps the epoch during the post-bump cleanup', async () => {
    const auth = await mount();
    hoisted.setActiveSshAccountUserId.mockClear();
    hoisted.publishMobileGrant.mockClear();
    hoisted.readCachedUserId.mockReturnValue('user-a');
    const postBumpClearStarted = Promise.withResolvers<undefined>();
    const postBumpClearGate = Promise.withResolvers<undefined>();
    let clearCall = 0;
    hoisted.clearCacheScopeForSignOut.mockImplementation(async () => {
      const call = clearCall;
      clearCall += 1;
      if (call === 1) {
        postBumpClearStarted.resolve(undefined);
        await postBumpClearGate.promise;
      }
    });

    let failure: unknown = undefined;
    const switching = (async () => {
      await auth.signInWithUtsSession(session, new AbortController().signal);
    })();
    await postBumpClearStarted.promise;
    expect(clearCall).toBe(2);
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();

    await act(async () => {
      // A superseding transition advances the epoch and owns the sign-out
      // fence while this sign-in is still draining the bumped-epoch cleanup.
      bumpAuthEpoch();
      setSignOutActive(true);
      postBumpClearGate.resolve(undefined);
      try {
        await switching;
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toMatchObject({ code: 'superseded' });
    expect(hoisted.publishMobileGrant).not.toHaveBeenCalled();
    expect(hoisted.setActiveSshAccountUserId).not.toHaveBeenCalled();
    expect(isSignOutActive()).toBe(true);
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
