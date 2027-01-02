import type { Env } from '../env';
import type { Principal, Tenant } from '../protocol';

/** Bounds per-binding cached live authorization leases. */
export const LIVE_AUTH_LEASE_MAX_ENTRIES = 1024;
/** Short lifetime for cached live authorization decisions. */
export const LIVE_AUTH_LEASE_TTL_MS = 15_000;
/** Tolerance for clock skew between the route and relay isolates. */
export const LIVE_AUTH_LEASE_CLOCK_SKEW_MS = 1_000;

export type LiveAuthLease = {
  version: 1;
  userID: string;
  tenant: Tenant;
  sessionID: string;
  role: 'controller';
  /** Absolute lease deadline in milliseconds since the epoch. */
  expiresAt: number;
};

type LeaseCache = Map<string, LiveAuthLease>;
const caches = new WeakMap<object, LeaseCache>();

function bindingOf(env: Pick<Env, 'SESSION_SYNC_DO'>): object | undefined {
  const binding: unknown = env.SESSION_SYNC_DO;
  return typeof binding === 'object' && binding !== null ? binding : undefined;
}

function keyOf(tenant: Tenant, sessionID: string, userID: string): string {
  return JSON.stringify([tenant.type, tenant.id, sessionID, userID]);
}

function cacheFor(env: Pick<Env, 'SESSION_SYNC_DO'>, create: true): LeaseCache | undefined;
function cacheFor(env: Pick<Env, 'SESSION_SYNC_DO'>, create: false): LeaseCache | undefined;
function cacheFor(env: Pick<Env, 'SESSION_SYNC_DO'>, create: boolean): LeaseCache | undefined {
  const binding = bindingOf(env);
  if (!binding) return undefined;
  let cache = caches.get(binding);
  if (!cache && create) {
    cache = new Map();
    caches.set(binding, cache);
  }
  return cache;
}

function copyLease(lease: LiveAuthLease): LiveAuthLease {
  return { ...lease, tenant: { ...lease.tenant } };
}

function pruneExpired(cache: LeaseCache, now: number): void {
  for (const [key, lease] of cache) {
    if (lease.expiresAt <= now) cache.delete(key);
  }
}

/** Returns a live authorization lease for the exact principal/session tuple when still valid. */
export function getLiveAuthLease(
  env: Pick<Env, 'SESSION_SYNC_DO'>,
  input: { principal: Principal; sessionID: string },
  now = Date.now()
): LiveAuthLease | undefined {
  const cache = cacheFor(env, false);
  if (!cache) return undefined;
  const key = keyOf(input.principal.tenant, input.sessionID, input.principal.userID);
  const lease = cache.get(key);
  if (!lease) return undefined;
  if (lease.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  if (
    lease.userID !== input.principal.userID ||
    lease.tenant.type !== input.principal.tenant.type ||
    lease.tenant.id !== input.principal.tenant.id ||
    lease.sessionID !== input.sessionID
  ) {
    cache.delete(key);
    return undefined;
  }
  return copyLease(lease);
}

/** Records a successful live authorization for a short bounded period. */
export function rememberLiveAuthLease(
  env: Pick<Env, 'SESSION_SYNC_DO'>,
  input: {
    principal: Principal;
    sessionID: string;
    /** Credential expiry in seconds since the epoch. */
    credentialExpiresAt: number;
  },
  now = Date.now()
): LiveAuthLease | undefined {
  const cache = cacheFor(env, true);
  if (!cache) return undefined;
  const expiresAt = Math.min(now + LIVE_AUTH_LEASE_TTL_MS, input.credentialExpiresAt * 1000);
  if (expiresAt <= now) return undefined;
  pruneExpired(cache, now);
  const key = keyOf(input.principal.tenant, input.sessionID, input.principal.userID);
  cache.delete(key);
  while (cache.size >= LIVE_AUTH_LEASE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  const lease: LiveAuthLease = {
    version: 1,
    userID: input.principal.userID,
    tenant: { ...input.principal.tenant },
    sessionID: input.sessionID,
    role: 'controller',
    expiresAt,
  };
  cache.set(key, lease);
  return copyLease(lease);
}

export function invalidateLiveAuthLease(
  env: Pick<Env, 'SESSION_SYNC_DO'>,
  input: { tenant: Tenant; sessionID: string; userID?: string }
): void {
  const cache = cacheFor(env, false);
  if (!cache) return;
  if (input.userID !== undefined) {
    cache.delete(keyOf(input.tenant, input.sessionID, input.userID));
    return;
  }
  for (const [key, lease] of cache) {
    if (
      lease.sessionID === input.sessionID &&
      lease.tenant.type === input.tenant.type &&
      lease.tenant.id === input.tenant.id
    ) {
      cache.delete(key);
    }
  }
}

export function invalidateAllLiveAuthLeases(env: Pick<Env, 'SESSION_SYNC_DO'>): void {
  cacheFor(env, false)?.clear();
}

export function liveAuthLeaseCount(env: Pick<Env, 'SESSION_SYNC_DO'>): number {
  return cacheFor(env, false)?.size ?? 0;
}
