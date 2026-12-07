import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { NotificationChannelDO, NotificationChannelSqlDO } from '../dos/NotificationChannelDO';

// The test config binds both classes from wrangler.jsonc, with the same name
// mapping the Worker uses: `idFromName(userId)`.
function legacyStub(userId: string): DurableObjectStub<NotificationChannelDO> {
  const namespace = env.LEGACY_NOTIFICATION_CHANNEL_DO;
  if (namespace === undefined) throw new Error('LEGACY_NOTIFICATION_CHANNEL_DO is not bound');
  return namespace.get(namespace.idFromName(userId));
}

function sqlStub(userId: string): DurableObjectStub<NotificationChannelSqlDO> {
  return env.NOTIFICATION_CHANNEL_DO.get(env.NOTIFICATION_CHANNEL_DO.idFromName(userId));
}

async function seedLegacyBadges(
  userId: string,
  buckets: Record<string, number>,
  total: number
): Promise<void> {
  await runInDurableObject(legacyStub(userId), async (_instance, state) => {
    for (const [bucket, count] of Object.entries(buckets)) {
      await state.storage.put(`bucket:${bucket}`, count);
    }
    await state.storage.put('total', total);
  });
}

describe('legacy badge migration', () => {
  it('copies a legacy channel on the first badge read and clears it afterwards', async () => {
    const userId = 'legacy-list';
    await seedLegacyBadges(userId, { 'conv-1': 3, 'conv-2': 2 }, 5);
    const stub = sqlStub(userId);

    const buckets = await stub.listNonZeroBuckets();
    buckets.sort((a, b) => a.badgeBucket.localeCompare(b.badgeBucket));
    expect(buckets).toEqual([
      { badgeBucket: 'conv-1', badgeCount: 3 },
      { badgeBucket: 'conv-2', badgeCount: 2 },
    ]);

    const stored = await runInDurableObject(stub, async (_instance, state) =>
      Array.from((await state.storage.list()).entries())
    );
    expect(stored).toEqual([
      ['bucket:conv-1', 3],
      ['bucket:conv-2', 2],
      ['meta:migrated_v1', { state: 'done' }],
      ['total', 5],
    ]);

    // The legacy keys are gone once the copy committed, so nothing can copy
    // them a second time, and the drained object keeps no storage.
    expect(
      await runInDurableObject(legacyStub(userId), async (_instance, state) => ({
        entries: Array.from((await state.storage.list()).entries()),
        alarm: await state.storage.getAlarm(),
      }))
    ).toEqual({ entries: [], alarm: null });
  });

  it('drains the legacy channel before a first mark-read subtracts from the total', async () => {
    const userId = 'legacy-mark';
    await seedLegacyBadges(userId, { 'conv-1': 3, 'conv-2': 2 }, 5);
    const stub = sqlStub(userId);

    expect(await stub.markBucketRead('conv-1')).toBe(2);

    expect(
      await runInDurableObject(stub, async (_instance, state) => ({
        read: await state.storage.get<number>('bucket:conv-1'),
        remaining: await state.storage.get<number>('bucket:conv-2'),
        total: await state.storage.get<number>('total'),
        marker: await state.storage.get('meta:migrated_v1'),
      }))
    ).toEqual({ read: undefined, remaining: 2, total: 2, marker: { state: 'done' } });
  });

  it('drains the legacy channel before a first dispatchPush applies its badge', async () => {
    const userId = 'legacy-dispatch';
    await seedLegacyBadges(userId, { 'conv-1': 3 }, 3);
    const stub = sqlStub(userId);

    const outcome = await stub.dispatchPush({
      userId,
      presenceContext: null,
      idempotencyKey: 'legacy-dispatch-1',
      badge: { badgeBucket: 'conv-1', delta: 1 },
      push: { title: 'T', body: 'B', data: { type: 'agent_briefing', url: '/agent-briefing' } },
    });
    // The suite's database mock reads no push token, which is the one outcome
    // this test needs: the badge was applied before the token lookup.
    expect(outcome).toEqual({ kind: 'no_tokens' });

    expect(
      await runInDurableObject(stub, async (_instance, state) => ({
        bucket: await state.storage.get<number>('bucket:conv-1'),
        total: await state.storage.get<number>('total'),
        marker: await state.storage.get('meta:migrated_v1'),
      }))
    ).toEqual({ bucket: 4, total: 4, marker: { state: 'done' } });
  });

  it('never re-copies a pending clear; the alarm finishes it before reclaiming', async () => {
    const userId = 'legacy-clear-retry';
    await seedLegacyBadges(userId, { 'conv-1': 3 }, 3);
    const stub = sqlStub(userId);
    const legacy = legacyStub(userId);

    // Fail the legacy delete three times: the first two are the badge paths'
    // clear attempts, the third is the alarm's. The fourth succeeds.
    await runInDurableObject(legacy, async (_instance, state) => {
      const storage = state.storage as unknown as {
        delete: (keys: string | string[]) => Promise<unknown>;
      };
      const originalDelete = storage.delete.bind(state.storage);
      let failures = 3;
      storage.delete = async keys => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('transient legacy delete failure');
        }
        return originalDelete(keys);
      };
    });

    // The copy commits and the marker records that only the clear is left.
    expect((await stub.listNonZeroBuckets())[0]).toEqual({
      badgeBucket: 'conv-1',
      badgeCount: 3,
    });
    expect(
      await runInDurableObject(stub, async (_instance, state) => ({
        bucket: await state.storage.get<number>('bucket:conv-1'),
        marker: await state.storage.get('meta:migrated_v1'),
      }))
    ).toEqual({
      bucket: 3,
      marker: { state: 'pending_clear', userId: 'legacy-clear-retry' },
    });
    expect(
      await runInDurableObject(legacy, (_instance, state) =>
        state.storage.get<number>('bucket:conv-1')
      )
    ).toBe(3);

    // A later call retries the clear and never adds the same badge again.
    expect((await stub.listNonZeroBuckets())[0]).toEqual({
      badgeBucket: 'conv-1',
      badgeCount: 3,
    });

    // Nothing but the marker is left, and the alarm's clear still fails: the
    // sweep must keep the marker and schedule the retry, not reclaim.
    const retryScheduled = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.delete(['bucket:conv-1', 'total']);
      await instance.alarm();
      return {
        entries: Array.from((await state.storage.list()).entries()),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(retryScheduled.entries).toEqual([
      ['meta:migrated_v1', { state: 'pending_clear', userId: 'legacy-clear-retry' }],
    ]);
    expect(retryScheduled.alarm).not.toBeNull();

    // The retry's clear now succeeds, and the sweep reclaims the marker too.
    expect(
      await runInDurableObject(stub, async (instance, state) => {
        await instance.alarm();
        return {
          entries: Array.from((await state.storage.list()).entries()),
          alarm: await state.storage.getAlarm(),
        };
      })
    ).toEqual({ entries: [], alarm: null });
    expect(
      await runInDurableObject(legacy, async (_instance, state) => ({
        entries: Array.from((await state.storage.list()).entries()),
        alarm: await state.storage.getAlarm(),
      }))
    ).toEqual({ entries: [], alarm: null });
  });

  it('records an empty legacy channel in one check and reclaims a marker-only object', async () => {
    const userId = 'legacy-empty';
    const stub = sqlStub(userId);

    expect(await stub.listNonZeroBuckets()).toEqual([]);
    expect(
      await runInDurableObject(stub, async (_instance, state) => ({
        bucket: await state.storage.get<number>('bucket:never'),
        total: await state.storage.get<number>('total'),
        marker: await state.storage.get('meta:migrated_v1'),
      }))
    ).toEqual({ bucket: undefined, total: undefined, marker: { state: 'done' } });

    expect(
      await runInDurableObject(stub, async (instance, state) => {
        await instance.alarm();
        return {
          entries: Array.from((await state.storage.list()).entries()),
          alarm: await state.storage.getAlarm(),
        };
      })
    ).toEqual({ entries: [], alarm: null });
  });
});
