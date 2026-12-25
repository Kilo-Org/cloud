import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';

import { organization_memberships, organizations } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as ActualRead from '@/lib/usage-analytics/read';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';

const mockAuthorizeAndPlan = jest.fn();
const mockQueryUsage = jest.fn();

jest.mock('@/lib/usage-analytics/read', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/usage-analytics/read');
  return {
    ...actual,
    authorizeAndPlan: (...args: unknown[]) => mockAuthorizeAndPlan(...args),
    queryUsage: (...args: unknown[]) => mockQueryUsage(...args),
  };
});

type ActualReadModule = typeof ActualRead;
const actualRead = jest.requireActual<ActualReadModule>('@/lib/usage-analytics/read');

async function loadCreateCaller() {
  const { usageAnalyticsRouter } = await import('./usage-analytics-router');
  return createCallerFactory(usageAnalyticsRouter);
}

let createCaller: Awaited<ReturnType<typeof loadCreateCaller>>;

beforeAll(async () => {
  createCaller = await loadCreateCaller();
});

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-11-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';
const HOUR_10 = '2026-11-10T10:00:00.000Z';
const baseInput = {
  startDate: '2026-11-10T00:00:00.000Z',
  endDate: '2026-11-11T00:00:00.000Z',
  granularity: 'day' as const,
};

let user: TestUser;

function numericId(testUser: TestUser): number {
  return testUser.user_numeric_id as number;
}

function callerFor(testUser: TestUser = user) {
  return createCaller!({ user: testUser });
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
  clearUsageCoverageCacheForTest();
  await recordUsageHours(BUILT_FROM, BUILT_UNTIL);
  user = await insertTestUser();
  mockAuthorizeAndPlan
    .mockReset()
    .mockImplementation((...args: unknown[]) =>
      actualRead.authorizeAndPlan(...(args as Parameters<typeof actualRead.authorizeAndPlan>))
    );
  mockQueryUsage
    .mockReset()
    .mockImplementation((...args: unknown[]) =>
      actualRead.queryUsage(...(args as Parameters<typeof actualRead.queryUsage>))
    );
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

async function createOrgWithMemberUsage() {
  const org = await createTestOrganization('Dashboard org', user.id, 0);
  const member = await insertTestUserAndGoogleAuth({
    google_user_name: 'Member Name',
    google_user_email: 'member@example.test',
  });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: member.id,
    role: 'member',
  });
  await insertUsageHourly({
    hour: HOUR_10,
    userNumericId: numericId(user),
    organizationNumericId: org.organization_numeric_id,
    feature: 'cli',
    model: 'model-a',
    requestCount: 2,
  });
  await insertUsageHourly({
    hour: HOUR_10,
    userNumericId: numericId(member),
    organizationNumericId: org.organization_numeric_id,
    feature: 'cli',
    model: 'model-a',
    requestCount: 3,
  });
  return { org, member };
}

describe('usageAnalytics.getDashboard', () => {
  test('authorizes once, bounds concurrency, shares a scope, and resolves labels', async () => {
    const { org, member } = await createOrgWithMemberUsage();

    let inFlight = 0;
    let maxInFlight = 0;
    const scopes = new Set<ReturnType<typeof currentUsageReadScope>>();
    mockQueryUsage.mockImplementation(async (...args: unknown[]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const scope = currentUsageReadScope();
      scopes.add(scope);
      await new Promise(resolve => setTimeout(resolve, 25));
      try {
        return await actualRead.queryUsage(...(args as Parameters<ActualReadModule['queryUsage']>));
      } finally {
        inFlight -= 1;
      }
    });

    const dashboard = await callerFor().getDashboard({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      metric: 'requests',
      splitBy: 'user',
      tableGroupBy: ['user'],
      includeUserBreakdown: true,
    });

    expect(mockAuthorizeAndPlan).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(scopes.size).toBe(1);
    const [scope] = Array.from(scopes);
    expect(scope).toBeDefined();
    expect(scope!.size).toBe(0);
    expect(currentUsageReadScope()).toBeUndefined();

    expect(dashboard.summary.requestCount).toBe(5);
    expect(dashboard.featureBreakdown.breakdown.map(item => item.key)).toEqual(['cli']);
    expect(dashboard.modelBreakdown.breakdown.map(item => item.key)).toEqual(['model-a']);
    expect(dashboard.table.rows.some(row => row.dimensions.user === member.id)).toBe(true);
    expect(dashboard.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: member.id,
          name: 'Member Name',
          email: 'member@example.test',
        }),
      ])
    );
    const memberBreakdown = dashboard.userBreakdown?.breakdown.find(item => item.key === member.id);
    expect(memberBreakdown?.label).toBe('member@example.test');
  });
});

describe('usageAnalytics.getBreakdown user labels', () => {
  test('resolves user display labels server-side for org-wide breakdowns', async () => {
    const { org, member } = await createOrgWithMemberUsage();

    const breakdown = await callerFor().getBreakdown({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      dimension: 'user',
      metric: 'requests',
      limit: 10,
    });

    const labels = Object.fromEntries(breakdown.breakdown.map(item => [item.key, item.label]));
    expect(labels[member.id]).toBe('member@example.test');
    expect(labels[user.id]).toBe(user.google_user_email);
  });

  test('keeps self-scope labels limited to the caller for non-admin members', async () => {
    const { org, member } = await createOrgWithMemberUsage();

    // A plain member can view their own usage in the org but cannot resolve
    // another member's label.
    await db.update(organizations).set({ plan: 'teams' }).where(eq(organizations.id, org.id));
    const breakdown = await callerFor(member).getBreakdown({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'self',
      dimension: 'user',
      metric: 'requests',
      limit: 10,
    });

    const labels = Object.fromEntries(breakdown.breakdown.map(item => [item.key, item.label]));
    expect(labels[member.id]).toBe('member@example.test');
    expect(Object.keys(labels)).toEqual([member.id]);
  });
});
