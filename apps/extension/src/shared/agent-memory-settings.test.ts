import { describe, expect, it } from 'vitest';
import { setAccountScope } from './account-scope';
import {
  DEFAULT_MEMORY_SETTINGS,
  MEMORY_SETTINGS_STORAGE_KEY,
  captureMemorySettingsWriteScope,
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

  it('keeps each account’s auto-approve setting isolated', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      await saveMemorySettings(storage, { autoApproveMemorySaves: true });
      expect(storage.values.get('local:kiloMemorySettings:account-a')).toStrictEqual({
        autoApproveMemorySaves: true,
      });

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

  it('does not write a save captured for another account after the account switches', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      const scope = captureMemorySettingsWriteScope();

      setAccountScope('account-b');
      await saveMemorySettings(storage, { autoApproveMemorySaves: true }, scope);

      expect(storage.values.has('local:kiloMemorySettings:account-a')).toBe(false);
      expect(storage.values.has('local:kiloMemorySettings:account-b')).toBe(false);
      expect(storage.values.has('local:kiloMemorySettings')).toBe(false);
    } finally {
      setAccountScope(null);
    }
  });

  it('returns the default when the account switches during a settings read', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      storage.values.set('local:kiloMemorySettings:account-a', { autoApproveMemorySaves: true });

      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const { getItem } = storage;
      storage.getItem = async () => {
        started.resolve();
        await gate.promise;
        return getItem('local:kiloMemorySettings:account-a');
      };

      const loaded = loadMemorySettings(storage);
      await started.promise;
      setAccountScope('account-b');
      gate.resolve();

      await expect(loaded).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
    } finally {
      setAccountScope(null);
    }
  });
});
