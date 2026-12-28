/**
 * The single registry of checked upstream host addresses shared by the URL
 * policy and the pinned connection lookup. Both paths validate and dial the
 * same checked list, so they share one TTL, one LRU bound, and one clear hook.
 */
import { normalizeUpstreamHostname } from './upstream-hostname';

/** How long a checked address list stays usable. */
export const UPSTREAM_HOST_ADDRESS_TTL_MS = 60 * 1000;
const UPSTREAM_HOST_ADDRESS_MAX_ENTRIES = 1000;

export type UpstreamHostAddresses = { addresses: string[]; expiresAt: number };

/**
 * Checked addresses per normalized hostname, unused longest first. A caller
 * receives a copy of the address list and cannot mutate cached state.
 */
const upstreamHostAddresses = new Map<string, UpstreamHostAddresses>();

/**
 * The fresh checked entry for `hostname`, or null when missing or expired. A
 * hit moves the host to the newest position for LRU eviction, and returns a
 * copy of the address list.
 */
export function getUpstreamHostAddresses(
  hostname: string,
  now: number
): UpstreamHostAddresses | null {
  const normalized = normalizeUpstreamHostname(hostname);
  const entry = upstreamHostAddresses.get(normalized);
  if (entry === undefined) return null;
  if (entry.expiresAt <= now) {
    upstreamHostAddresses.delete(normalized);
    return null;
  }
  upstreamHostAddresses.delete(normalized);
  upstreamHostAddresses.set(normalized, entry);
  return { addresses: [...entry.addresses], expiresAt: entry.expiresAt };
}

/**
 * Stores `addresses` for `hostname` until `checkExpiresAt`, at most this
 * registry's TTL from `now`. Re-inserting moves the host to the newest
 * position so the bound evicts the host unused the longest. Returns the
 * effective expiry.
 */
export function storeUpstreamHostAddresses(
  hostname: string,
  addresses: readonly string[],
  checkExpiresAt: number
): number {
  const normalized = normalizeUpstreamHostname(hostname);
  const now = Date.now();
  upstreamHostAddresses.delete(normalized);
  while (upstreamHostAddresses.size >= UPSTREAM_HOST_ADDRESS_MAX_ENTRIES) {
    const oldest = upstreamHostAddresses.keys().next();
    if (oldest.done) break;
    upstreamHostAddresses.delete(oldest.value);
  }
  const expiresAt = Math.min(checkExpiresAt, now + UPSTREAM_HOST_ADDRESS_TTL_MS);
  upstreamHostAddresses.set(normalized, { addresses: [...addresses], expiresAt });
  return expiresAt;
}

/** Test hook. Forgets every checked host address. */
export function clearUpstreamHostAddresses(): void {
  upstreamHostAddresses.clear();
}
