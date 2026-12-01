import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, count, eq, gte, inArray, lte, not, sql } from 'drizzle-orm';

import {
  microdollar_usage,
  organization_memberships,
  organizations,
  usage_hourly,
} from '@kilocode/db/schema';
import { AUTOCOMPLETE_MODEL } from '@kilocode/web-shared/lib/constants';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { insertUsageWithOverrides } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import {
  AdoptionInteractionsUnavailableError,
  getAgentInteractionsPerDay,
} from './ai-adoption-interactions';
import { demoOrganizationSettings } from './sales-demo-settings';

const START = '2025-08-10T23:00:00.000Z';
const SEAM = '2025-08-11T00:00:00.000Z';
const END = '2025-08-11T02:00:00.000Z';
const NOW = '2025-08-11T05:30:00.000Z';

function freezeNow(now = NOW) {
  // Do not fake the timers used by the PostgreSQL driver.
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      'nextTick',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'performance',
      'queueMicrotask',
    ],
  });
}

function sorted<T extends { userId: string | null; date: string }>(rows: T[]) {
  return [...rows].sort((a, b) => `${a.date}:${a.userId}`.localeCompare(`${b.date}:${b.userId}`));
}

describe('hourly AI adoption interactions', () => {
  const organizationIds: string[] = [];
  let organization: Awaited<ReturnType<typeof createOrganization>>;
  let otherOrganization: Awaited<ReturnType<typeof createOrganization>>;
  let active: Awaited<ReturnType<typeof insertTestUser>>;
  let otherActive: Awaited<ReturnType<typeof insertTestUser>>;

  beforeAll(async () => {
    // Jest gives each worker its own disposable database. Start clean because
    // rebuild replaces complete hours and gap tests require absent ledger rows.
    await cleanupDbForTest();
    organization = await createOrganization(`Interactions ${randomUUID()}`);
    organizationIds.push(organization.id);
    otherOrganization = await createOrganization(`Other interactions ${randomUUID()}`);
    organizationIds.push(otherOrganization.id);
    const former = await insertTestUser();
    const bot = await insertTestUser({ is_bot: true });
    const outsider = await insertTestUser();
    active = await insertTestUser();
    otherActive = await insertTestUser();

    await addUserToOrganization(organization.id, active.id, 'owner');
    await addUserToOrganization(organization.id, otherActive.id, 'billing_manager');
    await addUserToOrganization(organization.id, former.id, 'member');
    await addUserToOrganization(organization.id, bot.id, 'member');
    await addUserToOrganization(otherOrganization.id, active.id, 'member');

    const usage = [
      // The served model, not the requested model, controls autocomplete exclusion.
      { user: active, at: START, model: 'test/served', requested: AUTOCOMPLETE_MODEL },
      { user: active, at: '2025-08-10T23:10:00.000Z', model: 'test/served' },
      {
        user: active,
        at: '2025-08-10T23:20:00.000Z',
        model: AUTOCOMPLETE_MODEL,
        requested: 'test/served',
      },
      { user: active, at: '2025-08-10T23:30:00.000Z', model: null },
      { user: active, at: '2025-08-10T23:59:59.999Z', model: 'test/served' },
      { user: otherActive, at: '2025-08-10T23:44:00.000Z', model: 'test/served' },
      { user: former, at: '2025-08-10T23:40:00.000Z', model: 'test/served' },
      { user: bot, at: '2025-08-10T23:41:00.000Z', model: 'test/served' },
      { user: outsider, at: '2025-08-10T23:42:00.000Z', model: 'test/served' },
      {
        user: active,
        at: '2025-08-10T23:43:00.000Z',
        model: 'test/served',
        org: otherOrganization.id,
      },
      { user: active, at: SEAM, model: 'test/served' },
      { user: active, at: '2025-08-11T00:01:00.000Z', model: AUTOCOMPLETE_MODEL },
      { user: active, at: '2025-08-11T00:02:00.000Z', model: null },
      { user: former, at: '2025-08-11T00:10:00.000Z', model: 'test/served' },
      { user: bot, at: '2025-08-11T00:11:00.000Z', model: 'test/served' },
      { user: outsider, at: '2025-08-11T00:12:00.000Z', model: 'test/served' },
      {
        user: active,
        at: '2025-08-11T00:20:00.000Z',
        model: 'test/served',
        org: otherOrganization.id,
      },
      { user: active, at: '2025-08-11T01:59:59.999Z', model: 'test/served' },
      { user: active, at: END, model: 'test/served' },
      { user: active, at: '2025-08-11T02:00:00.001Z', model: 'test/served' },
    ];
    for (const row of usage) {
      await insertUsageWithOverrides({
        kilo_user_id: row.user.id,
        organization_id: row.org ?? organization.id,
        created_at: row.at,
        model: row.model,
        requested_model: row.requested ?? 'test/requested',
      });
    }

    // Historical usage follows current membership, not membership at usage time.
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, former.id)
        )
      );

    // Build the preceding hour and the seam hour: the latter must still be read
    // from raw usage, not added a second time from its completed rollup.
    await rebuildUsageHourlyHour(START, { db });
    await rebuildUsageHourlyHour(SEAM, { db });
    await recordUsageHours('2025-08-10T22:00:00.000Z', START);
  }, 60_000);

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(async () => {
    if (organizationIds.length > 0) {
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
  });

  test('matches the raw member/model predicate across UTC midnight and the rollup seam', async () => {
    const date = sql<string>`(${microdollar_usage.created_at} AT TIME ZONE 'UTC')::date`;
    const reference = await db
      .select({
        userId: microdollar_usage.kilo_user_id,
        date,
        requestCount: count(microdollar_usage.id),
      })
      .from(microdollar_usage)
      .where(
        and(
          eq(microdollar_usage.organization_id, organization.id),
          gte(microdollar_usage.created_at, START),
          lte(microdollar_usage.created_at, END),
          not(eq(microdollar_usage.model, AUTOCOMPLETE_MODEL)),
          inArray(microdollar_usage.kilo_user_id, [active.id, otherActive.id])
        )
      )
      .groupBy(microdollar_usage.kilo_user_id, date);

    expect(sorted(reference)).toEqual(
      sorted([
        { userId: active.id, date: '2025-08-10', requestCount: 3 },
        { userId: otherActive.id, date: '2025-08-10', requestCount: 1 },
        { userId: active.id, date: '2025-08-11', requestCount: 3 },
      ])
    );

    freezeNow();
    // Exercise the supplied transaction and ensure day grouping is UTC even if
    // the connection's session timezone is not.
    const rows = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
      return getAgentInteractionsPerDay(organization.id, START, END, tx);
    });
    expect(sorted(rows)).toEqual(sorted(reference));
  });

  test('includes only the exact end instant when the end precedes the seam', async () => {
    freezeNow();
    const rows = await getAgentInteractionsPerDay(
      organization.id,
      '2025-08-10T22:00:00.000Z',
      START,
      db
    );
    expect(rows).toEqual([{ userId: active.id, date: '2025-08-10', requestCount: 1 }]);
  });

  test('rejects a gap in the required completed hours, even when later hours are built', async () => {
    freezeNow();
    await expect(
      getAgentInteractionsPerDay(organization.id, '2025-08-10T21:00:00.000Z', END, db)
    ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
  });

  test('rejects an interior gap despite coverage on both sides', async () => {
    await recordUsageHours('2025-08-11T02:00:00.000Z', '2025-08-11T03:00:00.000Z');
    freezeNow('2025-08-11T08:30:00.000Z');
    await expect(
      getAgentInteractionsPerDay(
        organization.id,
        '2025-08-10T22:00:00.000Z',
        '2025-08-11T04:00:00.000Z',
        db
      )
    ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
  });

  test('accepts an eight-hour raw-only tail without requiring rollup coverage', async () => {
    freezeNow();
    const rows = await getAgentInteractionsPerDay(
      organization.id,
      SEAM,
      '2025-08-11T08:00:00.000Z',
      db
    );
    expect(rows).toEqual([{ userId: active.id, date: '2025-08-11', requestCount: 4 }]);
  });

  test('rejects ranges before rollup support and raw tails longer than eight hours', async () => {
    freezeNow();
    await expect(
      getAgentInteractionsPerDay(organization.id, '2025-03-31T23:00:00.000Z', END, db)
    ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
    await expect(
      getAgentInteractionsPerDay(organization.id, START, '2025-08-11T09:00:00.000Z', db)
    ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
  });

  test.each([
    { hour: '2025-08-10T22:00:00.000Z', end: START, userNumericId: null },
    { hour: START, end: SEAM, userNumericId: -1 },
  ])('rejects covered usage with unmapped user attribution ($userNumericId)', async fixture => {
    if (organization.organization_numeric_id === null) throw new Error('Missing organization ID');
    await insertUsageHourly({
      hour: fixture.hour,
      organizationNumericId: organization.organization_numeric_id,
      userNumericId: fixture.userNumericId,
      model: 'test/served',
    });
    freezeNow();
    await expect(
      getAgentInteractionsPerDay(organization.id, fixture.hour, fixture.end, db)
    ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
  });

  test('rejects covered usage with an unresolved served-model dimension', async () => {
    if (organization.organization_numeric_id === null || active.user_numeric_id === null) {
      throw new Error('Missing numeric ID');
    }
    const hour = '2025-08-10T20:00:00.000Z';
    const end = '2025-08-10T21:00:00.000Z';
    await recordUsageHours(hour, end);
    await insertUsageHourly({
      hour,
      organizationNumericId: organization.organization_numeric_id,
      userNumericId: active.user_numeric_id,
      model: 'test/served',
    });
    await db
      .update(usage_hourly)
      .set({ model_id: -1 })
      .where(
        and(
          eq(usage_hourly.hour, hour),
          eq(usage_hourly.organization_numeric_id, organization.organization_numeric_id)
        )
      );
    freezeNow();
    await expect(getAgentInteractionsPerDay(organization.id, hour, end, db)).rejects.toBeInstanceOf(
      AdoptionInteractionsUnavailableError
    );
  });

  test('rejects historical coverage built before the organization existed', async () => {
    await db
      .update(organizations)
      .set({ created_at: '2100-01-01T00:00:00.000Z' })
      .where(eq(organizations.id, otherOrganization.id));
    try {
      freezeNow();
      await expect(
        getAgentInteractionsPerDay(otherOrganization.id, START, END, db)
      ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
    } finally {
      jest.useRealTimers();
      await db
        .update(organizations)
        .set({ created_at: otherOrganization.created_at })
        .where(eq(organizations.id, otherOrganization.id));
    }
  });

  test('rejects demo organizations whose synthetic usage is not in the rollup', async () => {
    await db
      .update(organizations)
      .set({ settings: demoOrganizationSettings(new Date()) })
      .where(eq(organizations.id, otherOrganization.id));
    freezeNow();
    await expect(
      getAgentInteractionsPerDay(otherOrganization.id, START, END, db)
    ).rejects.toBeInstanceOf(AdoptionInteractionsUnavailableError);
  });
});
