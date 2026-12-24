/* eslint-disable vitest/no-hooks -- Each case resets the document account scope. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_MCP_SETTINGS,
  WEB_MCP_SETTINGS_STORAGE_KEY,
  captureWebMcpSettingsWriteScope,
  loadWebMcpSettings,
  saveWebMcpSettings,
} from './web-mcp-settings';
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

describe('web MCP settings storage', () => {
  it('defaults allowing WebMCP in safe mode to off', () => {
    expect(DEFAULT_WEB_MCP_SETTINGS).toStrictEqual({ allowWebMcpInSafeMode: false });
  });

  it('loads the default record when nothing is stored', async () => {
    const storage = createStorage();
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual(DEFAULT_WEB_MCP_SETTINGS);
  });

  it('loads the default record for a malformed value', async () => {
    const storage = createStorage();
    storage.values.set(WEB_MCP_SETTINGS_STORAGE_KEY, 'not-an-object');
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual(DEFAULT_WEB_MCP_SETTINGS);

    storage.values.set(WEB_MCP_SETTINGS_STORAGE_KEY, { allowWebMcpInSafeMode: 'yes' });
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual(DEFAULT_WEB_MCP_SETTINGS);
  });

  it('round-trips the flag', async () => {
    const storage = createStorage();
    await saveWebMcpSettings(storage, { allowWebMcpInSafeMode: true });
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual({
      allowWebMcpInSafeMode: true,
    });

    await saveWebMcpSettings(storage, { allowWebMcpInSafeMode: false });
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual(DEFAULT_WEB_MCP_SETTINGS);
  });

  it('rejects when the storage read fails', async () => {
    const storage = {
      getItem: () => {
        throw new Error('read failed');
      },
      setItem: () => {
        throw new Error('write failed');
      },
    };
    await expect(loadWebMcpSettings(storage)).rejects.toThrow('read failed');
  });

  it('rejects when the storage read rejects', async () => {
    const storage = {
      getItem: vi.fn().mockRejectedValue(new Error('read failed')),
      setItem: vi.fn().mockRejectedValue(new Error('write failed')),
    };
    await expect(loadWebMcpSettings(storage)).rejects.toThrow('read failed');
  });

  it('isolates the safe-mode setting by account', async () => {
    const storage = createStorage();

    setAccountScope('account-a');
    await saveWebMcpSettings(storage, { allowWebMcpInSafeMode: true });
    expect(storage.values.has(accountStoreKey(WEB_MCP_SETTINGS_STORAGE_KEY, 'account-a'))).toBe(
      true
    );
    expect(storage.values.has(WEB_MCP_SETTINGS_STORAGE_KEY)).toBe(false);

    setAccountScope('account-b');
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual(DEFAULT_WEB_MCP_SETTINGS);
    await saveWebMcpSettings(storage, { allowWebMcpInSafeMode: false });

    setAccountScope('account-a');
    await expect(loadWebMcpSettings(storage)).resolves.toStrictEqual({
      allowWebMcpInSafeMode: true,
    });
  });

  it('drops a save captured for an account after the account switches', async () => {
    const storage = createStorage();
    const keyB = accountStoreKey(WEB_MCP_SETTINGS_STORAGE_KEY, 'account-b');
    storage.values.set(keyB, { allowWebMcpInSafeMode: false });

    setAccountScope('account-a');
    const scope = captureWebMcpSettingsWriteScope();
    setAccountScope('account-b');

    await saveWebMcpSettings(storage, { allowWebMcpInSafeMode: true }, scope);

    expect(storage.values.get(keyB)).toStrictEqual({ allowWebMcpInSafeMode: false });
    expect(storage.values.has(accountStoreKey(WEB_MCP_SETTINGS_STORAGE_KEY, 'account-a'))).toBe(
      false
    );
    expect(storage.values.has(WEB_MCP_SETTINGS_STORAGE_KEY)).toBe(false);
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
    const pending = loadWebMcpSettings(storage);
    await readStarted.promise;
    setAccountScope('account-b');
    read.resolve({ allowWebMcpInSafeMode: true });

    await expect(pending).resolves.toStrictEqual(DEFAULT_WEB_MCP_SETTINGS);
  });
});
