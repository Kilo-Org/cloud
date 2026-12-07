import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbClient from '@kilocode/db/client';

import { NotificationChannelDO, type NotificationChannelSqlDO } from '../dos/NotificationChannelDO';

function installEmptyDbMock() {
  const emptyResult = () => {
    const rows = Promise.resolve([]);
    return Object.assign(rows, { limit: () => rows });
  };
  const query = {
    where: emptyResult,
    innerJoin: () => query,
    leftJoin: () => query,
  };
  const fakeDb = {
    select: () => ({ from: () => query }),
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: async () => undefined,
        onConflictDoNothing: async () => undefined,
      }),
    }),
    delete: () => ({ where: async () => undefined }),
  };
  vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(fakeDb as unknown as dbClient.WorkerDb);
}
const MIGRATION_KEY = 'meta:migrated_v1';
const FROZEN_KEY = 'meta:frozen_for_v2';
const MIGRATED_ERROR = 'Legacy notification channel migrated to v2';

// The test config binds both classes from wrangler.jsonc with the same name
// mapping the Worker uses: `idFromName(userId)`.
function legacyStub(userId: string): DurableObjectStub<NotificationChannelDO> {
  const namespace = env.LEGACY_NOTIFICATION_CHANNEL_DO;
  if (namespace === undefined) throw new Error('LEGACY_NOTIFICATION_CHANNEL_DO is not bound');
  return namespace.get(namespace.idFromName(userId));
}

function sqlStub(userId: string): DurableObjectStub<NotificationChannelSqlDO> {
  return env.NOTIFICATION_CHANNEL_SQL_DO.get(env.NOTIFICATION_CHANNEL_SQL_DO.idFromName(userId));
}

/**
 * A second instance over the real object's storage whose context carries no
 * name, as a cold isolate that cannot derive its user from `ctx.id.name`. A
 * frozen source must then resolve its destination from what it stored.
 */
function namelessContext(state: DurableObjectState): DurableObjectState {
  return new Proxy(state, {
    get(target, property) {
      if (property === 'id') return { name: undefined, toString: () => target.id.toString() };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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

// A drained source keeps only its freeze tombstone; everything else is gone.
async function drainedLegacy(userId: string) {
  const { entries, alarm } = await storedState(legacyStub(userId));
  return {
    alarm,
    entries: entries.filter(([key]) => key !== FROZEN_KEY),
    fence: entries.find(([key]) => key === FROZEN_KEY)?.[1],
  };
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
    alarm: await state.storage.getAlarm(),
  }));
}

// Catch DO RPC rejections inline so @cloudflare/vitest-plugin does not flag
// expected cross-DO failures as unhandled rejections.
async function rejectMessage(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error))
  );
}

beforeEach(() => {
  installEmptyDbMock();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('legacy state migration', () => {
  it('copies the whole legacy storage and its alarm, then clears it', async () => {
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
    const legacy = await drainedLegacy(userId);
    expect(legacy.entries).toEqual([]);
    expect(legacy.alarm).toBeNull();
    expect(legacy.fence).toMatchObject({
      userId,
      hadStorage: true,
      originalAlarmAt: legacyAlarmAt,
    });
  });

  it('migrates before a first mark-read subtracts from the total', async () => {
    const userId = 'legacy-mark';
    await seedLegacy(userId, { 'bucket:conv-1': 3, 'bucket:conv-2': 2, total: 5 });
    const stub = sqlStub(userId);

    expect(await stub.markBucketRead('conv-1')).toBe(2);

    expect(await copiedChannel(stub)).toMatchObject({
      bucket: undefined,
      remaining: 2,
      total: 2,
      marker: { state: 'done' },
    });
    expect((await drainedLegacy(userId)).entries).toEqual([]);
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

    expect(await copiedChannel(stub)).toMatchObject({
      bucket: 4,
      remaining: undefined,
      total: 4,
      marker: { state: 'done' },
    });
    expect((await drainedLegacy(userId)).entries).toEqual([]);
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

    expect(await copiedChannel(stub)).toMatchObject({
      bucket: 2,
      remaining: undefined,
      total: 2,
      marker: { state: 'done' },
    });
    expect((await drainedLegacy(userId)).entries).toEqual([]);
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
      await sqlStub(deliveredUser).dispatchPush(pushInput(deliveredUser, 'k-cutover', 'conv-1'))
    ).toEqual({ kind: 'duplicate' });
    expect(await copiedChannel(sqlStub(deliveredUser))).toMatchObject({
      bucket: 3,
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
    expect(await copiedChannel(stub)).toMatchObject({ bucket: 3, total: 3 });
  });

  it('forwards late mutations to the destination before and after the clear', async () => {
    const populated = 'legacy-forwarded';
    await seedLegacy(populated, { 'bucket:conv-1': 3, total: 3 });
    const legacy = legacyStub(populated);
    const stub = sqlStub(populated);

    const page = await legacy.freezeAndExportLegacyState(populated);
    expect(page.nextCursor).toBeNull();
    expect(page.hadStorage).toBe(true);
    expect(page.entries).toEqual([
      ['bucket:conv-1', 3],
      ['total', 3],
    ]);

    // Before the clear: the frozen source forwards the read to the destination,
    // which copies the source first and then applies the read there.
    expect(await legacy.markBucketRead('conv-1')).toBe(0);
    expect(await copiedChannel(stub)).toMatchObject({
      bucket: undefined,
      remaining: undefined,
      total: 0,
      marker: { state: 'done' },
    });
    expect((await drainedLegacy(populated)).entries).toEqual([]);

    // After the clear: a push forwards and lands on the destination too.
    expect(await legacy.dispatchPush(pushInput(populated, 'after-clear', 'conv-1'))).toEqual({
      kind: 'no_tokens',
    });
    expect(await copiedChannel(stub)).toMatchObject({ bucket: 1, total: 1 });

    // A cold isolate knows only the durable tombstone, and forwards the same way.
    const cold = await runInDurableObject(legacy, async (_instance, state) => {
      const withoutWarmth = new NotificationChannelDO(state, env as never);
      return withoutWarmth.dispatchPush(pushInput(populated, 'cold-after-clear', 'conv-2'));
    });
    expect(cold).toEqual({ kind: 'no_tokens' });
    expect(await copiedChannel(stub)).toMatchObject({ bucket: 1, remaining: 1, total: 2 });

    // A refresh forwards as well. The unit profile has no internal secret to
    // spend on the snapshot route, so a refused route is enough here.
    vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
    try {
      await legacy.refreshGlanceableSnapshot({ userId: populated, organizationId: null });
    } finally {
      vi.unstubAllGlobals();
    }
    // The forward was real: the refresh's revision record is in SQLite, so a
    // silently accepted no-op cannot pass this test.
    const refreshed = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get(`glanceable:${JSON.stringify([populated, null])}`)
    );
    expect(refreshed).toMatchObject({ revision: 1 });

    // Nothing resurrected legacy storage: every late mutation went to the
    // destination, and the source kept only the tombstone.
    const drained = await drainedLegacy(populated);
    expect(drained.entries).toEqual([]);
    expect(drained.alarm).toBeNull();
    expect(drained.fence).toMatchObject({ userId: populated });
  });

  it('forwards late mutations of an empty source instead of resurrecting it', async () => {
    const empty = 'legacy-forwarded-empty';
    expect(await sqlStub(empty).listNonZeroBuckets()).toEqual([]);
    const frozen = await drainedLegacy(empty);
    expect(frozen.fence).toMatchObject({ userId: empty, hadStorage: false });

    const legacy = legacyStub(empty);
    expect(await legacy.markBucketRead('conv-1')).toBe(0);
    expect(await legacy.dispatchPush(pushInput(empty, 'empty-forward', 'conv-1'))).toEqual({
      kind: 'no_tokens',
    });
    vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
    try {
      await legacy.refreshGlanceableSnapshot({ userId: empty, organizationId: null });
    } finally {
      vi.unstubAllGlobals();
    }

    const stub = sqlStub(empty);
    expect(await copiedChannel(stub)).toMatchObject({ bucket: 1, total: 1 });
    // The refresh forwarded to SQLite and wrote its revision record there.
    const refreshed = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get(`glanceable:${JSON.stringify([empty, null])}`)
    );
    expect(refreshed).toMatchObject({ revision: 1 });
    const drained = await drainedLegacy(empty);
    expect(drained.entries).toEqual([]);
    expect(drained.alarm).toBeNull();
    expect(drained.fence).toMatchObject({ userId: empty, hadStorage: false });
  });

  it('forwards a cold nameless source through the tombstone user id', async () => {
    const userId = 'legacy-cold-nameless';
    await seedLegacy(userId, {
      'bucket:conv-1': 3,
      total: 3,
      [FROZEN_KEY]: {
        frozenAt: Date.now(),
        userId,
        originalAlarmAt: null,
        hadStorage: true,
      },
    });
    const legacy = legacyStub(userId);

    const badgeCount = await runInDurableObject(legacy, async (_instance, state) => {
      const cold = new NotificationChannelDO(namelessContext(state), env as never);
      return cold.markBucketRead('conv-1');
    });

    // No caller id and no `ctx.id.name`: only the tombstone's user id can name
    // the destination, and the read applied to the copy it made.
    expect(badgeCount).toBe(0);
    expect(await copiedChannel(sqlStub(userId))).toMatchObject({
      bucket: undefined,
      total: 0,
      marker: { state: 'done' },
    });
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    expect(drained.fence).toMatchObject({ userId });
  });

  it('refuses a nameless source whose tombstone names no user', async () => {
    const userId = 'legacy-nameless-refusal';
    const legacy = legacyStub(userId);

    const refused = await runInDurableObject(legacy, async (_instance, state) => {
      // A fence without a user id leaves nothing to forward to, even with the
      // destination bound.
      await state.storage.put(FROZEN_KEY, {
        frozenAt: Date.now(),
        originalAlarmAt: null,
        hadStorage: false,
      });
      const cold = new NotificationChannelDO(namelessContext(state), env as never);
      return cold
        .markBucketRead('conv-1')
        .then(() => null)
        .catch((error: unknown) => (error instanceof Error ? error.message : null));
    });

    expect(refused).toBe(MIGRATED_ERROR);
    // The refusal touched nothing.
    expect((await storedState(legacy)).entries).toEqual([[FROZEN_KEY, expect.anything()]]);
  });

  it('answers a late badge read from the destination, not its drained storage', async () => {
    const userId = 'legacy-late-read';
    await seedLegacy(userId, { 'bucket:conv-1': 3, 'bucket:conv-2': 1, total: 4 });
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    expect(await stub.listNonZeroBuckets(userId)).toEqual([
      { badgeBucket: 'conv-1', badgeCount: 3 },
      { badgeBucket: 'conv-2', badgeCount: 1 },
    ]);
    // The destination moves on after the copy: the user reads conv-1.
    expect(await stub.markBucketRead('conv-1', userId)).toBe(1);

    // The source is drained to its tombstone, so this can only come from the
    // destination; a legacy snapshot would still report conv-1.
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    expect(drained.fence).toMatchObject({ userId });
    expect(await legacy.listNonZeroBuckets(userId)).toEqual([
      { badgeBucket: 'conv-2', badgeCount: 1 },
    ]);
  });

  it('refuses every late mutation when no destination is bound', async () => {
    const userId = 'legacy-unbound-refusal';
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 });
    const legacy = legacyStub(userId);
    await legacy.freezeAndExportLegacyState(userId);

    await runInDurableObject(legacy, async (_instance, state) => {
      const withoutDestination = new NotificationChannelDO(state, {} as never);
      expect(await rejectMessage(withoutDestination.markBucketRead('conv-1'))).toContain(
        MIGRATED_ERROR
      );
      expect(
        await rejectMessage(withoutDestination.dispatchPush(pushInput(userId, 'unbound')))
      ).toContain(MIGRATED_ERROR);
      expect(
        await rejectMessage(
          withoutDestination.refreshGlanceableSnapshot({ userId, organizationId: null })
        )
      ).toContain(MIGRATED_ERROR);
      expect(await rejectMessage(withoutDestination.listNonZeroBuckets(userId))).toContain(
        MIGRATED_ERROR
      );
    });

    // A refusal mutates nothing: the source still holds what it was frozen with.
    expect((await storedState(legacy)).entries).toContainEqual(['bucket:conv-1', 3]);
  });

  it('treats a zero-valued legacy state as state to clear', async () => {
    const userId = 'legacy-zero';
    await seedLegacy(userId, { total: 0 });

    expect(await legacyStub(userId).freezeAndExportLegacyState(userId)).toMatchObject({
      entries: [['total', 0]],
      nextCursor: null,
      alarmAt: null,
      hadStorage: true,
    });

    const migratedUser = 'legacy-zero-migrate';
    await seedLegacy(migratedUser, { total: 0 });
    expect(await sqlStub(migratedUser).listNonZeroBuckets()).toEqual([]);
    expect(await storedState(sqlStub(migratedUser))).toMatchObject({
      entries: [
        [MIGRATION_KEY, { state: 'done' }],
        ['total', 0],
      ],
      alarm: expect.any(Number),
    });
    expect((await drainedLegacy(migratedUser)).entries).toEqual([]);
  });

  it('fails closed when the legacy export fails, and succeeds on the retry', async () => {
    const userId = 'legacy-export-failure';
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 });
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // The first read of the legacy storage fails before the freeze tombstone,
    // so the page never formed.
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

    expect(await rejectMessage(stub.markBucketRead('conv-1'))).toMatch(/legacy_state_drain/);
    // Nothing was acknowledged or half-copied: no marker here, and the legacy
    // object still owns its state (no tombstone either).
    expect(await storedState(stub)).toEqual({ entries: [], alarm: null });
    expect(await storedState(legacy)).toEqual({
      entries: [
        ['bucket:conv-1', 3],
        ['total', 3],
      ],
      alarm: null,
    });

    expect(await stub.markBucketRead('conv-1')).toBe(0);
    expect((await drainedLegacy(userId)).entries).toEqual([]);
  });

  it('never resurrects a cleared bucket while the legacy clear is pending', async () => {
    const userId = 'legacy-pending-clear';
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 });
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // Fail the first three clears: the copy's, the mark-read's retry and the
    // read's retry. The alarm's fourth attempt succeeds.
    await runInDurableObject(legacy, async (_instance, state) => {
      const storage = state.storage as unknown as {
        delete: (keys: string | string[]) => Promise<unknown>;
      };
      const originalDelete = storage.delete.bind(state.storage);
      let failures = 3;
      storage.delete = async keys => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('transient legacy clear failure');
        }
        return originalDelete(keys);
      };
    });

    expect(await stub.listNonZeroBuckets()).toEqual([{ badgeBucket: 'conv-1', badgeCount: 3 }]);
    expect((await copiedChannel(stub)).marker).toEqual({ state: 'pending_clear', userId });

    // The copy is here, so the user's mark-read applies even while the clear
    // keeps failing.
    expect(await stub.markBucketRead('conv-1')).toBe(0);
    expect(await stub.listNonZeroBuckets()).toEqual([]);
    const armed = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(armed).not.toBeNull();

    // Nothing but the marker is left. The alarm's clear now succeeds, the
    // source keeps only its tombstone, and the sweep reclaims the marker.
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
    expect((await drainedLegacy(userId)).entries).toEqual([]);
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

describe('legacy migration recovery', () => {
  it('forwards a mid-drain write to the destination without holding the drain', async () => {
    const userId = 'legacy-mid-drain-forward';
    const stub = legacyStub(userId);

    const result = await runInDurableObject(stub, async (instance, state) => {
      const storage = state.storage as unknown as {
        get: (key: string) => Promise<unknown>;
      };
      const originalGet = storage.get.bind(state.storage);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let reads = 0;
      let deferred = false;
      storage.get = (async (key: string) => {
        reads += 1;
        if (!deferred) {
          deferred = true;
          entered.resolve();
          await gate.promise;
        }
        return originalGet(key);
      }) as unknown as typeof state.storage.get;

      const push = instance.dispatchPush(pushInput(userId, 'in-flight', 'conv-1'));
      await entered.promise;
      const freeze = instance.freezeAndExportLegacyState(userId);
      // Frozen in memory with no tombstone yet. This forwards to the
      // destination, whose copy waits for this export, which waits for the
      // admitted push: holding a legacy admission slot across the forward would
      // deadlock all three, so it is started here and settled last.
      const read = instance.markBucketRead('conv-1');
      const readsWhileWaiting = reads;

      gate.resolve();
      const outcome = await push;
      const page = await freeze;
      const readResult = await read;
      return { readsWhileWaiting, outcome, page, readResult };
    });

    // The export waited for the admitted push, so its writes were the state the
    // destination copied.
    expect(result.readsWhileWaiting).toBe(1);
    expect(result.outcome).toEqual({ kind: 'no_tokens' });
    expect(result.page.nextCursor).toBeNull();
    expect(result.readResult).toBe(0);
    const copied = await storedState(sqlStub(userId));
    expect(copied.entries).toContainEqual(['idem:in-flight', expect.anything()]);
    expect(copied.entries).toContainEqual([MIGRATION_KEY, { state: 'done' }]);
    expect(await copiedChannel(sqlStub(userId))).toMatchObject({
      bucket: undefined,
      total: 0,
    });
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    expect(drained.fence).toMatchObject({ userId });
  });

  it('forwards a mid-drain write through the synchronous user id capture', async () => {
    const userId = 'legacy-mid-drain-nameless';
    const stub = legacyStub(userId);

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const channel = new NotificationChannelDO(namelessContext(state), env as never);
      const storage = state.storage as unknown as {
        get: (key: string) => Promise<unknown>;
      };
      const originalGet = storage.get.bind(state.storage);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let deferred = false;
      storage.get = (async (key: string) => {
        if (!deferred) {
          deferred = true;
          entered.resolve();
          await gate.promise;
        }
        return originalGet(key);
      }) as unknown as typeof state.storage.get;

      const push = channel.dispatchPush(pushInput(userId, 'mid-drain-nameless', 'conv-1'));
      await entered.promise;
      const freeze = channel.freezeAndExportLegacyState(userId);
      // The export is suspended on the drain, so its tombstone is not written:
      // this context carries no name either, leaving only the id captured
      // before the wait to name the destination.
      const tombstone = await state.storage.get(FROZEN_KEY);
      const read = channel.markBucketRead('conv-1');

      gate.resolve();
      const outcome = await push;
      const page = await freeze;
      const readResult = await read;
      return { tombstone, outcome, page, readResult };
    });

    expect(result.tombstone).toBeUndefined();
    expect(result.outcome).toEqual({ kind: 'no_tokens' });
    expect(result.readResult).toBe(0);
    const copied = await storedState(sqlStub(userId));
    expect(copied.entries).toContainEqual(['idem:mid-drain-nameless', expect.anything()]);
    expect(await copiedChannel(sqlStub(userId))).toMatchObject({
      bucket: undefined,
      total: 0,
      marker: { state: 'done' },
    });
  });

  it('refuses a mid-drain write when no destination is bound, without waiting', async () => {
    const userId = 'legacy-mid-drain-unbound';
    const stub = legacyStub(userId);
    // The real bindings minus the destination: the push path is unchanged, so
    // only the absence of the forward target is under test.
    const legacyOnlyEnv: Partial<typeof env> = { ...env };
    legacyOnlyEnv.NOTIFICATION_CHANNEL_SQL_DO = undefined;

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const channel = new NotificationChannelDO(state, legacyOnlyEnv as never);
      const storage = state.storage as unknown as {
        get: (key: string) => Promise<unknown>;
      };
      const originalGet = storage.get.bind(state.storage);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let deferred = false;
      storage.get = (async (key: string) => {
        if (!deferred) {
          deferred = true;
          entered.resolve();
          await gate.promise;
        }
        return originalGet(key);
      }) as unknown as typeof state.storage.get;

      const push = channel.dispatchPush(pushInput(userId, 'mid-drain-unbound', 'conv-1'));
      await entered.promise;
      const freeze = channel.freezeAndExportLegacyState(userId);
      // The in-memory fence is set and the tombstone is not written yet: the
      // write must refuse now instead of waiting for the drain, and it must not
      // touch legacy storage on the way out.
      const refused = await channel
        .markBucketRead('conv-1')
        .then(() => null)
        .catch((error: unknown) => (error instanceof Error ? error.message : null));

      gate.resolve();
      const outcome = await push;
      const page = await freeze;
      return { refused, outcome, page };
    });

    expect(result.refused).toBe(MIGRATED_ERROR);
    expect(result.outcome).toEqual({ kind: 'no_tokens' });
    // The refused read cleared nothing: the admitted push's badge is intact.
    expect(result.page.entries).toContainEqual(['bucket:conv-1', 1]);
    expect(result.page.entries).toContainEqual(['total', 1]);
  });

  it('pages the export through cursors without losing or repeating a key', async () => {
    const userId = 'legacy-paged';
    const entries: Record<string, unknown> = { 'bucket:conv-1': 3, total: 3 };
    for (let i = 0; i < 5; i += 1) entries[`item:${i}`] = i;
    await seedLegacy(userId, entries);
    const legacy = legacyStub(userId);

    const copied: Array<[string, unknown]> = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await legacy.freezeAndExportLegacyState(userId, {
        cursor,
        maxBytes: 1,
      });
      copied.push(...page.entries);
      pages += 1;
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    // One entry per page, every seeded key exactly once, and never the fence.
    expect(pages).toBe(7);
    expect(copied.map(([key]) => key)).not.toContain(FROZEN_KEY);
    expect(copied.sort(([a], [b]) => a.localeCompare(b))).toEqual(
      Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))
    );
  });

  it('copies more than one full page during a migration', async () => {
    const userId = 'legacy-many-keys';
    const seeded: Record<string, unknown> = {};
    for (let i = 0; i < 250; i += 1) seeded[`item:${String(i).padStart(3, '0')}`] = i;
    await seedLegacy(userId, seeded);

    // The clear pages its reads and its deletes; record each delete batch.
    const batchSizes: number[] = [];
    await runInDurableObject(legacyStub(userId), async (_instance, state) => {
      const storage = state.storage as unknown as {
        delete: (keys: string | string[]) => Promise<unknown>;
      };
      const originalDelete = storage.delete.bind(state.storage);
      storage.delete = async keys => {
        if (Array.isArray(keys)) batchSizes.push(keys.length);
        return originalDelete(keys);
      };
    });

    expect(await sqlStub(userId).listNonZeroBuckets()).toEqual([]);

    const { entries } = await storedState(sqlStub(userId));
    const itemKeys = entries.filter(([key]) => key.startsWith('item:'));
    expect(itemKeys).toHaveLength(250);
    expect(itemKeys).toContainEqual(['item:000', 0]);
    expect(itemKeys).toContainEqual(['item:249', 249]);
    expect(entries).toContainEqual([MIGRATION_KEY, { state: 'done' }]);
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    // Every seeded key cleared in bounded batches, and the tombstone the copy
    // still depends on survived.
    expect(batchSizes.reduce((sum, size) => sum + size, 0)).toBe(250);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(128);
    expect(drained.fence).toMatchObject({ userId });
  });

  it('arms the transferred alarm before clearing the source, and retries in between', async () => {
    const userId = 'legacy-alarm-commit';
    const legacyAlarmAt = Date.now() + 5_000;
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 }, legacyAlarmAt);
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // The first destination alarm write fails. The copy is already here, so the
    // marker must stay `pending_alarm` and the source must not be cleared.
    await runInDurableObject(stub, async (_instance, state) => {
      vi.spyOn(state.storage, 'setAlarm').mockRejectedValueOnce(new Error('alarm unavailable'));
    });

    expect(await rejectMessage(stub.listNonZeroBuckets())).toContain('alarm unavailable');
    const stuck = await copiedChannel(stub);
    expect(stuck.marker).toEqual({
      state: 'pending_alarm',
      userId,
      transferredAlarmAt: legacyAlarmAt,
    });
    expect(stuck.bucket).toBe(3);
    expect(stuck.alarm).toBeNull();
    expect(await storedState(legacy)).toEqual({
      entries: [
        ['bucket:conv-1', 3],
        [FROZEN_KEY, expect.anything()],
        ['total', 3],
      ],
      alarm: legacyAlarmAt,
    });

    // The retry arms the transferred deadline first, then clears the source.
    expect(await stub.listNonZeroBuckets()).toEqual([{ badgeBucket: 'conv-1', badgeCount: 3 }]);
    const copied = await copiedChannel(stub);
    expect(copied.marker).toEqual({ state: 'done' });
    expect(copied.alarm).toBe(legacyAlarmAt);
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    expect(drained.alarm).toBeNull();
  });

  it('recovers an interrupted freeze from the legacy alarm, and re-arms on failure', async () => {
    const userId = 'legacy-recovery';
    const legacyAlarmAt = Date.now() + 60_000;
    // A cold isolate that finds the durable fence: the destination froze the
    // source, wrote its page cursor, and died before committing anything.
    await seedLegacy(
      userId,
      {
        'bucket:conv-1': 3,
        total: 3,
        [FROZEN_KEY]: {
          frozenAt: Date.now(),
          userId,
          originalAlarmAt: legacyAlarmAt,
          hadStorage: true,
        },
      },
      legacyAlarmAt
    );
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // First attempt: the destination fails, so the legacy alarm stays armed.
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = state.storage as unknown as {
        get: (key: string) => Promise<unknown>;
      };
      const originalGet = storage.get.bind(state.storage);
      let failures = 1;
      storage.get = (async (key: string) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('destination unavailable');
        }
        return originalGet(key);
      }) as unknown as typeof storage.get;
    });
    expect(await runDurableObjectAlarm(legacy)).toBe(true);
    expect((await storedState(legacy)).alarm).not.toBeNull();
    expect((await storedState(stub)).entries).toEqual([]);

    // The next alarm finishes the copy and clears the source.
    expect(await runDurableObjectAlarm(legacy)).toBe(true);
    const copied = await copiedChannel(stub);
    expect(copied.marker).toEqual({ state: 'done' });
    expect(copied.bucket).toBe(3);
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    expect(drained.alarm).toBeNull();
  });

  it('recovers a warm frozen source that never evicted, and finishes the copy', async () => {
    const userId = 'legacy-warm-recovery';
    const legacyAlarmAt = Date.now() + 60_000;
    await seedLegacy(userId, { 'bucket:conv-1': 3, total: 3 }, legacyAlarmAt);
    const legacy = legacyStub(userId);
    const stub = sqlStub(userId);

    // The live instance froze itself, then its alarm fired before anything was
    // copied: the in-memory fence is set and only the durable fence exists.
    expect(await legacy.freezeAndExportLegacyState(userId)).toEqual({
      entries: [
        ['bucket:conv-1', 3],
        ['total', 3],
      ],
      nextCursor: null,
      alarmAt: legacyAlarmAt,
      hadStorage: true,
    });
    expect((await storedState(legacy)).alarm).toBe(legacyAlarmAt);

    // The destination fails once, so the legacy alarm must stay armed.
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = state.storage as unknown as {
        get: (key: string) => Promise<unknown>;
      };
      const originalGet = storage.get.bind(state.storage);
      let failures = 1;
      storage.get = (async (key: string) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('destination unavailable');
        }
        return originalGet(key);
      }) as unknown as typeof storage.get;
    });
    expect(await runDurableObjectAlarm(legacy)).toBe(true);
    expect((await storedState(legacy)).alarm).not.toBeNull();
    expect((await storedState(stub)).entries).toEqual([]);

    // The retry finishes the copy and clears the source.
    expect(await runDurableObjectAlarm(legacy)).toBe(true);
    const copied = await copiedChannel(stub);
    expect(copied.marker).toEqual({ state: 'done' });
    expect(copied.bucket).toBe(3);
    const drained = await drainedLegacy(userId);
    expect(drained.entries).toEqual([]);
    expect(drained.alarm).toBeNull();
  });
});
