import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearOrganizationSelection,
  readOrganizationSelection,
  writeOrganizationSelection,
} from './organization-selection-storage';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

const hoisted = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setAccountMetadata: vi.fn(),
  deleteAccountMetadata: vi.fn(),
}));

vi.mock('@/lib/auth/secure-store', () => ({
  getItemAsync: hoisted.getItemAsync,
}));

vi.mock('@/lib/auth/account-metadata-write', () => ({
  setAccountMetadata: hoisted.setAccountMetadata,
  deleteAccountMetadata: hoisted.deleteAccountMetadata,
}));

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.getItemAsync.mockResolvedValue(null);
  hoisted.setAccountMetadata.mockResolvedValue(undefined);
  hoisted.deleteAccountMetadata.mockResolvedValue(undefined);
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

  it('reads an explicit Personal marker only when no organization is stored', async () => {
    hoisted.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === ORGANIZATION_PERSONAL_STORAGE_KEY ? 'personal' : null)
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

  it('keeps a stored organization when the marker read would fail', async () => {
    hoisted.getItemAsync.mockImplementation((key: string) => {
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.resolve('org-a');
      }
      return Promise.reject(new Error('keychain locked'));
    });

    await expect(readOrganizationSelection()).resolves.toEqual({
      kind: 'organization',
      organizationId: 'org-a',
    });
  });
});

describe('writeOrganizationSelection', () => {
  it('writes the organization and clears the Personal marker in order', async () => {
    const order: string[] = [];
    hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
      order.push(`set:${key}:${value}`);
      return Promise.resolve();
    });
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      order.push(`delete:${key}`);
      return Promise.resolve();
    });

    await writeOrganizationSelection('org-a', () => true);

    expect(order).toEqual([
      `set:${ORGANIZATION_STORAGE_KEY}:org-a`,
      `delete:${ORGANIZATION_PERSONAL_STORAGE_KEY}`,
    ]);
  });

  it('clears the organization and writes the Personal marker for Personal', async () => {
    const order: string[] = [];
    hoisted.setAccountMetadata.mockImplementation((key: string, value: string) => {
      order.push(`set:${key}:${value}`);
      return Promise.resolve();
    });
    hoisted.deleteAccountMetadata.mockImplementation((key: string) => {
      order.push(`delete:${key}`);
      return Promise.resolve();
    });

    await writeOrganizationSelection(null, () => true);

    expect(order).toEqual([
      `delete:${ORGANIZATION_STORAGE_KEY}`,
      `set:${ORGANIZATION_PERSONAL_STORAGE_KEY}:personal`,
    ]);
  });

  it('does nothing when the selection is already superseded', async () => {
    await writeOrganizationSelection('org-a', () => false);

    expect(hoisted.setAccountMetadata).not.toHaveBeenCalled();
    expect(hoisted.deleteAccountMetadata).not.toHaveBeenCalled();
  });

  it('stops between the two keys when superseded mid-write', async () => {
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
