import { beforeEach, describe, expect, test } from '@jest/globals';
import { admin_action_audit_logs, microdollar_usage_v2_backfill } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';
import { createSessionCallerForUser } from '@/routers/test-utils';

const checkpoint = microdollar_usage_v2_backfill;
const singleton = eq(checkpoint.singleton, true);
const pacingChange = {
  expected: { batchRows: 500, intervalMs: 5_000 },
  expectedEnabled: false,
  pacing: { batchRows: 2_125, intervalMs: 625 },
} as const;

async function adminCaller() {
  const user = await insertTestUser({ is_admin: true });
  return (await createSessionCallerForUser(user.id)).admin.usageBackfill;
}

describe('admin.usageBackfill', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('starts unconfigured and creates only the default checkpoint on first enable', async () => {
    const caller = await adminCaller();
    const initial = await caller.get();
    expect(initial).toEqual({
      state: 'unconfigured',
      enabled: false,
      scanned: 0,
      inserted: 0,
      cursorAt: null,
      endAt: null,
      lastStartedAt: null,
      batchRows: 500,
      intervalMs: 5_000,
      maxBatches: 10,
    });
    await caller.setEnabled({ enabled: false, expectedState: 'unconfigured' });
    expect(await db.select().from(checkpoint)).toEqual([]);

    await caller.setEnabled({ enabled: true, expectedState: 'unconfigured' });
    expect(await db.select().from(checkpoint)).toMatchObject([
      { singleton: true, paused: false, cursor_id: null, scanned: 0, inserted: 0 },
    ]);
    await expect(caller.get()).resolves.toMatchObject({
      enabled: true,
      cursorAt: '2025-03-01T00:00:00.000Z',
      endAt: '2026-12-23T00:00:00.000Z',
      lastStartedAt: null,
    });
  });

  test('reports waiting until the cutoff is one hour old, then running', async () => {
    const caller = await adminCaller();
    await db.insert(checkpoint).values({ end_at: sql`now() - interval '59 minutes'` });
    await expect(caller.get()).resolves.toMatchObject({ state: 'unsettled', enabled: true });

    await db
      .update(checkpoint)
      .set({ end_at: sql`now() - interval '1 hour'` })
      .where(singleton);
    await expect(caller.get()).resolves.toMatchObject({ state: 'running', enabled: true });
  });

  test('changes only pacing, preserves a manual pause and audits stale edits', async () => {
    const caller = await adminCaller();
    const [initial] = await db
      .insert(checkpoint)
      .values({
        paused: true,
        cursor_id: crypto.randomUUID(),
        scanned: 800,
        inserted: 750,
        last_started_at: sql`now()`,
      })
      .returning();
    await caller.setPacing(pacingChange);
    await expect(caller.get()).resolves.toMatchObject({
      ...pacingChange.pacing,
      maxBatches: 80,
      state: 'paused',
      enabled: false,
    });
    await expect(
      caller.setPacing({ ...pacingChange, pacing: { batchRows: 250, intervalMs: 10_000 } })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await db.select().from(checkpoint)).toEqual([
      { ...initial, batch_rows: 2_125, interval_ms: 625 },
    ]);
    await expect(
      caller.setEnabled({
        enabled: true,
        expectedState: 'paused',
        expectedPacing: pacingChange.expected,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await caller.setEnabled({
      enabled: true,
      expectedState: 'paused',
      expectedPacing: pacingChange.pacing,
    });
    await expect(caller.get()).resolves.toMatchObject({ ...pacingChange.pacing, enabled: true });
    const audit = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.action, 'usage_backfill.set_pacing'));
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          outcome: 'success',
          metadata: expect.objectContaining(pacingChange),
        }),
        expect.objectContaining({
          outcome: 'failure',
          metadata: expect.objectContaining({ errorCode: 'CONFLICT' }),
        }),
      ])
    );
  });

  test('rejects a paused edit after resume but allows a pause after a live pace change', async () => {
    const caller = await adminCaller();
    await db.insert(checkpoint).values({ paused: true, end_at: '2025-03-02T00:00:00Z' });
    await caller.setEnabled({
      enabled: true,
      expectedState: 'paused',
      expectedPacing: pacingChange.expected,
    });
    await expect(caller.setPacing(pacingChange)).rejects.toMatchObject({ code: 'CONFLICT' });
    await caller.setPacing({ ...pacingChange, expectedEnabled: true });
    await caller.setEnabled({
      enabled: false,
      expectedState: 'running',
      expectedPacing: pacingChange.expected,
    });
    await expect(caller.get()).resolves.toMatchObject({ ...pacingChange.pacing, enabled: false });
  });

  test('does not configure or restart a backfill by saving pacing', async () => {
    const caller = await adminCaller();
    await expect(caller.setPacing(pacingChange)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await db.select().from(checkpoint)).toEqual([]);
    const end = '2025-03-02T00:00:00Z';
    const [complete] = await db
      .insert(checkpoint)
      .values({ cursor_at: end, end_at: end })
      .returning();
    await expect(caller.setPacing(pacingChange)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await db.select().from(checkpoint)).toEqual([complete]);
  });

  test('rejects invalid pacing on the server', async () => {
    const caller = await adminCaller();
    const [initial] = await db.insert(checkpoint).values({}).returning();
    for (const pacing of [
      { batchRows: 5_001, intervalMs: 1_000 },
      { batchRows: 99, intervalMs: 1_000 },
      { batchRows: 500.5, intervalMs: 1_000 },
      { batchRows: 500, intervalMs: 499 },
      { batchRows: 500, intervalMs: 10_001 },
      { batchRows: 500, intervalMs: 500.5 },
    ]) {
      await expect(
        caller.setPacing({ ...pacingChange, expectedEnabled: true, pacing })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(await db.select().from(checkpoint)).toEqual([initial]);
  });

  test('allows correction but not resumption at a previously stored out-of-range pace', async () => {
    const caller = await adminCaller();
    await db.insert(checkpoint).values({ paused: true, interval_ms: 250 });
    const expected = { batchRows: 500, intervalMs: 250 };
    await expect(caller.get()).resolves.toMatchObject({ ...expected, maxBatches: null });
    await expect(
      caller.setEnabled({ enabled: true, expectedState: 'paused', expectedPacing: expected })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await caller.setPacing({ ...pacingChange, expected });
    await expect(caller.get()).resolves.toMatchObject({ ...pacingChange.pacing, enabled: false });
  });

  test('preserves the checkpoint across pause and resume and returns only ISO progress fields', async () => {
    const caller = await adminCaller();
    const [initial] = await db
      .insert(checkpoint)
      .values({
        cursor_at: '2025-03-01 01:02:03.456789-05',
        cursor_id: crypto.randomUUID(),
        end_at: '2025-03-02 00:00:00+00',
        last_started_at: '2025-03-02 01:02:03.456+02',
        scanned: 12_345,
        inserted: 12_000,
      })
      .returning();
    const current = await caller.get();
    await caller.setEnabled({ enabled: false, expectedState: current.state });
    expect(await db.select().from(checkpoint)).toEqual([{ ...initial, paused: true }]);
    await expect(caller.get()).resolves.toEqual({
      ...current,
      state: 'paused',
      enabled: false,
      scanned: 12_345,
      inserted: 12_000,
      cursorAt: '2025-03-01T06:02:03.456Z',
      endAt: '2025-03-02T00:00:00.000Z',
      lastStartedAt: '2025-03-01T23:02:03.456Z',
    });

    await caller.setEnabled({
      enabled: true,
      expectedState: 'paused',
      expectedPacing: pacingChange.expected,
    });
    expect(await db.select().from(checkpoint)).toEqual([initial]);
  });

  test('rejects stale activation and active requests after a manual pause and audits both outcomes', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const { admin: adminApi } = await createSessionCallerForUser(admin.id);
    const caller = adminApi.usageBackfill;
    await caller.setEnabled({ enabled: true, expectedState: 'unconfigured' });
    const active = await caller.get();

    await db.update(checkpoint).set({ paused: true }).where(singleton);
    await expect(
      caller.setEnabled({ enabled: true, expectedState: 'unconfigured' })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      caller.setEnabled({ enabled: true, expectedState: active.state })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(caller.get()).resolves.toMatchObject({ state: 'paused', enabled: false });

    const audit = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.action, 'usage_backfill.set_enabled'));
    expect(audit).toHaveLength(3);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor_id: admin.id,
          outcome: 'success',
          target_id: null,
          metadata: expect.objectContaining({ enabled: true, expectedState: 'unconfigured' }),
        }),
        expect.objectContaining({
          actor_id: admin.id,
          outcome: 'failure',
          target_id: null,
          metadata: expect.objectContaining({
            enabled: true,
            expectedState: active.state,
            errorCode: 'CONFLICT',
          }),
        }),
      ])
    );
  });

  test.each(['unconfigured', 'paused'] as const)(
    'accepts only one of two concurrent enables from %s',
    async expectedState => {
      if (expectedState === 'paused') await db.insert(checkpoint).values({ paused: true });
      const caller = await adminCaller();
      const results = await Promise.allSettled([
        caller.setEnabled({ enabled: true, expectedState, expectedPacing: pacingChange.expected }),
        caller.setEnabled({ enabled: true, expectedState, expectedPacing: pacingChange.expected }),
      ]);
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: 'fulfilled' }),
          expect.objectContaining({
            status: 'rejected',
            reason: expect.objectContaining({ code: 'CONFLICT' }),
          }),
        ])
      );
      expect(await db.select().from(checkpoint)).toMatchObject([
        { singleton: true, paused: false },
      ]);
    }
  );

  test('leaves a completed checkpoint terminal, including when its pause flag is set', async () => {
    const caller = await adminCaller();
    const end = '2025-03-02T00:00:00.000Z';
    const [complete] = await db
      .insert(checkpoint)
      .values({ cursor_at: end, end_at: end, paused: true, scanned: 12, inserted: 11 })
      .returning();
    await expect(caller.get()).resolves.toMatchObject({
      state: 'complete',
      enabled: false,
      cursorAt: end,
      endAt: end,
    });
    await expect(
      caller.setEnabled({ enabled: true, expectedState: 'complete' })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      caller.setEnabled({ enabled: true, expectedState: 'paused' })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await caller.setEnabled({ enabled: false, expectedState: 'complete' });
    expect(await db.select().from(checkpoint)).toEqual([complete]);
  });

  test('leaves an unpaused completed checkpoint disabled and terminal', async () => {
    const caller = await adminCaller();
    const end = '2025-03-02T00:00:00.000Z';
    const [complete] = await db
      .insert(checkpoint)
      .values({ cursor_at: end, end_at: end, paused: false, scanned: 12, inserted: 11 })
      .returning();
    await expect(caller.get()).resolves.toMatchObject({
      state: 'complete',
      enabled: false,
      cursorAt: end,
      endAt: end,
    });
    await expect(
      caller.setEnabled({ enabled: true, expectedState: 'complete' })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await caller.setEnabled({ enabled: false, expectedState: 'complete' });
    expect(await db.select().from(checkpoint)).toEqual([complete]);
  });

  test('rejects non-admin reads and writes without creating a checkpoint', async () => {
    const user = await insertTestUser({ is_admin: false });
    const { admin } = await createSessionCallerForUser(user.id);
    await expect(admin.usageBackfill.get()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(admin.usageBackfill.setPacing(pacingChange)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      admin.usageBackfill.setEnabled({ enabled: true, expectedState: 'unconfigured' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await db.select().from(checkpoint)).toEqual([]);
    expect(await db.select().from(admin_action_audit_logs)).toEqual([]);
  });
});
