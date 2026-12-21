import { afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { organization_memberships, organizations } from '@kilocode/db/schema';
import { AUTOCOMPLETE_MODEL } from '@kilocode/web-shared/lib/constants';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { withBoundedReplicaRead } from '@kilocode/web-shared/lib/organizations/bounded-replica-read';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { getAgentInteractionsPerDay as getRawAgentInteractionsPerDay } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { insertUsageWithOverrides } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import {
  AdoptionInteractionsUnavailableError,
  getAgentInteractionsPerDay,
} from './ai-adoption-interactions';
import { demoOrganizationSettings } from './sales-demo-settings';

const STALE_DAY_START = '2025-08-09T00:00:00.000Z';
const STALE_DAY_LAST_HOUR = '2025-08-09T23:00:00.000Z';
const CURRENT_DAY_START = '2025-08-10T00:00:00.000Z';
const START = '2025-08-10T23:00:00.000Z';
const MIDNIGHT = '2025-08-11T00:00:00.000Z';
// Built history ends at 01:00, so usage from there is read raw.
const FIRST_UNBUILT = '2025-08-11T01:00:00.000Z';
const END = '2025-08-11T02:00:00.000Z';
const LATER_HOUR = '2025-08-11T04:00:00.000Z';
const NOW = '2025-08-11T05:30:00.000Z';

function freezeNow(now: string) {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(now));
}

function sorted<T extends { userId: string; date: string }>(rows: T[]) {
  return [...rows].sort((a, b) => `${a.date}:${a.userId}`.localeCompare(`${b.date}:${b.userId}`));
}

function readInteractions(organizationId: string, start: string, end: string) {
  return withBoundedReplicaRead(tx => getAgentInteractionsPerDay(organizationId, start, end, tx), {
    snapshot: true,
  });
}

describe('getAgentInteractionsPerDay', () => {
  let organization: Awaited<ReturnType<typeof createOrganization>>;
  let otherOrganization: Awaited<ReturnType<typeof createOrganization>>;
  let active: Awaited<ReturnType<typeof insertTestUser>>;
  let otherActive: Awaited<ReturnType<typeof insertTestUser>>;

  beforeAll(async () => {
    // Start without recorded hours from other suites in this worker.
    await cleanupDbForTest();
    organization = await createOrganization(`Interactions ${randomUUID()}`);
    otherOrganization = await createOrganization(`Other interactions ${randomUUID()}`);
    const [former, bot, outsider] = await Promise.all([
      insertTestUser(),
      insertTestUser({ is_bot: true }),
      insertTestUser(),
    ]);
    active = await insertTestUser();
    otherActive = await insertTestUser();
    await addUserToOrganization(organization.id, active.id, 'owner');
    await addUserToOrganization(organization.id, otherActive.id, 'billing_manager');
    await addUserToOrganization(organization.id, former.id, 'member');
    await addUserToOrganization(organization.id, bot.id, 'member');
    await addUserToOrganization(otherOrganization.id, active.id, 'member');

    const served = 'test/served';
    const usage = [
      { user: active, at: STALE_DAY_START, model: served },
      { user: active, at: CURRENT_DAY_START, model: served },
      // The served model, not the requested one, decides the autocomplete exclusion.
      { user: active, at: START, model: served, requested: AUTOCOMPLETE_MODEL },
      { user: active, at: '2025-08-10T23:10:00.000Z', model: served },
      {
        user: active,
        at: '2025-08-10T23:20:00.000Z',
        model: AUTOCOMPLETE_MODEL,
        requested: served,
      },
      { user: active, at: '2025-08-10T23:30:00.000Z', model: null },
      { user: former, at: '2025-08-10T23:40:00.000Z', model: served },
      { user: bot, at: '2025-08-10T23:41:00.000Z', model: served },
      { user: outsider, at: '2025-08-10T23:42:00.000Z', model: served },
      { user: active, at: '2025-08-10T23:43:00.000Z', model: served, org: otherOrganization },
      { user: otherActive, at: '2025-08-10T23:44:00.000Z', model: served },
      { user: active, at: '2025-08-10T23:59:59.999Z', model: served },
      { user: active, at: MIDNIGHT, model: served },
      { user: active, at: '2025-08-11T00:20:00.000Z', model: served, org: otherOrganization },
      { user: active, at: '2025-08-11T00:30:00.000Z', model: AUTOCOMPLETE_MODEL },
      { user: former, at: '2025-08-11T00:40:00.000Z', model: served },
      { user: active, at: FIRST_UNBUILT, model: served },
      { user: active, at: '2025-08-11T01:30:00.000Z', model: null },
      { user: active, at: '2025-08-11T01:59:59.999Z', model: served },
      { user: active, at: END, model: served },
      { user: active, at: '2025-08-11T02:00:00.001Z', model: served },
      { user: active, at: LATER_HOUR, model: served },
    ];
    for (const row of usage) {
      await insertUsageWithOverrides({
        kilo_user_id: row.user.id,
        organization_id: (row.org ?? organization).id,
        created_at: row.at,
        model: row.model,
        requested_model: row.requested ?? 'test/requested',
      });
    }
    // Usage follows current membership, not membership at the time of use.
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, former.id)
        )
      );

    await recordUsageHours(STALE_DAY_START, FIRST_UNBUILT);
    for (const hour of [STALE_DAY_START, CURRENT_DAY_START, START, MIDNIGHT]) {
      await rebuildUsageHourlyHour(hour, { db });
    }
    await rebuildUsageDailyDay('2025-08-09', { db });
    await rebuildUsageDailyDay('2025-08-10', { db });

    // A late request and an hourly rebuild leave the recorded daily count at one.
    await insertUsageWithOverrides({
      kilo_user_id: active.id,
      organization_id: organization.id,
      created_at: STALE_DAY_LAST_HOUR,
      model: served,
    });
    await rebuildUsageHourlyHour(STALE_DAY_LAST_HOUR, { db });
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('matches raw usage per UTC day across midnight and the end of the rollup', async () => {
    freezeNow(NOW);
    const expected = sorted([
      { userId: active.id, date: '2025-08-10', requestCount: 3 },
      { userId: otherActive.id, date: '2025-08-10', requestCount: 1 },
      { userId: active.id, date: '2025-08-11', requestCount: 4 },
    ]);
    expect(sorted(await getRawAgentInteractionsPerDay(organization.id, START, END, db))).toEqual(
      expected
    );

    // Day boundaries stay UTC whatever the session time zone is.
    const rows = await withBoundedReplicaRead(
      async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        return await getAgentInteractionsPerDay(organization.id, START, END, tx);
      },
      { snapshot: true }
    );

    expect(sorted(rows)).toEqual(expected);
  });

  test('uses current daily rows and falls back to hourly after an hour rebuild', async () => {
    freezeNow(NOW);
    const rows = await withBoundedReplicaRead(
      async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        const execute = jest.spyOn(tx, 'execute');
        const interactions = await getAgentInteractionsPerDay(
          organization.id,
          STALE_DAY_START,
          END,
          tx
        );
        const dialect = new PgDialect();
        const statements = execute.mock.calls.map(([query]) =>
          typeof query === 'string' ? query : dialect.sqlToQuery(query.getSQL()).sql
        );
        // Parity alone would also pass if we always read hourly.
        expect(statements.some(statement => statement.includes('FROM usage_daily u'))).toBe(true);
        return interactions;
      },
      { snapshot: true }
    );

    expect(rows).toContainEqual({ userId: active.id, date: '2025-08-09', requestCount: 2 });
    expect(rows).toContainEqual({ userId: active.id, date: '2025-08-10', requestCount: 4 });
    expect(sorted(rows)).toEqual(
      sorted(await getRawAgentInteractionsPerDay(organization.id, STALE_DAY_START, END, db))
    );
  });

  test('uses hourly for a partial day even when its daily rollup is current', async () => {
    const end = '2025-08-10T01:00:00.000Z';
    const rows = await readInteractions(organization.id, STALE_DAY_LAST_HOUR, end);

    expect(sorted(rows)).toEqual([
      { userId: active.id, date: '2025-08-09', requestCount: 1 },
      { userId: active.id, date: '2025-08-10', requestCount: 1 },
    ]);
    expect(sorted(rows)).toEqual(
      sorted(await getRawAgentInteractionsPerDay(organization.id, STALE_DAY_LAST_HOUR, end, db))
    );
  });

  test('counts usage at the exact end once when the end hour is built', async () => {
    freezeNow(NOW);

    const rows = await readInteractions(organization.id, CURRENT_DAY_START, MIDNIGHT);

    expect(sorted(rows)).toEqual(
      sorted([
        { userId: active.id, date: '2025-08-10', requestCount: 4 },
        { userId: otherActive.id, date: '2025-08-10', requestCount: 1 },
        { userId: active.id, date: '2025-08-11', requestCount: 1 },
      ])
    );
  });

  test('is unavailable when the range starts before built history', async () => {
    freezeNow(NOW);
    const start = '2025-08-08T23:00:00.000Z';

    await expect(readInteractions(organization.id, start, END)).rejects.toThrow(
      new AdoptionInteractionsUnavailableError(start)
    );
  });

  test('reads raw from the first unbuilt hour, even when a later hour is built', async () => {
    const end = '2025-08-11T05:00:00.000Z';
    // This later hour was built without its raw request, which arrived late.
    await recordUsageHours(LATER_HOUR, end);
    try {
      freezeNow('2025-08-11T08:30:00.000Z');

      const rows = await readInteractions(organization.id, CURRENT_DAY_START, end);

      expect(sorted(rows)).toEqual(
        sorted(await getRawAgentInteractionsPerDay(organization.id, CURRENT_DAY_START, end, db))
      );
      expect(rows).toContainEqual({ userId: active.id, date: '2025-08-11', requestCount: 6 });
    } finally {
      await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${LATER_HOUR}`);
    }
  });

  test('reads up to eight hours of unbuilt usage raw, and no more', async () => {
    const end = '2025-08-11T09:00:00.000Z';
    freezeNow(end);

    const rows = await readInteractions(organization.id, START, end);

    expect(sorted(rows)).toEqual(
      sorted(await getRawAgentInteractionsPerDay(organization.id, START, end, db))
    );

    freezeNow('2025-08-11T10:00:00.000Z');
    await expect(readInteractions(organization.id, START, end)).rejects.toThrow(
      new AdoptionInteractionsUnavailableError(FIRST_UNBUILT)
    );
  });

  test('reads a sales demo organization raw, since the rollup leaves its usage out', async () => {
    await db
      .update(organizations)
      .set({ settings: demoOrganizationSettings(new Date()) })
      .where(eq(organizations.id, otherOrganization.id));
    freezeNow(NOW);
    // Starts before built history, which a demo organization does not need.
    const start = '2025-08-08T23:00:00.000Z';

    const rows = await readInteractions(otherOrganization.id, start, END);

    expect(sorted(rows)).toEqual(
      sorted([
        { userId: active.id, date: '2025-08-10', requestCount: 1 },
        { userId: active.id, date: '2025-08-11', requestCount: 1 },
      ])
    );
  });
});
