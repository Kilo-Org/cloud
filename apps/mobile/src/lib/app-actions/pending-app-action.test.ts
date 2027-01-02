import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveAccountUserId } from '@/lib/auth/active-account-state';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { type AppActionRequest } from './app-action-contract';
import {
  getPendingAppAction,
  setPendingAppAction,
  subscribePendingAppAction,
  takePendingAppAction,
} from './pending-app-action';

const OPEN_NEEDS_INPUT: AppActionRequest = { action: 'OpenNeedsInput' };
const OPEN_SESSION: AppActionRequest = { action: 'OpenSession', sessionId: 'ses_1' };

function resetAuthAndSlot(): void {
  setSignOutActive(false);
  setActiveAccountUserId(null);
  takePendingAppAction();
}

beforeEach(() => {
  resetAuthAndSlot();
});

afterEach(() => {
  resetAuthAndSlot();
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

  it('refuses to park requests while sign-out is active', () => {
    setSignOutActive(true);
    expect(setPendingAppAction(OPEN_SESSION)).toBe(false);
    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();
  });

  it('clears a parked request eagerly on sign-out and notifies subscribers', () => {
    setPendingAppAction(OPEN_SESSION);
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribePendingAppAction(listener);
    setSignOutActive(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();
    unsubscribe();
  });

  it('clears a parked request on an auth-epoch bump', () => {
    setPendingAppAction(OPEN_SESSION);
    bumpAuthEpoch();
    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();
  });

  it('clears a parked request on a direct account switch', () => {
    setActiveAccountUserId('user_1');
    setPendingAppAction(OPEN_SESSION);
    setActiveAccountUserId('user_2');
    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();
  });

  it('binds a cold-launch request to the restored account and drops it later', () => {
    setPendingAppAction(OPEN_SESSION);
    setActiveAccountUserId('user_1');
    expect(getPendingAppAction()).toEqual(OPEN_SESSION);

    setActiveAccountUserId('user_2');
    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();

    setActiveAccountUserId('user_2');
    setPendingAppAction(OPEN_NEEDS_INPUT);
    setSignOutActive(true);
    expect(getPendingAppAction()).toBeNull();
  });

  it('clears a cold-launch request when auth settles signed out', () => {
    setPendingAppAction(OPEN_SESSION);
    setSignOutActive(true);
    expect(getPendingAppAction()).toBeNull();
    expect(takePendingAppAction()).toBeNull();
  });
});
