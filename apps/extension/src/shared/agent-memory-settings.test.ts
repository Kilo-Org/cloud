/* eslint-disable vitest/no-hooks -- Each case resets the document account scope. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_SETTINGS,
  MEMORY_SETTINGS_STORAGE_KEY,
  captureMemorySettingsWriteScope,
  loadMemorySettings,
  saveMemorySettings,
} from './agent-memory-settings';
import { accountStoreKey, setAccountScope } from './account-scope';

afterEach(() => {
  setAccountScope(null);
});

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

  it('isolates the auto-approve setting by account', async () => {
    const storage = createStorage();

    setAccountScope('account-a');
    await saveMemorySettings(storage, { autoApproveMemorySaves: true });
    expect(storage.values.has(accountStoreKey(MEMORY_SETTINGS_STORAGE_KEY, 'account-a'))).toBe(
      true
    );
    expect(storage.values.has(MEMORY_SETTINGS_STORAGE_KEY)).toBe(false);

    setAccountScope('account-b');
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
    await saveMemorySettings(storage, { autoApproveMemorySaves: false });

    setAccountScope('account-a');
    await expect(loadMemorySettings(storage)).resolves.toStrictEqual({
      autoApproveMemorySaves: true,
    });
  });

  it('drops a save captured for an account after the account switches', async () => {
    const storage = createStorage();
    const keyB = accountStoreKey(MEMORY_SETTINGS_STORAGE_KEY, 'account-b');
    storage.values.set(keyB, { autoApproveMemorySaves: false });

    setAccountScope('account-a');
    const scope = captureMemorySettingsWriteScope();
    setAccountScope('account-b');

    await saveMemorySettings(storage, { autoApproveMemorySaves: true }, scope);

    expect(storage.values.get(keyB)).toStrictEqual({ autoApproveMemorySaves: false });
    expect(storage.values.has(accountStoreKey(MEMORY_SETTINGS_STORAGE_KEY, 'account-a'))).toBe(
      false
    );
    expect(storage.values.has(MEMORY_SETTINGS_STORAGE_KEY)).toBe(false);
  });

  it('returns the default when an account switch supersedes the read', async () => {
    const read = Promise.withResolvers<unknown>();
    const readStarted = Promise.withResolvers<void>();
    const storage = {
      getItem: () => {
        readStarted.resolve();
        return read.promise;
      },
      setItem: () => undefined,
    };

    setAccountScope('account-a');
    const pending = loadMemorySettings(storage);
    await readStarted.promise;
    setAccountScope('account-b');
    read.resolve({ autoApproveMemorySaves: true });

    await expect(pending).resolves.toStrictEqual(DEFAULT_MEMORY_SETTINGS);
  });
});
