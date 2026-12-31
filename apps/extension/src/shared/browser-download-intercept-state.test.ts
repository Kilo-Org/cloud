import { describe, expect, it } from 'vitest';
import { createStorageSessionResponseInterceptPersistence } from './browser-download-intercept-state';
import type {
  PersistedResponseInterceptState,
  RESPONSE_INTERCEPT_STATE_KEY,
} from './browser-download-intercept-state';

const createStorageArea = (initial?: unknown) => {
  let stored = initial;
  const writes: PersistedResponseInterceptState[] = [];
  let failNextWrite = false;

  return {
    getItem: () => stored,
    setItem: (
      _key: typeof RESPONSE_INTERCEPT_STATE_KEY,
      value: PersistedResponseInterceptState
    ) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('write failed');
      }

      stored = value;
      writes.push(value);
    },
    writes,
    failNextWrite: () => {
      failNextWrite = true;
    },
  };
};

const stateWithLate = (
  filename: string,
  ownerSession = 'owner-1'
): PersistedResponseInterceptState => ({
  armed: [{ ownerSession, tabId: 7 }],
  late: {
    'owner-1': [{ filename, url: 'https://app.example/files/report.pdf' }],
  },
});

describe('createStorageSessionResponseInterceptPersistence', () => {
  it('skips repeated writes of an unchanged snapshot', async () => {
    const storage = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storage);
    const state = stateWithLate('report.pdf');

    await persistence.write(state);
    await persistence.write(state);
    await persistence.write(stateWithLate('report.pdf'));

    expect(storage.writes).toHaveLength(1);
  });

  it('writes when armed tabs, owner sessions, or late stops change', async () => {
    const storage = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storage);

    await persistence.write(stateWithLate('report.pdf'));
    await persistence.write(stateWithLate('report.pdf', 'owner-2'));
    await persistence.write(stateWithLate('summary.pdf'));
    await persistence.write({
      armed: [{ tabId: 8 }],
      late: {
        'owner-1': [{ filename: 'summary.pdf', url: 'https://app.example/files/report.pdf' }],
      },
    });

    expect(storage.writes).toHaveLength(4);
  });

  it('retries the same snapshot after a failed write', async () => {
    const storage = createStorageArea();
    const persistence = createStorageSessionResponseInterceptPersistence(storage);
    const state = stateWithLate('report.pdf');

    storage.failNextWrite();
    await persistence.write(state);
    expect(storage.writes).toHaveLength(0);

    await persistence.write(state);
    expect(storage.writes).toHaveLength(1);
  });

  it('skips an unchanged write after hydrating from storage', async () => {
    const state = stateWithLate('report.pdf');
    const storage = createStorageArea({
      armed: [{ tabId: 7, ownerSession: 'owner-1' }],
      late: {
        'owner-1': [{ filename: 'report.pdf', url: 'https://app.example/files/report.pdf' }],
      },
    });
    const persistence = createStorageSessionResponseInterceptPersistence(storage);

    await expect(persistence.read()).resolves.toEqual(state);
    await persistence.write(state);

    expect(storage.writes).toHaveLength(0);

    await persistence.write(stateWithLate('other.pdf'));
    expect(storage.writes).toHaveLength(1);
  });

  it('reads invalid values as undefined and writes the next snapshot', async () => {
    const storage = createStorageArea({ armed: 'not-an-array' });
    const persistence = createStorageSessionResponseInterceptPersistence(storage);

    await expect(persistence.read()).resolves.toBeUndefined();

    await persistence.write(stateWithLate('report.pdf'));
    expect(storage.writes).toHaveLength(1);
  });
});
