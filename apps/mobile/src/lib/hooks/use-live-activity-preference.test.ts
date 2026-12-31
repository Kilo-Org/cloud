import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { isPendingClearStorageKey, pendingClearStorageValue } from '@/test/pending-clear-storage';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import { LIVE_ACTIVITY_KEY } from '@/lib/storage-keys';

const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: toastError } }));

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

function mockStoredValue(value: string): void {
  getItemAsync.mockImplementation(
    // eslint-disable-next-line typescript-eslint/promise-function-async -- the test double resolves immediately
    (key: string) =>
      Promise.resolve(
        isPendingClearStorageKey(key) ? pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]) : value
      )
  );
}

describe('live-activity preference store', () => {
  beforeEach(() => {
    vi.resetModules();
    getItemAsync.mockReset();
    setItemAsync.mockReset();
    deleteItemAsync.mockReset();
    captureException.mockReset();
    toastError.mockReset();
  });

  it('defaults to on when SecureStore returns null', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]))
    );
    const { getLiveActivityEnabled } = await import('./use-live-activity-preference');

    await flushMicrotasks();

    expect(getLiveActivityEnabled()).toBe(true);
  });

  it("reads the stored string 'false' as off", async () => {
    mockStoredValue('false');
    const { getLiveActivityEnabled } = await import('./use-live-activity-preference');

    await flushMicrotasks();

    expect(getLiveActivityEnabled()).toBe(false);
  });

  it('reports the switch confirmed once the widget marker covers an absent value', async () => {
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return key === WIDGET_STORE_CLASS_MARKER.key ? WIDGET_STORE_CLASS_MARKER.value : null;
    });
    const { getLiveActivityEnabled, whenLiveActivityPreferenceLoaded } =
      await import('./use-live-activity-preference');

    await flushMicrotasks();

    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(true);
    expect(getLiveActivityEnabled()).toBe(true);
  });

  it('reports the switch unconfirmed when an absent value has no marker proof', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]))
    );
    const { whenLiveActivityPreferenceLoaded } = await import('./use-live-activity-preference');

    await flushMicrotasks();

    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(false);
  });

  it('reads the stored switch while the device is locked', async () => {
    setProtectedDataAvailable(false);
    try {
      getItemAsync.mockImplementation(async (key: string) => {
        await Promise.resolve();
        if (isPendingClearStorageKey(key)) {
          return pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]);
        }
        return key === LIVE_ACTIVITY_KEY ? 'false' : WIDGET_STORE_CLASS_MARKER.value;
      });
      const { getLiveActivityEnabled, whenLiveActivityPreferenceLoaded } =
        await import('./use-live-activity-preference');

      await flushMicrotasks();

      await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(true);
      expect(getLiveActivityEnabled()).toBe(false);
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('reports the switch unconfirmed when the keychain read rejects', async () => {
    getItemAsync.mockRejectedValue(new Error('keychain unavailable'));
    const { whenLiveActivityPreferenceLoaded } = await import('./use-live-activity-preference');

    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(false);
  });

  it('confirms the switch once the widget marker is written after the first read', async () => {
    let markerWritten = false;
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key !== WIDGET_STORE_CLASS_MARKER.key) {
        return null;
      }
      return markerWritten ? WIDGET_STORE_CLASS_MARKER.value : null;
    });
    const { getLiveActivityEnabled, whenLiveActivityPreferenceLoaded } =
      await import('./use-live-activity-preference');
    await flushMicrotasks();

    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(false);
    markerWritten = true;
    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(true);
    expect(getLiveActivityEnabled()).toBe(true);
  });

  it('waits for the disk read before reporting the switch', async () => {
    const pending = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the held read is released by the test
      (key: string) =>
        isPendingClearStorageKey(key)
          ? Promise.resolve(pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]))
          : pending.promise
    );
    const { getLiveActivityEnabled, whenLiveActivityPreferenceLoaded } =
      await import('./use-live-activity-preference');
    let settled = false;
    const loaded = whenLiveActivityPreferenceLoaded();
    const observed = (async () => {
      await loaded;
      settled = true;
    })();

    await flushMicrotasks();
    expect(settled).toBe(false);
    expect(getLiveActivityEnabled()).toBe(true);

    pending.resolve('false');
    await observed;

    expect(settled).toBe(true);
    expect(getLiveActivityEnabled()).toBe(false);
  });

  it('round-trips a set through the same store a get sees', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]))
    );
    const { getLiveActivityEnabled, setLiveActivityEnabled } =
      await import('./use-live-activity-preference');

    setLiveActivityEnabled(false);
    await flushMicrotasks();
    expect(setItemAsync).toHaveBeenCalledWith(LIVE_ACTIVITY_KEY, 'false');
    expect(getLiveActivityEnabled()).toBe(false);

    setLiveActivityEnabled(true);
    await flushMicrotasks();
    expect(setItemAsync).toHaveBeenCalledWith(LIVE_ACTIVITY_KEY, 'true');
    expect(getLiveActivityEnabled()).toBe(true);
  });

  it('mirrors every stored write into the sink switch', async () => {
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, [LIVE_ACTIVITY_KEY]))
    );
    const { setLiveActivityEnabled } = await import('./use-live-activity-preference');
    const sink = await import('@/lib/glanceable/live-activity-switch');

    setLiveActivityEnabled(false);
    await flushMicrotasks();
    expect(sink.getLiveActivityEnabled()).toBe(false);

    setLiveActivityEnabled(true);
    await flushMicrotasks();
    expect(sink.getLiveActivityEnabled()).toBe(true);
  });

  it('mirrors the stored value the disk read lands on', async () => {
    mockStoredValue('false');
    await import('./use-live-activity-preference');
    const sink = await import('@/lib/glanceable/live-activity-switch');

    await flushMicrotasks();

    expect(sink.getLiveActivityEnabled()).toBe(false);
  });

  it('confirms the cleared switch on a read after sign-out', async () => {
    mockStoredValue('false');
    const {
      clearLiveActivityPreference,
      getLiveActivityEnabled,
      whenLiveActivityPreferenceLoaded,
    } = await import('./use-live-activity-preference');

    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(true);
    expect(getLiveActivityEnabled()).toBe(false);

    clearLiveActivityPreference();
    await flushMicrotasks();
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return key === WIDGET_STORE_CLASS_MARKER.key ? WIDGET_STORE_CLASS_MARKER.value : null;
    });

    await expect(whenLiveActivityPreferenceLoaded()).resolves.toBe(true);
    expect(getLiveActivityEnabled()).toBe(true);
  });

  it('clears back to the default and deletes the key', async () => {
    mockStoredValue('false');
    const { clearLiveActivityPreference, getLiveActivityEnabled } =
      await import('./use-live-activity-preference');

    await flushMicrotasks();
    expect(getLiveActivityEnabled()).toBe(false);

    clearLiveActivityPreference();
    await flushMicrotasks();

    expect(getLiveActivityEnabled()).toBe(true);
    expect(deleteItemAsync).toHaveBeenCalledWith(LIVE_ACTIVITY_KEY);
  });
});
