import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { NotificationChannelSqlDO } from '../dos/NotificationChannelDO';

function getDO(name: string): DurableObjectStub<NotificationChannelSqlDO> {
  // The SQLite channel is the migration target and the eventual routed backend.
  return env.NOTIFICATION_CHANNEL_SQL_DO.get(env.NOTIFICATION_CHANNEL_SQL_DO.idFromName(name));
}

// Every stored key plus the pending alarm: a pure read must leave both as they
// were, so a native retry of it cannot replay a write.
async function snapshot(stub: DurableObjectStub<NotificationChannelSqlDO>) {
  return runInDurableObject(stub, async (_inst, state) => ({
    entries: Array.from((await state.storage.list()).entries()),
    alarm: await state.storage.getAlarm(),
  }));
}

describe('native Durable Object retries', () => {
  it('answers repeated empty reads identically and writes nothing after the first', async () => {
    const stub = getDO('retry-empty');
    expect(await stub.listNonZeroBuckets()).toEqual([]);
    // The first read records the one-time legacy drain. A native retry of that
    // read replays the drain, which the marker turns back into a read.
    const before = await snapshot(stub);

    expect(await stub.listNonZeroBuckets()).toEqual([]);
    expect(await stub.listNonZeroBuckets()).toEqual([]);

    expect(await snapshot(stub)).toEqual(before);
  });

  it('answers repeated populated reads identically and keeps storage and alarm', async () => {
    const stub = getDO('retry-populated');
    const alarmAt = Date.now() + 10 * 60 * 1000;
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put<number>('bucket:kiloclaw:sb1:conv1', 2);
      await state.storage.put<number>('bucket:kiloclaw:sb1:conv2', 5);
      await state.storage.put<number>('bucket:zeroed', 0);
      await state.storage.put<number>('total', 7);
      await state.storage.setAlarm(alarmAt);
    });

    const first = await stub.listNonZeroBuckets();
    first.sort((a, b) => a.badgeBucket.localeCompare(b.badgeBucket));
    expect(first).toEqual([
      { badgeBucket: 'kiloclaw:sb1:conv1', badgeCount: 2 },
      { badgeBucket: 'kiloclaw:sb1:conv2', badgeCount: 5 },
    ]);
    const before = await snapshot(stub);

    expect(await stub.listNonZeroBuckets()).toEqual(await stub.listNonZeroBuckets());
    expect(await snapshot(stub)).toEqual(before);
  });
});
