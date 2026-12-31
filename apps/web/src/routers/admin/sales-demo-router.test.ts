import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { salesDemoRouter } from './sales-demo-router';
import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { clearProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  organization_group_policy_settings,
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
  organizations,
  sales_demo_spend_ledger,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import {
  salesDemoMemberId,
  salesDemoMemberEmail,
  salesDemoMemberName,
} from '@/lib/organizations/sales-demo';
import type { User } from '@kilocode/db/schema';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ salesDemo: salesDemoRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

describe('sales demo router', () => {
  let admin: User;
  let nonAdmin: User;
  let target: User;
  let target2: User;
  let target3: User;

  let firstOrgId: string;
  let firstOrgName: string;
  let secondOrgId: string;
  let thirdOrgId: string;
  let normalOrgId: string;

  beforeAll(async () => {
    admin = await insertTestUser({
      google_user_email: 'sales-demo-admin@kilocode.ai',
      google_user_name: 'Sales Demo Admin',
      is_admin: true,
    });

    nonAdmin = await insertTestUser({
      google_user_email: 'sales-demo-non-admin@example.com',
      google_user_name: 'Sales Demo Non Admin',
      is_admin: false,
    });

    target = await insertTestUser({
      google_user_email: 'sales-demo-target@kilocode.ai',
      google_user_name: 'Sales Demo Target',
      normalized_email: 'sales-demo-target@kilocode.ai',
    });

    target2 = await insertTestUser({
      google_user_email: 'sales-demo-target-2@kilocode.ai',
      google_user_name: 'Sales Demo Target Two',
      normalized_email: 'sales-demo-target-2@kilocode.ai',
    });

    target3 = await insertTestUser({
      google_user_email: 'sales-demo-target-3@kilocode.ai',
      google_user_name: 'Sales Demo Target Three',
      normalized_email: 'sales-demo-target-3@kilocode.ai',
    });
  });

  afterAll(async () => {
    const orgIds = [firstOrgId, secondOrgId, thirdOrgId, normalOrgId].filter(Boolean);
    if (orgIds.length > 0) {
      const usageIds = db
        .select({ id: microdollar_usage.id })
        .from(microdollar_usage)
        .where(inArray(microdollar_usage.organization_id, orgIds));
      await db
        .delete(microdollar_usage_metadata)
        .where(inArray(microdollar_usage_metadata.id, usageIds));
      await db
        .delete(credit_transactions)
        .where(inArray(credit_transactions.organization_id, orgIds));
      await db.delete(microdollar_usage).where(inArray(microdollar_usage.organization_id, orgIds));
      await db
        .delete(organization_user_usage)
        .where(inArray(organization_user_usage.organization_id, orgIds));
      await db
        .delete(organization_user_limits)
        .where(inArray(organization_user_limits.organization_id, orgIds));
      await db
        .delete(organization_group_policy_settings)
        .where(inArray(organization_group_policy_settings.organization_id, orgIds));
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.organization_id, orgIds));
      await db
        .delete(sales_demo_spend_ledger)
        .where(inArray(sales_demo_spend_ledger.organization_id, orgIds));
      await db.delete(organizations).where(inArray(organizations.id, orgIds));
    }

    const demoIds = Array.from({ length: 25 }, (_, i) => salesDemoMemberId(i + 1));
    await db
      .delete(kilocode_users)
      .where(
        inArray(kilocode_users.id, [
          admin.id,
          nonAdmin.id,
          target.id,
          target2.id,
          target3.id,
          ...demoIds,
        ])
      );
  });

  it('rejects create for non-admin callers with FORBIDDEN', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(
      caller.admin.salesDemo.create({ email: target.google_user_email })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects create for a non allow-listed email with BAD_REQUEST', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.salesDemo.create({ email: 'not-an-employee@gmail.com' })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/@kilocode\.ai.*@anaconda\.com/),
    });
  });

  it('rejects create for a missing user with NOT_FOUND', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.salesDemo.create({ email: 'missing-user@kilocode.ai' })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: expect.stringContaining('sign in once'),
    });
  });

  it('creates an enterprise sales demo org with $25.03 remaining and 26 members', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    clearProfileRedirectPathCache();
    expect(await getProfileRedirectPath(target)).toBe('/profile');

    const result = await caller.admin.salesDemo.create({ email: target.google_user_email });

    firstOrgId = result.organizationId;
    firstOrgName = result.organizationName;
    expect(await getProfileRedirectPath(target)).toBe(`/organizations/${firstOrgId}`);

    const [org] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, firstOrgId))
      .limit(1);

    expect(org).toBeDefined();
    expect(org.plan).toBe('enterprise');
    expect(org.require_seats).toBe(false);
    expect(org.settings.is_sales_demo).toBe(true);
    expect(org.settings.suppress_trial_messaging).toBe(true);
    expect(org.settings.enable_usage_limits).toBe(true);
    expect(org.created_by_kilo_user_id).toBe(target.id);
    expect(Number(org.total_microdollars_acquired) - Number(org.microdollars_used)).toBe(
      25_030_000
    );
    expect(Number(org.microdollars_balance)).toBe(25_030_000);
    expect(org.settings.sales_demo_seeded_microdollars).toBe(Number(org.microdollars_used));

    const [ownerMembership] = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, firstOrgId),
          eq(organization_memberships.kilo_user_id, target.id)
        )
      )
      .limit(1);
    expect(ownerMembership?.role).toBe('owner');
    expect(ownerMembership?.invited_by).toBe(admin.id);

    const [policySettings] = await db
      .select()
      .from(organization_group_policy_settings)
      .where(eq(organization_group_policy_settings.organization_id, firstOrgId))
      .limit(1);
    expect(policySettings?.policy_revision).toBe(1);

    const members = await db
      .select({
        kilo_user_id: organization_memberships.kilo_user_id,
        is_bot: kilocode_users.is_bot,
        google_user_email: kilocode_users.google_user_email,
        google_user_name: kilocode_users.google_user_name,
      })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(organization_memberships.kilo_user_id, kilocode_users.id))
      .where(eq(organization_memberships.organization_id, firstOrgId));

    const nonBots = members.filter(member => !member.is_bot);
    expect(nonBots).toHaveLength(26);

    for (let n = 1; n <= 25; n++) {
      const member = nonBots.find(m => m.kilo_user_id === salesDemoMemberId(n));
      expect(member).toBeDefined();
      expect(member?.google_user_email).toBe(salesDemoMemberEmail(n));
      expect(member?.google_user_name).toBe(salesDemoMemberName(n));
      expect(member?.google_user_email).toMatch(/@harborline\.ai$/);
    }
  });

  it('keeps seeded usage, member usage, and org counters in agreement after create', async () => {
    const [rawSum] = await db
      .select({ total: sql<number>`COALESCE(SUM(${microdollar_usage.cost}), 0)`.mapWith(Number) })
      .from(microdollar_usage)
      .where(eq(microdollar_usage.organization_id, firstOrgId));
    const [userUsageSum] = await db
      .select({
        total: sql<number>`COALESCE(SUM(${organization_user_usage.microdollar_usage}), 0)`.mapWith(
          Number
        ),
      })
      .from(organization_user_usage)
      .where(eq(organization_user_usage.organization_id, firstOrgId));

    const [org] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, firstOrgId))
      .limit(1);

    expect(rawSum.total).toBeGreaterThan(0);
    expect(rawSum.total).toBe(userUsageSum.total);
    expect(userUsageSum.total).toBe(Number(org.microdollars_used));
    expect(Number(org.microdollars_used)).toBe(org.settings.sales_demo_seeded_microdollars);
  });

  it('writes non-null project, feature, and mode attribution on seeded rows', async () => {
    const [withProject] = await db
      .select({ id: microdollar_usage.id })
      .from(microdollar_usage)
      .where(
        and(
          eq(microdollar_usage.organization_id, firstOrgId),
          isNotNull(microdollar_usage.project_id)
        )
      )
      .limit(1);
    expect(withProject).toBeDefined();

    const [withMeta] = await db
      .select({
        feature_id: microdollar_usage_metadata.feature_id,
        mode_id: microdollar_usage_metadata.mode_id,
      })
      .from(microdollar_usage_metadata)
      .innerJoin(microdollar_usage, eq(microdollar_usage_metadata.id, microdollar_usage.id))
      .where(eq(microdollar_usage.organization_id, firstOrgId))
      .limit(1);
    expect(withMeta).toBeDefined();
    expect(withMeta.feature_id).not.toBeNull();
    expect(withMeta.mode_id).not.toBeNull();
  });

  it('gives members 01-03 daily limits and near-limit usage today', async () => {
    for (const n of [1, 2, 3]) {
      const memberId = salesDemoMemberId(n);

      const limits = await db
        .select()
        .from(organization_user_limits)
        .where(
          and(
            eq(organization_user_limits.organization_id, firstOrgId),
            eq(organization_user_limits.kilo_user_id, memberId),
            eq(organization_user_limits.limit_type, 'daily')
          )
        );
      expect(limits).toHaveLength(1);

      const usageRows = await db
        .select({ microdollar_usage: organization_user_usage.microdollar_usage })
        .from(organization_user_usage)
        .where(
          and(
            eq(organization_user_usage.organization_id, firstOrgId),
            eq(organization_user_usage.kilo_user_id, memberId),
            eq(organization_user_usage.limit_type, 'daily'),
            eq(organization_user_usage.usage_date, sql`CURRENT_DATE`)
          )
        );
      const todayUsage = usageRows.reduce((acc, row) => acc + Number(row.microdollar_usage), 0);
      expect(todayUsage).toBeGreaterThanOrEqual(20_000_000);
      expect(todayUsage).toBeLessThanOrEqual(23_750_000);
    }
  });

  it('rejects a second create for the same target with CONFLICT', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.salesDemo.create({ email: target.google_user_email })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: `ALREADY_OWNS_DEMO:${firstOrgId}:${firstOrgName}`,
    });

    const liveDemos = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          eq(organizations.created_by_kilo_user_id, target.id),
          sql`${organizations.settings}->>'is_sales_demo' = 'true'`,
          sql`${organizations.deleted_at} IS NULL`
        )
      );
    expect(liveDemos).toHaveLength(1);
  });

  it('creates a second org for a second target reusing the same 25 demo users', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.salesDemo.create({ email: target2.google_user_email });
    secondOrgId = result.organizationId;

    expect(secondOrgId).not.toBe(firstOrgId);

    const demoRows = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(sql`${kilocode_users.id} LIKE 'sales-demo-member-%'`);
    expect(demoRows).toHaveLength(25);
  });

  it('allows exactly one of two concurrent creates for the same target', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    const results = await Promise.allSettled([
      caller.admin.salesDemo.create({ email: target3.google_user_email }),
      caller.admin.salesDemo.create({ email: target3.google_user_email }),
    ]);

    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = fulfilled[0] as PromiseFulfilledResult<{
      organizationId: string;
      organizationName: string;
    }>;
    thirdOrgId = winner.value.organizationId;

    const loser = rejected[0] as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: 'CONFLICT' });

    const liveDemos = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          eq(organizations.created_by_kilo_user_id, target3.id),
          sql`${organizations.settings}->>'is_sales_demo' = 'true'`,
          sql`${organizations.deleted_at} IS NULL`
        )
      );
    expect(liveDemos).toHaveLength(1);
  });

  it('returns CONFLICT when a retained legacy truthy demo row blocks create', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    // Simulate legacy rows matching the retained partial unique index but not
    // the strict v2 predicate: the strict lookup misses them, yet the legacy
    // index still rejects the insert.
    for (const legacyValue of ['true', 'yes']) {
      await db
        .update(organizations)
        .set({
          settings: sql`jsonb_set(${organizations.settings}, '{is_sales_demo}', to_jsonb(${legacyValue}::text))`,
        })
        .where(eq(organizations.id, thirdOrgId));

      await expect(
        caller.admin.salesDemo.create({ email: target3.google_user_email })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: `ALREADY_OWNS_DEMO:${thirdOrgId}:Kilo Enterprise Demo (${target3.google_user_email})`,
      });
    }

    const liveDemos = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          eq(organizations.created_by_kilo_user_id, target3.id),
          sql`${organizations.deleted_at} IS NULL`
        )
      );
    expect(liveDemos).toEqual([{ id: thirdOrgId }]);
  });

  it('resets a dirty demo org, ledgering only the real spend above seeded', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    const [before] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, firstOrgId))
      .limit(1);

    await db.insert(microdollar_usage).values({
      kilo_user_id: target.id,
      cost: 1_000_000,
      input_tokens: 0,
      output_tokens: 0,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      organization_id: firstOrgId,
    });

    await db
      .update(organizations)
      .set({ microdollars_used: sql`${organizations.microdollars_used} + 1000000` })
      .where(eq(organizations.id, firstOrgId));

    const extraGrant = await grantEntityCreditForCategory(
      { user: admin, organization: before },
      { credit_category: 'sales-demo', counts_as_selfservice: false, amount_usd: 10 }
    );
    expect(extraGrant.success).toBe(true);

    await db.insert(organization_memberships).values({
      organization_id: firstOrgId,
      kilo_user_id: nonAdmin.id,
      role: 'member',
    });

    await db
      .update(organization_memberships)
      .set({ role: 'admin' })
      .where(
        and(
          eq(organization_memberships.organization_id, firstOrgId),
          eq(organization_memberships.kilo_user_id, salesDemoMemberId(1))
        )
      );

    await db
      .update(organization_memberships)
      .set({ role: 'member' })
      .where(
        and(
          eq(organization_memberships.organization_id, firstOrgId),
          eq(organization_memberships.kilo_user_id, target.id)
        )
      );

    const membershipsBefore = await db
      .select()
      .from(organization_memberships)
      .where(eq(organization_memberships.organization_id, firstOrgId))
      .orderBy(organization_memberships.id);

    const result = await caller.admin.salesDemo.reset({ organizationId: firstOrgId });
    expect(result.organizationId).toBe(firstOrgId);

    const [after] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, firstOrgId))
      .limit(1);

    expect(Number(after.microdollars_used)).toBe(after.settings.sales_demo_seeded_microdollars);
    expect(Number(after.total_microdollars_acquired) - Number(after.microdollars_used)).toBe(
      25_030_000
    );
    expect(Number(after.microdollars_balance)).toBe(25_030_000);
    expect(after.settings.is_sales_demo).toBe(true);
    expect(after.settings.enable_usage_limits).toBe(true);
    expect(after.settings.code_indexing_enabled).toBe(true);
    expect(after.settings.suppress_trial_messaging).toBe(true);
    expect(after.settings.recommendations_digest_enabled).toBe(true);
    expect(typeof after.settings.sales_demo_last_reset_at).toBe('string');

    const membershipsAfter = await db
      .select()
      .from(organization_memberships)
      .where(eq(organization_memberships.organization_id, firstOrgId))
      .orderBy(organization_memberships.id);
    expect(membershipsAfter).toEqual(membershipsBefore);

    const [rawSum] = await db
      .select({ total: sql<number>`COALESCE(SUM(${microdollar_usage.cost}), 0)`.mapWith(Number) })
      .from(microdollar_usage)
      .where(eq(microdollar_usage.organization_id, firstOrgId));
    expect(rawSum.total).toBeGreaterThan(0);
    expect(rawSum.total).toBe(after.settings.sales_demo_seeded_microdollars);

    const orgUsageProjections = await db
      .select({ id: organization_user_usage.id })
      .from(organization_user_usage)
      .where(eq(organization_user_usage.organization_id, firstOrgId));
    expect(orgUsageProjections.length).toBeGreaterThan(0);

    const txns = await db
      .select({ amount_microdollars: credit_transactions.amount_microdollars })
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, firstOrgId));
    const total = txns.reduce((acc, tx) => acc + Number(tx.amount_microdollars), 0);
    expect(total).toBe(Number(after.microdollars_used) + 25_030_000);

    const ledger = await db
      .select()
      .from(sales_demo_spend_ledger)
      .where(eq(sales_demo_spend_ledger.organization_id, firstOrgId));
    expect(ledger).toHaveLength(1);
    expect(Number(ledger[0].microdollars_used)).toBe(1_000_000);
    expect(ledger[0].owner_kilo_user_id).toBe(target.id);
    expect(new Date(ledger[0].period_start).getTime()).toBe(
      new Date(before.settings.sales_demo_last_reset_at ?? before.created_at).getTime()
    );
  });

  it('writes no ledger row for a demo org with seeded usage and no real spend', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.salesDemo.reset({ organizationId: secondOrgId });

    const ledger = await db
      .select({ id: sales_demo_spend_ledger.id })
      .from(sales_demo_spend_ledger)
      .where(eq(sales_demo_spend_ledger.organization_id, secondOrgId));
    expect(ledger).toHaveLength(0);
  });

  it('rejects reset for a normal org with NOT_FOUND', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const normalOrg = await createOrganization('Sales Demo Normal Org', target.id);
    normalOrgId = normalOrg.id;

    await expect(
      caller.admin.salesDemo.reset({ organizationId: normalOrg.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
