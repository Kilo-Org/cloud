import { beforeEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { after } from 'next/server';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { nonTrialEnterpriseRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { isNonTrialEnterpriseOrganization } from './non-trial-enterprise';

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(), set: jest.fn() };
  const deferredRedisClient = { set: jest.fn() };
  return {
    redisClient,
    deferredRedisClient,
    getRedisClient: async () => redisClient,
    getDeferredRedisClient: async () => deferredRedisClient,
  };
});
jest.mock('next/server', () => ({ after: jest.fn() }));

const { redisClient, deferredRedisClient } = jest.requireMock<{
  redisClient: RedisClient;
  deferredRedisClient: RedisClient;
}>('@kilocode/web-shared/lib/redis');
const mockedRedisGet = jest.mocked(redisClient.get);
const mockedRedisSet = jest.mocked(redisClient.set);
const mockedDeferredRedisSet = jest.mocked(deferredRedisClient.set);
const mockedAfter = jest.mocked(after);
let afterTasks: Array<Promise<unknown>> = [];

async function runAfterTasks() {
  const tasks = afterTasks;
  afterTasks = [];
  await Promise.all(tasks);
}

async function check(organizationId: string) {
  const result = await isNonTrialEnterpriseOrganization(organizationId);
  await runAfterTasks();
  return result;
}

async function createOrganization(values: Partial<typeof organizations.$inferInsert>) {
  const user = await insertTestUser({
    google_user_email: `non-trial-enterprise-${crypto.randomUUID()}@example.com`,
  });
  const organization = await createTestOrganization('Org', user.id, 0);
  await db
    .update(organizations)
    .set({ plan: 'enterprise', require_seats: true, ...values })
    .where(eq(organizations.id, organization.id));
  return organization.id;
}

async function insertSeatPurchase(
  organizationId: string,
  subscription_status: (typeof organization_seats_purchases.$inferInsert)['subscription_status']
) {
  await db.insert(organization_seats_purchases).values({
    organization_id: organizationId,
    subscription_stripe_id: `sub_${crypto.randomUUID()}`,
    seat_count: 1,
    amount_usd: 72,
    starts_at: '2026-10-01T00:00:00.000Z',
    expires_at: '2026-11-01T00:00:00.000Z',
    subscription_status,
  });
}

describe('isNonTrialEnterpriseOrganization', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    const cache = new Map<string, string>();
    mockedRedisGet.mockReset();
    mockedRedisGet.mockImplementation((async (key: string) => cache.get(key) ?? null) as never);
    mockedRedisSet.mockReset();
    mockedDeferredRedisSet.mockReset();
    mockedDeferredRedisSet.mockImplementation((async (key: string, value: string) => {
      cache.set(key, value);
      return 'OK';
    }) as never);
    afterTasks = [];
    mockedAfter.mockReset();
    mockedAfter.mockImplementation(task => {
      afterTasks.push(task as Promise<unknown>);
    });
  });

  it('answers without waiting for the cache write, which after() keeps alive', async () => {
    const organizationId = await createOrganization({ require_seats: false });
    let finishWrite: () => void = () => undefined;
    mockedDeferredRedisSet.mockImplementation(
      (() => new Promise<'OK'>(resolve => (finishWrite = () => resolve('OK')))) as never
    );

    expect(await isNonTrialEnterpriseOrganization(organizationId)).toBe(true);
    expect(mockedDeferredRedisSet).toHaveBeenCalledTimes(1);
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(1);

    finishWrite();
    await runAfterTasks();
  });

  it('still answers and writes the cache outside a request scope', async () => {
    const organizationId = await createOrganization({ require_seats: false });
    mockedAfter.mockImplementation(() => {
      throw new Error('after was called outside a request scope');
    });

    expect(await isNonTrialEnterpriseOrganization(organizationId)).toBe(true);
    expect(mockedDeferredRedisSet).toHaveBeenCalledTimes(1);
  });

  it('caches the result in Redis for an hour', async () => {
    const organizationId = await createOrganization({ require_seats: false });

    expect(await check(organizationId)).toBe(true);
    expect(mockedDeferredRedisSet).toHaveBeenCalledWith(
      nonTrialEnterpriseRedisKey(organizationId),
      'true',
      { ex: 3600 }
    );

    await db
      .update(organizations)
      .set({ require_seats: true })
      .where(eq(organizations.id, organizationId));

    expect(await check(organizationId)).toBe(true);
    expect(mockedDeferredRedisSet).toHaveBeenCalledTimes(1);
  });

  it('caches a negative result', async () => {
    const organizationId = await createOrganization({});

    expect(await check(organizationId)).toBe(false);
    expect(mockedDeferredRedisSet).toHaveBeenCalledWith(
      nonTrialEnterpriseRedisKey(organizationId),
      'false',
      { ex: 3600 }
    );

    await insertSeatPurchase(organizationId, 'active');

    expect(await check(organizationId)).toBe(false);
  });

  it('falls back to the database when Redis fails', async () => {
    const organizationId = await createOrganization({ require_seats: false });
    mockedRedisGet.mockRejectedValue(new Error('redis timeout'));
    mockedDeferredRedisSet.mockRejectedValue(new Error('redis timeout'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await check(organizationId)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('is false for an enterprise organization in its trial', async () => {
    const organizationId = await createOrganization({});

    expect(await check(organizationId)).toBe(false);
  });

  it('is true for an enterprise organization with a paid seat purchase', async () => {
    const organizationId = await createOrganization({});
    await insertSeatPurchase(organizationId, 'active');

    expect(await check(organizationId)).toBe(true);
  });

  it('is false for an enterprise organization whose seat purchase ended', async () => {
    const organizationId = await createOrganization({});
    await insertSeatPurchase(organizationId, 'ended');

    expect(await check(organizationId)).toBe(false);
  });

  it('is true for an enterprise organization that does not require seats', async () => {
    const organizationId = await createOrganization({ require_seats: false });

    expect(await check(organizationId)).toBe(true);
  });

  it.each([
    { childPlan: 'enterprise', parentPlan: 'teams', entitled: false },
    { childPlan: 'teams', parentPlan: 'enterprise', entitled: true },
  ] as const)(
    'uses the paid parent $parentPlan plan for a child labeled $childPlan',
    async ({ childPlan, parentPlan, entitled }) => {
      const parentId = await createOrganization({ plan: parentPlan });
      const childId = await createOrganization({
        plan: childPlan,
        parent_organization_id: parentId,
        require_seats: false,
      });
      await insertSeatPurchase(parentId, 'active');

      expect(await check(childId)).toBe(entitled);
    }
  );

  it('is false for a paid teams organization', async () => {
    const organizationId = await createOrganization({ plan: 'teams' });
    await insertSeatPurchase(organizationId, 'active');

    expect(await check(organizationId)).toBe(false);
  });

  it('is false for a deleted organization', async () => {
    const organizationId = await createOrganization({
      require_seats: false,
      deleted_at: new Date().toISOString(),
    });

    expect(await check(organizationId)).toBe(false);
  });
});
