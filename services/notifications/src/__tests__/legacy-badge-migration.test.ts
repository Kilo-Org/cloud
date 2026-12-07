import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

import type { NotificationChannelDO, NotificationChannelSqlDO } from '../dos/NotificationChannelDO';

const MIGRATION_KEY = 'meta:migrated_v1';
const FROZEN_KEY = 'meta:frozen_for_v2';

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

async function seedLegacy(
  userId: string,
  entries: Record<string, unknown>,
  alarmAt?: number
): Promise<void> {
  await runInDurableObject(legacyStub(userId), async (_instance, state) => {
    for (const [key, value] of Object.entries(entries)) {
      await state.storage.put(key, value);
    }
    if (alarmAt !== undefined) await state.storage.setAlarm(alarmAt);
  });
}

async function storedState<T extends NotificationChannelDO>(stub: DurableObjectStub<T>) {
  return runInDurableObject(stub, async (_instance, state) => ({
    entries: Array.from((await state.storage.list()).entries()),
    alarm: await state.storage.getAlarm(),
  }));
}

function pushInput(userId: string, idempotencyKey: string, badgeBucket?: string) {
  return {
    userId,
    presenceContext: null,
    idempotencyKey,
    badge: badgeBucket === undefined ? null : { badgeBucket, delta: 1 },
    push: {
      title: 'T',
      body: 'B',
      data: { type: 'agent_briefing' as const, url: '/agent-briefing' as const },
    },
  };
}

async function copiedChannel(stub: DurableObjectStub<NotificationChannelSqlDO>) {
  return runInDurableObject(stub, async (_instance, state) => ({
    bucket: await state.storage.get<number>('bucket:conv-1'),
    remaining: await state.storage.get<number>('bucket:conv-2'),
    total: await state.storage.get<number>('total'),
    marker: await state.storage.get(MIGRATION_KEY),
  }));
}

describe('legacy state migration', () => {
  it('copies the whole legacy storage and its alarm, then clears the legacy object', async () => {
    const userId = 'legacy-whole';
    const now = Date.now();
    const legacyAlarmAt = now + 10_000;
    const pendingRefresh = { userId, organizationId: null, dueAt: now + 60_000 };
    const refreshState = {
      revision: 1,
      updatedAt: new Date(now).toISOString(),
      apnsTimestampSeconds: 1,
    };
    await seedLegacy(
      userId,
      {
        'bucket:conv-1': 3,
        total: 3,
        'idem:delivered-key': { stage: 'delivered', ts: now },
        'rl:agent:ses_1': { expiresAt: now + 60_000, timestamps: [now] },
        'glanceable:["legacy-whole",null]': refreshState,
        'glanceable-pending:["legacy-whole",null]': pendingRefresh,
      },
      legacyAlarmAt
    );

    expect(await sqlStub(userId).listNonZeroBuckets()).toEqual([
      { badgeBucket: 'conv-1', badgeCount: 3 },
    ]);

    // Every key moved, in the old object's order, and the pending alarm came
    // with it (10 seconds is earlier than the clear's own retry deadline).
    expect(await storedState(sqlStub(userId))).toEqual({
      entries: [
        ['bucket:conv-1', 3],
        ['glanceable-pending:["legacy-whole",null]', pendingRefresh],
        ['glanceable:["legacy-whole",null]', refreshState],
        ['idem:delivered-key', { stage: 'delivered', ts: now }],
        [MIGRATION_KEY, { state: 'done' }],
        ['rl:agent:ses_1', { expiresAt: now + 60_000, timestamps: [now] }],
        ['total', 3],
      ],
      alarm: legacyAlarmAt,
    });
    expect(await storedState(legacyStub(userId))).toEqual({ entries: [], alarm: null });
  });

  it('migrates before a first mark-read subtracts from the total', async () => {
    const userId = 'legacy-mark';
    await seedLegacy(userId, { 'bucket:conv-1': 3, 'bucket:conv-2': 2, total: 5 });
    const stub = sqlStub(userId);

    expect(await stub.markBucketRead('conv-1')).toBe(2);

    expect(await copiedChannel(stub)).toEqual({
      bucket: undefined,
      remaining: 2,
      total: 2,
      marker: { state: 'done' },
    });
    expect(await storedState(legacyStub(userId))).toEqual({ entries: [], alarm: null });
  });

  it('migrates before a first dispatchPush applies its badge', async () => {
    const userId = 'legacy-dispatch';
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 });
    const stub = sqlStub(userId);

    // The suite's database mock reads no push token, which is the outcome this
    // test needs: the badge was applied before the token lookup.
    expect(await stub.dispatchPush(pushInput(userId, 'first-touch', 'conv-1'))).toEqual({
      kind: 'no_tokens',
    });

    expect(await copiedChannel(stub)).toEqual({
      bucket: 4,
      remaining: undefined,
      total: 4,
      marker: { state: 'done' },
    });
    expect(await storedState(legacyStub(userId))).toEqual({ entries: [], alarm: null });
  });

  it('migrates before a first glanceable refresh', async () => {
    const userId = 'legacy-refresh';
    await seedLegacy(userId, { 'bucket:conv-1': 2, total: 2 });
    const stub = sqlStub(userId);
    // The unit profile has no internal secret to spend on the snapshot route;
    // a refused route is enough here, the migration is what this test proves.
    vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
    try {
      await stub.refreshGlanceableSnapshot({ userId, organizationId: null });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(await copiedChannel(stub)).toEqual({
      bucket: 2,
      remaining: undefined,
      total: 2,
      marker: { state: 'done' },
    });
    expect(await storedState(legacyStub(userId))).toEqual({ entries: [], alarm: null });
  });

  it('does not resend or double-count a cutover push', async () => {
    const now = Date.now();
    const deliveredUser = 'legacy-cutover-delivered';
    await seedLegacy(deliveredUser, {
      'bucket:conv-1': 3,
      total: 3,
      'idem:k-cutover': { stage: 'delivered', ts: now },
    });
    expect(
      await sqlStub(deliveredUser).dispatchPush(
        pushInput(deliveredUser, 'k-cutover', 'conv-1')
      )
    ).toEqual({ kind: 'duplicate' });
    expect(await copiedChannel(sqlStub(deliveredUser))).toEqual({
      bucket: 3,
      remaining: undefined,
      total: 3,
      marker: { state: 'done' },
    });

    // A record left `pending` by an attempt that never completed is retried,
    // but the badge it already counted is not incremented a second time.
    const pendingUser = 'legacy-cutover-pending';
    await seedLegacy(pendingUser, {
      'bucket:conv-1': 3,
      total: 3,
      'idem:k-pending': { stage: 'pending', ts: now },
    });
    const stub = sqlStub(pendingUser);
    expect(await stub.dispatchPush(pushInput(pendingUser, 'k-pending', 'conv-1'))).toEqual({
      kind: 'no_tokens',
    });
    expect(await copiedChannel(stub)).toEqual({
      bucket: 3,
      remaining: undefined,
      total: 3,
      marker: { state: 'done' },
    });
  });

  it('freezes the legacy object against late old-Worker writes and alarm work', async () => {
    const userId = 'legacy-frozen';
    const now = Date.now();
    const legacyAlarmAt = now + 60_000;
    const expiredIdem = { stage: 'delivered', ts: now - 2 * 60 * 60 * 1000 };
    await seedLegacy(
      userId,
      { 'bucket:conv-1': 3, total: 3, 'idem:expired': expiredIdem },
      legacyAlarmAt
    );
    const legacy = legacyStub(userId);

    const exported = await legacy.freezeAndExportLegacyState();
    expect(exported.hadStorage).toBe(true);
    expect(exported.alarmAt).toBe(legacyAlarmAt);
    expect(exported.entries).toEqual([
      ['bucket:conv-1', 3],
      ['idem:expired', expiredIdem],
      ['total', 3],
    ]);

    const migrated = 'Legacy notification channel migrated to v2';
    await expect(legacy.markBucketRead('conv-1')).rejects.toThrow(migrated);
    await expect(legacy.dispatchPush(pushInput(userId, 'frozen'))).rejects.toThrow(migrated);
    await expect(
      legacy.refreshGlanceableSnapshot({ userId, organizationId: null })
    ).rejects.toThrow(migrated);

    // Its alarm does nothing at all: the expired record is still there and the
    // alarm is still armed, so no write can land after the copy passed.
    const afterAlarm = await runInDurableObject(legacy, async (instance, state) => {
      await instance.alarm();
      return {
        entries: Array.from((await state.storage.list()).entries()),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(afterAlarm).toEqual({
      entries: [
        ['bucket:conv-1', 3],
        ['idem:expired', expiredIdem],
        [FROZEN_KEY, true],
        ['total', 3],
      ],
      alarm: legacyAlarmAt,
    });
  });

  it('treats a zero-valued legacy state as state to clear', async () => {
    const userId = 'legacy-zero';
    await seedLegacy(userId, { total: 0 });

    expect(await legacyStub(userId).freezeAndExportLegacyState()).toEqual({
      entries: [['total', 0]],
      alarmAt: null,
      hadStorage: true,
    });

    const migratedUser = 'legacy-zero-migrate';
    await seedLegacy(migratedUser, { total: 0 });
    expect(await sqlStub(migratedUser).listNonZeroBuckets()).toEqual([]);
    expect(await storedState(sqlStub(migratedUser))).toEqual({
      entries: [
        [MIGRATION_KEY, { state: 'done' }],
        ['total', 0],
      ],
      alarm: expect.any(Number),
    });
    expect(await storedState(legacyStub(migratedUser))).toEqual({ entries: [], alarm: null });
  });

  it('fails closed when the legacy export fails, and succeeds on the retry', async () => {
    const userId = 'legacy-export-failure';
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 });
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // The first read of the legacy storage fails before the freeze fence, so
    // the snapshot never formed.
    await runInDurableObject(legacy, async (_instance, state) => {
      const storage = state.storage as unknown as {
        list: (options?: unknown) => Promise<Map<string, unknown>>;
      };
      const originalList = storage.list.bind(state.storage);
      let failures = 1;
      storage.list = async options => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('legacy storage unavailable');
        }
        return originalList(options);
      };
    });

    await expect(stub.markBucketRead('conv-1')).rejects.toThrow(/legacy_state_drain/);
    // Nothing was acknowledged or half-copied: no marker here, and the legacy
    // object still owns its state (no fence either).
    expect(await storedState(stub)).toEqual({ entries: [], alarm: null });
    expect(await storedState(legacy)).toEqual({
      entries: [
        ['bucket:conv-1', 3],
        ['total', 3],
      ],
      alarm: null,
    });

    expect(await stub.markBucketRead('conv-1')).toBe(0);
    expect(await storedState(legacy)).toEqual({ entries: [], alarm: null });
  });

  it('never resurrects a cleared bucket while the legacy clear is pending', async () => {
    const userId = 'legacy-pending-clear';
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 });
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // Fail the first three clears: the copy's, the mark-read's retry and the
    // read's retry. The alarm's fourth attempt succeeds.
    await runInDurableObject(legacy, async (_instance, state) => {
      const storage = state.storage as unknown as { deleteAll: () => Promise<void> };
      const originalDeleteAll = storage.deleteAll.bind(state.storage);
      let failures = 3;
      storage.deleteAll = async () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('transient legacy clear failure');
        }
        return originalDeleteAll();
      };
    });

    expect(await stub.listNonZeroBuckets()).toEqual([{ badgeBucket: 'conv-1', badgeCount: 3 }]);
    expect((await copiedChannel(stub)).marker).toEqual({
      state: 'pending_clear',
      userId,
    });

    // The copy is here, so the user's mark-read applies even while the clear
    // keeps failing.
    expect(await stub.markBucketRead('conv-1')).toBe(0);
    expect(await stub.listNonZeroBuckets()).toEqual([]);
    const armed = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(armed).not.toBeNull();

    // Nothing but the marker is left. The alarm's clear now succeeds, and the
    // reclaim may drop the marker too.
    expect(
      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.delete('total');
        await instance.alarm();
        return {
          entries: Array.from((await state.storage.list()).entries()),
          alarm: await state.storage.getAlarm(),
        };
      })
    ).toEqual({ entries: [], alarm: null });
    expect(await storedState(legacy)).toEqual({ entries: [], alarm: null });
  });

  it('reclaims an empty channel in one sweep', async () => {
    const stub = sqlStub('legacy-empty-channel');
    const deleteAllCalls = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() + 1_000);
      const deleteAll = vi.spyOn(state.storage, 'deleteAll');
      await instance.alarm();
      return {
        calls: deleteAll.mock.calls.length,
        entries: Array.from((await state.storage.list()).entries()),
        alarm: await state.storage.getAlarm(),
      };
    });

    expect(deleteAllCalls).toEqual({ calls: 1, entries: [], alarm: null });
  });
});
