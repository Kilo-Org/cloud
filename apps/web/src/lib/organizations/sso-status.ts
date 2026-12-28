import { getWorkOsClient } from '@/lib/workos';
import { OrganizationDomainState } from '@workos-inc/node';
import type { OrganizationSsoStatusView } from '@kilocode/web-shared/lib/organizations/organization-types';

export const ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES = 100;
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

export type OrganizationSsoStatusReadOptions = {
  now?: () => number;
};

type CacheEntry = {
  result: OrganizationSsoStatusRead | false;
  expiresAt: number;
};

type InFlightLookup = {
  promise: Promise<OrganizationSsoStatusRead | false>;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightLookup>();
let epoch = 0;

function normalizeOrganizationId(organizationId: string): string {
  return organizationId.trim().toLowerCase();
}

function storeCacheEntry(
  organizationId: string,
  result: OrganizationSsoStatusRead | false,
  now: () => number
): void {
  cache.delete(organizationId);
  cache.set(organizationId, {
    result,
    expiresAt: now() + ORGANIZATION_SSO_STATUS_CACHE_TTL_MS,
  });
  while (cache.size > ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function readOrganizationSsoStatusUncached(
  organizationId: string
): Promise<OrganizationSsoStatusRead | false> {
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
 * Non-throwing results are cached with a bounded LRU and TTL, concurrent reads
 * for one organization share an in-flight lookup, and errors are never cached.
 * Callers that mutate SSO configuration must invalidate the entry.
 */
export function readOrganizationSsoStatus(
  organizationId: string,
  options: OrganizationSsoStatusReadOptions = {}
): Promise<OrganizationSsoStatusRead | false> {
  const normalized = normalizeOrganizationId(organizationId);
  if (!normalized) return Promise.resolve(false);

  const now = options.now ?? Date.now;

  const cached = cache.get(normalized);
  if (cached) {
    if (cached.expiresAt > now()) {
      cache.delete(normalized);
      cache.set(normalized, cached);
      return Promise.resolve(cached.result);
    }
    cache.delete(normalized);
  }

  const existing = inFlight.get(normalized);
  if (existing) return existing.promise;

  const startedEpoch = epoch;
  const entry: InFlightLookup = {
    promise: Promise.resolve(false),
  };
  const promise = (async () => {
    try {
      const result = await readOrganizationSsoStatusUncached(normalized);
      if (epoch === startedEpoch && inFlight.get(normalized) === entry) {
        storeCacheEntry(normalized, result, now);
      }
      return result;
    } finally {
      if (inFlight.get(normalized) === entry) inFlight.delete(normalized);
    }
  })();
  entry.promise = promise;
  inFlight.set(normalized, entry);
  return promise;
}

/** Invalidate one organization's cached SSO status and any in-flight cache write. */
export function invalidateOrganizationSsoStatus(organizationId: string): void {
  const normalized = normalizeOrganizationId(organizationId);
  if (!normalized) return;
  epoch += 1;
  cache.delete(normalized);
  inFlight.delete(normalized);
}

/** Invalidate every cached SSO status and any in-flight cache write. */
export function invalidateAllOrganizationSsoStatus(): void {
  epoch += 1;
  cache.clear();
  inFlight.clear();
}
