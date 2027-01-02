import { describe, expect, test } from '@jest/globals';
import { BENCHMARK_PLATFORM_PROJECT_ID } from '@kilocode/auto-routing-contracts';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  bouncer_usage_event_outbox,
  kilocode_users,
  microdollar_usage,
  organization_memberships,
  organization_user_usage,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { defineMicrodollarUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { captureException } from '@sentry/nextjs';
import {
  maybePerformAutoTopUp,
  maybePerformOrganizationAutoTopUp,
} from '@kilocode/web-shared/lib/autoTopUp';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import * as organizationUsageScheduling from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  insertUsageRecord,
  insertUsageRecordBatch,
  saveUsageRelatedDataBatchLocally,
} from './processUsage';

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('next/server', () => ({
  ...jest.requireActual<object>('next/server'),
  after: jest.fn((fn: () => void | Promise<void>) => {
    void fn();
  }),
}));

jest.mock('@kilocode/web-shared/lib/autoTopUp', () => ({
  maybePerformAutoTopUp: jest.fn(async () => {}),
  maybePerformOrganizationAutoTopUp: jest.fn(async () => {}),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-usage'),
  scheduleOrganizationLowBalanceAlert: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus', () => ({
  maybeIssueKiloPassBonusFromUsageThreshold: jest.fn(async () => {}),
}));

describe('insertUsageRecordBatch', () => {
  test('isolates organization rows from personal balances and reports first personal usage once', async () => {
    const user = await insertTestUser({
      microdollars_used: 0,
      has_usage: false,
      auto_top_up_enabled: true,
    });
    const organization = await createTestOrganization(`usage-batch-${user.id}`, user.id, 10_000);
    const fixture = await defineMicrodollarUsage();

    const makeItem = (id: string, overrides: { organization_id: string | null; cost: number }) => ({
      core: {
        ...fixture.core,
        ...overrides,
        id,
        kilo_user_id: user.id,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const items = [
      makeItem('00000000-0000-4000-8000-000000000001', {
        organization_id: organization.id,
        cost: 200,
      }),
      makeItem('00000000-0000-4000-8000-000000000002', {
        organization_id: null,
        cost: 100,
      }),
      makeItem('00000000-0000-4000-8000-000000000003', {
        organization_id: null,
        cost: 50,
      }),
    ];

    const results = await insertUsageRecordBatch(items);

    expect(
      results.map(result => ({
        usageId: result?.usageId,
        wasRedelivery: result?.wasRedelivery,
        isFirstUsage: result?.isFirstUsage,
        newMicrodollarsUsed: result?.newMicrodollarsUsed,
      }))
    ).toEqual([
      {
        usageId: '00000000-0000-4000-8000-000000000001',
        wasRedelivery: false,
        isFirstUsage: false,
        newMicrodollarsUsed: null,
      },
      {
        usageId: '00000000-0000-4000-8000-000000000002',
        wasRedelivery: false,
        isFirstUsage: true,
        newMicrodollarsUsed: 100,
      },
      {
        usageId: '00000000-0000-4000-8000-000000000003',
        wasRedelivery: false,
        isFirstUsage: false,
        newMicrodollarsUsed: 150,
      },
    ]);

    const [chargedUser] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(chargedUser?.microdollars_used).toBe(150);

    const redelivery = await insertUsageRecordBatch(items);
    expect(redelivery.every(result => result?.wasRedelivery)).toBe(true);
    const [afterRedelivery] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(afterRedelivery?.microdollars_used).toBe(150);
  });

  test('reports an id owned by another user as not recorded while still writing its sibling', async () => {
    const owner = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const other = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const fixture = await defineMicrodollarUsage();
    const collidingId = '00000000-0000-4000-8000-000000000011';
    const siblingId = '00000000-0000-4000-8000-000000000012';

    const makeItem = (
      userId: string,
      id: string,
      cost: number,
      organizationId: string | null = null
    ) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: userId,
        organization_id: organizationId,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    await insertUsageRecordBatch([makeItem(owner.id, collidingId, 100)]);

    const results = await insertUsageRecordBatch([
      makeItem(other.id, collidingId, 50),
      makeItem(other.id, siblingId, 25),
    ]);

    expect(results[0]).toBeNull();
    expect(
      results[1] && {
        usageId: results[1].usageId,
        wasRedelivery: results[1].wasRedelivery,
        isFirstUsage: results[1].isFirstUsage,
        newMicrodollarsUsed: results[1].newMicrodollarsUsed,
      }
    ).toEqual({
      usageId: siblingId,
      wasRedelivery: false,
      isFirstUsage: true,
      newMicrodollarsUsed: 25,
    });

    const balances = await db
      .select({ id: kilocode_users.id, microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [owner.id, other.id]));
    expect(Object.fromEntries(balances.map(row => [row.id, row.microdollars_used]))).toEqual({
      [owner.id]: 100,
      [other.id]: 25,
    });
  });

  test('isolates a failing record and writes its siblings through the single-record fallback', async () => {
    const user = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const fixture = await defineMicrodollarUsage();
    const badId = 'not-a-uuid';
    const siblingId = '00000000-0000-4000-8000-000000000021';
    const makeItem = (id: string, cost: number) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: user.id,
        organization_id: null,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const results = await insertUsageRecordBatch([makeItem(badId, 50), makeItem(siblingId, 25)]);

    expect(results[0]).toBeNull();
    expect(
      results[1] && {
        usageId: results[1].usageId,
        wasRedelivery: results[1].wasRedelivery,
        isFirstUsage: results[1].isFirstUsage,
        newMicrodollarsUsed: results[1].newMicrodollarsUsed,
      }
    ).toEqual({
      usageId: siblingId,
      wasRedelivery: false,
      isFirstUsage: true,
      newMicrodollarsUsed: 25,
    });
    const [chargedUser] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(chargedUser?.microdollars_used).toBe(25);
  });

  test('reports a duplicate id owned by another user within the same batch as not recorded', async () => {
    const owner = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const other = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const fixture = await defineMicrodollarUsage();
    const collidingId = '00000000-0000-4000-8000-000000000031';
    const siblingId = '00000000-0000-4000-8000-000000000032';
    const makeItem = (userId: string, id: string, cost: number) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: userId,
        organization_id: null,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });
    const capture = jest.mocked(captureException);
    capture.mockClear();

    const results = await insertUsageRecordBatch([
      makeItem(owner.id, collidingId, 100),
      makeItem(owner.id, siblingId, 25),
      makeItem(other.id, collidingId, 75),
    ]);

    expect(results[0]).toMatchObject({
      usageId: collidingId,
      wasRedelivery: false,
      newMicrodollarsUsed: 100,
    });
    expect(results[1]).toMatchObject({
      usageId: siblingId,
      wasRedelivery: false,
      isFirstUsage: false,
      newMicrodollarsUsed: 125,
    });
    expect(results[2]).toBeNull();
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'insertUsageRecordBatch conflicted with another user id',
      }),
      expect.anything()
    );
    const balances = await db
      .select({ id: kilocode_users.id, microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [owner.id, other.id]));
    expect(Object.fromEntries(balances.map(row => [row.id, row.microdollars_used]))).toEqual({
      [owner.id]: 125,
      [other.id]: 0,
    });
  });

  test('keeps an owner conflict null when the batch falls back to single writes', async () => {
    const owner = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const other = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const fixture = await defineMicrodollarUsage();
    const validId = '00000000-0000-4000-8000-000000000041';
    const makeItem = (userId: string, id: string, cost: number) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: userId,
        organization_id: null,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const results = await insertUsageRecordBatch([
      makeItem(owner.id, 'not-a-uuid', 50),
      makeItem(owner.id, validId, 25),
      makeItem(other.id, validId, 75),
    ]);

    expect(results[0]).toBeNull();
    expect(results[1]).toMatchObject({
      usageId: validId,
      wasRedelivery: false,
      newMicrodollarsUsed: 25,
    });
    expect(results[2]).toBeNull();
    const balances = await db
      .select({ id: kilocode_users.id, microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [owner.id, other.id]));
    expect(Object.fromEntries(balances.map(row => [row.id, row.microdollars_used]))).toEqual({
      [owner.id]: 25,
      [other.id]: 0,
    });
  });

  test.each([
    ['zero cost', { cost: 0, project_id: null }],
    ['benchmark', { cost: 100, project_id: BENCHMARK_PLATFORM_PROJECT_ID }],
  ])(
    'schedules auto top-up when an earlier personal row is %s and a later row is eligible',
    async (_name, firstOverrides) => {
      const autoTopUp = jest.mocked(maybePerformAutoTopUp);
      autoTopUp.mockClear();
      const user = await insertTestUser({
        microdollars_used: 0,
        has_usage: false,
        auto_top_up_enabled: true,
      });
      const fixture = await defineMicrodollarUsage();
      const makeItem = (id: string, overrides: { cost: number; project_id: string | null }) => ({
        core: {
          ...fixture.core,
          id,
          kilo_user_id: user.id,
          organization_id: null,
          ...overrides,
        },
        metadata: { ...fixture.metadata, id },
        prior_microdollar_usage: 0,
        posthog_distinct_id: null,
      });

      const results = await insertUsageRecordBatch([
        makeItem(crypto.randomUUID(), firstOverrides),
        makeItem(crypto.randomUUID(), { cost: 200, project_id: null }),
        makeItem(crypto.randomUUID(), { cost: 300, project_id: null }),
      ]);

      expect(results.every(result => result && !result.wasRedelivery)).toBe(true);
      expect(autoTopUp).toHaveBeenCalledTimes(1);
      expect(autoTopUp).toHaveBeenCalledWith(
        expect.objectContaining({ id: user.id, auto_top_up_enabled: true })
      );
    }
  );

  test('attributes organization charges per record and preserves a low-balance crossing', async () => {
    const scheduleAlert = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
    );
    scheduleAlert.mockClear();
    const user = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const organization = await createTestOrganization(
      `usage-batch-org-${user.id}`,
      user.id,
      10_000,
      { minimum_balance: 0.008, minimum_balance_alert_email: ['billing@example.com'] }
    );
    const fixture = await defineMicrodollarUsage();
    const makeItem = (id: string, cost: number, createdAt: string) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: user.id,
        organization_id: organization.id,
        cost,
        created_at: createdAt,
      },
      metadata: { ...fixture.metadata, id, created_at: createdAt },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const results = await insertUsageRecordBatch([
      makeItem('00000000-0000-4000-8000-000000000061', 4_000, '2025-08-15T12:00:00Z'),
      makeItem('00000000-0000-4000-8000-000000000062', 1_000, '2025-08-16T12:00:00Z'),
    ]);

    expect(results.every(result => result && !result.wasRedelivery)).toBe(true);
    const dailyRows = await db
      .select({
        usageDate: organization_user_usage.usage_date,
        microdollarUsage: organization_user_usage.microdollar_usage,
      })
      .from(organization_user_usage)
      .where(
        and(
          eq(organization_user_usage.organization_id, organization.id),
          eq(organization_user_usage.limit_type, 'daily')
        )
      );
    expect(
      dailyRows
        .map(row => ({ date: String(row.usageDate), microdollars: Number(row.microdollarUsage) }))
        .sort((left, right) => left.date.localeCompare(right.date))
    ).toEqual([
      { date: '2025-08-15', microdollars: 4_000 },
      { date: '2025-08-16', microdollars: 1_000 },
    ]);
    expect(scheduleAlert).toHaveBeenCalledTimes(2);
    expect(
      scheduleAlert.mock.calls.filter(([, result]) => result.crossedMinimumBalance)
    ).toHaveLength(1);
    expect(scheduleAlert).toHaveBeenCalledWith(
      organization.id,
      expect.objectContaining({
        crossedMinimumBalance: true,
        recipients: ['billing@example.com'],
        minimumBalanceMicrodollars: 8_000,
      })
    );
    expect(scheduleAlert).toHaveBeenCalledWith(
      organization.id,
      expect.objectContaining({ crossedMinimumBalance: false })
    );
  });

  test('emits a completion observation for every batch item', async () => {
    const user = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const fixture = await defineMicrodollarUsage();
    const ids = ['00000000-0000-4000-8000-000000000071', '00000000-0000-4000-8000-000000000072'];
    const items = ids.map(id => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: user.id,
        organization_id: null,
        cost: 25,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    }));
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const results = await saveUsageRelatedDataBatchLocally(items, {
        entrypoint: 'writer_endpoint',
        writer_caller: 'queue',
      });

      expect(results.every(result => result && !result.wasRedelivery)).toBe(true);
      const events = info.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(
          (event): event is Record<string, unknown> => event?.event === 'usage_record_completion'
        );
      expect(events.map(event => event.usage_id).toSorted()).toEqual(ids.toSorted());
      expect(
        events.every(
          event =>
            event.outcome === 'recorded' &&
            event.entrypoint === 'writer_endpoint' &&
            event.writer_caller === 'queue'
        )
      ).toBe(true);
    } finally {
      info.mockRestore();
    }
  });

  test('schedules the Kilo Pass threshold at most once per user in a batch', async () => {
    const issueBonus = jest.mocked(maybeIssueKiloPassBonusFromUsageThreshold);
    issueBonus.mockClear();
    const user = await insertTestUser({
      microdollars_used: 0,
      has_usage: false,
      kilo_pass_threshold: 1_500_000,
    });
    const fixture = await defineMicrodollarUsage();
    const makeItem = (id: string, cost: number) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: user.id,
        organization_id: null,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const results = await insertUsageRecordBatch([
      makeItem('00000000-0000-4000-8000-000000000081', 600_000),
      makeItem('00000000-0000-4000-8000-000000000082', 600_000),
    ]);

    expect(results.every(result => result && !result.wasRedelivery)).toBe(true);
    expect(issueBonus).toHaveBeenCalledTimes(1);
    expect(issueBonus).toHaveBeenCalledWith({
      kiloUserId: user.id,
      nowIso: fixture.core.created_at,
    });
  });

  test('does not deadlock when a concurrent transaction locks the second member row and updates the organization', async () => {
    const suffix = crypto.randomUUID();
    const userA = await insertTestUser({
      id: `test-user-${suffix}-a`,
      microdollars_used: 0,
      has_usage: false,
    });
    const userB = await insertTestUser({
      id: `test-user-${suffix}-b`,
      microdollars_used: 0,
      has_usage: false,
    });
    const organization = await createTestOrganization(
      `usage-batch-deadlock-${suffix}`,
      userA.id,
      10_000
    );
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: userB.id,
      role: 'member',
    });
    const fixture = await defineMicrodollarUsage();
    const makeItem = (id: string, userId: string, cost: number) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: userId,
        organization_id: organization.id,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const seedItem = makeItem('00000000-0000-4000-8000-000000000121', userB.id, 10);
    const seeded = await insertUsageRecord(
      seedItem.core,
      seedItem.metadata,
      null,
      seedItem.prior_microdollar_usage
    );
    expect(seeded).toMatchObject({ usageId: seedItem.core.id, wasRedelivery: false });

    const { promise: memberLockHeld, resolve: signalMemberLockHeld } =
      Promise.withResolvers<number>();
    const { promise: holderMayProceed, resolve: allowHolder } = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`
        SELECT 1 FROM organization_user_usage
        WHERE organization_id = ${organization.id} AND kilo_user_id = ${userB.id}
        FOR UPDATE
      `);
      const backend = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
      const pid = backend.rows[0]?.pid;
      if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
      signalMemberLockHeld(pid);
      await holderMayProceed;
      await tx.execute(sql`
        SELECT 1 FROM organizations WHERE id = ${organization.id} FOR UPDATE NOWAIT
      `);
      await tx.execute(sql`
        UPDATE organizations SET updated_at = now() WHERE id = ${organization.id}
      `);
    });
    const holderOutcome = holder.then(
      value => ({ status: 'fulfilled' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );

    (captureException as jest.Mock).mockClear();
    const holderPid = await memberLockHeld;
    const batchItemA = makeItem('00000000-0000-4000-8000-000000000122', userA.id, 200);
    const batchItemB = makeItem('00000000-0000-4000-8000-000000000123', userB.id, 300);
    const batchOutcome = insertUsageRecordBatch([batchItemA, batchItemB]).then(
      value => ({ status: 'fulfilled' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );

    let waitingPid: number | null = null;
    try {
      for (let attempt = 0; attempt < 2000 && waitingPid === null; attempt += 1) {
        const waiting = await db.execute<{ pid: number }>(sql`
          SELECT pid::int AS pid FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        waitingPid = waiting.rows[0]?.pid ?? null;
      }
    } finally {
      allowHolder();
    }

    const [holderResult, batchResult] = await Promise.all([holderOutcome, batchOutcome]);
    expect(captureException).not.toHaveBeenCalled();
    expect(waitingPid).not.toBeNull();
    expect(holderResult.status).toBe('fulfilled');
    expect(batchResult.status).toBe('fulfilled');
    if (batchResult.status === 'fulfilled') {
      expect(batchResult.value.every(result => result && !result.wasRedelivery)).toBe(true);
    }

    const usageRows = await db
      .select({ id: microdollar_usage.id })
      .from(microdollar_usage)
      .where(
        inArray(microdollar_usage.id, [seedItem.core.id, batchItemA.core.id, batchItemB.core.id])
      );
    expect(usageRows).toHaveLength(3);

    const [chargedOrganization] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));
    expect(Number(chargedOrganization?.microdollars_used)).toBe(510);

    const dailyRows = await db
      .select({
        kilo_user_id: organization_user_usage.kilo_user_id,
        microdollar_usage: organization_user_usage.microdollar_usage,
      })
      .from(organization_user_usage)
      .where(
        and(
          eq(organization_user_usage.organization_id, organization.id),
          eq(organization_user_usage.limit_type, 'daily')
        )
      );
    expect(
      Object.fromEntries(dailyRows.map(row => [row.kilo_user_id, Number(row.microdollar_usage)]))
    ).toEqual({ [userA.id]: 200, [userB.id]: 310 });
  }, 30000);

  test('records deferred organization charges once across a redelivered batch', async () => {
    const userA = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const userB = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const organization = await createTestOrganization(
      `usage-batch-redelivery-${userA.id}`,
      userA.id,
      10_000
    );
    await db
      .update(organizations)
      .set({ auto_top_up_enabled: true })
      .where(eq(organizations.id, organization.id));
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: userB.id,
      role: 'member',
    });
    const fixture = await defineMicrodollarUsage();
    const makeItem = (id: string, userId: string, organizationId: string | null, cost: number) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: userId,
        organization_id: organizationId,
        cost,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const uppercaseDeferredId = '00000000-0000-4000-8000-00000000013B';
    const items = [
      makeItem('00000000-0000-4000-8000-000000000131', userA.id, organization.id, 200),
      makeItem(uppercaseDeferredId, userB.id, organization.id.toUpperCase(), 300),
      makeItem('00000000-0000-4000-8000-000000000133', userA.id, organization.id, 400),
      makeItem('00000000-0000-4000-8000-000000000134', userA.id, null, 100),
    ];

    (captureException as jest.Mock).mockClear();
    (maybePerformOrganizationAutoTopUp as jest.Mock).mockClear();
    const results = await insertUsageRecordBatch(items);
    expect(captureException).not.toHaveBeenCalled();
    expect(results.every(result => result && !result.wasRedelivery)).toBe(true);
    expect(results[1]?.usageId).toBe(uppercaseDeferredId);
    expect(results[1]?.createdAt).toBe(items[1].core.created_at);
    expect(maybePerformOrganizationAutoTopUp).toHaveBeenCalledTimes(1);
    expect(maybePerformOrganizationAutoTopUp).toHaveBeenCalledWith(
      expect.objectContaining({ microdollars_used: 900 })
    );
    const [topUpOrg] = (maybePerformOrganizationAutoTopUp as jest.Mock).mock.calls[0] as [
      { id: string },
    ];
    expect(topUpOrg.id.toLowerCase()).toBe(organization.id.toLowerCase());

    const orgAfterFirst = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));
    expect(Number(orgAfterFirst[0]?.microdollars_used)).toBe(900);
    const dailyAfterFirst = await db
      .select({
        kilo_user_id: organization_user_usage.kilo_user_id,
        microdollar_usage: organization_user_usage.microdollar_usage,
      })
      .from(organization_user_usage)
      .where(
        and(
          eq(organization_user_usage.organization_id, organization.id),
          eq(organization_user_usage.limit_type, 'daily')
        )
      );
    expect(
      Object.fromEntries(
        dailyAfterFirst.map(row => [row.kilo_user_id, Number(row.microdollar_usage)])
      )
    ).toEqual({ [userA.id]: 600, [userB.id]: 300 });
    const [userAfterFirst] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userA.id));
    expect(userAfterFirst?.microdollars_used).toBe(100);

    const redelivery = await insertUsageRecordBatch(items);
    expect(redelivery.every(result => result && result.wasRedelivery)).toBe(true);

    const orgAfterRedelivery = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));
    expect(Number(orgAfterRedelivery[0]?.microdollars_used)).toBe(900);
    const dailyAfterRedelivery = await db
      .select({
        kilo_user_id: organization_user_usage.kilo_user_id,
        microdollar_usage: organization_user_usage.microdollar_usage,
      })
      .from(organization_user_usage)
      .where(
        and(
          eq(organization_user_usage.organization_id, organization.id),
          eq(organization_user_usage.limit_type, 'daily')
        )
      );
    expect(
      Object.fromEntries(
        dailyAfterRedelivery.map(row => [row.kilo_user_id, Number(row.microdollar_usage)])
      )
    ).toEqual({ [userA.id]: 600, [userB.id]: 300 });
    const [userAfterRedelivery] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userA.id));
    expect(userAfterRedelivery?.microdollars_used).toBe(100);
  });

  test('enqueues bouncer usage events in one insert inside the usage batch transaction', async () => {
    const user = await insertTestUser({ microdollars_used: 0, has_usage: false });
    const fixture = await defineMicrodollarUsage();
    const ids = [
      '00000000-0000-4000-8000-000000000141',
      '00000000-0000-4000-8000-000000000142',
      '00000000-0000-4000-8000-000000000143',
    ] as const;
    const items = ids.map((id, index) => ({
      core: {
        ...fixture.core,
        id,
        kilo_user_id: user.id,
        organization_id: null,
        cost: 10,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
      bouncer_usage_event: {
        request_id: `batch-outbox-${id}`,
        payload: { cost: 10 + index },
      },
    }));
    const originalTransaction = db.transaction.bind(db);
    let outboxInserts = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      return originalTransaction(async tx => {
        const countingTx = new Proxy(tx, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            if (prop === 'insert') {
              return (...args: unknown[]) => {
                if (args[0] === bouncer_usage_event_outbox) outboxInserts += 1;
                return Reflect.apply(value, target, args);
              };
            }
            return value.bind(target);
          },
        });
        return callback(countingTx as never);
      });
    });
    try {
      const results = await insertUsageRecordBatch(items);
      expect(results.every(result => result && !result.wasRedelivery)).toBe(true);
      expect(outboxInserts).toBe(1);
      const outboxRows = await db
        .select({
          request_id: bouncer_usage_event_outbox.request_id,
          user_id: bouncer_usage_event_outbox.user_id,
        })
        .from(bouncer_usage_event_outbox)
        .where(
          inArray(
            bouncer_usage_event_outbox.request_id,
            items.map(item => item.bouncer_usage_event.request_id)
          )
        );
      expect(outboxRows.sort((a, b) => a.request_id.localeCompare(b.request_id))).toEqual(
        items
          .map(item => ({
            request_id: item.bouncer_usage_event.request_id,
            user_id: user.id,
          }))
          .sort((a, b) => a.request_id.localeCompare(b.request_id))
      );
    } finally {
      transactionSpy.mockRestore();
    }
  });
});
