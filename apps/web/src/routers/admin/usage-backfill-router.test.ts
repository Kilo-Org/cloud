import { beforeEach, describe, expect, test } from '@jest/globals';
import { admin_action_audit_logs, microdollar_usage_v2_backfill } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';
import { buildMicrodollarUsageOrganizationIndexDefinition } from '@/lib/usage-partitions';
import {
  getUsageOrganizationIndexProgress,
  prepareUsageOrganizationIndex,
} from '@/lib/usage-v2-organization-indexes';
import { createSessionCallerForUser } from '@/routers/test-utils';

const checkpoint = microdollar_usage_v2_backfill;
const singleton = eq(checkpoint.singleton, true);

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
      indexesReady: expect.any(Number),
      indexesTotal: expect.any(Number),
      indexConflict: false,
      batchRows: 500,
      intervalMs: 5_000,
      maxBatches: 10,
    });
    expect(initial.indexesTotal).toBeGreaterThan(0);
    expect(initial.indexesReady).toBeLessThanOrEqual(initial.indexesTotal);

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

  test('reports index preparation before settle delay and running once settled', async () => {
    const caller = await adminCaller();
    await db.insert(checkpoint).values({ end_at: sql`now() + interval '1 hour'` });
    await db.execute(sql`CREATE TABLE microdollar_usage_v2_2097_09 PARTITION OF microdollar_usage_v2
      FOR VALUES FROM ('2097-09-01 00:00:00+00') TO ('2097-10-01 00:00:00+00')`);
    try {
      const preparing = await caller.get();
      expect(preparing.state).toBe('indexing');
      expect(preparing.indexesReady).toBeLessThan(preparing.indexesTotal);
      for (let n = preparing.indexesReady; n < preparing.indexesTotal; n++) {
        expect(await prepareUsageOrganizationIndex(db)).toMatchObject({ action: 'create' });
      }
    } finally {
      await db.execute(sql`DROP TABLE microdollar_usage_v2_2097_09`);
    }
    await expect(caller.get()).resolves.toMatchObject({ state: 'unsettled', enabled: true });

    await db
      .update(checkpoint)
      .set({ end_at: sql`now() - interval '25 hours'` })
      .where(singleton);
    await expect(caller.get()).resolves.toMatchObject({ state: 'running', enabled: true });
  }, 30_000);

  test('counts only compatible usable indexes on attached partitions', async () => {
    const partition = 'microdollar_usage_v2_2099_03';
    const index = buildMicrodollarUsageOrganizationIndexDefinition(partition, false);
    const rollback = new Error('Roll back catalog test fixtures');
    await expect(
      db.transaction(async tx => {
        const initial = await getUsageOrganizationIndexProgress(tx);
        await tx.execute(sql`
          CREATE TABLE ${sql.identifier(partition)} PARTITION OF microdollar_usage_v2
          FOR VALUES FROM ('2099-03-01 00:00:00+00') TO ('2099-04-01 00:00:00+00')
        `);
        await tx.execute(sql`
          CREATE INDEX ${sql.identifier(index.name)} ON ${sql.identifier(partition)} (created_at)
        `);
        await expect(getUsageOrganizationIndexProgress(tx)).resolves.toEqual({
          indexesReady: initial.indexesReady,
          indexesTotal: initial.indexesTotal + 1,
          indexConflict: true,
        });

        await tx.execute(sql`DROP INDEX ${sql.identifier(index.name)}`);
        await tx.execute(sql.raw(index.statement));
        await expect(getUsageOrganizationIndexProgress(tx)).resolves.toEqual({
          indexesReady: initial.indexesReady + 1,
          indexesTotal: initial.indexesTotal + 1,
          indexConflict: false,
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('excludes invalid compatible indexes from readiness without reporting a conflict', async () => {
    const partition = 'microdollar_usage_v2_2099_05';
    const index = buildMicrodollarUsageOrganizationIndexDefinition(partition, false);
    const rollback = new Error('Roll back invalid index catalog fixture');
    await expect(
      db.transaction(async tx => {
        const initial = await getUsageOrganizationIndexProgress(tx);
        await tx.execute(sql`
          CREATE TABLE ${sql.identifier(partition)} PARTITION OF microdollar_usage_v2
          FOR VALUES FROM ('2099-05-01 00:00:00+00') TO ('2099-06-01 00:00:00+00')
        `);
        await tx.execute(sql.raw(index.statement));
        await tx.execute(sql`
          UPDATE pg_catalog.pg_index
          SET indisvalid = false
          WHERE indexrelid = to_regclass(${`public.${index.name}`})
        `);
        await expect(getUsageOrganizationIndexProgress(tx)).resolves.toEqual({
          indexesReady: initial.indexesReady,
          indexesTotal: initial.indexesTotal + 1,
          indexConflict: false,
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('reports indexing while an invalid compatible index awaits cleanup', async () => {
    const caller = await adminCaller();
    await db.insert(checkpoint).values({ end_at: sql`now() - interval '25 hours'` });
    const partition = 'microdollar_usage_v2_2099_06';
    const index = buildMicrodollarUsageOrganizationIndexDefinition(partition, false);
    try {
      await db.execute(sql`
        CREATE TABLE ${sql.identifier(partition)} PARTITION OF microdollar_usage_v2
        FOR VALUES FROM ('2099-06-01 00:00:00+00') TO ('2099-07-01 00:00:00+00')
      `);
      await db.execute(sql.raw(index.statement));
      await db.execute(sql`
        UPDATE pg_catalog.pg_index
        SET indisvalid = false
        WHERE indexrelid = to_regclass(${`public.${index.name}`})
      `);
      await expect(caller.get()).resolves.toMatchObject({
        state: 'indexing',
        enabled: true,
        indexConflict: false,
      });
    } finally {
      await db.execute(sql`DROP TABLE IF EXISTS ${sql.identifier(partition)}`);
    }
  }, 30_000);

  test('surfaces hard index conflicts and permits pausing but not resuming through them', async () => {
    const caller = await adminCaller();
    await db.insert(checkpoint).values({});
    await db.execute(sql`CREATE TABLE microdollar_usage_v2_2099_04 PARTITION OF microdollar_usage_v2
      FOR VALUES FROM ('2099-04-01 00:00:00+00') TO ('2099-05-01 00:00:00+00')`);
    try {
      await db.execute(
        sql`CREATE INDEX microdollar_usage_v2_2099_04_org_numeric_created_at_idx ON microdollar_usage_v2_2099_04(cost)`
      );
      await expect(caller.get()).resolves.toMatchObject({ state: 'blocked', enabled: true });
      await caller.setEnabled({ enabled: false, expectedState: 'blocked' });
      await expect(caller.get()).resolves.toMatchObject({ state: 'blocked', enabled: false });
      await expect(
        caller.setEnabled({ enabled: true, expectedState: 'blocked' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      await db.execute(sql`DROP TABLE microdollar_usage_v2_2099_04`);
    }
  });

  test('blocks first-time activation from unconfigured while an index conflict exists', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const { admin: adminApi } = await createSessionCallerForUser(admin.id);
    const caller = adminApi.usageBackfill;
    await db.execute(sql`CREATE TABLE microdollar_usage_v2_2099_05 PARTITION OF microdollar_usage_v2
      FOR VALUES FROM ('2099-05-01 00:00:00+00') TO ('2099-06-01 00:00:00+00')`);
    try {
      await db.execute(
        sql`CREATE INDEX microdollar_usage_v2_2099_05_org_numeric_created_at_idx ON microdollar_usage_v2_2099_05(cost)`
      );
      await expect(caller.get()).resolves.toMatchObject({
        state: 'blocked',
        enabled: false,
        indexConflict: true,
      });
      await expect(
        caller.setEnabled({ enabled: true, expectedState: 'unconfigured' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        caller.setEnabled({ enabled: true, expectedState: 'blocked' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await db.select().from(checkpoint)).toEqual([]);
      await caller.setEnabled({ enabled: false, expectedState: 'blocked' });
      expect(await db.select().from(checkpoint)).toEqual([]);
      const audit = await db
        .select()
        .from(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.action, 'usage_backfill.set_enabled'));
      expect(audit).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor_id: admin.id,
            outcome: 'failure',
            target_id: null,
            metadata: expect.objectContaining({
              enabled: true,
              expectedState: 'unconfigured',
              errorCode: 'CONFLICT',
            }),
          }),
        ])
      );
    } finally {
      await db.execute(sql`DROP TABLE microdollar_usage_v2_2099_05`);
    }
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

    await caller.setEnabled({ enabled: true, expectedState: 'paused' });
    expect(await db.select().from(checkpoint)).toEqual([initial]);
  });

  test('rejects stale activation and active requests after a safety pause and audits both outcomes', async () => {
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
        caller.setEnabled({ enabled: true, expectedState }),
        caller.setEnabled({ enabled: true, expectedState }),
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
    await expect(
      admin.usageBackfill.setEnabled({ enabled: true, expectedState: 'unconfigured' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await db.select().from(checkpoint)).toEqual([]);
    expect(await db.select().from(admin_action_audit_logs)).toEqual([]);
  });
});
