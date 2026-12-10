import type { Organization } from '@kilocode/db/schema';
import { organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';
import { nonTrialEnterpriseRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { and, eq, isNull } from 'drizzle-orm';
import { after } from 'next/server';
import { getMostRecentSeatPurchase } from './organization-seat-purchases';
import { classifyOrganizationEntitlement } from './trial-utils';

const CACHE_TTL_SECONDS = 60 * 60;

async function readCachedResult(organizationId: string): Promise<boolean | null> {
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
// would also risk the request client's timeout. Nothing needs it before the response.
function writeCachedResult(organizationId: string, result: boolean): void {
  const warn = (error: unknown) =>
    console.warn('Non-trial enterprise cache write failed', { organizationId, error });
  try {
    after(async () => {
      try {
        const redis = await getDeferredRedisClient();
        await redis.set(nonTrialEnterpriseRedisKey(organizationId), String(result), {
          ex: CACHE_TTL_SECONDS,
        });
      } catch (error) {
        warn(error);
      }
    });
  } catch (error) {
    // `after()` throws outside a request scope; the cache is optional.
    warn(error);
  }
}

async function queryIsNonTrialEnterpriseOrganization(
  organizationId: Organization['id'],
  fromDb: typeof db
): Promise<boolean> {
  const [[organization], latestSeatPurchase] = await Promise.all([
    fromDb
      .select({
        plan: organizations.plan,
        created_at: organizations.created_at,
        free_trial_end_at: organizations.free_trial_end_at,
        require_seats: organizations.require_seats,
        settings: organizations.settings,
      })
      .from(organizations)
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
      .limit(1),
    getMostRecentSeatPurchase(organizationId, fromDb),
  ]);

  if (organization?.plan !== 'enterprise') return false;

  return (
    classifyOrganizationEntitlement({
      organization,
      latestSeatPurchaseStatus: latestSeatPurchase?.subscription_status ?? null,
      now: new Date(),
    }).displayStatus === 'subscribed'
  );
}

/**
 * Whether the organization is on the enterprise plan and past its trial: it has
 * a paid seat purchase or another trial bypass, so it is shown as subscribed.
 * Cached in Redis for an hour, written after the response. Redis is only a
 * cache, so its failures fall back to the database.
 */
export async function isNonTrialEnterpriseOrganization(
  organizationId: Organization['id'],
  fromDb: typeof db = db
): Promise<boolean> {
  const cached = await readCachedResult(organizationId);
  if (cached !== null) return cached;

  const result = await queryIsNonTrialEnterpriseOrganization(organizationId, fromDb);
  writeCachedResult(organizationId, result);
  return result;
}
