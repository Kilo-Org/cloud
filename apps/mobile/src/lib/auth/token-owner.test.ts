import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    store.delete(key);
  }),
}));

/* eslint-disable import/first */
import * as SecureStore from 'expo-secure-store';
import { AUTH_TOKEN_KEY } from '@/lib/storage-keys';
import { bumpAuthEpoch } from './auth-epoch';
import {
  clearActiveToken,
  type ActiveTokenSnapshot,
  getActiveToken,
  getActiveTokenSnapshot,
  getAuthTokenForRequest,
  publishActiveTokenExpiry,
  setActiveToken,
  setSignOutTeardownActive,
} from './token-owner';
/* eslint-enable import/first */

function currentSnapshot(): ActiveTokenSnapshot {
  const snapshot = getActiveTokenSnapshot();
  if (!snapshot) {
    throw new Error('expected an active token snapshot');
  }
  return snapshot;
}

describe('token-owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    clearActiveToken();
    setSignOutTeardownActive(false);
  });

  it('returns null when no token is held', () => {
    expect(getActiveToken()).toBeNull();
  });

  it('returns the held token and expiry while the epoch is current', () => {
    setActiveToken('token-a', 1234);
    expect(getActiveToken()).toEqual({ token: 'token-a', expiresAtMs: 1234 });
  });

  it('returns null when the epoch moved after setActiveToken', () => {
    setActiveToken('token-a', 1234);
    bumpAuthEpoch();
    expect(getActiveToken()).toBeNull();
  });

  it('clearActiveToken clears the held token', () => {
    setActiveToken('token-a', 1234);
    clearActiveToken();
    expect(getActiveToken()).toBeNull();
  });

  describe('getAuthTokenForRequest', () => {
    it('never sends a stored legacy credential', async () => {
      store.set(AUTH_TOKEN_KEY, 'stored-token');
      setActiveToken('mem-token', 1234);
      await expect(getAuthTokenForRequest()).resolves.toBeNull();
      expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    });
  });

  describe('publishActiveTokenExpiry', () => {
    it('stores the resolved expiry in the current owner', () => {
      setActiveToken('token-a', null);
      publishActiveTokenExpiry(currentSnapshot(), { kind: 'known', atMs: 1234 });
      expect(getActiveToken()).toEqual({ token: 'token-a', expiresAtMs: 1234 });
    });

    it('does not overwrite a newer owner that holds a different token', () => {
      setActiveToken('token-a', null);
      const snapshot = currentSnapshot();
      setActiveToken('token-b', 5678);
      publishActiveTokenExpiry(snapshot, { kind: 'known', atMs: 1234 });
      expect(getActiveToken()).toEqual({ token: 'token-b', expiresAtMs: 5678 });
    });

    it('does not replace a resolved expiry with a stale read of the same token', () => {
      setActiveToken('token-a', null);
      const snapshot = currentSnapshot();
      // A sign-in publishes the same token with its known expiry while a cold
      // read that started earlier is still in flight.
      setActiveToken('token-a', 5678);
      publishActiveTokenExpiry(snapshot, { kind: 'absent' });
      expect(getActiveToken()).toEqual({ token: 'token-a', expiresAtMs: 5678 });
    });

    it('does nothing when no owner is held', () => {
      publishActiveTokenExpiry(
        { token: 'token-a', expiry: { kind: 'unknown' }, epoch: 0 },
        { kind: 'known', atMs: 1234 }
      );
      expect(getActiveToken()).toBeNull();
    });

    it('does nothing when the epoch moved', () => {
      setActiveToken('token-a', null);
      const snapshot = currentSnapshot();
      bumpAuthEpoch();
      publishActiveTokenExpiry(snapshot, { kind: 'known', atMs: 1234 });
      expect(getActiveToken()).toBeNull();
    });
  });
});
