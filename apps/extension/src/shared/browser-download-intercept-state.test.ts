import { describe, expect, it } from 'vitest';
import {
  createStorageSessionResponseInterceptPersistence,
  RESPONSE_INTERCEPT_STATE_KEY,
} from './browser-download-intercept-state';
import type { PersistedResponseInterceptState } from './browser-download-intercept-state';

const createStorageArea = () => {
  const store = new Map<typeof RESPONSE_INTERCEPT_STATE_KEY, unknown>();
  const writes: PersistedResponseInterceptState[] = [];
  let failNext = false;
  let failReads: Error | undefined;

  return {
    storageArea: {
      getItem: (key: typeof RESPONSE_INTERCEPT_STATE_KEY) => {
        if (failReads !== undefined) {
          throw failReads;
        }

        return store.get(key);
      },
      setItem: async (
        key: typeof RESPONSE_INTERCEPT_STATE_KEY,
        value: PersistedResponseInterceptState
      ) => {
        if (failNext) {
          failNext = false;
          throw new Error('write failed');
        }

        writes.push(value);
        store.set(key, value);
      },
    },
    store,
    writes,
    failNextWrite: () => {
      failNext = true;
    },
    setReadError: (error: Error | undefined) => {
      failReads = error;
    },
  };
};

describe('createStorageSessionResponseInterceptPersistence', () => {
  it('writes the first record and preserves the stored shape', async () => {
    const { storageArea, store, writes } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);
    const state: PersistedResponseInterceptState = {
      armed: [{ ownerSession: 'session-1', tabId: 7 }],
      late: {
        'session-1': [{ filename: 'report.pdf', url: 'https://example.test/report.pdf' }],
      },
    };

    await persistence.write(state);

    expect(writes).toStrictEqual([state]);
    expect(store.get(RESPONSE_INTERCEPT_STATE_KEY)).toStrictEqual(state);
  });

  it('skips repeated writes whose normalized serialization is unchanged', async () => {
    const { storageArea, writes } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);

    await persistence.write({
      armed: [{ tabId: 7 }],
      late: { 'session-2': [], 'session-1': [] },
    });
    await persistence.write({
      armed: [{ ownerSession: undefined, tabId: 7 }],
      late: { 'session-1': [], 'session-2': [] },
    });
    await persistence.write({
      armed: [{ tabId: 7 }],
      late: { 'session-2': [], 'session-1': [] },
    });

    expect(writes).toStrictEqual([
      {
        armed: [{ tabId: 7 }],
        late: { 'session-1': [], 'session-2': [] },
      },
    ]);
  });

  it('writes again when the record changes', async () => {
    const { storageArea, writes } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);

    await persistence.write({ armed: [{ tabId: 7 }], late: {} });
    await persistence.write({ armed: [{ tabId: 7 }, { tabId: 8 }], late: {} });
    await persistence.write({ armed: [{ tabId: 7 }, { tabId: 8 }], late: {} });

    expect(writes).toStrictEqual([
      { armed: [{ tabId: 7 }], late: {} },
      { armed: [{ tabId: 7 }, { tabId: 8 }], late: {} },
    ]);
  });

  it('seeds the cache from a successful read so persisting the same snapshot does not rewrite', async () => {
    const { storageArea, store, writes } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);
    const stored = {
      armed: [{ ownerSession: 'session-1', tabId: 7 }],
      late: { 'session-1': [{ filename: 'report.pdf', url: 'https://example.test/report.pdf' }] },
    };
    store.set(RESPONSE_INTERCEPT_STATE_KEY, stored);

    const hydrated = await persistence.read();
    expect(hydrated).toStrictEqual(stored);

    await persistence.write(hydrated ?? { armed: [], late: {} });
    expect(writes).toHaveLength(0);

    await persistence.write({ armed: [{ tabId: 7 }], late: {} });
    expect(writes).toHaveLength(1);
  });

  it('leaves the cache unset for absent, invalid, or unreadable records', async () => {
    const { storageArea, store, writes, setReadError } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);

    expect(await persistence.read()).toBeUndefined();
    await persistence.write({ armed: [{ tabId: 7 }], late: {} });
    expect(writes).toHaveLength(1);

    store.set(RESPONSE_INTERCEPT_STATE_KEY, { armed: 'invalid' });
    expect(await persistence.read()).toBeUndefined();
    await persistence.write({ armed: [{ tabId: 7 }], late: {} });
    expect(writes).toHaveLength(2);

    setReadError(new Error('storage read failed'));
    await expect(persistence.read()).rejects.toThrow('storage read failed');
    setReadError(undefined);
    await persistence.write({ armed: [{ tabId: 7 }], late: {} });
    expect(writes).toHaveLength(3);
  });

  it('updates the cache only after a successful write so a failed write is retried', async () => {
    const { storageArea, writes, failNextWrite } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);
    const state: PersistedResponseInterceptState = { armed: [{ tabId: 7 }], late: {} };

    await persistence.write(state);
    expect(writes).toHaveLength(1);

    await persistence.write({ armed: [{ tabId: 8 }], late: {} });
    expect(writes).toHaveLength(2);

    failNextWrite();
    await persistence.write(state);
    expect(writes).toHaveLength(2);

    await persistence.write(state);
    expect(writes).toHaveLength(3);
    await persistence.write(state);
    expect(writes).toHaveLength(3);
  });

  it('contains write failures without rejecting', async () => {
    const { storageArea, writes, failNextWrite } = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storageArea);
    failNextWrite();

    await expect(persistence.write({ armed: [], late: {} })).resolves.toBeUndefined();
    expect(writes).toHaveLength(0);

    await persistence.write({ armed: [], late: {} });
    expect(writes).toHaveLength(1);
  });
});
