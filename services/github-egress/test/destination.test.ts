import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DestinationError,
  createCachedDestinationLookup,
  invalidateSystemLookup,
  isPublicAddress,
  resolveDestination,
  systemLookup,
  type DestinationLookup,
  type LookupAddress,
} from '../src/destination';

const { dnsLookup } = vi.hoisted(() => ({ dnsLookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: dnsLookup }));

const NON_PUBLIC = [
  // IPv4 unspecified, private, loopback, link-local, metadata, CGNAT, documentation, multicast
  '0.0.0.0',
  '10.0.0.1',
  '100.64.0.1',
  '127.0.0.1',
  '169.254.0.1',
  '169.254.169.254',
  '169.254.170.2',
  '172.16.0.1',
  '192.0.0.1',
  '192.0.2.1',
  '192.88.99.1',
  '192.168.0.1',
  '198.18.0.1',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '240.0.0.1',
  // IPv6 unspecified, loopback, mapped, NAT64, link-local, metadata, unique local, multicast
  '::',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  '64:ff9b::a00:1',
  'fe80::1',
  'fec0::1',
  'fd00:ec2::254',
  'fc00::1',
  'ff02::1',
  '2001:db8::1',
  '2002::1',
];

const PUBLIC = ['1.1.1.1', '8.8.8.8', '140.82.112.3', '2606:50c0::153', '2001:4860:4860::8888'];

// Reuse the existing public-address fixtures instead of adding more IP literals.
const PRIMARY = PUBLIC[2]!;
const SECONDARY = PUBLIC[4]!;
const TERTIARY = PUBLIC[0]!;
const UNRELATED = PUBLIC[1]!;
const PUBLIC_ANSWER = [{ address: PRIMARY, family: 4 }] as const;

const MALFORMED = ['', '8.8.8.8.evil', '2130706433', '0x7f000001', 'localhost', '1.2.3'];

describe('isPublicAddress', () => {
  it.each(NON_PUBLIC)('refuses %s', address => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(PUBLIC)('permits %s', address => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each(MALFORMED)('refuses the malformed address %s', address => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

function lookupOf(...answers: LookupAddress[]): DestinationLookup {
  return async () => answers;
}

describe('resolveDestination', () => {
  it('prefers an IPv4 answer because the egress has no IPv6 route', async () => {
    await expect(
      resolveDestination(
        'api.github.com',
        lookupOf({ address: '2606:50c0::153', family: 6 }, { address: '140.82.112.3', family: 4 })
      )
    ).resolves.toBe('140.82.112.3');
  });

  it('uses a public IPv6 answer when no IPv4 answer exists', async () => {
    await expect(
      resolveDestination('api.github.com', lookupOf({ address: '2606:50c0::153', family: 6 }))
    ).resolves.toBe('2606:50c0::153');
  });

  it.each([
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    'fd00:ec2::254',
    'fe80::1',
    'fec0::1',
    '::1',
  ])('refuses the resolution to %s', async address => {
    await expect(
      resolveDestination(
        'api.github.com',
        lookupOf({ address: '140.82.112.3', family: 4 }, { address, family: 6 })
      )
    ).rejects.toMatchObject({ code: 'destination_denied' });
  });

  it('refuses a mixed answer that contains one non-public address', async () => {
    await expect(
      resolveDestination(
        'api.github.com',
        lookupOf({ address: '140.82.112.3', family: 4 }, { address: '127.0.0.1', family: 4 })
      )
    ).rejects.toMatchObject({ code: 'destination_denied' });
  });

  it('reports an empty answer as unavailable', async () => {
    await expect(resolveDestination('api.github.com', lookupOf())).rejects.toMatchObject({
      code: 'dns_unavailable',
    });
  });

  it('reports a resolver failure as unavailable', async () => {
    await expect(
      resolveDestination('api.github.com', async () => {
        throw new Error('resolver down');
      })
    ).rejects.toBeInstanceOf(DestinationError);
  });
});

describe('createCachedDestinationLookup', () => {
  it('reuses a validated answer within the TTL and never serves an expired entry', async () => {
    let time = 1_000;
    const lookup = vi.fn(async () => PUBLIC_ANSWER);
    const cached = createCachedDestinationLookup({ lookup, ttlMs: 100, now: () => time });

    await expect(cached('api.github.com')).resolves.toEqual(PUBLIC_ANSWER);
    await expect(cached('api.github.com')).resolves.toEqual(PUBLIC_ANSWER);
    expect(lookup).toHaveBeenCalledTimes(1);

    time += 100;
    await expect(cached('api.github.com')).resolves.toEqual(PUBLIC_ANSWER);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('applies options passed alongside a lookup function', async () => {
    let time = 1_000;
    const lookup = vi.fn(async () => PUBLIC_ANSWER);
    const cached = createCachedDestinationLookup(lookup, {
      ttlMs: 100,
      maxEntries: 1,
      allowedHosts: ['api.github.com'],
      now: () => time,
    });

    await cached('api.github.com');
    await cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(1);

    time += 100;
    await cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(2);

    await cached('github.com');
    await cached('github.com');
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('freezes cached address arrays and entries so callers cannot mutate the cache', async () => {
    const lookup = vi.fn(async () => PUBLIC_ANSWER);
    const cached = createCachedDestinationLookup({ lookup });
    const answer = await cached('api.github.com');

    expect(Object.isFrozen(answer)).toBe(true);
    expect(Object.isFrozen(answer[0])).toBe(true);
    const again = await cached('api.github.com');
    await expect(resolveDestination('api.github.com', cached)).resolves.toBe(PRIMARY);
    expect(again).toBe(answer);
  });

  it('coalesces concurrent misses for the same hostname into one lookup', async () => {
    const deferred = Promise.withResolvers<readonly LookupAddress[]>();
    const lookup = vi.fn(() => deferred.promise);
    const cached = createCachedDestinationLookup({ lookup });

    const pending = Array.from({ length: 5 }, () => cached('api.github.com'));
    expect(lookup).toHaveBeenCalledTimes(1);
    deferred.resolve(PUBLIC_ANSWER);
    const results = await Promise.all(pending);
    expect(lookup).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result).toEqual(PUBLIC_ANSWER);
  });

  it('never caches non-public answers and preserves destination_denied', async () => {
    const lookup = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    const cached = createCachedDestinationLookup({ lookup });

    await expect(resolveDestination('api.github.com', cached)).rejects.toMatchObject({
      code: 'destination_denied',
    });
    await expect(resolveDestination('api.github.com', cached)).rejects.toMatchObject({
      code: 'destination_denied',
    });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('never caches empty or failed lookups and preserves dns_unavailable', async () => {
    const empty = vi.fn(async () => []);
    const cachedEmpty = createCachedDestinationLookup({ lookup: empty });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(resolveDestination('api.github.com', cachedEmpty)).rejects.toMatchObject({
        code: 'dns_unavailable',
      });
    }
    expect(empty).toHaveBeenCalledTimes(2);

    const failing = vi.fn(async () => {
      throw new Error('resolver down');
    });
    const cachedFailing = createCachedDestinationLookup({ lookup: failing });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(resolveDestination('api.github.com', cachedFailing)).rejects.toMatchObject({
        code: 'dns_unavailable',
      });
    }
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest entry when maxEntries is reached', async () => {
    const lookup = vi.fn(async (hostname: string) => [
      {
        address:
          hostname === 'a.example' ? TERTIARY : hostname === 'b.example' ? UNRELATED : PRIMARY,
        family: 4,
      },
    ]);
    const cached = createCachedDestinationLookup({ lookup, maxEntries: 2 });

    await cached('a.example');
    await cached('b.example');
    await cached('c.example');
    expect(lookup).toHaveBeenCalledTimes(3);

    await cached('b.example');
    await cached('c.example');
    expect(lookup).toHaveBeenCalledTimes(3);

    await cached('a.example');
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('bypasses the cache and in-flight map for hosts outside allowedHosts', async () => {
    const deferred = Promise.withResolvers<readonly LookupAddress[]>();
    const lookup = vi.fn(() =>
      lookup.mock.calls.length === 1 ? deferred.promise : Promise.resolve(PUBLIC_ANSWER)
    );
    const cached = createCachedDestinationLookup({ lookup, allowedHosts: ['api.github.com'] });

    const first = cached('github.com');
    const second = cached('github.com');
    expect(lookup).toHaveBeenCalledTimes(2);
    deferred.resolve(PUBLIC_ANSWER);
    await Promise.all([first, second]);
    await cached('github.com');
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('invalidates by host and by the failed address only', async () => {
    const answers: readonly LookupAddress[] = [
      { address: PRIMARY, family: 4 },
      { address: SECONDARY, family: 6 },
    ];
    const lookup = vi.fn(async () => answers);
    const cached = createCachedDestinationLookup({ lookup });

    await cached('api.github.com');
    cached.invalidate('api.github.com', TERTIARY);
    await cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(1);

    cached.invalidate('api.github.com', SECONDARY);
    await cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(2);

    cached.invalidate('api.github.com');
    await cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(3);

    cached.invalidate();
    await cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('prevents an invalidated in-flight lookup from populating the cache', async () => {
    const first = Promise.withResolvers<readonly LookupAddress[]>();
    const second = Promise.withResolvers<readonly LookupAddress[]>();
    const lookup = vi
      .fn<DestinationLookup>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementation(async () => PUBLIC_ANSWER);
    const cached = createCachedDestinationLookup({ lookup });

    const stale = cached('api.github.com');
    cached.invalidate('api.github.com');
    const fresh = cached('api.github.com');
    expect(lookup).toHaveBeenCalledTimes(2);

    second.resolve([{ address: SECONDARY, family: 6 }]);
    await expect(fresh).resolves.toEqual([{ address: SECONDARY, family: 6 }]);
    first.resolve(PUBLIC_ANSWER);
    await expect(stale).resolves.toEqual(PUBLIC_ANSWER);

    await expect(cached('api.github.com')).resolves.toEqual([{ address: SECONDARY, family: 6 }]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('keeps an active in-flight lookup when invalidating by address', async () => {
    const deferred = Promise.withResolvers<readonly LookupAddress[]>();
    const lookup = vi.fn(() => deferred.promise);
    const cached = createCachedDestinationLookup({ lookup });

    const pending = cached('api.github.com');
    cached.invalidate('api.github.com', PRIMARY);
    deferred.resolve(PUBLIC_ANSWER);
    await pending;

    await expect(cached('api.github.com')).resolves.toEqual(PUBLIC_ANSWER);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe('systemLookup', () => {
  beforeEach(() => {
    invalidateSystemLookup();
    dnsLookup.mockReset();
  });

  it('coalesces and caches fixed GitHub egress hosts across repeated and concurrent calls', async () => {
    const deferred = Promise.withResolvers<readonly LookupAddress[]>();
    dnsLookup.mockImplementation(() => deferred.promise);

    const concurrent = [systemLookup('api.github.com'), systemLookup('api.github.com')];
    expect(dnsLookup).toHaveBeenCalledTimes(1);
    deferred.resolve(PUBLIC_ANSWER);
    const answers = await Promise.all(concurrent);
    expect(Object.isFrozen(answers[0])).toBe(true);

    await systemLookup('api.github.com');
    await resolveDestination('api.github.com', systemLookup);
    expect(dnsLookup).toHaveBeenCalledTimes(1);
    expect(dnsLookup).toHaveBeenCalledWith('api.github.com', { all: true, verbatim: true });
  });

  it('does not cache or coalesce hosts outside the fixed GitHub egress hosts', async () => {
    const deferred = Promise.withResolvers<readonly LookupAddress[]>();
    dnsLookup
      .mockImplementationOnce(() => deferred.promise)
      .mockImplementation(async () => PUBLIC_ANSWER);

    const first = systemLookup('gist.github.com');
    const second = systemLookup('gist.github.com');
    expect(dnsLookup).toHaveBeenCalledTimes(2);
    deferred.resolve(PUBLIC_ANSWER);
    await Promise.all([first, second]);
    await systemLookup('gist.github.com');
    expect(dnsLookup).toHaveBeenCalledTimes(3);
  });
});
