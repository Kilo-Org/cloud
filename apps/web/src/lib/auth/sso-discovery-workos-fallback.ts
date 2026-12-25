import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { getWorkOSOrganization } from '@/lib/user';

export const SSO_DISCOVERY_WORKOS_FALLBACK_MAX_ENTRIES = 100;
export const SSO_DISCOVERY_WORKOS_FALLBACK_TTL_MS = 60_000;
export const SSO_DISCOVERY_WORKOS_FALLBACK_TIMEOUT_MS = 3_000;

export type SsoDiscoveryWorkosOrganization = { id: string };

type CacheEntry = {
  organization: SsoDiscoveryWorkosOrganization;
  expiresAt: number;
};

type InFlightLookup = {
  epoch: number;
  promise: Promise<SsoDiscoveryWorkosOrganization | null>;
};

export type SsoDiscoveryWorkosFallbackOptions = {
  now?: () => number;
  timeoutMs?: number;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightLookup>();
let epoch = 0;

function normalizeDomain(domain: string): string {
  return normalizeSsoDomain(domain) ?? domain.trim().toLowerCase();
}

async function lookupWithTimeout(
  domain: string,
  timeoutMs: number
): Promise<SsoDiscoveryWorkosOrganization | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`WorkOS SSO discovery fallback timed out for ${domain}`)),
      timeoutMs
    );
  });
  try {
    const organization = await Promise.race([getWorkOSOrganization(domain), timeout]);
    return organization ? { id: organization.id } : null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function storeCacheEntry(
  domain: string,
  organization: SsoDiscoveryWorkosOrganization,
  now: () => number
): void {
  cache.delete(domain);
  cache.set(domain, {
    organization,
    expiresAt: now() + SSO_DISCOVERY_WORKOS_FALLBACK_TTL_MS,
  });
  while (cache.size > SSO_DISCOVERY_WORKOS_FALLBACK_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Resolve a legacy SSO organization whose Postgres row has no bound WorkOS
 * organization id. Positive lookups are cached with a bounded LRU and TTL,
 * concurrent lookups for one domain share an in-flight request, and the
 * upstream call has a bounded budget. Null and failed lookups are not cached.
 */
export function resolveSsoDiscoveryWorkosOrganization(
  domain: string,
  options: SsoDiscoveryWorkosFallbackOptions = {}
): Promise<SsoDiscoveryWorkosOrganization | null> {
  const normalized = normalizeDomain(domain);
  if (!normalized) return Promise.resolve(null);

  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? SSO_DISCOVERY_WORKOS_FALLBACK_TIMEOUT_MS;

  const cached = cache.get(normalized);
  if (cached) {
    if (cached.expiresAt > now()) {
      cache.delete(normalized);
      cache.set(normalized, cached);
      return Promise.resolve(cached.organization);
    }
    cache.delete(normalized);
  }

  const existing = inFlight.get(normalized);
  if (existing) return existing.promise;

  const startedEpoch = epoch;
  const entry: InFlightLookup = {
    epoch: startedEpoch,
    promise: Promise.resolve(null),
  };
  const promise = (async () => {
    try {
      const organization = await lookupWithTimeout(normalized, timeoutMs);
      if (organization && epoch === startedEpoch && inFlight.get(normalized) === entry) {
        storeCacheEntry(normalized, organization, now);
      }
      return organization;
    } finally {
      if (inFlight.get(normalized) === entry) inFlight.delete(normalized);
    }
  })();
  entry.promise = promise;
  inFlight.set(normalized, entry);
  return promise;
}

/** Invalidate one domain after its SSO authority or WorkOS binding commits a change. */
export function invalidateSsoDiscoveryWorkosFallbackDomain(domain: string): void {
  const normalized = normalizeDomain(domain);
  if (!normalized) return;
  epoch += 1;
  cache.delete(normalized);
  inFlight.delete(normalized);
}

/** Invalidate every cached fallback lookup and any in-flight cache writes. */
export function invalidateAllSsoDiscoveryWorkosFallback(): void {
  epoch += 1;
  cache.clear();
  inFlight.clear();
}
