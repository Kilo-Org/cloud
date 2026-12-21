import type { WorkerDb } from '@kilocode/db/client';
import { describe, expect, it, vi } from 'vitest';
import { deleteStalePushRegistrations } from './stale-push-tokens';

describe('deleteStalePushRegistrations', () => {
  it('deletes only versioned registrations and skips unversioned pairs', async () => {
    const where = vi.fn(async () => undefined);
    const fakeDb = { delete: vi.fn(() => ({ where })) } as unknown as WorkerDb;

    const result = await deleteStalePushRegistrations(fakeDb, [
      {
        token: 'ExponentPushToken[versioned]',
        registrationId: 'registration-1',
        registrationUpdatedAt: '1700000000.5',
      },
      { token: 'ExponentPushToken[legacy]' },
      { token: 'ExponentPushToken[half]', registrationId: 'registration-2' },
    ]);

    expect(result).toEqual({ deleted: 1, skippedUnversioned: 2 });
    expect(where).toHaveBeenCalledOnce();
  });

  it('deletes nothing for an empty batch', async () => {
    const fakeDb = { delete: vi.fn() } as unknown as WorkerDb;
    await expect(deleteStalePushRegistrations(fakeDb, [])).resolves.toEqual({
      deleted: 0,
      skippedUnversioned: 0,
    });
    expect(fakeDb.delete).not.toHaveBeenCalled();
  });

  it('batches versioned version-checked deletes and skips unversioned registrations', async () => {
    const where = vi.fn(async () => undefined);
    const deleteFn = vi.fn(() => ({ where }));
    const fakeDb = { delete: deleteFn } as unknown as WorkerDb;

    const result = await deleteStalePushRegistrations(fakeDb, [
      {
        token: 'ExponentPushToken[versioned-1]',
        registrationId: 'registration-1',
        registrationUpdatedAt: '1700000000.5',
      },
      {
        token: 'ExponentPushToken[versioned-2]',
        registrationId: 'registration-2',
        registrationUpdatedAt: '1700000000.6',
      },
      { token: 'ExponentPushToken[legacy]' },
    ]);

    expect(result).toEqual({ deleted: 2, skippedUnversioned: 1 });
    expect(deleteFn).toHaveBeenCalledOnce();
    expect(where).toHaveBeenCalledOnce();
  });

  it('chunks versioned deletes into batches of at most 100 registrations', async () => {
    const where = vi.fn(async () => undefined);
    const deleteFn = vi.fn(() => ({ where }));
    const fakeDb = { delete: deleteFn } as unknown as WorkerDb;
    const registrations = Array.from({ length: 150 }, (_, index) => ({
      token: `ExponentPushToken[device-${index}]`,
      registrationId: `registration-${index}`,
      registrationUpdatedAt: `1700000000.${index}`,
    }));

    const result = await deleteStalePushRegistrations(fakeDb, registrations);

    expect(result).toEqual({ deleted: 150, skippedUnversioned: 0 });
    expect(deleteFn).toHaveBeenCalledTimes(2);
    expect(where).toHaveBeenCalledTimes(2);
  });
});
