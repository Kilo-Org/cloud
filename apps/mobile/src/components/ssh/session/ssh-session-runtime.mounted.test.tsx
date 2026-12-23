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
  setActiveSshAccountUserId: vi.fn(),
  startSshReconnectTriggers: vi.fn(() => () => undefined),
  startSshBackgroundSessions: vi.fn(() => () => undefined),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => state.auth,
}));
vi.mock('@/lib/ssh/session/rehydrate', () => ({
  rehydrateSshSessions: state.rehydrateSshSessions,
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
