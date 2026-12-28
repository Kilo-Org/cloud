import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearOrganizationSelection,
  readOrganizationSelection,
  writeOrganizationSelection,
} from './organization-selection-storage';
import {
  decodeOrganizationSelection,
  organizationIdFromStoredSelection,
  PERSONAL_ORGANIZATION_SELECTION_MARKER,
} from './organization-selection-value';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

const hoisted = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setAccountMetadata: vi.fn(),
  deleteAccountMetadata: vi.fn(),
}));

function recordStoredWrites(order: string[]) {
  hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
    order.push(`set:${key}:${value}`);
    return Promise.resolve();
  });
  hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
    order.push(`delete:${key}`);
    return Promise.resolve();
  });
}

vi.mock('@/lib/auth/secure-store', () => ({
  getItemAsync: hoisted.getItemAsync,
}));

vi.mock('@/lib/auth/account-metadata-write', () => ({
  setAccountMetadata: hoisted.setAccountMetadata,
  deleteAccountMetadata: hoisted.deleteAccountMetadata,
}));

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  hoisted.getItemAsync.mockResolvedValue(null);
  hoisted.setAccountMetadata.mockResolvedValue(undefined);
  hoisted.deleteAccountMetadata.mockResolvedValue(undefined);
});

afterEach(() => {
  setSignOutActive(false);
});

describe('readOrganizationSelection', () => {
  it('reads the stored organization without consulting the Personal marker', async () => {
    hoisted.getItemAsync.mockImplementation((key: string) => {
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.resolve('org-a');
      }
      return Promise.reject(new Error('marker should not be read'));
    });

    await expect(readOrganizationSelection()).resolves.toEqual({
      kind: 'organization',
      organizationId: 'org-a',
    });
    expect(hoisted.getItemAsync).toHaveBeenCalledTimes(1);
    expect(hoisted.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
  });

  it('reads the canonical Personal sentinel without consulting the legacy marker', async () => {
    hoisted.getItemAsync.mockImplementation((key: string) => {
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.resolve(PERSONAL_ORGANIZATION_SELECTION_MARKER);
      }
      return Promise.reject(new Error('legacy marker should not be read'));
    });

    await expect(readOrganizationSelection()).resolves.toEqual({ kind: 'personal' });
    expect(hoisted.getItemAsync).toHaveBeenCalledTimes(1);
    expect(hoisted.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
  });

  it('reads an explicit legacy Personal marker only when the canonical key is absent', async () => {
    hoisted.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(
        key === ORGANIZATION_PERSONAL_STORAGE_KEY ? PERSONAL_ORGANIZATION_SELECTION_MARKER : null
      )
    );

    await expect(readOrganizationSelection()).resolves.toEqual({ kind: 'personal' });
    expect(hoisted.getItemAsync.mock.calls.map(([key]) => key)).toEqual([
      ORGANIZATION_STORAGE_KEY,
      ORGANIZATION_PERSONAL_STORAGE_KEY,
    ]);
  });

  it('reports unset when neither key holds a value', async () => {
    await expect(readOrganizationSelection()).resolves.toEqual({ kind: 'unset' });
  });

  it('retries when a write is scheduled between the two key reads', async () => {
    const stored = new Map<string, string>([[ORGANIZATION_PERSONAL_STORAGE_KEY, 'personal']]);
    const markerRead = Promise.withResolvers<string | null>();
    let firstMarkerRead = true;
    hoisted.getItemAsync.mockImplementation((key: string) => {
      if (key === ORGANIZATION_PERSONAL_STORAGE_KEY && firstMarkerRead) {
        firstMarkerRead = false;
        return markerRead.promise;
      }
      return Promise.resolve(stored.get(key) ?? null);
    });
    hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
      stored.set(key, value);
      return Promise.resolve();
    });
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      stored.delete(key);
      return Promise.resolve();
    });

    const read = readOrganizationSelection();
    await vi.waitFor(() => {
      expect(hoisted.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_PERSONAL_STORAGE_KEY);
    });

    await writeOrganizationSelection('org-a', () => true);
    expect(stored.get(ORGANIZATION_STORAGE_KEY)).toBe('org-a');

    markerRead.resolve('personal');
    await expect(read).resolves.toEqual({ kind: 'organization', organizationId: 'org-a' });
  });

  it('does not hold the queue while an earlier read is still pending', async () => {
    const stored = new Map<string, string>();
    const firstRead = Promise.withResolvers<string | null>();
    let firstGetter = true;
    hoisted.getItemAsync.mockImplementation((key: string) => {
      if (key === ORGANIZATION_STORAGE_KEY && firstGetter) {
        firstGetter = false;
        return firstRead.promise;
      }
      return Promise.resolve(stored.get(key) ?? null);
    });
    hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
      stored.set(key, value);
      return Promise.resolve();
    });
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      stored.delete(key);
      return Promise.resolve();
    });

    const read = readOrganizationSelection();
    await vi.waitFor(() => {
      expect(hoisted.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
    });

    await writeOrganizationSelection('org-a', () => true);
    expect(hoisted.setAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY, 'org-a');

    let result: Awaited<ReturnType<typeof readOrganizationSelection>> | undefined = undefined;
    void (async () => {
      result = await read;
    })();
    await Promise.resolve();
    expect(result).toBeUndefined();

    firstRead.resolve(null);
    await expect(read).resolves.toEqual({ kind: 'organization', organizationId: 'org-a' });
  });
});

describe('writeOrganizationSelection', () => {
  it('writes the organization and clears the Personal marker in order', async () => {
    const order: string[] = [];
    recordStoredWrites(order);

    await writeOrganizationSelection('org-a', () => true);

    expect(order).toEqual([
      `set:${ORGANIZATION_STORAGE_KEY}:org-a`,
      `delete:${ORGANIZATION_PERSONAL_STORAGE_KEY}`,
    ]);
  });

  it('writes the Personal sentinel to the canonical key and removes the legacy marker', async () => {
    const order: string[] = [];
    recordStoredWrites(order);

    await writeOrganizationSelection(null, () => true);

    expect(order).toEqual([
      `set:${ORGANIZATION_STORAGE_KEY}:${PERSONAL_ORGANIZATION_SELECTION_MARKER}`,
      `delete:${ORGANIZATION_PERSONAL_STORAGE_KEY}`,
    ]);
  });

  it('does nothing when the selection is already superseded', async () => {
    await writeOrganizationSelection('org-a', () => false);

    expect(hoisted.setAccountMetadata).not.toHaveBeenCalled();
    expect(hoisted.deleteAccountMetadata).not.toHaveBeenCalled();
  });

  it('stops before legacy cleanup when superseded mid-write', async () => {
    let current = true;
    hoisted.setAccountMetadata.mockImplementation(() => {
      current = false;
      return Promise.resolve();
    });

    await writeOrganizationSelection('org-a', () => current);

    expect(hoisted.setAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY, 'org-a');
    expect(hoisted.deleteAccountMetadata).not.toHaveBeenCalled();
  });

  it('makes reads await an in-flight write before reading the pair', async () => {
    const stored = new Map<string, string>();
    const gate = Promise.withResolvers<undefined>();
    hoisted.setAccountMetadata.mockImplementation(async (key: string, value: string) => {
      await gate.promise;
      stored.set(key, value);
    });
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      stored.delete(key);
      return Promise.resolve();
    });
    hoisted.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(stored.get(key) ?? null)
    );

    const write = writeOrganizationSelection('org-a', () => true);
    const read = readOrganizationSelection();
    await Promise.resolve();
    expect(hoisted.getItemAsync).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await write;
    await expect(read).resolves.toEqual({ kind: 'organization', organizationId: 'org-a' });
  });

  it('does not let a failed read block later writes', async () => {
    hoisted.getItemAsync.mockRejectedValueOnce(new Error('keychain locked'));
    await expect(readOrganizationSelection()).rejects.toThrow('keychain locked');

    await writeOrganizationSelection('org-a', () => true);

    expect(hoisted.setAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY, 'org-a');
  });
});

describe('sign-out and account-switch fencing', () => {
  it('drops a selection write scheduled while the auth-transition fence is active', async () => {
    setSignOutActive(true);

    await writeOrganizationSelection('org-previous', () => true);

    expect(hoisted.setAccountMetadata).not.toHaveBeenCalled();
    expect(hoisted.deleteAccountMetadata).not.toHaveBeenCalled();
  });

  it('drops a queued write that would otherwise land after a clear', async () => {
    const gate = Promise.withResolvers<undefined>();
    hoisted.deleteAccountMetadata.mockImplementationOnce(async () => {
      await gate.promise;
    });

    const clear = clearOrganizationSelection();
    const write = writeOrganizationSelection('org-previous', () => true);
    setSignOutActive(true);
    gate.resolve(undefined);
    await clear;
    await write;

    expect(hoisted.setAccountMetadata).not.toHaveBeenCalled();
  });
});

describe('decodeOrganizationSelection', () => {
  it('decodes a plain value as an organization and the sentinel as Personal', () => {
    expect(decodeOrganizationSelection('org-a')).toEqual({
      kind: 'organization',
      organizationId: 'org-a',
    });
    expect(decodeOrganizationSelection(PERSONAL_ORGANIZATION_SELECTION_MARKER)).toEqual({
      kind: 'personal',
    });
    expect(decodeOrganizationSelection(null)).toEqual({ kind: 'unset' });
    expect(decodeOrganizationSelection('', 'personal')).toEqual({ kind: 'personal' });
    expect(organizationIdFromStoredSelection(PERSONAL_ORGANIZATION_SELECTION_MARKER)).toBeNull();
    expect(organizationIdFromStoredSelection('org-a')).toBe('org-a');
  });

  it('ignores the legacy marker when the canonical key names an organization', () => {
    expect(decodeOrganizationSelection('org-a', 'personal')).toEqual({
      kind: 'organization',
      organizationId: 'org-a',
    });
  });
});

describe('clearOrganizationSelection', () => {
  it('deletes both keys when one delete fails and rethrows the first failure', async () => {
    const failure = new Error('org delete failed');
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.reject(failure);
      }
      return Promise.resolve();
    });

    await expect(clearOrganizationSelection()).rejects.toBe(failure);
    expect(hoisted.deleteAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
    expect(hoisted.deleteAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_PERSONAL_STORAGE_KEY);
  });

  it('serializes behind an in-flight selection write', async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<undefined>();
    hoisted.setAccountMetadata.mockImplementation(async (key: string) => {
      order.push(`set:${key}`);
      await gate.promise;
    });
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      order.push(`delete:${key}`);
      return Promise.resolve();
    });

    const write = writeOrganizationSelection('org-a', () => true);
    const clear = clearOrganizationSelection();
    await Promise.resolve();
    expect(order).toEqual([`set:${ORGANIZATION_STORAGE_KEY}`]);

    gate.resolve(undefined);
    await write;
    await clear;
    expect(order).toEqual([
      `set:${ORGANIZATION_STORAGE_KEY}`,
      `delete:${ORGANIZATION_PERSONAL_STORAGE_KEY}`,
      `delete:${ORGANIZATION_STORAGE_KEY}`,
      `delete:${ORGANIZATION_PERSONAL_STORAGE_KEY}`,
    ]);
  });
});
