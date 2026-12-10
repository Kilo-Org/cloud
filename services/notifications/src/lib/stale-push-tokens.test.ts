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
});
