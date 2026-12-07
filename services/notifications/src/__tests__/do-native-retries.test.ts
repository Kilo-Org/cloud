import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type * as do_module from '../dos/NotificationChannelDO';

type DOStub = DurableObjectStub<do_module.NotificationChannelDO> & {
  markBucketRead: (bucket: string) => Promise<number>;
  listNonZeroBuckets: () => Promise<{ badgeBucket: string; badgeCount: number }[]>;
};

function getDO(name: string): DOStub {
  const id = env.NOTIFICATION_CHANNEL_DO.idFromName(name);
  return env.NOTIFICATION_CHANNEL_DO.get(id) as unknown as DOStub;
}

// Every stored key plus the pending alarm: a pure read must leave both as they
// were, so a native retry of it cannot replay a write.
async function snapshot(stub: DOStub) {
  return runInDurableObject(stub, async (_inst, state) => ({
    entries: Array.from((await state.storage.list()).entries()),
    alarm: await state.storage.getAlarm(),
  }));
}

describe('native Durable Object retries', () => {
  it('answers repeated empty listNonZeroBuckets reads identically and writes nothing', async () => {
    const stub = getDO('retry-empty');
    const before = await snapshot(stub);

    expect(await stub.listNonZeroBuckets()).toEqual([]);
    expect(await stub.listNonZeroBuckets()).toEqual([]);

    expect(await snapshot(stub)).toEqual(before);
  });

  it('answers repeated populated listNonZeroBuckets reads identically and leaves storage and alarm untouched', async () => {
    const stub = getDO('retry-populated');
    const alarmAt = Date.now() + 10 * 60 * 1000;
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put<number>('bucket:kiloclaw:sb1:conv1', 2);
      await state.storage.put<number>('bucket:kiloclaw:sb1:conv2', 5);
      await state.storage.put<number>('bucket:zeroed', 0);
      await state.storage.put<number>('total', 7);
      await state.storage.setAlarm(alarmAt);
    });
    const before = await snapshot(stub);

    const first = await stub.listNonZeroBuckets();
    first.sort((a, b) => a.badgeBucket.localeCompare(b.badgeBucket));
    expect(first).toEqual([
      { badgeBucket: 'kiloclaw:sb1:conv1', badgeCount: 2 },
      { badgeBucket: 'kiloclaw:sb1:conv2', badgeCount: 5 },
    ]);

    expect(await stub.listNonZeroBuckets()).toEqual(await stub.listNonZeroBuckets());
    expect(await snapshot(stub)).toEqual(before);
  });

  it('keeps markBucketRead a writing call so a replay cannot be absorbed', async () => {
    const stub = getDO('retry-mark-read');
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put<number>('bucket:a', 2);
      await state.storage.put<number>('bucket:b', 3);
      await state.storage.put<number>('total', 5);
    });

    expect(await stub.markBucketRead('a')).toBe(3);
    const afterFirst = await snapshot(stub);
    expect(afterFirst.entries).not.toContainEqual(['bucket:a', 2]);

    expect(await stub.markBucketRead('b')).toBe(0);
    expect(await snapshot(stub)).not.toEqual(afterFirst);
  });
});
