import { and, eq, isNull } from 'drizzle-orm';
import { organizations, type Organization } from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
  resolveOrganizationRootId,
} from '@kilocode/db/organization-entitlement';
import { db, readDb, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  classifyOrganizationEntitlement,
  type OrganizationEntitlementClassification,
} from './trial-utils';
import {
  clearProfileRedirectPathCache,
  invalidateProfileRedirectPathCacheForOrganization,
} from './profile-redirect-path-cache';

export const ORGANIZATION_ENTITLEMENT_CACHE_MAX_ENTRIES = 500;
export const ORGANIZATION_ENTITLEMENT_CACHE_TTL_MS = 30_000;

export type EffectiveOrganizationEntitlement =
  | (OrganizationEntitlementClassification & { billingOrganization: Organization })
  | {
      billingOrganization: null;
      hasEntitlement: false;
      isTrialExpiredForEnforcement: true;
    };

export type OrganizationEntitlementLoadResult = {
  entitlement: EffectiveOrganizationEntitlement | null;
  /**
   * The organization whose row decides entitlement: the organization itself for a
   * root, or its parent for a child. Used to evict children when a parent changes.
   */
  billingOrganizationId: string | null;
};

type CacheEntry = {
  entitlement: EffectiveOrganizationEntitlement | null;
  billingOrganizationId: string | null;
  expiresAt: number;
  generation: number;
};

type InFlightEntry = {
  promise: Promise<EffectiveOrganizationEntitlement | null>;
  generation: number;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
let generation = 0;

function normalizeOrganizationId(organizationId: string): string {
  return organizationId.trim().toLowerCase();
}

/**
 * Cache keys include the connection scope so replica reads can never seed the
 * cache served to primary callers (and vice versa).
 */
function connectionScope(connection: DrizzleConnection): 'primary' | 'replica' {
  return connection === db ? 'primary' : 'replica';
}

function cacheKey(scope: 'primary' | 'replica', organizationId: string): string {
  return `${scope}:${normalizeOrganizationId(organizationId)}`;
}

function evictOldest(): void {
  while (cache.size > ORGANIZATION_ENTITLEMENT_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) return;
    cache.delete(oldestKey);
  }
}

/**
 * One SELECT resolves the organization and its billing organization (itself, or
 * its live parent) together with the latest seat purchase status. A missing or
 * soft-deleted root yields no result; a live root whose billing parent is missing
 * or deleted yields the blocked classification with no billing organization.
 */
export async function loadOrganizationEntitlement(
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<OrganizationEntitlementLoadResult> {
  const [row] = await fromDb
    .select({
      organizationId: organizations.id,
      parentOrganizationId: organizations.parent_organization_id,
      billingOrganization: billingOrganization,
      latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
    })
    .from(organizations)
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);

  if (!row) {
    return { entitlement: null, billingOrganizationId: null };
  }

  const billingOrganizationId = resolveOrganizationRootId({
    id: row.organizationId,
    parent_organization_id: row.parentOrganizationId,
  });
  const billing = row.billingOrganization;
  if (!billing || !billing.id) {
    return {
      entitlement: {
        billingOrganization: null,
        hasEntitlement: false,
        isTrialExpiredForEnforcement: true,
      },
      billingOrganizationId,
    };
  }

  const classification = classifyOrganizationEntitlement({
    organization: billing,
    latestSeatPurchaseStatus: row.latestSeatPurchaseStatus,
    now: new Date(),
  });

  return {
    entitlement: { ...classification, billingOrganization: billing },
    billingOrganizationId,
  };
}

/**
 * Bounded LRU + TTL cache over {@link loadOrganizationEntitlement}, with
 * in-flight deduplication. The standard `db` and shared `readDb` connections
 * are cache-eligible and cached separately, so replica reads never seed or
 * coalesce with primary entries; any custom connection bypasses the
 * process-global cache so transactional readers always see their own snapshot.
 * A rejected query is never cached.
 */
export async function readCachedOrganizationEntitlement(
  organizationId: string,
  fromDb?: DrizzleConnection
): Promise<EffectiveOrganizationEntitlement | null> {
  if (fromDb && fromDb !== db && fromDb !== readDb) {
    return (await loadOrganizationEntitlement(organizationId, fromDb)).entitlement;
  }

  const connection = fromDb ?? db;
  const key = cacheKey(connectionScope(connection), organizationId);
  const now = Date.now();
  const existing = cache.get(key);
  if (existing) {
    if (existing.expiresAt > now) {
      // Move the entry to the most-recently-used end of the Map.
      cache.delete(key);
      cache.set(key, existing);
      return existing.entitlement;
    }
    cache.delete(key);
  }

  const pending = inFlight.get(key);
  if (pending && pending.generation === generation) {
    return pending.promise;
  }

  const startGeneration = generation;
  const promise = (async () => {
    const result = await loadOrganizationEntitlement(organizationId, connection);
    if (startGeneration === generation) {
      cache.delete(key);
      cache.set(key, {
        entitlement: result.entitlement,
        billingOrganizationId: result.billingOrganizationId,
        expiresAt: Date.now() + ORGANIZATION_ENTITLEMENT_CACHE_TTL_MS,
        generation: startGeneration,
      });
      evictOldest();
    }
    return result.entitlement;
  })();

  const record: InFlightEntry = { promise, generation: startGeneration };
  inFlight.set(key, record);
  try {
    return await promise;
  } finally {
    if (inFlight.get(key) === record) {
      inFlight.delete(key);
    }
  }
}

/**
 * Drops the cache entry for an organization and for every cached child whose
 * billing organization is that organization. Advancing the generation prevents
 * an in-flight lookup started before the write from repopulating stale state.
 */
export function invalidateOrganizationEntitlementCache(organizationId: string): void {
  generation += 1;
  invalidateProfileRedirectPathCacheForOrganization(organizationId);
  const normalizedId = normalizeOrganizationId(organizationId);
  for (const [key, entry] of cache) {
    const keyOrganizationId = key.slice(key.indexOf(':') + 1);
    if (
      keyOrganizationId === normalizedId ||
      (entry.billingOrganizationId !== null &&
        normalizeOrganizationId(entry.billingOrganizationId) === normalizedId)
    ) {
      cache.delete(key);
    }
  }
  // Every in-flight lookup started before this invalidation belongs to the old
  // generation; none may be reused or cached.
  inFlight.clear();
}

/** Test helper that empties the process-local cache and resets its generation. */
export function clearOrganizationEntitlementCache(): void {
  generation += 1;
  cache.clear();
  inFlight.clear();
  clearProfileRedirectPathCache();
}
