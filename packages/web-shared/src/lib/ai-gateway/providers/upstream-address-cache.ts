/**
 * Validated upstream host addresses shared by the URL policy and the pinned
 * upstream connection.
 *
 * The URL policy writes the addresses it checked and reads them for a cache
 * hit; the connection lookup reads the same entry to dial and refreshes it on
 * demand. Keeping one registry gives both views a single TTL cap, bound, and
 * clear hook, so they cannot retain divergent address lists or expiries.
 */
import { normalizeUpstreamHostname } from './upstream-hostname';

/** How long a checked address list stays usable. */
export const UPSTREAM_ADDRESS_TTL_MS = 60 * 1000;
/** The most normalized hostnames the registry retains. */
export const UPSTREAM_ADDRESS_MAX_HOSTS = 1000;

export type UpstreamAddressEntry = {
  readonly addresses: readonly string[];
  readonly expiresAt: number;
};

/** Validated addresses per normalized hostname, unused longest first. */
const validatedUpstreamAddresses = new Map<string, { addresses: string[]; expiresAt: number }>();

/**
 * Stores checked addresses for `hostname`. Re-inserting moves the host to the
 * newest position, so the bound evicts the host that has gone unused the
 * longest. The expiry never outlives the check that produced the addresses or
 * the shared TTL.
 */
export function pinUpstreamHostAddresses(
  hostname: string,
  addresses: readonly string[],
  checkExpiresAt: number
): void {
  const normalized = normalizeUpstreamHostname(hostname);
  validatedUpstreamAddresses.delete(normalized);
  while (validatedUpstreamAddresses.size >= UPSTREAM_ADDRESS_MAX_HOSTS) {
    const oldest = validatedUpstreamAddresses.keys().next();
    if (oldest.done) break;
    validatedUpstreamAddresses.delete(oldest.value);
  }
  validatedUpstreamAddresses.set(normalized, {
    addresses: [...addresses],
    expiresAt: Math.min(checkExpiresAt, Date.now() + UPSTREAM_ADDRESS_TTL_MS),
  });
}

/**
 * The live entry for `hostname`, or null when the entry is missing or expired.
 * An expired entry is dropped here. Callers that hand addresses out of the
 * module must copy `addresses`, so a caller cannot change what later checks
 * return.
 */
export function readUpstreamHostAddresses(
  hostname: string,
  now: number
): UpstreamAddressEntry | null {
  const normalized = normalizeUpstreamHostname(hostname);
  const entry = validatedUpstreamAddresses.get(normalized);
  if (entry === undefined) return null;
  if (entry.expiresAt > now) return entry;
  validatedUpstreamAddresses.delete(normalized);
  return null;
}

/** Forgets every validated upstream address entry. */
export function clearUpstreamHostAddresses(): void {
  validatedUpstreamAddresses.clear();
}
