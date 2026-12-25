import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ArtifactMirrorSyncMount,
  MIRROR_BURST_SETTLE_MS,
} from '@/lib/artifacts/artifact-mirror-sync-mount';
import { act, TestRenderer } from '@/test/renderer';

// The mount reads three process-wide inputs: the auth session, the resolved
// user id, and `AppState`. All three are stand-ins here, so a mounted render
// drives the real effect without a device. The interval is the engine's value:
// `artifact-mirror-sync-mount.test.ts` pins the policy against the real
// constant, and this suite drives the mount's behaviour with the same number.
const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    count: () => listeners.size,
    emit: (state: string): void => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    register: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    reset: () => {
      listeners.clear();
    },
  };
});

const clock = vi.hoisted(() => ({ now: 0 }));

const auth = vi.hoisted(() => ({
  value: {
    authEpoch: 0,
    isLoading: false,
    isSigningOut: false,
    hasSession: true,
    token: 'token-1' as string | undefined,
  },
}));

const user = vi.hoisted(() => ({
  value: {
    isError: false,
    isLoading: false,
    userId: 'user-1' as string | undefined,
  },
}));

const unlock = vi.hoisted(() => ({
  value: {
    enabled: false,
    status: 'unlocked' as 'preference-loading' | 'locked' | 'unlocked',
  },
}));

const mocks = vi.hoisted(() => ({
  BACKGROUND_LOCK_MS: 300_000,
  MIRROR_SYNC_MIN_INTERVAL_MS: 5 * 60 * 1000,
  registerArtifactsProviderDomain: vi.fn(),
  setArtifactsProviderLock: vi.fn(),
  setArtifactsProviderVisible: vi.fn(),
  syncArtifactMirror: vi.fn(),
}));

vi.mock('react-native', () => ({ AppState: { addEventListener: appState.register } }));
vi.mock('@/lib/artifacts/artifact-mirror-sync', () => ({
  MIRROR_SYNC_MIN_INTERVAL_MS: mocks.MIRROR_SYNC_MIN_INTERVAL_MS,
  syncArtifactMirror: mocks.syncArtifactMirror,
}));
vi.mock('@/lib/artifacts/artifact-provider-native', () => ({
  registerArtifactsProviderDomain: mocks.registerArtifactsProviderDomain,
  setArtifactsProviderLock: mocks.setArtifactsProviderLock,
  setArtifactsProviderVisible: mocks.setArtifactsProviderVisible,
}));
vi.mock('@/lib/app-unlock-context', () => ({
  BACKGROUND_LOCK_MS: mocks.BACKGROUND_LOCK_MS,
  useAppUnlock: () => unlock.value,
}));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => auth.value }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({ useCurrentUserId: () => user.value }));

/** Mount time the policy's window is measured from. */
const MOUNT_TIME = 1_700_000_000_000;

/** Named so a renderer held across the `act` boundary reads as an owned contract. */
type PendingRendererRef = { current: TestRenderer.ReactTestRenderer | undefined };

const mounted: TestRenderer.ReactTestRenderer[] = [];

async function mount(): Promise<void> {
  const ref: PendingRendererRef = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(ArtifactMirrorSyncMount));
    await Promise.resolve();
  });
  // The mount's first run waits for the launch burst to settle
  // (`MIRROR_BURST_SETTLE_MS`); advancing the clock past that edge is what
  // a launch does once the tree is up and its own requests have gone out.
  await act(async () => {
    vi.advanceTimersByTime(MIRROR_BURST_SETTLE_MS);
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('ArtifactMirrorSyncMount did not mount');
  }
  mounted.push(renderer);
}

function unmountAll(): void {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
}

function currentRenderer(): TestRenderer.ReactTestRenderer {
  const renderer = mounted.at(-1);
  if (!renderer) {
    throw new Error('ArtifactMirrorSyncMount is not mounted');
  }
  return renderer;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  clock.now = MOUNT_TIME;
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  appState.reset();
  auth.value = {
    authEpoch: 0,
    isLoading: false,
    isSigningOut: false,
    hasSession: true,
    token: 'token-1',
  };
  user.value = { isError: false, isLoading: false, userId: 'user-1' };
  unlock.value = { enabled: false, status: 'unlocked' };
});

afterEach(() => {
  unmountAll();
  appState.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ArtifactMirrorSyncMount', () => {
  it('forces one run and registers the provider domain for a signed-in user', async () => {
    await mount();

    expect(mocks.syncArtifactMirror).toHaveBeenCalledTimes(1);
    expect(mocks.syncArtifactMirror).toHaveBeenCalledWith({ force: true });
    expect(mocks.registerArtifactsProviderDomain).toHaveBeenCalledTimes(1);
  });

  it('waits for the resolved user instead of running as no-user', async () => {
    user.value = { isError: false, isLoading: true, userId: undefined };

    await mount();

    expect(mocks.syncArtifactMirror).not.toHaveBeenCalled();
    // The mirror sync listener stays unregistered until the signed-in scope
    // resolves; the lock bridge still follows foreground transitions.
    expect(appState.count()).toBe(1);
  });

  it('does not run while sign-out is in progress', async () => {
    auth.value = {
      authEpoch: 0,
      isLoading: false,
      isSigningOut: true,
      hasSession: true,
      token: 'token-1',
    };

    await mount();

    expect(mocks.syncArtifactMirror).not.toHaveBeenCalled();
    expect(mocks.registerArtifactsProviderDomain).not.toHaveBeenCalled();
  });

  it('re-runs on a foreground regain only after the interval, past the burst', async () => {
    await mount();

    await act(() => {
      appState.emit('background');
      appState.emit('active');
    });
    expect(mocks.syncArtifactMirror).toHaveBeenCalledTimes(1);

    clock.now = MOUNT_TIME + mocks.MIRROR_SYNC_MIN_INTERVAL_MS - 1;
    await act(() => {
      appState.emit('active');
    });
    expect(mocks.syncArtifactMirror).toHaveBeenCalledTimes(1);

    clock.now = MOUNT_TIME + mocks.MIRROR_SYNC_MIN_INTERVAL_MS;
    await act(async () => {
      appState.emit('active');
      await Promise.resolve();
    });
    // The transition is accepted, but the run waits out the transition's own
    // request burst so the mirror's session-list read does not join the app's
    // foreground refresh (device check p2).
    expect(mocks.syncArtifactMirror).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(MIRROR_BURST_SETTLE_MS);
      await Promise.resolve();
    });
    expect(mocks.syncArtifactMirror).toHaveBeenCalledTimes(2);
    // Not forced: the engine's persisted `lastRunAt` stays the authority.
    expect(mocks.syncArtifactMirror).toHaveBeenLastCalledWith();
  });

  it('drops a scheduled foreground run when the app leaves the foreground', async () => {
    await mount();

    clock.now = MOUNT_TIME + mocks.MIRROR_SYNC_MIN_INTERVAL_MS;
    await act(() => {
      appState.emit('active');
      appState.emit('background');
    });

    await act(async () => {
      vi.advanceTimersByTime(MIRROR_BURST_SETTLE_MS);
      await Promise.resolve();
    });

    // The trigger is foreground-only: a run scheduled by a regain that ended
    // before the burst settled never starts.
    expect(mocks.syncArtifactMirror).toHaveBeenCalledTimes(1);
  });

  it('stops listening on unmount', async () => {
    await mount();
    expect(appState.count()).toBe(2);

    unmountAll();

    expect(appState.count()).toBe(0);
  });

  it('mirrors the settled lock terms and unlocked visibility to the provider', async () => {
    unlock.value = { enabled: true, status: 'unlocked' };

    await mount();

    expect(mocks.setArtifactsProviderVisible).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.setArtifactsProviderLock).toHaveBeenCalledExactlyOnceWith(
      true,
      mocks.BACKGROUND_LOCK_MS
    );
  });

  it('does not push lock terms while the preference is loading', async () => {
    unlock.value = { enabled: false, status: 'preference-loading' };

    await mount();

    // Hiding is always safe while preferences load, but pushing the default
    // `enabled: false` would overwrite a persisted enabled lock.
    expect(mocks.setArtifactsProviderVisible).toHaveBeenCalledExactlyOnceWith(false);
    expect(mocks.setArtifactsProviderLock).not.toHaveBeenCalled();
  });

  it('follows lock status transitions into and out of the unlock screen', async () => {
    unlock.value = { enabled: true, status: 'locked' };
    await mount();
    expect(mocks.setArtifactsProviderVisible).toHaveBeenLastCalledWith(false);

    await act(() => {
      unlock.value = { enabled: true, status: 'unlocked' };
      // Re-rendering the same component picks up the new provider status.
      currentRenderer().update(createElement(ArtifactMirrorSyncMount));
    });
    expect(mocks.setArtifactsProviderVisible).toHaveBeenLastCalledWith(true);

    await act(() => {
      unlock.value = { enabled: true, status: 'locked' };
      currentRenderer().update(createElement(ArtifactMirrorSyncMount));
    });
    expect(mocks.setArtifactsProviderVisible).toHaveBeenLastCalledWith(false);
  });

  it('pushes lock terms once the preference settles even if enabled is unchanged', async () => {
    unlock.value = { enabled: true, status: 'preference-loading' };
    await mount();
    expect(mocks.setArtifactsProviderLock).not.toHaveBeenCalled();

    await act(() => {
      unlock.value = { enabled: true, status: 'unlocked' };
      currentRenderer().update(createElement(ArtifactMirrorSyncMount));
    });
    expect(mocks.setArtifactsProviderLock).toHaveBeenCalledExactlyOnceWith(
      true,
      mocks.BACKGROUND_LOCK_MS
    );
  });

  it('re-pushes visibility on every foreground transition', async () => {
    unlock.value = { enabled: true, status: 'unlocked' };
    await mount();
    mocks.setArtifactsProviderVisible.mockClear();

    await act(async () => {
      appState.emit('active');
      await Promise.resolve();
    });

    expect(mocks.setArtifactsProviderVisible).toHaveBeenCalledExactlyOnceWith(true);
  });
});
