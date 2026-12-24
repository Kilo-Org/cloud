import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { mirrorInsertedUsage } from '@kilocode/db/microdollar-usage-v2';
import {
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  microdollar_usage_v2,
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  applySalesDemoOrganizationUsage,
  buildSalesDemoUsagePlan,
  populateSalesDemoUsage,
} from './sales-demo-usage';
import { restoreSalesDemoOrganization } from './sales-demo';
import { demoOrganizationSettings } from './sales-demo-settings';

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  grantEntityCreditForCategory: jest.fn(async () => ({ success: true, message: 'ok' })),
}));

function memberIds(): string[] {
  const demoIds = Array.from(
    { length: 25 },
    (_, i) => `sales-demo-member-${String(i + 1).padStart(2, '0')}`
  );
  return [...demoIds, 'owner-user-id'];
}

describe('sales demo usage plan', () => {
  it('is deterministic for the same org id and UTC date string', () => {
    const organizationId = '00000000-0000-4000-8000-000000000000';
    const ids = memberIds();

    const morning = new Date('2026-08-25T01:00:00Z');
    const evening = new Date('2026-08-25T23:00:00Z');

    const plan1 = buildSalesDemoUsagePlan(organizationId, ids, morning);
    const plan2 = buildSalesDemoUsagePlan(organizationId, ids, evening);

    expect(plan1.seededMicrodollars).toBe(plan2.seededMicrodollars);
    expect(plan1.perUserDayTotals).toEqual(plan2.perUserDayTotals);
  });

  it('sums seeded microdollars to the per-user-day totals', () => {
    const plan = buildSalesDemoUsagePlan(
      '00000000-0000-4000-8000-000000000000',
      memberIds(),
      new Date('2026-08-25T12:00:00Z')
    );

    const totalFromUserDays = plan.perUserDayTotals.reduce((acc, entry) => acc + entry.total, 0);
    expect(plan.seededMicrodollars).toBe(totalFromUserDays);
    expect(plan.seededMicrodollars).toBeGreaterThan(0);
  });

  it('keeps today usage for members 01-03 inside 80-95% of the daily limit', () => {
    const plan = buildSalesDemoUsagePlan(
      '00000000-0000-4000-8000-000000000000',
      memberIds(),
      new Date('2026-08-25T12:00:00Z')
    );

    const today = '2026-08-25';
    for (const memberId of [
      'sales-demo-member-01',
      'sales-demo-member-02',
      'sales-demo-member-03',
    ]) {
      const todayEntries = plan.perUserDayTotals.filter(
        entry => entry.kiloUserId === memberId && entry.usageDate === today
      );
      const todayTotal = todayEntries.reduce((acc, entry) => acc + entry.total, 0);
      expect(todayTotal).toBeGreaterThanOrEqual(20_000_000);
      expect(todayTotal).toBeLessThanOrEqual(23_750_000);
    }
  });
});

const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

async function createFixtureOrganization(): Promise<string> {
  const [organization] = await db
    .insert(organizations)
    .values({ name: `Sales Demo Usage ${crypto.randomUUID()}` })
    .returning({ id: organizations.id });
  createdOrganizationIds.push(organization.id);
  return organization.id;
}

async function createFixtureUser(isBot = false) {
  const user = await insertTestUser({ is_bot: isBot });
  createdUserIds.push(user.id);
  return user;
}

async function createMembership(organizationId: string, kiloUserId: string) {
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: kiloUserId,
    role: 'member',
  });
}

async function readOrganization(organizationId: string) {
  const [organization] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization;
}

async function readUserUsage(organizationId: string, kiloUserId: string) {
  return db
    .select({
      limit_type: organization_user_usage.limit_type,
      usage_date: organization_user_usage.usage_date,
      microdollar_usage: organization_user_usage.microdollar_usage,
    })
    .from(organization_user_usage)
    .where(
      and(
        eq(organization_user_usage.organization_id, organizationId),
        eq(organization_user_usage.kilo_user_id, kiloUserId)
      )
    )
    .orderBy(organization_user_usage.limit_type, organization_user_usage.usage_date);
}

function withExecuteCounter<T extends object>(tx: T) {
  let executeCount = 0;
  const wrapped = new Proxy(tx, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'execute' && typeof value === 'function') {
        return (...args: unknown[]) => {
          executeCount += 1;
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { wrapped, getExecuteCount: () => executeCount };
}

async function cleanupCreatedFixtures() {
  if (createdOrganizationIds.length > 0) {
    const usageIds = db
      .select({ id: microdollar_usage.id })
      .from(microdollar_usage)
      .where(inArray(microdollar_usage.organization_id, createdOrganizationIds));
    await db.delete(microdollar_usage_v2).where(inArray(microdollar_usage_v2.id, usageIds));
    await db
      .delete(microdollar_usage_metadata)
      .where(inArray(microdollar_usage_metadata.id, usageIds));
    await db
      .delete(microdollar_usage)
      .where(inArray(microdollar_usage.organization_id, createdOrganizationIds));
    await db
      .delete(organization_user_usage)
      .where(inArray(organization_user_usage.organization_id, createdOrganizationIds));
    await db
      .delete(organization_user_limits)
      .where(inArray(organization_user_limits.organization_id, createdOrganizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, createdOrganizationIds));
    await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
  }
  if (createdUserIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  }
}

describe('applySalesDemoOrganizationUsage', () => {
  afterAll(cleanupCreatedFixtures);

  it('batches daily and monthly rows and updates balance once', async () => {
    const organizationId = await createFixtureOrganization();
    const human = await createFixtureUser();
    const bot = await createFixtureUser(true);
    const nonMember = await createFixtureUser();
    await createMembership(organizationId, human.id);
    await createMembership(organizationId, bot.id);

    const before = await readOrganization(organizationId);

    await db.transaction(async tx => {
      await applySalesDemoOrganizationUsage(tx, organizationId, [
        { kiloUserId: bot.id, usageDate: '2026-08-05', total: 100 },
        { kiloUserId: bot.id, usageDate: '2026-08-20', total: 200 },
        { kiloUserId: bot.id, usageDate: '2026-08-20', total: 50 },
        { kiloUserId: human.id, usageDate: '2026-08-10', total: 40 },
        { kiloUserId: human.id, usageDate: '2026-08-11', total: 60 },
        { kiloUserId: nonMember.id, usageDate: '2026-08-10', total: 25 },
      ]);
    });

    const after = await readOrganization(organizationId);
    expect(Number(after.microdollars_used)).toBe(Number(before.microdollars_used) + 475);
    expect(Number(after.microdollars_balance)).toBe(Number(before.microdollars_balance) - 475);

    expect(await readUserUsage(organizationId, bot.id)).toEqual([
      { limit_type: 'daily', usage_date: '2026-08-05', microdollar_usage: 100 },
      { limit_type: 'daily', usage_date: '2026-08-20', microdollar_usage: 250 },
      { limit_type: 'monthly', usage_date: '2026-08-01', microdollar_usage: 350 },
    ]);
    expect(await readUserUsage(organizationId, human.id)).toEqual([
      { limit_type: 'daily', usage_date: '2026-08-10', microdollar_usage: 40 },
      { limit_type: 'daily', usage_date: '2026-08-11', microdollar_usage: 60 },
      { limit_type: 'monthly', usage_date: '2026-08-01', microdollar_usage: 100 },
    ]);
    expect(await readUserUsage(organizationId, nonMember.id)).toEqual([]);

    await db.transaction(async tx => {
      await applySalesDemoOrganizationUsage(tx, organizationId, [
        { kiloUserId: bot.id, usageDate: '2026-08-20', total: 10 },
      ]);
    });

    expect(await readUserUsage(organizationId, bot.id)).toEqual([
      { limit_type: 'daily', usage_date: '2026-08-05', microdollar_usage: 100 },
      { limit_type: 'daily', usage_date: '2026-08-20', microdollar_usage: 260 },
      { limit_type: 'monthly', usage_date: '2026-08-01', microdollar_usage: 360 },
    ]);
    const incremented = await readOrganization(organizationId);
    expect(Number(incremented.microdollars_used)).toBe(Number(before.microdollars_used) + 485);
  });

  it('updates balance without writing usage rows for a soft-deleted organization', async () => {
    const organizationId = await createFixtureOrganization();
    const member = await createFixtureUser();
    await createMembership(organizationId, member.id);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));

    const before = await readOrganization(organizationId);
    await db.transaction(async tx => {
      await applySalesDemoOrganizationUsage(tx, organizationId, [
        { kiloUserId: member.id, usageDate: '2026-08-10', total: 75 },
      ]);
    });

    expect(await readUserUsage(organizationId, member.id)).toEqual([]);
    const after = await readOrganization(organizationId);
    expect(Number(after.microdollars_used)).toBe(Number(before.microdollars_used) + 75);
    expect(Number(after.microdollars_balance)).toBe(Number(before.microdollars_balance) - 75);
  });

  it('issues one SQL statement for usage totals and none when empty', async () => {
    const organizationId = await createFixtureOrganization();
    const member = await createFixtureUser();
    await createMembership(organizationId, member.id);

    await db.transaction(async tx => {
      const empty = withExecuteCounter(tx);
      await applySalesDemoOrganizationUsage(empty.wrapped, organizationId, []);
      expect(empty.getExecuteCount()).toBe(0);

      const batched = withExecuteCounter(tx);
      await applySalesDemoOrganizationUsage(batched.wrapped, organizationId, [
        { kiloUserId: member.id, usageDate: '2026-08-10', total: 30 },
        { kiloUserId: member.id, usageDate: '2026-08-11', total: 45 },
      ]);
      expect(batched.getExecuteCount()).toBe(1);
    });
  });
});

describe('populateSalesDemoUsage', () => {
  afterAll(cleanupCreatedFixtures);

  it('applies all member-day totals with a constant number of execute statements', async () => {
    const organizationId = await createFixtureOrganization();
    const owner = await createFixtureUser();
    await createMembership(organizationId, owner.id);
    const memberIds = [owner.id];
    for (let i = 0; i < 2; i++) {
      const member = await createFixtureUser();
      await createMembership(organizationId, member.id);
      memberIds.push(member.id);
    }

    const result = await db.transaction(async tx => {
      const counted = withExecuteCounter(tx);
      const organization = await readOrganization(organizationId);
      if (!organization) throw new Error('Missing test organization');
      const populated = await populateSalesDemoUsage(counted.wrapped, {
        organization,
        actorUser: owner,
        memberIds,
        now: new Date(),
      });
      return {
        populated,
        executeCount: counted.getExecuteCount(),
        organizationNumericId: organization.organization_numeric_id,
      };
    });

    expect(result.populated.seededMicrodollars).toBeGreaterThan(0);
    expect(result.populated.perUserDayTotals.length).toBeGreaterThan(5);
    expect(result.executeCount).toBeLessThanOrEqual(5);

    const usageRows = await db
      .select({
        microdollar_usage: organization_user_usage.microdollar_usage,
        period: organization_user_usage.limit_type,
      })
      .from(organization_user_usage)
      .where(eq(organization_user_usage.organization_id, organizationId));
    for (const period of ['daily', 'monthly']) {
      const usageSum = usageRows
        .filter(row => row.period === period)
        .reduce((acc, row) => acc + Number(row.microdollar_usage), 0);
      expect(usageSum).toBe(result.populated.seededMicrodollars);
    }

    const seededRows = await db
      .select({
        id: microdollar_usage.id,
        mirroredId: microdollar_usage_v2.id,
        mirroredOrganizationNumericId: microdollar_usage_v2.organization_numeric_id,
        cost: microdollar_usage.cost,
        mirroredCost: microdollar_usage_v2.cost,
        featureId: microdollar_usage_metadata.feature_id,
        mirroredFeatureId: microdollar_usage_v2.feature_id,
        modeId: microdollar_usage_metadata.mode_id,
        mirroredModeId: microdollar_usage_v2.mode_id,
      })
      .from(microdollar_usage)
      .leftJoin(microdollar_usage_metadata, eq(microdollar_usage.id, microdollar_usage_metadata.id))
      .leftJoin(
        microdollar_usage_v2,
        and(
          eq(microdollar_usage.id, microdollar_usage_v2.id),
          eq(microdollar_usage.created_at, microdollar_usage_v2.created_at)
        )
      )
      .where(eq(microdollar_usage.organization_id, organizationId));
    expect(seededRows.length).toBeGreaterThan(0);
    expect(seededRows).toEqual(
      seededRows.map(row => ({
        ...row,
        mirroredId: row.id,
        mirroredOrganizationNumericId: result.organizationNumericId,
        mirroredCost: row.cost,
        featureId: expect.any(Number),
        mirroredFeatureId: row.featureId,
        modeId: expect.any(Number),
        mirroredModeId: row.modeId,
      }))
    );
  });

  it('removes legacy-only and mirrored anonymous usage when restoring a sales demo', async () => {
    const organizationId = await createFixtureOrganization();
    const owner = await createFixtureUser();
    const now = new Date();
    const mirroredId = crypto.randomUUID();
    const legacyOnlyId = crypto.randomUUID();
    const ids = [mirroredId, legacyOnlyId];
    const rollback = new Error('roll back sales demo restore fixture');

    await expect(
      db.transaction(async tx => {
        await tx
          .update(organizations)
          .set({ created_by_kilo_user_id: owner.id, settings: demoOrganizationSettings(now) })
          .where(eq(organizations.id, organizationId));
        await tx.insert(microdollar_usage).values(
          ids.map(id => ({
            id,
            organization_id: organizationId,
            kilo_user_id: 'anon:192.0.2.1',
            cost: 0,
            input_tokens: 1,
            output_tokens: 1,
            cache_write_tokens: 0,
            cache_hit_tokens: 0,
          }))
        );
        await tx.insert(microdollar_usage_metadata).values(ids.map(id => ({ id })));
        await mirrorInsertedUsage(tx, [mirroredId]);
        const readMirrored = () =>
          tx
            .select({
              id: microdollar_usage_v2.id,
              organizationNumericId: microdollar_usage_v2.organization_numeric_id,
              userNumericId: microdollar_usage_v2.user_numeric_id,
            })
            .from(microdollar_usage_v2)
            .where(inArray(microdollar_usage_v2.id, ids));
        expect(await readMirrored()).toEqual([
          { id: mirroredId, organizationNumericId: null, userNumericId: null },
        ]);

        await restoreSalesDemoOrganization({ organizationId, actorUser: owner, txn: tx });

        expect(await readMirrored()).toEqual([]);
        expect(
          await tx
            .select({ id: microdollar_usage.id })
            .from(microdollar_usage)
            .where(inArray(microdollar_usage.id, ids))
        ).toEqual([]);
        expect(
          await tx
            .select({ id: microdollar_usage_metadata.id })
            .from(microdollar_usage_metadata)
            .where(inArray(microdollar_usage_metadata.id, ids))
        ).toEqual([]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});
