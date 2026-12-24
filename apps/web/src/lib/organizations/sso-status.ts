import { getWorkOsClient } from '@/lib/workos';
import { OrganizationDomainState } from '@workos-inc/node';
import type { OrganizationSsoStatusView } from '@kilocode/web-shared/lib/organizations/organization-types';

export const ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES = 200;
export const ORGANIZATION_SSO_STATUS_CACHE_TTL_MS = 60_000;

export async function getWorkOsOrganizationByExternalId(externalId: string) {
  const workos = await getWorkOsClient();
  try {
    return await workos.organizations.getOrganizationByExternalId(externalId);
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'status' in e && e.status === 404) {
      return null;
    }
    throw e;
  }
}

async function hasWorkOsConnections(organizationId: string) {
  const workos = await getWorkOsClient();
  const connections = await workos.sso.listConnections({
    organizationId,
    limit: 1,
  });
  return connections.data.length > 0;
}

export type OrganizationSsoStatusRead = {
  workosOrganization: NonNullable<Awaited<ReturnType<typeof getWorkOsOrganizationByExternalId>>>;
  status: OrganizationSsoStatusView;
};

type OrganizationSsoStatusResult = OrganizationSsoStatusRead | false;
type CacheEntry = { result: OrganizationSsoStatusResult; expiresAt: number };
type InFlightLookup = { epoch: number; promise: Promise<OrganizationSsoStatusResult> };

export type OrganizationSsoStatusReadOptions = { now?: () => number };

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightLookup>();
let epoch = 0;

function normalizeOrganizationId(organizationId: string): string {
  return organizationId.trim().toLowerCase();
}

function storeCacheEntry(
  key: string,
  result: OrganizationSsoStatusResult,
  now: () => number
): void {
  cache.delete(key);
  cache.set(key, { result, expiresAt: now() + ORGANIZATION_SSO_STATUS_CACHE_TTL_MS });
  while (cache.size > ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function loadOrganizationSsoStatus(
  organizationId: string
): Promise<OrganizationSsoStatusResult> {
  const workosOrganization = await getWorkOsOrganizationByExternalId(organizationId);
  if (!workosOrganization) {
    return false;
  }

  // Check domain verification status
  const isDomainVerified =
    workosOrganization.domains?.some(domain => domain.state === OrganizationDomainState.Verified) ||
    false;

  // Check if organization has SSO connections
  const hasConnection = await hasWorkOsConnections(workosOrganization.id);

  // The summary names the domain its verification state describes: the verified
  // one when the organization holds one, otherwise the first configured domain.
  const primaryDomain =
    workosOrganization.domains?.find(domain => domain.state === OrganizationDomainState.Verified) ??
    workosOrganization.domains?.[0];

  const status: OrganizationSsoStatusView = {
    isDomainVerified,
    hasConnection,
    domain: primaryDomain?.domain ?? null,
  };

  return { workosOrganization, status };
}

/**
 * Reads the member-visible SSO status for an organization from WorkOS. Returns
 * `false` when the organization has no WorkOS organization bound to it. Throws
 * when WorkOS cannot answer, so callers decide whether that is a page failure
 * or falls back to a client read.
 *
 * Positive and negative results are cached with a bounded LRU and TTL and
 * concurrent reads for one organization share an in-flight request. Failed
 * reads are never cached.
 */
export function readOrganizationSsoStatus(
  organizationId: string,
  options: OrganizationSsoStatusReadOptions = {}
): Promise<OrganizationSsoStatusResult> {
  const key = normalizeOrganizationId(organizationId);
  const now = options.now ?? Date.now;

  const cached = cache.get(key);
  if (cached) {
    if (cached.expiresAt > now()) {
      cache.delete(key);
      cache.set(key, cached);
      return Promise.resolve(cached.result);
    }
    cache.delete(key);
  }

  const existing = inFlight.get(key);
  if (existing) return existing.promise;

  const startedEpoch = epoch;
  const entry: InFlightLookup = {
    epoch: startedEpoch,
    promise: Promise.resolve(false),
  };
  const promise = (async () => {
    try {
      const result = await loadOrganizationSsoStatus(key);
      if (epoch === startedEpoch && inFlight.get(key) === entry) {
        storeCacheEntry(key, result, now);
      }
      return result;
    } finally {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    }
  })();
  entry.promise = promise;
  inFlight.set(key, entry);
  return promise;
}

/** Invalidate one organization after its SSO configuration or WorkOS binding changes. */
export function invalidateOrganizationSsoStatusCache(organizationId: string): void {
  const key = normalizeOrganizationId(organizationId);
  epoch += 1;
  cache.delete(key);
  inFlight.delete(key);
}

/** Invalidate every cached SSO status and any in-flight cache writes. */
export function invalidateAllOrganizationSsoStatusCache(): void {
  epoch += 1;
  cache.clear();
  inFlight.clear();
}
