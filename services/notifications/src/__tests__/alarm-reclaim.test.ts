import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

// Older than any idempotency TTL, so one sweep expires every seeded record.
const EXPIRED_AT = Date.now() - 2 * 60 * 60 * 1000;

function getDO(name: string) {
  const id = env.NOTIFICATION_CHANNEL_DO.idFromName(name);
  return env.NOTIFICATION_CHANNEL_DO.get(id);
}

describe('NotificationChannelSqlDO alarm storage reclamation', () => {
  it('deletes more than 128 expired records in bounded batches and reclaims the instance', async () => {
    const stub = getDO('user-alarm-batches');

    const result = await runInDurableObject(stub, async (instance, state) => {
      for (let i = 0; i < 200; i += 1) {
        await state.storage.put(`idem:expired-${i}`, { stage: 'delivered', ts: EXPIRED_AT });
      }
      for (let i = 0; i < 70; i += 1) {
        await state.storage.put(`rl:expired-${i}`, { expiresAt: EXPIRED_AT, timestamps: [] });
      }
      await state.storage.setAlarm(EXPIRED_AT);

      // Patch the storage method so the sweep's batching is observable; the
      // cast is the test seam, `delete` is not otherwise writable by type.
      const storage = state.storage as unknown as {
        delete: (keys: string | string[]) => Promise<unknown>;
      };
      const originalDelete = storage.delete.bind(state.storage);
      const batchSizes: number[] = [];
      storage.delete = async keys => {
        if (Array.isArray(keys)) batchSizes.push(keys.length);
        return originalDelete(keys);
      };
      const deleteAll = vi.spyOn(state.storage, 'deleteAll');
      try {
        await instance.alarm();
      } finally {
        storage.delete = originalDelete;
      }

      return {
        batchSizes,
        remaining: [...(await state.storage.list()).keys()],
        alarm: await state.storage.getAlarm(),
        deleteAllCalls: deleteAll.mock.calls.length,
      };
    });

    // 270 expired records, none of them deleted in one oversized call.
    expect(result.batchSizes.length).toBeGreaterThan(1);
    expect(Math.max(...result.batchSizes)).toBeLessThanOrEqual(128);
    expect(result.batchSizes.reduce((sum, size) => sum + size, 0)).toBe(270);
    expect(result.remaining).toEqual([]);
    expect(result.alarm).toBeNull();
    expect(result.deleteAllCalls).toBe(1);
  });

  it('reclaims an object whose storage holds only the migration marker a Stage 2/3a copy left', async () => {
    const stub = getDO('user-alarm-migrated-marker');

    const result = await runInDurableObject(stub, async (instance, state) => {
      // The Stage 2/3a copy wrote this key and nothing else ever reads it.
      await state.storage.put('meta:migrated_v1', { state: 'done' });
      await state.storage.setAlarm(EXPIRED_AT);

      const deleteAll = vi.spyOn(state.storage, 'deleteAll');
      await instance.alarm();

      return {
        remaining: [...(await state.storage.list()).keys()],
        alarm: await state.storage.getAlarm(),
        deleteAllCalls: deleteAll.mock.calls.length,
      };
    });

    expect(result).toEqual({ remaining: [], alarm: null, deleteAllCalls: 1 });
  });

  it('keeps badge counters and their storage when the sweep has nothing to reclaim', async () => {
    const stub = getDO('user-alarm-keeps-badges');

    const result = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('idem:expired', { stage: 'delivered', ts: EXPIRED_AT });
      await state.storage.put('bucket:conv1', 3);
      await state.storage.put('total', 3);

      const deleteAll = vi.spyOn(state.storage, 'deleteAll');
      await instance.alarm();

      return {
        bucket: await state.storage.get<number>('bucket:conv1'),
        total: await state.storage.get<number>('total'),
        idem: await state.storage.get('idem:expired'),
        deleteAllCalls: deleteAll.mock.calls.length,
      };
    });

    // The terminal record is gone, the counters are not: `deleteAll` would have
    // wiped live badge state, so it must not run while any key remains.
    expect(result).toEqual({ bucket: 3, total: 3, idem: undefined, deleteAllCalls: 0 });
  });
});
