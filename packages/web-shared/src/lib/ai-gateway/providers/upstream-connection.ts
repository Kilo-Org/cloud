/**
 * Connects AI gateway upstream requests to addresses the URL policy validated.
 *
 * The policy resolves and checks an upstream host once (see
 * upstream-url-policy.ts). This module holds that checked address list, called a
 * pin, and hands it to undici as the `lookup` of the connection, so a connection
 * dials an address the policy approved and checks it again as it opens. The
 * lookup never answers an address the policy did not check.
 *
 * A connection that opens later, such as on a retry or after an idle keep-alive
 * socket closes, can outlive the pin TTL. A stale pin still refuses, but the
 * lookup then asks the policy for a
 * fresh check of the same host and answers from it when the fresh answers are
 * public, so a long request reconnects without failing. It registers the fresh
 * list as the host's pin again, so the next connection this pool opens answers
 * from it while it stays fresh. A fresh check that finds a non-public answer
 * or a failing resolver refuses the connection.
 *
 * The gateway's `fetch` is the Node global built on undici, and Next's server
 * fetch patch rebuilds the init by spreading the fields it did not consume, so
 * a `dispatcher` reaches undici. Verified on Node v24.22.2 with `undici@7.30.1`:
 * a `Dispatcher` from that version passed as `dispatcher` makes the global
 * `fetch` connect through it, and the requested name stays the `Host`.
 * `upstream-connection.test.ts` checks that pairing on the runtime the gateway
 * ships.
 */
import type { LookupFunction } from 'node:net';
import { Agent, Pool } from 'undici';
import type { Dispatcher } from 'undici';
import { isPublicIp } from './ip-address';
import { normalizeUpstreamHostname } from './upstream-hostname';
import { refreshUpstreamHostAddresses } from './upstream-url-policy';

export { normalizeUpstreamHostname };

/**
 * Trust and capacity class for an upstream connection pool.
 *
 * - `default`: customer-configured or ad-hoc origins (BYOK private providers,
 *   custom LLMs, policy-checked fetches) and low-volume routes. Capped at 64
 *   sockets per host inside a bounded LRU map.
 * - `platform-primary` (384) and `platform-secondary` (128): code-owned shared
 *   high-volume gateway providers (OpenRouter and Vercel AI Gateway). Their
 *   combined socket budget is capped at 512 across all elevated pools, leaving
 *   headroom below a 1,024-descriptor runtime ceiling for Node, database/Redis
 *   clients, incoming requests, and default pools.
 */
export type UpstreamPoolTier = 'default' | 'platform-primary' | 'platform-secondary';

/** How long a checked address list stays usable for a connection. */
const UPSTREAM_PIN_TTL_MS = 60 * 1000;
const UPSTREAM_PIN_MAX_HOSTS = 1000;
const UPSTREAM_AGENT_MAX_ENTRIES = 64;
const UPSTREAM_DEFAULT_CONNECTIONS_PER_HOST = 64;
const UPSTREAM_PLATFORM_MAX_TOTAL_CONNECTIONS = 512;

const PLATFORM_CONNECTIONS_BY_TIER: Readonly<Record<Exclude<UpstreamPoolTier, 'default'>, number>> =
  {
    'platform-primary': 384,
    'platform-secondary': 128,
  };

type UpstreamPin = { addresses: string[]; expiresAt: number };

/**
 * Checked addresses per normalized hostname, unused longest first. A name with
 * no entry here is refused at connect time.
 */
const pinnedAddresses = new Map<string, UpstreamPin>();
/**
 * One default-tier connection pool per normalized hostname, unused longest
 * first. Separate from `platformDispatchers` so customer-host churn cannot
 * evict elevated platform pools or leave draining elevated pools behind.
 */
const defaultDispatchers = new Map<string, Agent>();
/**
 * Non-evicting elevated platform `Pool` instances keyed by
 * `${tier}:${origin}`. Using `Pool` directly instead of `Agent` avoids
 * undici's `Agent` `connectionError` handler detaching and gracefully closing
 * an in-flight origin pool while creating a replacement pool alongside it.
 * Their aggregate configured socket cap never exceeds
 * `UPSTREAM_PLATFORM_MAX_TOTAL_CONNECTIONS`.
 */
const platformDispatchers = new Map<string, Pool>();
let allocatedPlatformConnections = 0;

export class UpstreamAddressUnverifiedError extends Error {
  readonly code = 'ERR_UPSTREAM_ADDRESS_UNVERIFIED';

  constructor(hostname: string, detail: string) {
    super(`The upstream host ${hostname} was not verified: ${detail}.`);
    this.name = 'UpstreamAddressUnverifiedError';
  }
}

function familyOf(address: string): number {
  // Resolvers answer with canonical literals, so a colon means IPv6.
  return address.includes(':') ? 6 : 4;
}

/** The address family a lookup asks for, or null when any family will do. */
function requestedFamily(family: number | string | undefined): 4 | 6 | null {
  if (family === 4 || family === 'IPv4') return 4;
  if (family === 6 || family === 'IPv6') return 6;
  return null;
}

function pinUpstreamAddresses(
  hostname: string,
  addresses: readonly string[],
  checkExpiresAt: number
): void {
  const normalized = normalizeUpstreamHostname(hostname);
  // Re-inserting moves the host to the newest position, so the bound evicts the
  // host that has gone unused the longest.
  pinnedAddresses.delete(normalized);
  while (pinnedAddresses.size >= UPSTREAM_PIN_MAX_HOSTS) {
    const oldest = pinnedAddresses.keys().next();
    if (oldest.done) break;
    pinnedAddresses.delete(oldest.value);
  }
  pinnedAddresses.set(normalized, {
    addresses: [...addresses],
    // A pin never outlives the check that produced its addresses.
    expiresAt: Math.min(checkExpiresAt, Date.now() + UPSTREAM_PIN_TTL_MS),
  });
}

function resolvePlatformOrigin(normalizedHostname: string, origin: string | undefined): string {
  if (origin === undefined) return `https://${normalizedHostname}`;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new UpstreamAddressUnverifiedError(normalizedHostname, 'invalid platform pool origin');
  }
  if (
    parsed.origin === 'null' ||
    normalizeUpstreamHostname(parsed.hostname) !== normalizedHostname
  ) {
    throw new UpstreamAddressUnverifiedError(
      normalizedHostname,
      'platform pool origin does not match verified hostname'
    );
  }
  return parsed.origin;
}

/**
 * The connection pool for `hostname`. `addresses` and `checkExpiresAt` must be
 * the checked list and expiry an allowed `UpstreamUrlDecision` carried; this
 * registers them as the pin the pool's lookup answers with.
 *
 * The pin lasts until the check expires, at most `UPSTREAM_PIN_TTL_MS`, shorter
 * than the request budget: a connection the request opens later asks the URL
 * policy to re-check the host (`refreshUpstreamHostAddresses`) instead of
 * failing.
 *
 * Throws `UpstreamAddressUnverifiedError` for an empty list or a non-public
 * address: a caller that reaches this without a validated address list has a
 * bug.
 */
export function upstreamDispatcherFor(
  hostname: string,
  addresses: readonly string[],
  checkExpiresAt: number,
  tier: UpstreamPoolTier = 'default',
  origin?: string
): Dispatcher {
  if (addresses.length === 0) {
    throw new UpstreamAddressUnverifiedError(hostname, 'the URL policy returned no address');
  }
  const nonPublic = addresses.find(address => !isPublicIp(address));
  if (nonPublic !== undefined) {
    throw new UpstreamAddressUnverifiedError(hostname, `${nonPublic} is not a public address`);
  }

  pinUpstreamAddresses(hostname, addresses, checkExpiresAt);

  const normalized = normalizeUpstreamHostname(hostname);
  if (tier !== 'default') {
    const poolOrigin = resolvePlatformOrigin(normalized, origin);
    const poolKey = `${tier}:${poolOrigin}`;
    const cachedPlatform = platformDispatchers.get(poolKey);
    if (cachedPlatform) return cachedPlatform;

    const requestedConnections = PLATFORM_CONNECTIONS_BY_TIER[tier];
    if (
      allocatedPlatformConnections + requestedConnections <=
      UPSTREAM_PLATFORM_MAX_TOTAL_CONNECTIONS
    ) {
      const pool = new Pool(poolOrigin, {
        connect: { lookup: lookupPinnedUpstreamAddress },
        connections: requestedConnections,
      });
      platformDispatchers.set(poolKey, pool);
      allocatedPlatformConnections += requestedConnections;
      return pool;
    }
  }

  const cachedDefault = defaultDispatchers.get(normalized);
  if (cachedDefault) {
    // Re-inserting moves the pool to the newest position, so the bound evicts
    // the pool that has gone unused the longest, matching the pin map.
    defaultDispatchers.delete(normalized);
    defaultDispatchers.set(normalized, cachedDefault);
    return cachedDefault;
  }

  const agent = new Agent({
    connect: { lookup: lookupPinnedUpstreamAddress },
    connections: UPSTREAM_DEFAULT_CONNECTIONS_PER_HOST,
  });
  defaultDispatchers.set(normalized, agent);
  while (defaultDispatchers.size > UPSTREAM_AGENT_MAX_ENTRIES) {
    const oldest = defaultDispatchers.keys().next();
    if (oldest.done) break;
    const evicted = defaultDispatchers.get(oldest.value);
    defaultDispatchers.delete(oldest.value);
    void evicted?.close().catch(() => {});
  }
  return agent;
}

/**
 * The `lookup` undici uses for every connection it opens. It answers with the
 * pinned addresses and re-checks an expired pin: when the pin is missing or
 * expired, it asks the URL policy for a fresh check of the host and answers
 * from it when the fresh answers are public, so a connection that a request
 * opens after a wait reconnects instead of failing. A refresh that fails or
 * answers a non-public address, and a live pin that does not hold public
 * addresses, end the connection with `UpstreamAddressUnverifiedError`.
 */
export const lookupPinnedUpstreamAddress: LookupFunction = (hostname, options, callback) => {
  const normalized = normalizeUpstreamHostname(hostname);
  const answer = (addresses: readonly string[]) => {
    const nonPublic = addresses.find(address => !isPublicIp(address));
    if (nonPublic !== undefined) {
      callback(
        new UpstreamAddressUnverifiedError(hostname, `${nonPublic} is not a public address`),
        ''
      );
      return;
    }
    const family = requestedFamily(options.family);
    const usable = family ? addresses.filter(address => familyOf(address) === family) : addresses;
    if (usable.length === 0) {
      callback(new UpstreamAddressUnverifiedError(hostname, `no checked IPv${family} address`), '');
      return;
    }
    if (options.all === true) {
      callback(
        null,
        usable.map(address => ({ address, family: familyOf(address) }))
      );
      return;
    }
    const [address] = usable;
    callback(null, address, familyOf(address));
  };
  const refuse = (detail: string) => {
    callback(new UpstreamAddressUnverifiedError(hostname, detail), '');
  };

  const pin = pinnedAddresses.get(normalized);
  if (pin && pin.expiresAt > Date.now()) {
    answer(pin.addresses);
    return;
  }
  if (pin) pinnedAddresses.delete(normalized);

  // The pin is expired or absent, and the connection needs a fresh check of the
  // host. The lookup answers later, which undici accepts: the connect waits for
  // the callback until its own connect timeout. The fresh list is pinned again
  // so the next connection this pool opens answers from it while it stays
  // fresh, instead of running another system lookup.
  void refreshUpstreamHostAddresses(normalized, undefined).then(
    addresses => {
      if (!addresses || addresses.length === 0) {
        refuse('the refreshed check found no address');
        return;
      }
      pinUpstreamAddresses(hostname, addresses, Date.now() + UPSTREAM_PIN_TTL_MS);
      answer(addresses);
    },
    error => {
      refuse(
        error instanceof Error
          ? `the refreshed check failed: ${error.message}`
          : 'the refreshed check failed'
      );
    }
  );
};

/** Test hook. Closes every pool and forgets every pin. */
export function clearUpstreamConnectionCache(): void {
  for (const dispatcher of defaultDispatchers.values()) void dispatcher.close().catch(() => {});
  for (const dispatcher of platformDispatchers.values()) void dispatcher.close().catch(() => {});
  defaultDispatchers.clear();
  platformDispatchers.clear();
  allocatedPlatformConnections = 0;
  pinnedAddresses.clear();
}
