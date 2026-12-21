import type { Organization } from '@kilocode/db/schema';
import { organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';
import { nonTrialEnterpriseRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { and, eq, isNull } from 'drizzle-orm';
import { after } from 'next/server';
import {
  billingOrganization,
  billingOrganizationEntitlementFields,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import { classifyOrganizationEntitlement } from './trial-utils';

const CACHE_TTL_SECONDS = 60 * 60;

/** In-process cache lifetime before a lookup revalidates through Redis. */
export const NON_TRIAL_ENTERPRISE_MEMORY_CACHE_TTL_MS = 60_000;
/** Maximum organizations held in the in-process cache; the least recently used entry is evicted. */
export const NON_TRIAL_ENTERPRISE_MEMORY_CACHE_MAX_ENTRIES = 128;

type CachedMemoryResult = {
  result: boolean;
  expiresAt: number;
};

const memoryCache = new Map<string, CachedMemoryResult>();
const inFlight = new Map<string, Promise<boolean>>();
const pendingWrites = new Map<string, Set<Promise<void>>>();
const pendingRedisDeletes = new Map<string, Promise<void>>();
let cacheGeneration = 0;

function deleteCachedResult(
  organizationId: string,
  previous: Promise<void> | undefined
): Promise<void> {
  const deletion = (async () => {
    try {
      if (previous) await previous;
      const writes = pendingWrites.get(organizationId);
      if (writes) await Promise.all(writes);
      const redis = await getRedisClient();
      await redis.del(nonTrialEnterpriseRedisKey(organizationId));
    } catch (error) {
      console.warn('Non-trial enterprise cache invalidation failed', { organizationId, error });
    }
  })();
  pendingRedisDeletes.set(organizationId, deletion);
  void deletion.then(() => {
    if (pendingRedisDeletes.get(organizationId) === deletion) {
      pendingRedisDeletes.delete(organizationId);
    }
  });
  try {
    after(deletion);
  } catch {
    // `after()` throws outside a request scope; the deletion still runs, unawaited.
  }
  return deletion;
}

/**
 * Drops cached entitlement results for one organization from this process's in-process cache and
 * Redis, so the next lookup reads fresh entitlement data. When omitted, clears the in-process
 * cache and deletes the Redis entries for organizations currently known to this process.
 * In-flight lookups started before this call will not repopulate the caches.
 */
export function invalidateNonTrialEnterpriseCache(organizationId?: Organization['id']): void {
  cacheGeneration += 1;
  if (organizationId === undefined) {
    const organizationIds = new Set([
      ...memoryCache.keys(),
      ...inFlight.keys(),
      ...pendingWrites.keys(),
      ...pendingRedisDeletes.keys(),
    ]);
    memoryCache.clear();
    inFlight.clear();
    for (const id of organizationIds) {
      void deleteCachedResult(id, pendingRedisDeletes.get(id));
    }
    return;
  }
  memoryCache.delete(organizationId);
  inFlight.delete(organizationId);
  void deleteCachedResult(organizationId, pendingRedisDeletes.get(organizationId));
}

async function readCachedResult(organizationId: string): Promise<boolean | null> {
  let pending = pendingRedisDeletes.get(organizationId);
  while (pending) {
    await pending;
    const next = pendingRedisDeletes.get(organizationId);
    if (next === pending) break;
    pending = next;
  }
  try {
    const redis = await getRedisClient();
    const cached = await redis.get<string>(nonTrialEnterpriseRedisKey(organizationId));
    if (cached === 'true') return true;
    if (cached === 'false') return false;
  } catch (error) {
    console.warn('Non-trial enterprise cache read failed', { organizationId, error });
  }
  return null;
}

// A write goes to the fra1 primary, so from an sfo1 gateway it is a transatlantic round trip that
// would also risk the request client's timeout. Nothing waits for it, but it starts now rather than
// after the response: a streamed response can last minutes, and later requests should hit the cache.
function writeCachedResult(organizationId: string, result: boolean): void {
  const warn = (error: unknown) =>
    console.warn('Non-trial enterprise cache write failed', { organizationId, error });
  const write = (async () => {
    try {
      const redis = await getDeferredRedisClient();
      await redis.set(nonTrialEnterpriseRedisKey(organizationId), String(result), {
        ex: CACHE_TTL_SECONDS,
      });
    } catch (error) {
      warn(error);
    }
  })();
  let writes = pendingWrites.get(organizationId);
  if (!writes) {
    writes = new Set();
    pendingWrites.set(organizationId, writes);
  }
  writes.add(write);
  void write.then(() => {
    const currentWrites = pendingWrites.get(organizationId);
    currentWrites?.delete(write);
    if (currentWrites?.size === 0) pendingWrites.delete(organizationId);
  });
  try {
    after(write);
  } catch {
    // `after()` throws outside a request scope; the write still runs, unawaited.
  }
}

async function queryIsNonTrialEnterpriseOrganization(
  organizationId: Organization['id'],
  fromDb: typeof db
): Promise<boolean> {
  const [row] = await fromDb
    .select({
      organization: billingOrganizationEntitlementFields(),
      latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
    })
    .from(organizations)
    .innerJoin(billingOrganization, billingOrganizationJoin())
    .where(
      and(
        eq(organizations.id, organizationId),
        isNull(organizations.deleted_at),
        eq(billingOrganization.plan, 'enterprise')
      )
    )
    .limit(1);

  if (!row) return false;

  return (
    classifyOrganizationEntitlement({
      organization: row.organization,
      latestSeatPurchaseStatus: row.latestSeatPurchaseStatus,
      now: new Date(),
    }).displayStatus === 'subscribed'
  );
}

async function loadIsNonTrialEnterpriseOrganization(
  organizationId: Organization['id'],
  fromDb: typeof db,
  startGeneration: number
): Promise<boolean> {
  const cached = await readCachedResult(organizationId);
  if (cached !== null) return cached;

  const result = await queryIsNonTrialEnterpriseOrganization(organizationId, fromDb);
  if (startGeneration === cacheGeneration) writeCachedResult(organizationId, result);
  return result;
}

/**
 * Whether the organization is on the enterprise plan and past its trial: it has
 * a paid seat purchase or another trial bypass, so it is shown as subscribed.
 * Cached in memory for a minute and in Redis for an hour, written after the
 * response. Redis is only a cache, so its failures fall back to the database.
 */
export async function isNonTrialEnterpriseOrganization(
  organizationId: Organization['id'],
  fromDb: typeof db = db
): Promise<boolean> {
  const now = Date.now();
  const cached = memoryCache.get(organizationId);
  if (cached) {
    if (cached.expiresAt > now) {
      // Re-inserting marks this entry as the most recently used.
      memoryCache.delete(organizationId);
      memoryCache.set(organizationId, cached);
      return cached.result;
    }
    memoryCache.delete(organizationId);
  }

  const pending = inFlight.get(organizationId);
  if (pending) return pending;

  const startGeneration = cacheGeneration;
  const load = loadIsNonTrialEnterpriseOrganization(organizationId, fromDb, startGeneration)
    .then(result => {
      if (startGeneration === cacheGeneration) {
        memoryCache.set(organizationId, {
          result,
          expiresAt: Date.now() + NON_TRIAL_ENTERPRISE_MEMORY_CACHE_TTL_MS,
        });
        while (memoryCache.size > NON_TRIAL_ENTERPRISE_MEMORY_CACHE_MAX_ENTRIES) {
          const oldestKey = memoryCache.keys().next().value;
          if (oldestKey === undefined) break;
          memoryCache.delete(oldestKey);
        }
      }
      return result;
    })
    .finally(() => {
      if (inFlight.get(organizationId) === load) inFlight.delete(organizationId);
    });
  inFlight.set(organizationId, load);
  return load;
}
