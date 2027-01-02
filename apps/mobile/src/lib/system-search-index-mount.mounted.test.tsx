/* eslint-disable require-await -- the mocks settle without awaiting because they resolve immediately */
import { QueryClient } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { storedSessionSearchDocument } from '@/lib/system-search-entries';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The provider is the lock's only source of truth; this suite moves its status
// the way a cold start, a background return and a successful unlock do, and its
// switch the way Preferences does.
const unlock = vi.hoisted(() => ({
  status: 'unlocked' as 'locked' | 'preference-loading' | 'unlocked',
  enabled: false,
  intervalMs: 1_234,
  useAppUnlock: () => ({ status: unlock.status, enabled: unlock.enabled }),
}));

vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: unlock.useAppUnlock,
  BACKGROUND_LOCK_MS: unlock.intervalMs,
}));

const nativeSearch = vi.hoisted(() => ({
  applySystemSearchUpdate: vi.fn(async () => undefined),
  clearSystemSearchIndex: vi.fn(async () => undefined),
  indexedSystemSearchFingerprints: vi.fn<() => Promise<Record<string, string>>>(async () => ({})),
}));

vi.mock('@/lib/native-system-search', () => ({
  isSystemSearchAvailable: true,
  applySystemSearchUpdate: nativeSearch.applySystemSearchUpdate,
  clearSystemSearchIndex: nativeSearch.clearSystemSearchIndex,
  indexedSystemSearchFingerprints: nativeSearch.indexedSystemSearchFingerprints,
}));

const nativeBridge = vi.hoisted(() => ({
  replaceNativeSessionCatalog: vi.fn<(entries: readonly { id: string }[]) => Promise<boolean>>(),
  clearNativeSessionCatalog: vi.fn<() => Promise<boolean>>(),
  setNativeSessionCatalogLock: vi.fn<() => void>(),
  setNativeSessionCatalogVisible: vi.fn<() => void>(),
}));

vi.mock('@/lib/app-actions/native-bridge', () => nativeBridge);

const telemetry = vi.hoisted(() => ({
  captureTelemetry: vi.fn(),
  addTelemetryBreadcrumb: vi.fn(),
}));
vi.mock('@/lib/telemetry/error-sink', () => telemetry);

// The recents reader is the collector's one storage read.
vi.mock('expo-secure-store', () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

// The recents reader reads the encrypted KV store, which has no native chain
// in the node test environment.
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: async () => null,
  setItem: async () => undefined,
  clearScope: async () => undefined,
}));

const appState = vi.hoisted(() => ({
  listeners: [] as ((state: string) => void)[],
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listeners.push(listener);
      return { remove: () => undefined };
    },
  },
}));

const hoisted = vi.hoisted(() => ({ queryClient: null as unknown }));

// The mount reads the app's one client at call time, so the fake is created
// once for the whole suite and handed back through the module factory.
vi.mock('@/lib/query-client', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  hoisted.queryClient ??= new Client();
  return { queryClient: hoisted.queryClient };
});

function client(): QueryClient {
  if (hoisted.queryClient === null) {
    hoisted.queryClient = new QueryClient();
  }
  return hoisted.queryClient as QueryClient;
}

const SESSION_LIST_KEY = [
  ['cliSessionsV2', 'list'],
  { type: 'infinite', input: { organizationId: null } },
];

const ORG_SESSION_LIST_KEY = [
  ['cliSessionsV2', 'list'],
  { type: 'infinite', input: { organizationId: 'org-1' } },
];

const ORGANIZATIONS_KEY = [['organizations', 'list'], { type: 'query' }];

function seedSession(title: string): void {
  client().setQueryData(SESSION_LIST_KEY, {
    pages: [
      {
        cliSessions: [
          {
            session_id: 'sess-1',
            title,
            organization_id: null,
            git_branch: null,
            updated_at: new Date().toISOString(),
          },
        ],
        nextCursor: null,
      },
    ],
  });
}

type Mounted = {
  update: (status: 'locked' | 'preference-loading' | 'unlocked') => Promise<void>;
  setLock: (enabled: boolean) => Promise<void>;
  unmount: () => void;
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

/**
 * Mounts a fresh copy of the module graph, so the lock state starts from its
 * process default instead of the previous case's status.
 */
async function mountSync(): Promise<Mounted> {
  vi.resetModules();
  const { SystemSearchIndexMount } = await import('@/lib/system-search-index-mount');
  const { setAppLockStatus } = await import('@/lib/app-lock-state');
  // The provider publishes its status synchronously before React's effect flush.
  setAppLockStatus(unlock.status);
  const tree = (): ReactElement => createElement(SystemSearchIndexMount);
  act(() => {
    renderer = TestRenderer.create(tree());
  });
  await act(async () => {
    // The sync awaits its own run queue on the unlock edge.
    await Promise.resolve();
  });
  const rerender = async (): Promise<void> => {
    await act(async () => {
      renderer?.update(tree());
      await Promise.resolve();
    });
  };
  return {
    update: async status => {
      unlock.status = status;
      await act(async () => {
        setAppLockStatus(status);
        renderer?.update(tree());
        await Promise.resolve();
      });
    },
    setLock: async enabled => {
      unlock.enabled = enabled;
      await rerender();
    },
    unmount: () => {
      act(() => {
        renderer?.unmount();
      });
      renderer = undefined;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  unlock.status = 'unlocked';
  unlock.enabled = false;
  appState.listeners.length = 0;
  client().clear();
  nativeSearch.clearSystemSearchIndex.mockResolvedValue(undefined);
  nativeBridge.replaceNativeSessionCatalog.mockResolvedValue(true);
  nativeBridge.clearNativeSessionCatalog.mockResolvedValue(true);
  renderer = undefined;
});

describe('the App Intents catalog and the privacy lock', () => {
  it('publishes the account’s titles once the app is known to be unlocked', async () => {
    seedSession('Fix login bug');

    const mounted = await mountSync();

    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    mounted.unmount();
  });

  it('leaves the stored titles alone on a launch with no cached session rows', async () => {
    // A cold launch runs the sync before the stored history answers, and a
    // rename runs it again while the list entry is gone and its first page is
    // refetching. Neither may replace the device's catalog with the nothing it
    // saw: a saved shortcut resolves its session against what is stored.
    const mounted = await mountSync();

    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();
    expect(nativeBridge.clearNativeSessionCatalog).not.toHaveBeenCalled();

    // The foreground event is the retry that runs once the list has loaded.
    seedSession('Fix login bug');
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });

    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    mounted.unmount();
  });

  it('clears the stored titles when the settled session read is empty', async () => {
    // The list answered and holds no rows, so an empty catalog is the truth.
    client().setQueryData(SESSION_LIST_KEY, {
      pages: [{ cliSessions: [], nextCursor: null }],
    });

    const mounted = await mountSync();

    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledExactlyOnceWith([]);
    mounted.unmount();
  });

  it('publishes nothing while the launch is still reading the lock preference', async () => {
    seedSession('Fix login bug');
    unlock.status = 'preference-loading';

    const mounted = await mountSync();

    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();
    // The lock surface already covers the app during that read, so the titles
    // the previous process persisted stay hidden for its length — hidden, not
    // wiped, because a launch the system starts for an App Intent still has to
    // be able to resolve a session a saved shortcut names.
    expect(nativeBridge.setNativeSessionCatalogVisible).toHaveBeenLastCalledWith(false);
    expect(nativeBridge.clearNativeSessionCatalog).not.toHaveBeenCalled();
    // The stored switch is the last launch's answer, and the store checks it
    // before the visibility above: writing this process's unread `false` here
    // would open the titles the visibility flag just closed.
    expect(nativeBridge.setNativeSessionCatalogLock).not.toHaveBeenCalled();

    // The unlock edge is the retry for a publish the gate refused.
    await mounted.update('unlocked');

    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    expect(nativeBridge.setNativeSessionCatalogVisible).toHaveBeenLastCalledWith(true);
    expect(nativeBridge.setNativeSessionCatalogLock).toHaveBeenCalledWith(false, 1_234);
    mounted.unmount();
  });

  it('hides the titles when the lock closes and refuses to republish them', async () => {
    seedSession('Fix login bug');
    const mounted = await mountSync();
    nativeBridge.replaceNativeSessionCatalog.mockClear();

    // The app goes to the background past the lock interval: the provider
    // publishes `locked`, and the mount follows it.
    await mounted.update('locked');

    expect(nativeBridge.setNativeSessionCatalogVisible).toHaveBeenLastCalledWith(false);

    // A return to the foreground while the lock stands must not put the titles
    // back.
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });

    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('clears a revoked organization when the lock opens without touching the locked index', async () => {
    const row = {
      session_id: 'sess-1',
      title: 'Org session',
      organization_id: 'org-1',
      git_branch: null,
      updated_at: new Date().toISOString(),
    };
    const document = storedSessionSearchDocument(row);
    if (document === null) {
      throw new Error('the fixture session must produce a document');
    }
    client().setQueryData(ORG_SESSION_LIST_KEY, {
      pages: [{ cliSessions: [row], nextCursor: null }],
    });
    const mounted = await mountSync();
    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Org session' },
    ]);
    nativeBridge.replaceNativeSessionCatalog.mockClear();
    nativeSearch.applySystemSearchUpdate.mockClear();

    await mounted.update('locked');

    // The membership list no longer names the organization, and its session
    // query leaves the cache before the locked run can hand the clear over.
    client().removeQueries({ queryKey: ORG_SESSION_LIST_KEY, exact: true });
    client().setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    nativeSearch.indexedSystemSearchFingerprints.mockResolvedValueOnce({
      [document.id]: document.fingerprint,
    });
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });
    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();

    // The unread session query leaves the cached catalog null, so the unlock
    // run relies on the indexed ledger to recognize the revoked organization
    // and clears the stored catalog even without a settled session read.
    await mounted.update('unlocked');
    await vi.waitFor(() => {
      expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([]);
    });
    expect(nativeSearch.applySystemSearchUpdate).toHaveBeenCalledExactlyOnceWith({
      add: [],
      removeIds: [document.id],
    });
    mounted.unmount();
  });

  it('publishes again after the lock opens', async () => {
    seedSession('Fix login bug');
    const mounted = await mountSync();
    await mounted.update('locked');
    nativeBridge.replaceNativeSessionCatalog.mockClear();

    await mounted.update('unlocked');

    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    mounted.unmount();
  });

  it('writes nothing until the previous account’s clear has settled', async () => {
    const mounted = await mountSync();
    const { trackDeviceClear } = await import('@/lib/auth/device-clear-gate');
    const clear = Promise.withResolvers<undefined>();
    const clearing = trackDeviceClear(clear.promise);
    nativeSearch.indexedSystemSearchFingerprints.mockClear();

    seedSession('Next account');
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();

    await act(async () => {
      clear.resolve(undefined);
      await clearing;
      await vi.waitFor(() => {
        expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
          { id: 'sess-1', title: 'Next account' },
        ]);
      });
    });
    mounted.unmount();
  });

  it('holds the catalog publish behind an in-flight clear when the index is disabled', async () => {
    unlock.enabled = true;
    const mounted = await mountSync();
    const { trackDeviceClear } = await import('@/lib/auth/device-clear-gate');
    const clear = Promise.withResolvers<undefined>();
    const clearing = trackDeviceClear(clear.promise);
    nativeBridge.replaceNativeSessionCatalog.mockClear();

    seedSession('Next account');
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();

    await act(async () => {
      clear.resolve(undefined);
      await clearing;
      await vi.waitFor(() => {
        expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
          { id: 'sess-1', title: 'Next account' },
        ]);
      });
    });
    mounted.unmount();
  });

  it('skips scanning and republishing on an unchanged foreground resume', async () => {
    seedSession('Fix login bug');
    const mounted = await mountSync();
    expect(nativeSearch.indexedSystemSearchFingerprints).toHaveBeenCalledOnce();
    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledOnce();
    nativeSearch.indexedSystemSearchFingerprints.mockClear();
    nativeSearch.applySystemSearchUpdate.mockClear();
    nativeBridge.replaceNativeSessionCatalog.mockClear();

    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });

    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('hands the native catalog the lock switch and the interval it allows', async () => {
    const mounted = await mountSync();

    // The interval is the provider's, not a second copy: the store withholds
    // the titles at exactly the point the app would lock its own surface.
    expect(nativeBridge.setNativeSessionCatalogLock).toHaveBeenCalledWith(false, 1_234);

    await mounted.setLock(true);

    expect(nativeBridge.setNativeSessionCatalogLock).toHaveBeenLastCalledWith(true, 1_234);
    mounted.unmount();
  });

  it('clears the OS index once the lock preference is known to be enabled', async () => {
    unlock.status = 'preference-loading';
    unlock.enabled = true;

    const mounted = await mountSync();

    // While the preference is loading the persisted switch is still the only
    // safe owner of the index, so there is nothing to clear yet.
    expect(nativeSearch.clearSystemSearchIndex).not.toHaveBeenCalled();

    await mounted.update('unlocked');
    await vi.waitFor(() => {
      expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();
    });

    // Every lock transition with the switch on wipes the index again.
    await mounted.update('locked');
    await vi.waitFor(() => {
      expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
    });
    mounted.unmount();
  });

  it('reports a rejected OS index clear without leaving the clear tracked', async () => {
    const failure = new Error('index unavailable');
    nativeSearch.clearSystemSearchIndex.mockRejectedValueOnce(failure);
    unlock.enabled = true;

    const mounted = await mountSync();

    await vi.waitFor(() => {
      expect(telemetry.captureTelemetry).toHaveBeenCalledWith(
        expect.objectContaining({
          error: failure,
          tags: { 'error.subsystem': 'system-search', 'error.operation': 'clear' },
        })
      );
    });
    mounted.unmount();
  });

  it('refuses OS index writes while the lock switch is enabled even when unlocked', async () => {
    seedSession('Before');
    unlock.enabled = false;

    const mounted = await mountSync();
    await mounted.setLock(true);
    nativeSearch.applySystemSearchUpdate.mockClear();
    nativeBridge.replaceNativeSessionCatalog.mockClear();

    seedSession('Changed while the lock is on');
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
        { id: 'sess-1', title: 'Changed while the lock is on' },
      ]);
    });

    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('repopulates the OS index when the lock switch turns off while unlocked', async () => {
    seedSession('Republish me');
    unlock.enabled = true;

    const mounted = await mountSync();
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();

    await mounted.setLock(false);
    await vi.waitFor(() => {
      expect(nativeSearch.applySystemSearchUpdate).toHaveBeenCalled();
    });
    mounted.unmount();
  });

  it('repopulates the OS index when the preference settles disabled after being enabled', async () => {
    seedSession('Republish me');
    unlock.status = 'preference-loading';
    unlock.enabled = true;

    const mounted = await mountSync();
    expect(nativeSearch.clearSystemSearchIndex).not.toHaveBeenCalled();

    // The switch reports off while the read is still pending; the effect must
    // not forget that the last loaded preference was on.
    unlock.enabled = false;
    await mounted.setLock(false);
    await mounted.update('unlocked');
    await vi.waitFor(() => {
      expect(nativeSearch.applySystemSearchUpdate).toHaveBeenCalled();
    });
    mounted.unmount();
  });
});

describe('the system-search index under App Lock', () => {
  it('neither clears nor reads the index while the preference is loading', async () => {
    seedSession('Fix login bug');
    unlock.status = 'preference-loading';

    const mounted = await mountSync();

    // A cold-start Spotlight tap can arrive before the preference settles; the
    // native clear drops that pending route synchronously, so loading must wait.
    expect(nativeSearch.clearSystemSearchIndex).not.toHaveBeenCalled();
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    expect(nativeBridge.replaceNativeSessionCatalog).not.toHaveBeenCalled();

    // A foreground return while the preference is still unread must not start
    // a sync either.
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });

    expect(nativeSearch.clearSystemSearchIndex).not.toHaveBeenCalled();
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();

    await mounted.update('unlocked');

    expect(nativeSearch.clearSystemSearchIndex).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).toHaveBeenCalledOnce();
    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    mounted.unmount();
  });

  it('clears the index when the app locks and withholds resumed writes', async () => {
    seedSession('Fix login bug');
    const mounted = await mountSync();
    nativeSearch.applySystemSearchUpdate.mockClear();
    nativeSearch.indexedSystemSearchFingerprints.mockClear();

    await mounted.update('locked');

    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();

    // A foreground return while locked retries only while a clear is pending;
    // an already-cleared index is not cleared again.
    seedSession('Locked secret');
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });

    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('clears the index and keeps the catalog when App Lock is enabled while unlocked', async () => {
    seedSession('Fix login bug');
    unlock.enabled = true;

    const mounted = await mountSync();

    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    // The App Intents store enforces visibility and the background interval
    // natively, so its catalog still publishes while the app is unlocked.
    expect(nativeBridge.replaceNativeSessionCatalog).toHaveBeenCalledWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    mounted.unmount();
  });

  it('repopulates the index after App Lock is disabled while unlocked', async () => {
    seedSession('Fix login bug');
    unlock.enabled = true;
    const mounted = await mountSync();
    nativeSearch.applySystemSearchUpdate.mockClear();
    nativeSearch.indexedSystemSearchFingerprints.mockClear();

    await mounted.setLock(false);

    await vi.waitFor(() => {
      expect(nativeSearch.applySystemSearchUpdate).toHaveBeenCalledOnce();
    });
    expect(nativeSearch.indexedSystemSearchFingerprints).toHaveBeenCalledOnce();
    mounted.unmount();
  });

  it('withholds an in-flight index write when App Lock turns on during collection', async () => {
    seedSession('Fix login bug');
    const fingerprints = Promise.withResolvers<Record<string, string>>();
    nativeSearch.indexedSystemSearchFingerprints.mockImplementationOnce(
      async () => fingerprints.promise
    );
    const mounted = await mountSync();

    // The app is still unlocked, but App Lock turns on while the sync's
    // fingerprint read is in flight. Its stale plan must not land after the clear.
    await mounted.setLock(true);
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    await act(async () => {
      fingerprints.resolve({});
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('reports a failed clear and retries it on the next foreground resume', async () => {
    seedSession('Fix login bug');
    unlock.status = 'locked';
    const failure = new Error('native clear failed');
    nativeSearch.clearSystemSearchIndex.mockRejectedValueOnce(failure);

    const mounted = await mountSync();
    await vi.waitFor(() => {
      expect(telemetry.captureTelemetry).toHaveBeenCalledWith(
        expect.objectContaining({
          error: failure,
          tags: expect.objectContaining({ 'error.operation': 'clear' }),
        })
      );
    });
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
    mounted.unmount();
  });

  it('retries a clear requested while an earlier clear is still in flight', async () => {
    seedSession('Fix login bug');
    unlock.status = 'locked';
    const clear = Promise.withResolvers<undefined>();
    nativeSearch.clearSystemSearchIndex.mockReturnValueOnce(clear.promise);

    const mounted = await mountSync();
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    // A foreground resume while the clear is in flight must not be lost when
    // that attempt rejects.
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    await act(async () => {
      clear.reject(new Error('native clear failed'));
      await vi.waitFor(() => {
        expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
      });
    });
    mounted.unmount();
  });

  it('coalesces repeated foreground resumes during an in-flight clear into one retry', async () => {
    seedSession('Fix login bug');
    unlock.status = 'locked';
    const clear = Promise.withResolvers<undefined>();
    nativeSearch.clearSystemSearchIndex.mockReturnValueOnce(clear.promise);

    const mounted = await mountSync();
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
        listener('active');
      }
      await Promise.resolve();
    });
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    await act(async () => {
      clear.reject(new Error('native clear failed'));
      await vi.waitFor(() => {
        expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
      });
    });

    // Once the retry clears the index, a later resume leaves it cleared.
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
    mounted.unmount();
  });

  it('does not retry a pending clear once sign-out has begun', async () => {
    seedSession('Fix login bug');
    unlock.status = 'locked';
    const clear = Promise.withResolvers<undefined>();
    nativeSearch.clearSystemSearchIndex.mockReturnValueOnce(clear.promise);

    const mounted = await mountSync();
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();

    // A foreground resume while the clear is in flight asks for a retry.
    await act(async () => {
      for (const listener of appState.listeners) {
        listener('active');
      }
      await Promise.resolve();
    });

    const { setSignOutActive } = await import('@/lib/auth/sign-out-state');
    setSignOutActive(true);
    try {
      await act(async () => {
        clear.reject(new Error('native clear failed'));
        await vi.waitFor(() => {
          expect(telemetry.captureTelemetry).toHaveBeenCalled();
        });
      });
      expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();
    } finally {
      setSignOutActive(false);
      mounted.unmount();
    }
  });

  it('re-indexes once an in-flight clear settles after App Lock is turned off', async () => {
    seedSession('Protected title');
    unlock.status = 'unlocked';
    unlock.enabled = true;
    const clear = Promise.withResolvers<undefined>();
    nativeSearch.clearSystemSearchIndex.mockReturnValueOnce(clear.promise);

    const mounted = await mountSync();
    expect(nativeSearch.clearSystemSearchIndex).toHaveBeenCalledOnce();
    nativeSearch.applySystemSearchUpdate.mockClear();
    nativeSearch.indexedSystemSearchFingerprints.mockClear();

    await mounted.setLock(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(nativeSearch.indexedSystemSearchFingerprints).not.toHaveBeenCalled();
    expect(nativeSearch.applySystemSearchUpdate).not.toHaveBeenCalled();

    await act(async () => {
      clear.resolve(undefined);
      await vi.waitFor(() => {
        expect(nativeSearch.applySystemSearchUpdate).toHaveBeenCalledWith(
          expect.objectContaining({
            add: expect.arrayContaining([expect.objectContaining({ title: 'Protected title' })]),
          })
        );
      });
    });
    mounted.unmount();
  });
});
