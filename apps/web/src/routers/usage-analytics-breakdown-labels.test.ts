import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { and, eq, inArray } from 'drizzle-orm';

import {
  microdollar_usage,
  microdollar_usage_metadata,
  organization_membership_removals,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { resolveBreakdownUserLabels } from '@/lib/usage-analytics/user-labels';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { usageAnalyticsRouter } from './usage-analytics-router';

const createCaller = createCallerFactory(usageAnalyticsRouter);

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

function callerFor(testUser: TestUser = user) {
  return createCaller({ user: testUser });
}

async function createChildOrganization(name: string, parentId: string) {
  const child = await createTestOrganization(name, user.id, 0);
  await db
    .update(organizations)
    .set({ parent_organization_id: parentId })
    .where(eq(organizations.id, child.id));
  return child;
}

async function organizationNumericId(organizationId: string): Promise<number> {
  const [row] = await db
    .select({ id: organizations.organization_numeric_id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row.id as number;
}

async function addOrganizationUsage(
  organizationId: string,
  testUser: TestUser,
  requestCount = 1
): Promise<void> {
  await insertUsageHourly({
    hour: HOUR_10,
    userNumericId: testUser.user_numeric_id as number,
    organizationNumericId: await organizationNumericId(organizationId),
    requestCount,
  });
}

async function insertRawUsage(
  organizationId: string,
  testUser: TestUser,
  createdAt = '2026-11-10T10:15:00.000Z'
): Promise<void> {
  const id = randomUUID();
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: testUser.id,
    organization_id: organizationId,
    cost: 100,
    input_tokens: 1_000,
    output_tokens: 500,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: createdAt,
    provider: 'gateway-a',
    model: 'acme/alpha',
    requested_model: 'acme/alpha',
    inference_provider: 'infra-1',
    project_id: null,
    has_error: false,
  });
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: createdAt,
    feature_id: null,
    mode_id: null,
    auto_model_id: null,
    is_user_byok: false,
    is_free: false,
    cancelled: false,
    latency: null,
    generation_time: null,
    market_cost: null,
  });
}

function breakdownOf(
  input: Record<string, unknown>,
  as: TestUser = user
): ReturnType<ReturnType<typeof callerFor>['getBreakdown']> {
  return callerFor(as).getBreakdown({
    ...baseInput,
    dimension: 'user',
    metric: 'requests',
    limit: 100,
    ...input,
  });
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
  clearUsageCoverageCacheForTest();
  await recordUsageHours(BUILT_FROM, BUILT_UNTIL);
  user = await insertTestUser();
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe('getBreakdown user labels', () => {
  test('returns email labels for visible org members and falls back to the key for invisible users', async () => {
    const parent = await createTestOrganization('Parent', user.id, 0);
    const child = await createChildOrganization('Child', parent.id);
    const currentMember = await insertTestUserAndGoogleAuth({
      google_user_name: 'Current Name',
      google_user_email: 'current@example.test',
    });
    const formerMember = await insertTestUserAndGoogleAuth({
      google_user_name: 'Former Name',
      google_user_email: 'former@example.test',
    });
    const unrelated = await insertTestUserAndGoogleAuth({
      google_user_name: 'Unrelated Name',
      google_user_email: 'unrelated@example.test',
    });
    await db.insert(organization_memberships).values([
      { organization_id: child.id, kilo_user_id: currentMember.id, role: 'member' },
      { organization_id: parent.id, kilo_user_id: formerMember.id, role: 'member' },
    ]);
    await db.insert(organization_membership_removals).values({
      organization_id: child.id,
      kilo_user_id: formerMember.id,
      previous_role: 'member',
    });
    await addOrganizationUsage(child.id, currentMember);
    await addOrganizationUsage(child.id, formerMember);
    await addOrganizationUsage(child.id, unrelated);

    const result = await breakdownOf({ organizationId: child.id, viewAs: 'org-wide' });

    expect(Object.fromEntries(result.breakdown.map(item => [item.key, item.label]))).toEqual({
      [currentMember.id]: 'current@example.test',
      [formerMember.id]: 'former@example.test',
      [unrelated.id]: unrelated.id,
    });
  });

  test('does not resolve other members or legacy aliases for an org admin', async () => {
    const org = await createTestOrganization('Admin org', user.id, 0);
    const secondOrg = await createTestOrganization('Second admin org', user.id, 0);
    await db
      .update(organization_memberships)
      .set({ role: 'admin' })
      .where(
        and(
          inArray(organization_memberships.organization_id, [org.id, secondOrg.id]),
          eq(organization_memberships.kilo_user_id, user.id)
        )
      );
    const member = await insertTestUserAndGoogleAuth({
      google_user_name: 'Member Name',
      google_user_email: 'member@example.test',
    });
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    const aliasId = `oauth/google:google-${member.id}`;
    const aliasUser = await insertTestUser({ id: aliasId });
    await addOrganizationUsage(org.id, member);
    await addOrganizationUsage(org.id, aliasUser);
    await addOrganizationUsage(org.id, user);

    const scopes: Record<string, unknown>[] = [
      { organizationId: org.id, viewAs: 'org-wide' },
      { organizationIds: [org.id] },
      { organizationIds: [org.id, secondOrg.id] },
    ];
    for (const scope of scopes) {
      const result = await breakdownOf(scope);

      expect(Object.fromEntries(result.breakdown.map(item => [item.key, item.label]))).toEqual({
        [user.id]: user.google_user_email,
        [member.id]: member.id,
        [aliasId]: aliasId,
      });
    }
  });

  test('uses the roles resolved with the plan instead of authorizing label lookups again', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Resolved roles org', owner.id, 0);
    const member = await insertTestUserAndGoogleAuth({
      google_user_name: 'Member Name',
      google_user_email: 'member@example.test',
    });
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: member.id,
      role: 'member',
    });

    const labels = await resolveBreakdownUserLabels(
      { user },
      [org.id.toUpperCase()],
      [member.id],
      false,
      new Map([[org.id, 'owner' as const]])
    );

    expect(labels.get(member.id)).toBe(member.google_user_email);
  });

  test('resolves legacy oauth aliases in an org-wide multi-org breakdown', async () => {
    const parent = await createTestOrganization('Parent', user.id, 0);
    const child = await createChildOrganization('Child', parent.id);
    const member = await insertTestUserAndGoogleAuth({
      google_user_name: 'Legacy Name',
      google_user_email: 'legacy@example.test',
    });
    await db.insert(organization_memberships).values({
      organization_id: child.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    const aliasId = `oauth/google:google-${member.id}`;
    const aliasUser = await insertTestUser({ id: aliasId });
    await addOrganizationUsage(child.id, aliasUser);

    const result = await breakdownOf({ organizationIds: [child.id] });

    expect(result.breakdown).toEqual([
      { key: aliasId, label: 'legacy@example.test', value: 1, percentage: 100 },
    ]);
  });

  test('resolves only the caller in a self view and does not use legacy aliases', async () => {
    const parent = await createTestOrganization('Parent', user.id, 0);
    const child = await createChildOrganization('Child', parent.id);
    const formerMember = await insertTestUserAndGoogleAuth({
      google_user_name: 'Former Name',
      google_user_email: 'former@example.test',
    });
    const aliasId = `oauth/google:google-${formerMember.id}`;
    const viewer = await insertTestUser({ id: aliasId });
    await db.insert(organization_memberships).values([
      { organization_id: parent.id, kilo_user_id: viewer.id, role: 'admin' },
      { organization_id: parent.id, kilo_user_id: formerMember.id, role: 'member' },
    ]);
    await db.insert(organization_membership_removals).values({
      organization_id: child.id,
      kilo_user_id: formerMember.id,
      previous_role: 'member',
    });
    await addOrganizationUsage(child.id, viewer);

    const result = await breakdownOf({ organizationId: child.id, viewAs: 'self' }, viewer);

    expect(result.breakdown).toEqual([{ key: aliasId, label: aliasId, value: 1, percentage: 100 }]);
  });

  test('resolves the caller label in a self view', async () => {
    const org = await createTestOrganization('Self org', user.id, 0);
    await addOrganizationUsage(org.id, user);

    const result = await breakdownOf({ organizationId: org.id, viewAs: 'self' });

    expect(result.breakdown).toEqual([
      { key: user.id, label: user.google_user_email, value: 1, percentage: 100 },
    ]);
  });

  test('prefers the display name over email for sales demo organizations', async () => {
    const demo = await createTestOrganization(
      'Sales demo',
      user.id,
      0,
      demoOrganizationSettings(new Date(NOW))
    );
    const member = await insertTestUserAndGoogleAuth({
      google_user_name: 'Demo Name',
      google_user_email: 'demo@example.test',
    });
    await db.insert(organization_memberships).values({
      organization_id: demo.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    await insertRawUsage(demo.id, member);

    const result = await breakdownOf({ organizationId: demo.id, viewAs: 'org-wide' });

    expect(result.breakdown).toEqual([
      { key: member.id, label: 'Demo Name', value: 1, percentage: 100 },
    ]);
  });

  test('keeps keys as labels for non-user dimensions and personal scope', async () => {
    const org = await createTestOrganization('Feature org', user.id, 0);
    await insertUsageHourly({
      hour: HOUR_10,
      userNumericId: user.user_numeric_id as number,
      organizationNumericId: await organizationNumericId(org.id),
      feature: 'cli',
    });
    await insertUsageHourly({
      hour: HOUR_10,
      userNumericId: user.user_numeric_id as number,
      feature: 'cli',
    });

    const featureResult = await breakdownOf({
      organizationId: org.id,
      viewAs: 'org-wide',
      dimension: 'feature',
    });
    const personalResult = await breakdownOf({});

    expect(featureResult.breakdown).toEqual([
      { key: 'cli', label: 'cli', value: 1, percentage: 100 },
    ]);
    expect(personalResult.breakdown).toEqual([
      { key: user.id, label: user.id, value: 1, percentage: 100 },
    ]);
  });
});
