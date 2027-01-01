import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  beginAuthenticatedOwner,
  confirmAuthenticatedOwner,
  getAuthenticatedOwner,
  markRestoredAuthenticatedOwner,
} from '@/lib/context-scope';

import { type AppActionRequest } from './app-action-contract';
import {
  capturePendingAppActionScope,
  clearPendingAppAction,
  getPendingAppAction,
  setPendingAppAction,
  subscribePendingAppAction,
  takePendingAppAction,
} from './pending-app-action';

const OPEN_NEEDS_INPUT: AppActionRequest = { action: 'OpenNeedsInput' };
const OPEN_SESSION: AppActionRequest = { action: 'OpenSession', sessionId: 'ses_1' };
const START_AGENT: AppActionRequest = { action: 'StartAgent', prompt: 'fix the build' };

function resetAuthScope(): void {
  setSignOutActive(false);
  bumpAuthEpoch();
  beginAuthenticatedOwner();
}

beforeEach(() => {
  resetAuthScope();
  clearPendingAppAction();
});

afterEach(() => {
  resetAuthScope();
  clearPendingAppAction();
});

describe('pending app action store', () => {
  it('starts empty and peeks without consuming', () => {
    expect(getPendingAppAction()).toBeNull();
    setPendingAppAction(OPEN_NEEDS_INPUT);
    expect(getPendingAppAction()).toEqual(OPEN_NEEDS_INPUT);
    expect(getPendingAppAction()).toEqual(OPEN_NEEDS_INPUT);
  });

  it('takes the request exactly once', () => {
    setPendingAppAction(OPEN_SESSION);
    expect(takePendingAppAction()).toEqual(OPEN_SESSION);
    expect(takePendingAppAction()).toBeNull();
    expect(getPendingAppAction()).toBeNull();
  });

  it('replaces the slot when a newer request arrives', () => {
    setPendingAppAction(OPEN_NEEDS_INPUT);
    setPendingAppAction(OPEN_SESSION);
    expect(takePendingAppAction()).toEqual(OPEN_SESSION);
  });

  it('notifies subscribers on set and on take, and stops after unsubscribe', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribePendingAppAction(listener);
    setPendingAppAction(OPEN_NEEDS_INPUT);
    expect(listener).toHaveBeenCalledTimes(1);
    takePendingAppAction();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    setPendingAppAction(OPEN_SESSION);
    takePendingAppAction();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('does not notify when there is nothing to take', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribePendingAppAction(listener);
    expect(takePendingAppAction()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('refuses to park while sign-out is active', () => {
    setSignOutActive(true);
    setPendingAppAction(START_AGENT);
    expect(getPendingAppAction()).toBeNull();
  });

  it('clears a parked action when sign-out begins', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribePendingAppAction(listener);
    setPendingAppAction(OPEN_SESSION);
    listener.mockClear();

    setSignOutActive(true);

    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('clears a parked action when the auth epoch moves or the owner changes', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribePendingAppAction(listener);

    setPendingAppAction(OPEN_NEEDS_INPUT);
    listener.mockClear();
    bumpAuthEpoch();
    expect(getPendingAppAction()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);

    beginAuthenticatedOwner();
    setPendingAppAction(OPEN_SESSION);
    listener.mockClear();
    beginAuthenticatedOwner();
    expect(getPendingAppAction()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('keeps a cold-start action across owner confirmation with a stable snapshot', () => {
    setPendingAppAction(START_AGENT);
    expect(getPendingAppAction()).toBe(START_AGENT);

    markRestoredAuthenticatedOwner();
    expect(getPendingAppAction()).toBe(START_AGENT);

    const restored = getAuthenticatedOwner();
    expect(confirmAuthenticatedOwner(restored, 'user-a')).toBe(true);
    expect(getPendingAppAction()).toBe(START_AGENT);
    expect(takePendingAppAction()).toBe(START_AGENT);
  });

  it('ignores a stale captured scope without touching a newer slot', () => {
    const staleScope = capturePendingAppActionScope();
    setPendingAppAction(OPEN_NEEDS_INPUT);

    bumpAuthEpoch();
    beginAuthenticatedOwner();
    setPendingAppAction(OPEN_SESSION);

    setPendingAppAction(START_AGENT, staleScope);

    expect(getPendingAppAction()).toBe(OPEN_SESSION);
  });
});
