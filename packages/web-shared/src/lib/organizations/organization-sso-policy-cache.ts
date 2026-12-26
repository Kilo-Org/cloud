/**
 * Process-local cache of the effective SSO policy for an organization.
 *
 * The profile balance poll reads the organization's SSO policy to decide whether
 * a legacy bearer may see the balance. Reading it from the primary database on
 * every poll adds a primary round trip per poll. The answer is therefore cached
 * per instance for `ORGANIZATION_SSO_POLICY_CACHE_TTL_MS`.
 *
 * Invalidation delay: an SSO configuration, WorkOS binding, hierarchy or
 * organization-deletion mutation invalidates its entry and every cached entry
 * sourced from it (its live children) immediately on the instance that writes
 * it, and on every other instance at most
 * `ORGANIZATION_SSO_POLICY_CACHE_TTL_MS` later, when the entry expires and the
 * next read loads the policy again.
 *
 * Only authoritative decisions (`required` and `not_required`) are cached.
 * A `misconfigured` result and a failed load are never cached, so a repair or
 * transient database failure is observed on the next read. Concurrent reads for
 * one organization share an in-flight load, and an invalidation during a load
 * advances the epoch so that load cannot store a pre-invalidation answer.
 */
import {
  getPolicySourceOrganizationId,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicy } from './organization-sso-policy';

export const ORGANIZATION_SSO_POLICY_CACHE_TTL_MS = 30_000;
export const ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES = 10_000;

type CacheableOrganizationSsoPolicy = Extract<
  EffectiveOrganizationSsoPolicy,
  { status: 'required' | 'not_required' }
>;

type CacheEntry = {
  policy: CacheableOrganizationSsoPolicy;
  /**
   * The organization whose SSO configuration decides this policy. A child without SSO domains of
   * its own records its parent, so a parent mutation also evicts its cached children.
   */
  sourceOrganizationId: string;
  expiresAt: number;
};

type InFlightLookup = {
  promise: Promise<EffectiveOrganizationSsoPolicy>;
};

export type ResolveCachedOrganizationSsoPolicyOptions = {
  now?: () => number;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightLookup>();
let epoch = 0;

function normalizeOrganizationId(organizationId: string): string {
  return organizationId.trim().toLowerCase();
}

function cacheablePolicy(
  policy: EffectiveOrganizationSsoPolicy
): CacheableOrganizationSsoPolicy | null {
  return policy.status === 'required' || policy.status === 'not_required' ? policy : null;
}

function storeCacheEntry(
  organizationId: string,
  policy: CacheableOrganizationSsoPolicy,
  sourceOrganizationId: string,
  now: () => number
): void {
  cache.delete(organizationId);
  cache.set(organizationId, {
    policy,
    sourceOrganizationId: normalizeOrganizationId(sourceOrganizationId),
    expiresAt: now() + ORGANIZATION_SSO_POLICY_CACHE_TTL_MS,
  });
  while (cache.size > ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Resolves the effective SSO policy for `organizationId`, reusing a fresh cached
 * answer when one exists and sharing an in-flight load with concurrent readers.
 * Failed loads propagate and misconfigured policies are returned without being
 * cached.
 */
export function resolveCachedOrganizationSsoPolicy(
  organizationId: string,
  options: ResolveCachedOrganizationSsoPolicyOptions = {}
): Promise<EffectiveOrganizationSsoPolicy> {
  const normalized = normalizeOrganizationId(organizationId);
  if (!normalized) return resolveEffectiveOrganizationSsoPolicy(organizationId);

  const now = options.now ?? Date.now;

  const cached = cache.get(normalized);
  if (cached) {
    if (cached.expiresAt > now()) {
      cache.delete(normalized);
      cache.set(normalized, cached);
      return Promise.resolve(cached.policy);
    }
    cache.delete(normalized);
  }

  const existing = inFlight.get(normalized);
  if (existing) return existing.promise;

  const startedEpoch = epoch;
  const entry = {} as InFlightLookup;
  // Register before invoking the loader so a synchronous throw deletes this entry in `finally`
  // instead of leaving its rejected promise behind for every later read.
  inFlight.set(normalized, entry);
  const promise = (async () => {
    try {
      const policy = await resolveEffectiveOrganizationSsoPolicy(normalized);
      const cacheable = cacheablePolicy(policy);
      if (cacheable && epoch === startedEpoch && inFlight.get(normalized) === entry) {
        storeCacheEntry(
          normalized,
          cacheable,
          getPolicySourceOrganizationId(policy) ??
            (policy.status === 'required' ? policy.sourceOrganizationId : normalized),
          now
        );
      }
      return policy;
    } finally {
      if (inFlight.get(normalized) === entry) inFlight.delete(normalized);
    }
  })();
  entry.promise = promise;
  return promise;
}

/** Invalidate one organization's cached SSO policy and any in-flight cache write. */
export function invalidateOrganizationSsoPolicyCache(organizationId: string): void {
  const normalized = normalizeOrganizationId(organizationId);
  if (!normalized) return;
  epoch += 1;
  for (const [key, entry] of cache) {
    if (key === normalized || entry.sourceOrganizationId === normalized) {
      cache.delete(key);
    }
  }
  // A pending load may belong to a cached child whose source changed, and the epoch prevents it
  // from storing its pre-invalidation answer; clear them so new reads load fresh policy.
  inFlight.clear();
}

/** Invalidate every cached SSO policy and any in-flight cache write. */
export function invalidateAllOrganizationSsoPolicyCache(): void {
  epoch += 1;
  cache.clear();
  inFlight.clear();
}
