import { beforeEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { after } from 'next/server';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { nonTrialEnterpriseRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  invalidateNonTrialEnterpriseCache,
  isNonTrialEnterpriseOrganization,
  NON_TRIAL_ENTERPRISE_MEMORY_CACHE_MAX_ENTRIES,
  NON_TRIAL_ENTERPRISE_MEMORY_CACHE_TTL_MS,
} from './non-trial-enterprise';

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(), set: jest.fn(), del: jest.fn() };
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
const mockedRedisDel = jest.mocked(redisClient.del);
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

async function checkWithDb(organizationId: string, fromDb: typeof db) {
  const result = await isNonTrialEnterpriseOrganization(organizationId, fromDb);
  await runAfterTasks();
  return result;
}

type FakeQueryOutcome = Error | unknown[] | Promise<unknown[]>;

function fakeDb(...outcomes: FakeQueryOutcome[]) {
  const limit = jest.fn(async () => {
    const outcome = outcomes.shift() ?? [];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  const select = jest.fn(() => ({
    from: () => ({
      innerJoin: () => ({
        where: () => ({
          limit,
        }),
      }),
    }),
  }));
  return { fromDb: { select } as unknown as typeof db, select };
}

const subscribedEntitlementRow = {
  organization: {
    created_at: '2026-01-01T00:00:00.000Z',
    free_trial_end_at: null,
    require_seats: false,
    settings: {},
  },
  latestSeatPurchaseStatus: null,
};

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
    invalidateNonTrialEnterpriseCache();
    await new Promise<void>(resolve => setImmediate(resolve));
    const cache = new Map<string, string>();
    mockedRedisGet.mockReset();
    mockedRedisGet.mockImplementation((async (key: string) => cache.get(key) ?? null) as never);
    mockedRedisSet.mockReset();
    mockedRedisDel.mockReset();
    mockedRedisDel.mockImplementation((async (key: string) =>
      cache.delete(key) ? 1 : 0) as never);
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

  it('keeps Redis deletion alive through after() on invalidation', async () => {
    mockedRedisGet.mockImplementation((async () => null) as never);
    const { fromDb } = fakeDb([]);
    const organizationId = crypto.randomUUID();

    expect(await checkWithDb(organizationId, fromDb)).toBe(false);
    mockedAfter.mockClear();
    afterTasks = [];

    invalidateNonTrialEnterpriseCache(organizationId);

    expect(mockedAfter).toHaveBeenCalledTimes(1);
    expect(afterTasks).toHaveLength(1);
    await runAfterTasks();
    expect(mockedRedisDel).toHaveBeenCalledWith(nonTrialEnterpriseRedisKey(organizationId));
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

  it('serves repeated true and false results from the in-process cache', async () => {
    mockedRedisGet.mockImplementation((async () => null) as never);
    const { fromDb, select } = fakeDb([subscribedEntitlementRow], []);
    const entitledOrg = crypto.randomUUID();
    const trialOrg = crypto.randomUUID();

    expect(await checkWithDb(entitledOrg, fromDb)).toBe(true);
    expect(await checkWithDb(trialOrg, fromDb)).toBe(false);
    expect(mockedRedisGet).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledTimes(2);

    expect(await checkWithDb(entitledOrg, fromDb)).toBe(true);
    expect(await checkWithDb(trialOrg, fromDb)).toBe(false);
    expect(mockedRedisGet).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('expires in-process cached results after the memory TTL', async () => {
    mockedRedisGet.mockImplementation((async () => null) as never);
    const { fromDb, select } = fakeDb([], [], []);
    const organizationId = crypto.randomUUID();
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      expect(await checkWithDb(organizationId, fromDb)).toBe(false);
      expect(await checkWithDb(organizationId, fromDb)).toBe(false);
      expect(mockedRedisGet).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledTimes(1);

      now += NON_TRIAL_ENTERPRISE_MEMORY_CACHE_TTL_MS - 1;
      expect(await checkWithDb(organizationId, fromDb)).toBe(false);
      expect(mockedRedisGet).toHaveBeenCalledTimes(1);

      now += 1;
      expect(await checkWithDb(organizationId, fromDb)).toBe(false);
      expect(mockedRedisGet).toHaveBeenCalledTimes(2);
      expect(select).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the least recently used entry when the in-process cache is full', async () => {
    mockedRedisGet.mockImplementation((async () => null) as never);
    const max = NON_TRIAL_ENTERPRISE_MEMORY_CACHE_MAX_ENTRIES;
    const { fromDb, select } = fakeDb(...Array.from({ length: max + 2 }, () => [] as unknown[]));
    const organizationIds = Array.from({ length: max + 1 }, () => crypto.randomUUID());

    for (const organizationId of organizationIds.slice(0, max)) {
      await checkWithDb(organizationId, fromDb);
    }
    expect(mockedRedisGet).toHaveBeenCalledTimes(max);
    expect(select).toHaveBeenCalledTimes(max);

    // Refresh the oldest entry so the next insert evicts the second oldest instead.
    await checkWithDb(organizationIds[0], fromDb);
    expect(mockedRedisGet).toHaveBeenCalledTimes(max);

    await checkWithDb(organizationIds[max], fromDb);
    expect(mockedRedisGet).toHaveBeenCalledTimes(max + 1);

    await checkWithDb(organizationIds[0], fromDb);
    expect(mockedRedisGet).toHaveBeenCalledTimes(max + 1);

    await checkWithDb(organizationIds[1], fromDb);
    expect(mockedRedisGet).toHaveBeenCalledTimes(max + 2);
    expect(select).toHaveBeenCalledTimes(max + 2);
  });

  it('coalesces concurrent misses for the same organization into one lookup', async () => {
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    mockedRedisGet.mockImplementation((async () => {
      readStarted.resolve();
      await releaseRead.promise;
      return null;
    }) as never);
    const { fromDb, select } = fakeDb([]);
    const organizationId = crypto.randomUUID();

    const first = isNonTrialEnterpriseOrganization(organizationId, fromDb);
    const second = isNonTrialEnterpriseOrganization(organizationId, fromDb);
    await readStarted.promise;
    releaseRead.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    await runAfterTasks();
    expect(mockedRedisGet).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(mockedDeferredRedisSet).toHaveBeenCalledTimes(1);
  });

  it('does not cache rejected database lookups and clears the in-flight entry', async () => {
    mockedRedisGet.mockImplementation((async () => null) as never);
    const { fromDb, select } = fakeDb(new Error('database unavailable'), []);
    const organizationId = crypto.randomUUID();

    await expect(isNonTrialEnterpriseOrganization(organizationId, fromDb)).rejects.toThrow(
      'database unavailable'
    );
    await expect(checkWithDb(organizationId, fromDb)).resolves.toBe(false);
    expect(select).toHaveBeenCalledTimes(2);
    expect(mockedRedisGet).toHaveBeenCalledTimes(2);
    expect(mockedDeferredRedisSet).toHaveBeenCalledTimes(1);
  });

  it('evicts in-process and Redis results on targeted or global invalidation', async () => {
    const { fromDb, select } = fakeDb(
      [subscribedEntitlementRow],
      [],
      [subscribedEntitlementRow],
      [subscribedEntitlementRow],
      []
    );
    const entitledOrg = crypto.randomUUID();
    const trialOrg = crypto.randomUUID();

    expect(await checkWithDb(entitledOrg, fromDb)).toBe(true);
    expect(await checkWithDb(trialOrg, fromDb)).toBe(false);
    expect(mockedRedisGet).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledTimes(2);

    await checkWithDb(entitledOrg, fromDb);
    await checkWithDb(trialOrg, fromDb);
    expect(mockedRedisGet).toHaveBeenCalledTimes(2);

    invalidateNonTrialEnterpriseCache(entitledOrg);
    expect(await checkWithDb(entitledOrg, fromDb)).toBe(true);
    expect(mockedRedisGet).toHaveBeenCalledTimes(3);
    expect(mockedRedisDel).toHaveBeenCalledWith(nonTrialEnterpriseRedisKey(entitledOrg));
    expect(await checkWithDb(trialOrg, fromDb)).toBe(false);
    expect(mockedRedisGet).toHaveBeenCalledTimes(3);
    expect(select).toHaveBeenCalledTimes(3);

    invalidateNonTrialEnterpriseCache();
    expect(await checkWithDb(entitledOrg, fromDb)).toBe(true);
    expect(await checkWithDb(trialOrg, fromDb)).toBe(false);
    expect(mockedRedisGet).toHaveBeenCalledTimes(5);
    expect(select).toHaveBeenCalledTimes(5);
    expect(mockedRedisDel).toHaveBeenCalledWith(nonTrialEnterpriseRedisKey(entitledOrg));
    expect(mockedRedisDel).toHaveBeenCalledWith(nonTrialEnterpriseRedisKey(trialOrg));
  });

  it.each([true, false])(
    'does not let an invalidated in-flight lookup repopulate the cache (targeted: %s)',
    async targeted => {
      mockedRedisGet.mockImplementation((async () => null) as never);
      const firstOutcome = Promise.withResolvers<unknown[]>();
      const secondOutcome = Promise.withResolvers<unknown[]>();
      const { fromDb, select } = fakeDb(firstOutcome.promise, secondOutcome.promise, []);
      const organizationId = crypto.randomUUID();

      const first = isNonTrialEnterpriseOrganization(organizationId, fromDb);
      if (targeted) invalidateNonTrialEnterpriseCache(organizationId);
      else invalidateNonTrialEnterpriseCache();
      const second = isNonTrialEnterpriseOrganization(organizationId, fromDb);

      secondOutcome.resolve([subscribedEntitlementRow]);
      await new Promise<void>(resolve => setImmediate(resolve));
      firstOutcome.resolve([]);

      await expect(first).resolves.toBe(false);
      await expect(second).resolves.toBe(true);
      await runAfterTasks();
      expect(mockedRedisGet).toHaveBeenCalledTimes(2);
      expect(select).toHaveBeenCalledTimes(2);
      expect(mockedDeferredRedisSet).toHaveBeenCalledTimes(1);
      expect(mockedDeferredRedisSet).toHaveBeenCalledWith(
        nonTrialEnterpriseRedisKey(organizationId),
        'true',
        { ex: 3600 }
      );

      // The second lookup's fresh result remains cached; the first lookup's stale result was dropped.
      expect(await checkWithDb(organizationId, fromDb)).toBe(true);
      expect(mockedRedisGet).toHaveBeenCalledTimes(2);
      expect(select).toHaveBeenCalledTimes(2);
    }
  );
});
