import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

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
  setActiveSshAccountUserId: vi.fn(),
  startSshReconnectTriggers: vi.fn(() => () => undefined),
  startSshBackgroundSessions: vi.fn(() => () => undefined),
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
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
vi.mock('@/lib/ssh/session/owner', () => ({
  setActiveSshAccountUserId: state.setActiveSshAccountUserId,
}));
vi.mock('@/lib/ssh/session/reconnect-triggers', () => ({
  startSshReconnectTriggers: state.startSshReconnectTriggers,
}));
vi.mock('@/lib/ssh/background', () => ({
  startSshBackgroundSessions: state.startSshBackgroundSessions,
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.auth = { utsUserId: 'user-a', authEpoch: 1, isSigningOut: false };
  state.sessionsRehydrated = true;
});

describe('SshSessionRuntime', () => {
  it('binds rehydration to the active account and auth epoch', async () => {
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
      expect(state.setActiveSshAccountUserId).toHaveBeenCalledWith('user-a');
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

      expect(state.setActiveSshAccountUserId).toHaveBeenLastCalledWith('user-b');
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
