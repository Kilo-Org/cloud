import { describe, expect, it } from 'vitest';
import { setAccountScope } from './account-scope';
import {
  DEFAULT_MEMORY_SETTINGS,
  MEMORY_SETTINGS_STORAGE_KEY,
  loadMemorySettings,
  saveMemorySettings,
} from './agent-memory-settings';

const createStorage = () => {
  const values = new Map<string, unknown>();
  return {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: unknown) => {
      values.set(key, value);
    },
    values,
  };
};

describe('memory settings storage', () => {
  it('defaults auto-approve of memory saves to off', () => {
    expect(DEFAULT_MEMORY_SETTINGS).toStrictEqual({ autoApproveMemorySaves: false });
  });

  it('loads the default record when nothing is stored', async () => {
    const storage = createStorage();
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
  });

  it('loads the default record for a malformed value', async () => {
    const storage = createStorage();
    storage.values.set(MEMORY_SETTINGS_STORAGE_KEY, 'not-an-object');
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);

    storage.values.set(MEMORY_SETTINGS_STORAGE_KEY, { autoApproveMemorySaves: 'yes' });
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
  });

  it('round-trips the flag', async () => {
    const storage = createStorage();
    await saveMemorySettings(storage, { autoApproveMemorySaves: true });
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual({
      autoApproveMemorySaves: true,
    });

    await saveMemorySettings(storage, { autoApproveMemorySaves: false });
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
  });

  it('isolates settings per account', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      await saveMemorySettings(storage, { autoApproveMemorySaves: true });

      setAccountScope('account-b');
      await expect(loadMemorySettings(storage)).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
      await saveMemorySettings(storage, { autoApproveMemorySaves: false });

      setAccountScope('account-a');
      await expect(loadMemorySettings(storage)).resolves.toStrictEqual({
        autoApproveMemorySaves: true,
      });
    } finally {
      setAccountScope(null);
    }
  });

  it('drops a stale read after an account switch', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloMemorySettings:account-a', {
      autoApproveMemorySaves: true,
    });
    const readStarted = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    const getItem = storage.getItem.bind(storage);
    storage.getItem = async (key: string) => {
      if (key === 'local:kiloMemorySettings:account-a') {
        readStarted.resolve();
        await readGate.promise;
      }
      return getItem(key);
    };

    try {
      setAccountScope('account-a');
      const load = loadMemorySettings(storage);
      await readStarted.promise;
      setAccountScope('account-b');
      readGate.resolve();
      await expect(load).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
    } finally {
      setAccountScope(null);
    }
  });
});
