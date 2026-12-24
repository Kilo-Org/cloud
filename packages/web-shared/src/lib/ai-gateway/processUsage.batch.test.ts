import { describe, expect, test } from '@jest/globals';
import { BENCHMARK_PLATFORM_PROJECT_ID } from '@kilocode/auto-routing-contracts';
import { and, eq, inArray } from 'drizzle-orm';
import { kilocode_users, organization_user_usage } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { defineMicrodollarUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { captureException } from '@sentry/nextjs';
import { maybePerformAutoTopUp } from '@kilocode/web-shared/lib/autoTopUp';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import * as organizationUsageScheduling from '@kilocode/web-shared/lib/organizations/organization-usage';
import { insertUsageRecordBatch, saveUsageRelatedDataBatchLocally } from './processUsage';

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
    expect(scheduleAlert).toHaveBeenCalledTimes(1);
    expect(scheduleAlert).toHaveBeenCalledWith(
      organization.id,
      expect.objectContaining({
        crossedMinimumBalance: true,
        recipients: ['billing@example.com'],
        minimumBalanceMicrodollars: 8_000,
      })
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
});
