import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * Addresses the egress never connects to: every IPv4 and IPv6 special-purpose, private,
 * loopback, link-local and metadata range. `169.254.169.254` and `169.254.170.2` (instance and
 * container metadata) are inside `169.254.0.0/16`; `fd00:ec2::254` (instance metadata IPv6) is
 * inside `fc00::/7`. IPv6 must also be global unicast (`2000::/3`) before those exclusions:
 * site-local `fec0::/10`, IPv4-mapped and other non-global forms are refused even when no
 * special-purpose range names them. IPv4-mapped IPv6 is blocked whole: a resolved answer is never
 * one, and the mapping would otherwise let a mapped form bypass the IPv4 rules.
 *
 * The families use separate lists: Node's block list maps an IPv4 address into a listed
 * `::ffff:0:0/96` subnet, so one combined list would refuse every IPv4 address.
 */
const blockedIpv4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blockedIpv4.addSubnet(address, prefix, 'ipv4');

const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

const blockedIpv6 = new BlockList();
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blockedIpv6.addSubnet(address, prefix, 'ipv6');

/** Whether the egress may connect to this address: a public unicast IPv4 or IPv6 address. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4.check(address, 'ipv4');
  if (family === 6) {
    return globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
  }
  return false;
}

export type LookupAddress = { address: string; family: number };

/** The system resolver; the VPC resolver on EC2. */
export type DestinationLookup = (hostname: string) => Promise<readonly LookupAddress[]>;

export type DestinationErrorCode = 'destination_denied' | 'dns_unavailable';

export class DestinationError extends Error {
  constructor(readonly code: DestinationErrorCode) {
    super(code);
    this.name = 'DestinationError';
  }
}

/**
 * Resolves a GitHub host and returns the one address to connect to. Every answer must be public:
 * a private answer means DNS is compromised or misconfigured, so none of it is used. IPv4 is
 * preferred because the egress has no IPv6 route.
 */
export async function resolveDestination(
  hostname: string,
  lookupAddresses: DestinationLookup
): Promise<string> {
  let answers: readonly LookupAddress[];
  try {
    answers = await lookupAddresses(hostname);
  } catch {
    throw new DestinationError('dns_unavailable');
  }
  if (answers.length === 0) throw new DestinationError('dns_unavailable');
  if (answers.some(answer => !isPublicAddress(answer.address)))
    throw new DestinationError('destination_denied');
  return (answers.find(answer => answer.family === 4) ?? answers[0]).address;
}

export const systemLookup: DestinationLookup = async hostname => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map(answer => ({ address: answer.address, family: answer.family }));
};

export const DEFAULT_DNS_CACHE_TTL_MS = 10_000;
export const DEFAULT_DNS_CACHE_MAX_ENTRIES = 16;

export type DestinationResolverOptions = {
  /** How long a successful resolution is reused; values <= 0 disable caching. */
  ttlMs?: number;
  /** Maximum cached hostnames; values <= 0 disable caching. */
  maxEntries?: number;
  /** Clock used for expiry; tests inject a deterministic clock. */
  now?: () => number;
};

export type DestinationResolver = {
  resolve: (hostname: string) => Promise<string>;
  invalidate: (hostname?: string, address?: string) => void;
};

/**
 * Wraps `resolveDestination` with a bounded, short-TTL cache of validated answers and in-flight
 * coalescing. Cache keys are case-insensitive because DNS hostnames are.
 */
export function createDestinationResolver(
  lookupAddresses: DestinationLookup,
  options: DestinationResolverOptions = {}
): DestinationResolver {
  const ttlMs = options.ttlMs ?? DEFAULT_DNS_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_DNS_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { address: string; expiresAt: number }>();
  const inFlight = new Map<string, Promise<string>>();

  return {
    resolve(hostname) {
      if (ttlMs <= 0 || maxEntries <= 0) {
        return resolveDestination(hostname, lookupAddresses);
      }
      const key = hostname.toLowerCase();
      const current = now();
      const cached = cache.get(key);
      if (cached !== undefined) {
        if (current < cached.expiresAt) return Promise.resolve(cached.address);
        // Drop the expired entry before refreshing so a denied refresh cannot fall back to it.
        cache.delete(key);
      }
      const pending = inFlight.get(key);
      if (pending !== undefined) return pending;

      const lookup = resolveDestination(hostname, lookupAddresses).then(address => {
        if (inFlight.get(key) === lookup) {
          const at = now();
          for (const [cachedKey, entry] of cache) {
            if (entry.expiresAt <= at) cache.delete(cachedKey);
          }
          cache.delete(key);
          while (cache.size >= maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          cache.set(key, { address, expiresAt: at + ttlMs });
        }
        return address;
      });
      inFlight.set(key, lookup);
      const settle = (): void => {
        if (inFlight.get(key) === lookup) inFlight.delete(key);
      };
      void lookup.then(settle, settle);
      return lookup;
    },

    invalidate(hostname, address) {
      if (hostname === undefined) {
        cache.clear();
        inFlight.clear();
        return;
      }
      const key = hostname.toLowerCase();
      if (address === undefined) {
        cache.delete(key);
        inFlight.delete(key);
        return;
      }
      const cached = cache.get(key);
      if (cached !== undefined && cached.address === address) cache.delete(key);
    },
  };
}
