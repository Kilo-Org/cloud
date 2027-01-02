/* eslint-disable max-lines -- foreground AppState retry, guard and cleanup cases share one mounted harness. */
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { getActiveAccountUserId, setActiveAccountUserId } from '@/lib/auth/active-account-state';
import { SshSessionRuntime } from './ssh-session-runtime';

const state = vi.hoisted(() => ({
  auth: {
    utsUserId: 'user-a' as string | undefined,
    authEpoch: 1,
    isSigningOut: false,
  },
  rehydrateSshSessions: vi.fn(() =>
    Promise.resolve({ adopted: 0, closed: 0, orphans: 0, unmatched: 0 })
  ),
  sessionsRehydrated: true,
  startSshReconnectTriggers: vi.fn(() => () => undefined),
  startSshBackgroundSessions: vi.fn(() => () => undefined),
  appStateListener: null as ((state: string) => void) | null,
  appStateRemove: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
      state.appStateListener = listener;
      return { remove: state.appStateRemove };
    }),
  },
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => state.auth,
}));
vi.mock('@/lib/ssh/session/rehydrate', () => ({
  rehydrateSshSessions: state.rehydrateSshSessions,
}));
vi.mock('@/lib/ssh/session/session-store', () => ({
  sessionsRehydrated: () => state.sessionsRehydrated,
}));
vi.mock('@/lib/ssh/session/reconnect-triggers', () => ({
  startSshReconnectTriggers: state.startSshReconnectTriggers,
}));
vi.mock('@/lib/ssh/background', () => ({
  startSshBackgroundSessions: state.startSshBackgroundSessions,
}));

beforeEach(() => {
  vi.clearAllMocks();
  setActiveAccountUserId(null);
  state.auth = { utsUserId: 'user-a', authEpoch: 1, isSigningOut: false };
  state.sessionsRehydrated = true;
  state.appStateListener = null;
});

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.resolve();
  });
}

async function setAppState(listener: (state: string) => void, nextState: string): Promise<void> {
  await act(async () => {
    listener(nextState);
    await Promise.resolve();
  });
}

describe('SshSessionRuntime', () => {
  it('binds rehydration to the active account and auth epoch without overwriting the active account id', async () => {
    setActiveAccountUserId('user-canonical');
    const held: { renderer?: ReactTestRenderer } = {};
    await act(async () => {
      held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
      await Promise.resolve();
    });
    const renderer = held.renderer;
    if (renderer === undefined) {
      throw new Error('SshSessionRuntime did not mount');
    }

    try {
      // A render carrying a stale account id must not overwrite the canonical
      // account id owned by the auth boundary.
      expect(getActiveAccountUserId()).toBe('user-canonical');
      expect(state.rehydrateSshSessions).toHaveBeenCalledExactlyOnceWith({
        ownerUserId: 'user-a',
        authEpoch: 1,
      });

      // Account switch while the signed-in layout stays mounted re-runs
      // rehydration under the next account and epoch.
      state.auth = { utsUserId: 'user-b', authEpoch: 2, isSigningOut: false };
      await act(async () => {
        renderer.update(createElement(SshSessionRuntime));
        await Promise.resolve();
      });

      expect(getActiveAccountUserId()).toBe('user-canonical');
      expect(state.rehydrateSshSessions).toHaveBeenLastCalledWith({
        ownerUserId: 'user-b',
        authEpoch: 2,
      });
      expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('retries incomplete rehydration a bounded number of times', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4000);
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a pending rehydration retry on sign-out and account change', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        state.auth = { utsUserId: 'user-a', authEpoch: 1, isSigningOut: true };
        await act(async () => {
          renderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        expect(vi.getTimerCount()).toBe(0);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);

        state.sessionsRehydrated = false;
        state.auth = { utsUserId: 'user-b', authEpoch: 2, isSigningOut: false };
        await act(async () => {
          renderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(1);

        state.sessionsRehydrated = true;
        state.auth = { utsUserId: 'user-b', authEpoch: 3, isSigningOut: false };
        await act(async () => {
          renderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops late rehydration results and clears a pending retry on unmount', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const deferred = Promise.withResolvers<{
        adopted: number;
        closed: number;
        orphans: number;
        unmatched: number;
      }>();
      state.rehydrateSshSessions.mockReturnValueOnce(deferred.promise);
      const first: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        first.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const firstRenderer = first.renderer;
      if (firstRenderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        state.auth = { utsUserId: 'user-a', authEpoch: 1, isSigningOut: true };
        await act(async () => {
          firstRenderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        await act(async () => {
          deferred.resolve({ adopted: 0, closed: 0, orphans: 0, unmatched: 0 });
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        act(() => {
          firstRenderer.unmount();
        });
      }

      state.auth = { utsUserId: 'user-a', authEpoch: 1, isSigningOut: false };
      const second: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        second.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const secondRenderer = second.renderer;
      if (secondRenderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      act(() => {
        secondRenderer.unmount();
      });
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await Promise.resolve();
      });
      expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets the exhausted retry budget and rehydrates immediately on foreground activation', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        await advance(1000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        await advance(2000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
        await advance(4000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        await advance(60_000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);

        const listener = state.appStateListener;
        if (listener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        await setAppState(listener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(5);
        expect(vi.getTimerCount()).toBe(1);

        await advance(1000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(6);
        await advance(2000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(7);
        await advance(4000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(8);
        await advance(60_000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(8);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores non-active AppState changes and foreground events after rehydration', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        const listener = state.appStateListener;
        if (listener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        await advance(1000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        await advance(2000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
        await advance(4000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        await advance(60_000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);

        // Retries are exhausted and no timer is pending, so only the
        // nextState === 'active' guard prevents rehydration.
        await setAppState(listener, 'background');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);

        await setAppState(listener, 'inactive');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);

        state.sessionsRehydrated = true;
        await setAppState(listener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not overlap an immediate foreground rehydration with a pending retry or in-flight run', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        const listener = state.appStateListener;
        if (listener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        await advance(1000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(1);

        await setAppState(listener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(1);

        await advance(2000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }

    vi.useFakeTimers();
    try {
      vi.clearAllMocks();
      state.sessionsRehydrated = false;
      const deferred = Promise.withResolvers<{
        adopted: number;
        closed: number;
        orphans: number;
        unmatched: number;
      }>();
      state.rehydrateSshSessions.mockReturnValueOnce(deferred.promise);
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        const listener = state.appStateListener;
        if (listener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);

        await setAppState(listener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);

        await act(async () => {
          deferred.resolve({ adopted: 0, closed: 0, orphans: 0, unmatched: 0 });
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes the AppState subscription and ignores stale listeners on unmount and account switches', async () => {
    vi.useFakeTimers();
    try {
      state.sessionsRehydrated = false;
      const held: { renderer?: ReactTestRenderer } = {};
      await act(async () => {
        held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
        await Promise.resolve();
      });
      const renderer = held.renderer;
      if (renderer === undefined) {
        throw new Error('SshSessionRuntime did not mount');
      }
      try {
        const initialListener = state.appStateListener;
        if (initialListener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        state.auth = { utsUserId: 'user-b', authEpoch: 2, isSigningOut: false };
        await act(async () => {
          renderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        expect(state.appStateRemove).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        await setAppState(initialListener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);

        state.auth = { utsUserId: 'user-b', authEpoch: 2, isSigningOut: true };
        await act(async () => {
          renderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        expect(state.appStateRemove).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);

        const staleListener = state.appStateListener;
        if (staleListener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        await setAppState(staleListener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);

        state.auth = { utsUserId: 'user-b', authEpoch: 3, isSigningOut: false };
        await act(async () => {
          renderer.update(createElement(SshSessionRuntime));
          await Promise.resolve();
        });
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(1);
        await advance(1000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(4);
        await advance(2000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(5);
        await advance(4000);
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(6);
        // The retry budget is exhausted before unmount, so a stale listener
        // can only rehydrate if the cancellation guard is missing.
        expect(vi.getTimerCount()).toBe(0);
        const unmountListener = state.appStateListener;
        if (unmountListener === null) {
          throw new Error('SshSessionRuntime did not subscribe to AppState');
        }
        act(() => {
          renderer.unmount();
        });
        expect(state.appStateRemove).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
        await setAppState(unmountListener, 'active');
        expect(state.rehydrateSshSessions).toHaveBeenCalledTimes(6);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        act(() => {
          renderer.unmount();
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips rehydration while signing out or without a resolved account', async () => {
    state.auth = { utsUserId: 'user-a', authEpoch: 1, isSigningOut: true };
    const held: { renderer?: ReactTestRenderer } = {};
    await act(async () => {
      held.renderer = TestRenderer.create(createElement(SshSessionRuntime));
      await Promise.resolve();
    });
    const renderer = held.renderer;
    if (renderer === undefined) {
      throw new Error('SshSessionRuntime did not mount');
    }

    try {
      expect(state.rehydrateSshSessions).not.toHaveBeenCalled();

      state.auth = { utsUserId: undefined, authEpoch: 2, isSigningOut: false };
      await act(async () => {
        renderer.update(createElement(SshSessionRuntime));
        await Promise.resolve();
      });

      expect(state.rehydrateSshSessions).not.toHaveBeenCalled();
    } finally {
      act(() => {
        renderer.unmount();
      });
    }
  });
});
