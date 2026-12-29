import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { GITHUB_EGRESS_HOSTS } from '@kilocode/github-egress-client/contract';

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

export const DEFAULT_DNS_CACHE_TTL_MS = 10_000;
export const DEFAULT_DNS_CACHE_MAX_ENTRIES = 16;

export type CachedDestinationLookupOptions = {
  lookup?: DestinationLookup;
  ttlMs?: number;
  maxEntries?: number;
  /** Exact hostnames to cache; when absent every hostname is cached. */
  allowedHosts?: readonly string[];
  now?: () => number;
};

export type CachedDestinationLookup = DestinationLookup & {
  lookup: DestinationLookup;
  /**
   * Evicts every entry, one host's entry (and any in-flight lookup for it), or one host's entry
   * only when it contains the failed address.
   */
  invalidate: (hostname?: string, address?: string) => void;
};

type CacheEntry = { addresses: readonly LookupAddress[]; expiresAt: number };

function freezeValidAnswers(answers: readonly LookupAddress[]): readonly LookupAddress[] | null {
  if (answers.length === 0) return null;
  if (answers.some(answer => !isPublicAddress(answer.address))) return null;
  return Object.freeze(
    answers.map(answer => Object.freeze({ address: answer.address, family: answer.family }))
  );
}

const rawSystemLookup: DestinationLookup = async hostname => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map(answer => ({ address: answer.address, family: answer.family }));
};

/**
 * Wraps a lookup with a bounded, short-lived cache and single-flight coalescing. Only non-empty
 * answers whose every address is public are cached; resolver errors and invalid answers pass
 * through uncached so `resolveDestination` keeps its error classification.
 */
export function createCachedDestinationLookup(
  options?: CachedDestinationLookupOptions
): CachedDestinationLookup;
export function createCachedDestinationLookup(
  lookup: DestinationLookup,
  options?: Omit<CachedDestinationLookupOptions, 'lookup'>
): CachedDestinationLookup;
export function createCachedDestinationLookup(
  optionsOrLookup: CachedDestinationLookupOptions | DestinationLookup = {},
  maybeOptions?: Omit<CachedDestinationLookupOptions, 'lookup'>
): CachedDestinationLookup {
  const options =
    typeof optionsOrLookup === 'function'
      ? { ...maybeOptions, lookup: optionsOrLookup }
      : optionsOrLookup;
  const underlying = options.lookup ?? rawSystemLookup;
  const ttlMs = options.ttlMs ?? DEFAULT_DNS_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_DNS_CACHE_MAX_ENTRIES;
  const allowedHosts =
    options.allowedHosts === undefined ? undefined : new Set(options.allowedHosts);
  const now = options.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<readonly LookupAddress[]>>();

  function store(
    hostname: string,
    addresses: readonly LookupAddress[],
    nowMs: number,
    expiresAt: number
  ): void {
    if (maxEntries <= 0 || ttlMs <= 0) return;
    if (cache.has(hostname)) cache.delete(hostname);
    if (cache.size >= maxEntries) {
      // Insertion order tracks expiry, so expired entries sit at the front.
      for (const [candidate, entry] of cache) {
        if (entry.expiresAt > nowMs) break;
        cache.delete(candidate);
      }
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
    }
    cache.set(hostname, { addresses, expiresAt });
  }

  const lookupCached: DestinationLookup = async hostname => {
    if (allowedHosts !== undefined && !allowedHosts.has(hostname)) {
      return underlying(hostname);
    }
    const nowMs = now();
    const cached = cache.get(hostname);
    if (cached !== undefined) {
      if (cached.expiresAt > nowMs) return cached.addresses;
      cache.delete(hostname);
    }
    const current = inFlight.get(hostname);
    if (current !== undefined) return current;

    const flight: { promise?: Promise<readonly LookupAddress[]> } = {};
    const pending = (async () => {
      const answers = await underlying(hostname);
      const validated = freezeValidAnswers(answers);
      if (validated === null) return answers;
      if (inFlight.get(hostname) === flight.promise) {
        const completedAt = now();
        store(hostname, validated, completedAt, completedAt + ttlMs);
      }
      return validated;
    })().finally(() => {
      if (inFlight.get(hostname) === flight.promise) inFlight.delete(hostname);
    });
    flight.promise = pending;
    inFlight.set(hostname, pending);
    return pending;
  };

  function invalidate(hostname?: string, address?: string): void {
    if (hostname === undefined) {
      cache.clear();
      inFlight.clear();
      return;
    }
    if (address === undefined) {
      cache.delete(hostname);
      inFlight.delete(hostname);
      return;
    }
    const entry = cache.get(hostname);
    if (entry !== undefined && entry.addresses.some(answer => answer.address === address)) {
      cache.delete(hostname);
    }
  }

  return Object.assign(lookupCached, { lookup: lookupCached, invalidate });
}

const cachedSystemLookup = createCachedDestinationLookup({
  lookup: rawSystemLookup,
  allowedHosts: GITHUB_EGRESS_HOSTS,
});

export const systemLookup: DestinationLookup = hostname => cachedSystemLookup(hostname);

export const invalidateSystemLookup = cachedSystemLookup.invalidate;
