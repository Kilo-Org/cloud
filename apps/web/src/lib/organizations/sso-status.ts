import { getWorkOsClient } from '@/lib/workos';
import { OrganizationDomainState } from '@workos-inc/node';
import type { OrganizationSsoStatusView } from '@kilocode/web-shared/lib/organizations/organization-types';

export const ORGANIZATION_SSO_STATUS_MAX_ENTRIES = 100;
export const ORGANIZATION_SSO_STATUS_TTL_MS = 60_000;

type OrganizationSsoStatusCacheEntry = {
  read: OrganizationSsoStatusRead | false;
  expiresAt: number;
};

type InFlightStatusRead = {
  epoch: number;
  promise: Promise<OrganizationSsoStatusRead | false>;
};

export type OrganizationSsoStatusReadOptions = {
  now?: () => number;
};

const statusCache = new Map<string, OrganizationSsoStatusCacheEntry>();
const inFlightReads = new Map<string, InFlightStatusRead>();
let statusEpoch = 0;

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

function storeStatusEntry(
  organizationId: string,
  read: OrganizationSsoStatusRead | false,
  now: () => number
): void {
  statusCache.delete(organizationId);
  statusCache.set(organizationId, {
    read,
    expiresAt: now() + ORGANIZATION_SSO_STATUS_TTL_MS,
  });
  while (statusCache.size > ORGANIZATION_SSO_STATUS_MAX_ENTRIES) {
    const oldest = statusCache.keys().next().value;
    if (oldest === undefined) break;
    statusCache.delete(oldest);
  }
}

async function loadOrganizationSsoStatus(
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
 * Answers (including `false` for a missing binding) are cached with a bounded
 * LRU and TTL, concurrent reads for one organization share an in-flight
 * request, and failed reads are never cached.
 */
export function readOrganizationSsoStatus(
  organizationId: string,
  options: OrganizationSsoStatusReadOptions = {}
): Promise<OrganizationSsoStatusRead | false> {
  const now = options.now ?? Date.now;
  const cached = statusCache.get(organizationId);
  if (cached) {
    if (cached.expiresAt > now()) {
      statusCache.delete(organizationId);
      statusCache.set(organizationId, cached);
      return Promise.resolve(cached.read);
    }
    statusCache.delete(organizationId);
  }

  const existing = inFlightReads.get(organizationId);
  if (existing) return existing.promise;

  const startedEpoch = statusEpoch;
  const entry: InFlightStatusRead = {
    epoch: startedEpoch,
    promise: Promise.resolve(false),
  };
  const promise = (async () => {
    try {
      const read = await loadOrganizationSsoStatus(organizationId);
      if (statusEpoch === startedEpoch && inFlightReads.get(organizationId) === entry) {
        storeStatusEntry(organizationId, read, now);
      }
      return read;
    } finally {
      if (inFlightReads.get(organizationId) === entry) inFlightReads.delete(organizationId);
    }
  })();
  entry.promise = promise;
  inFlightReads.set(organizationId, entry);
  return promise;
}

/** Invalidate one organization's cached SSO status after its configuration changes. */
export function invalidateOrganizationSsoStatus(organizationId: string): void {
  statusEpoch += 1;
  statusCache.delete(organizationId);
  inFlightReads.delete(organizationId);
}
