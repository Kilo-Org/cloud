import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type GatedReadStore, WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { APP_UNLOCK_ENABLED_KEY } from '@/lib/storage-keys';

import {
  _setAppUnlockPreferenceStoreForTests,
  readAppUnlockPreference,
} from './app-unlock-preference';

const PREFERENCE = APP_UNLOCK_ENABLED_KEY;
const MARKER = WIDGET_STORE_CLASS_MARKER;

let stored = new Map<string, string>();

function store(): GatedReadStore {
  return {
    getItemAsync: async key => {
      await Promise.resolve();
      return stored.get(key) ?? null;
    },
  };
}

beforeEach(() => {
  stored = new Map();
  _setAppUnlockPreferenceStoreForTests(store());
});

afterEach(() => {
  _setAppUnlockPreferenceStoreForTests(null);
});

describe('readAppUnlockPreference', () => {
  it('reports enabled when the stored value is enabled', async () => {
    stored.set(PREFERENCE, 'enabled');

    await expect(readAppUnlockPreference()).resolves.toBe('enabled');
  });

  it('reports disabled when the stored value is disabled', async () => {
    stored.set(PREFERENCE, 'disabled');

    await expect(readAppUnlockPreference()).resolves.toBe('disabled');
  });

  it('reports disabled for an absent value once the widget marker covers it', async () => {
    stored.set(MARKER.key, MARKER.value);

    await expect(readAppUnlockPreference()).resolves.toBe('disabled');
  });

  it('reports unreadable when an absent value has no marker proof', async () => {
    await expect(readAppUnlockPreference()).resolves.toBe('unreadable');
  });

  it('reports unreadable when only an earlier marker is stored', async () => {
    stored.set(MARKER.key, 'after-first-unlock');

    await expect(readAppUnlockPreference()).resolves.toBe('unreadable');
  });

  it('reports unreadable when the keychain read rejects', async () => {
    _setAppUnlockPreferenceStoreForTests({
      getItemAsync: async () => {
        await Promise.resolve();
        throw new Error('keychain unavailable');
      },
    });

    await expect(readAppUnlockPreference()).resolves.toBe('unreadable');
  });
});
