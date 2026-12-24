import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';

import {
  _resetLockedSessionFollowsForTests,
  _setLockedSessionFollowsStoreForTests,
  clearLockedSessionFollows,
  clearLockedSessionFollowsForTerminalEnd,
  type LockedSessionFollow,
  queueLockedSessionFollowTransition,
  rememberLockedSessionFollows,
  takeLockedSessionFollows,
} from './locked-session-follows';
import { LOCKED_SESSION_FOLLOWS_KEY } from './widget-store';

const FOLLOW: LockedSessionFollow = {
  sessionId: 'session-1',
  userId: 'user-1',
  organizationId: 'org-1',
  approvalKey: 'a'.repeat(64),
};

let stored = new Map<string, string>();
let store: {
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
} = {
  getItemAsync: () => Promise.resolve(null),
  setItemAsync: () => Promise.resolve(),
};

beforeEach(() => {
  stored = new Map([[WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value]]);
  store = {
    getItemAsync: (key: string) => Promise.resolve(stored.get(key) ?? null),
    setItemAsync: (key: string, value: string) => {
      stored.set(key, value);
      return Promise.resolve();
    },
  };
  _resetLockedSessionFollowsForTests();
  _setLockedSessionFollowsStoreForTests(store);
});

afterEach(() => {
  _resetLockedSessionFollowsForTests();
});

describe('locked session follows', () => {
  it('keeps the follows one lock saved and consumes them once', async () => {
    await rememberLockedSessionFollows([FOLLOW]);

    await expect(takeLockedSessionFollows()).resolves.toEqual([FOLLOW]);
    expect(JSON.parse(stored.get(LOCKED_SESSION_FOLLOWS_KEY) ?? '{}')).toEqual({
      version: 1,
      follows: [],
    });
    await expect(takeLockedSessionFollows()).resolves.toEqual([]);
  });

  it('reads a saved record after a fresh process and consumes it', async () => {
    stored.set(LOCKED_SESSION_FOLLOWS_KEY, JSON.stringify({ version: 1, follows: [FOLLOW] }));
    _resetLockedSessionFollowsForTests();
    _setLockedSessionFollowsStoreForTests(store);

    await expect(takeLockedSessionFollows()).resolves.toEqual([FOLLOW]);
    await expect(takeLockedSessionFollows()).resolves.toEqual([]);
  });

  it('clears the saved follows when a terminal blank owns the account', async () => {
    await rememberLockedSessionFollows([FOLLOW]);

    await clearLockedSessionFollows();

    await expect(takeLockedSessionFollows()).resolves.toEqual([]);
  });

  it('reports an unreadable store so the caller can retry instead of dropping the follows', async () => {
    const failing = {
      getItemAsync: () => Promise.reject(new Error('keychain unavailable')),
      setItemAsync: () => Promise.resolve(),
    };
    _resetLockedSessionFollowsForTests();
    _setLockedSessionFollowsStoreForTests(failing);

    await expect(takeLockedSessionFollows()).resolves.toBeNull();
  });

  it('clears after an in-flight transition finishes instead of letting it save over the clear', async () => {
    await rememberLockedSessionFollows([FOLLOW]);
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const transition = queueLockedSessionFollowTransition(async () => {
      started.resolve(undefined);
      await release.promise;
      await rememberLockedSessionFollows([FOLLOW]);
    });
    await started.promise;

    const cleared = clearLockedSessionFollowsForTerminalEnd();
    release.resolve(undefined);
    await Promise.all([transition, cleared]);

    await expect(takeLockedSessionFollows()).resolves.toEqual([]);
    expect(JSON.parse(stored.get(LOCKED_SESSION_FOLLOWS_KEY) ?? '{}')).toEqual({
      version: 1,
      follows: [],
    });
  });
});
