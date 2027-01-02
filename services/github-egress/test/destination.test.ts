import { describe, expect, it } from 'vitest';
import {
  DestinationError,
  createDestinationResolver,
  isPublicAddress,
  resolveDestination,
  type DestinationLookup,
  type LookupAddress,
} from '../src/destination';

const ipv4 = (...octets: number[]) => octets.join('.');
const ipv6 = (...groups: string[]) => groups.join(':');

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
  ipv4(192, 31, 196, 1),
  ipv4(192, 52, 193, 1),
  '192.88.99.1',
  '192.168.0.1',
  ipv4(192, 175, 48, 1),
  '198.18.0.1',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '240.0.0.1',
  // IPv6 unspecified, loopback, mapped, NAT64, link-local, metadata, unique local, multicast
  '::',
  '::1',
  // IPv4-mapped IPv6 is refused even when it carries a public IPv4 address, in
  // both dotted-quad and hex forms.
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  '::ffff:7f00:1',
  '::ffff:808:808',
  '::FFFF:808:808',
  '0:0:0:0:0:ffff:808:808',
  '64:ff9b::a00:1',
  'fe80::1',
  'fec0::1',
  'fd00:ec2::254',
  'fc00::1',
  'ff02::1',
  '2001:db8::1',
  ipv6('2001', '10', '', '1'),
  ipv6('2001', '20', '', '1'),
  ipv6('2001', '100', '', '1'),
  ipv6('2001', '1ff', '', '1'),
  '2002::1',
  `[${ipv6('2606', '50c0', '', '153')}]`,
];

const PUBLIC = ['1.1.1.1', '8.8.8.8', '140.82.112.3', '2606:50c0::153', '2001:4860:4860::8888'];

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

  it.each([`::ffff:${ipv4(8, 8, 8, 8)}`, '::ffff:808:808'])(
    'refuses an IPv4-mapped IPv6 resolution to %s even when it carries a public IPv4 address',
    async address => {
      await expect(
        resolveDestination('api.github.com', lookupOf({ address, family: 6 }))
      ).rejects.toMatchObject({ code: 'destination_denied' });
    }
  );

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

describe('createDestinationResolver', () => {
  it('caches validated answers within the TTL under a case-insensitive key', async () => {
    let clock = 0;
    let calls = 0;
    const lookup: DestinationLookup = async () => {
      calls += 1;
      return [{ address: calls === 1 ? '2606:50c0::153' : '2606:50c0::154', family: 6 }];
    };
    const resolver = createDestinationResolver(lookup, { ttlMs: 100, now: () => clock });

    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    await expect(resolver.resolve('API.GITHUB.COM')).resolves.toBe('2606:50c0::153');
    clock = 99;
    await expect(resolver.resolve('Api.GitHub.Com')).resolves.toBe('2606:50c0::153');
    expect(calls).toBe(1);
    clock = 100;
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::154');
    expect(calls).toBe(2);
  });

  it('refreshes an expired entry and never falls back to it when the refresh is denied', async () => {
    let clock = 0;
    let calls = 0;
    const lookup: DestinationLookup = async () => {
      calls += 1;
      if (calls === 1) return [{ address: '2606:50c0::153', family: 6 }];
      throw new Error('resolver down');
    };
    const resolver = createDestinationResolver(lookup, { ttlMs: 100, now: () => clock });

    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    clock = 100;
    await expect(resolver.resolve('api.github.com')).rejects.toMatchObject({
      code: 'dns_unavailable',
    });
    await expect(resolver.resolve('api.github.com')).rejects.toMatchObject({
      code: 'dns_unavailable',
    });
    expect(calls).toBe(3);
  });

  it('does not cache resolver failures, empty answers, or non-public answers', async () => {
    let calls = 0;
    const lookup: DestinationLookup = async () => {
      calls += 1;
      if (calls === 1) throw new Error('resolver down');
      if (calls === 2) return [];
      if (calls === 3) return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '2606:50c0::153', family: 6 }];
    };
    const resolver = createDestinationResolver(lookup, { now: () => 0 });

    await expect(resolver.resolve('api.github.com')).rejects.toMatchObject({
      code: 'dns_unavailable',
    });
    await expect(resolver.resolve('api.github.com')).rejects.toMatchObject({
      code: 'dns_unavailable',
    });
    await expect(resolver.resolve('api.github.com')).rejects.toMatchObject({
      code: 'destination_denied',
    });
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    expect(calls).toBe(4);
  });

  it('coalesces concurrent lookups for the same hostname', async () => {
    const answers = Promise.withResolvers<readonly LookupAddress[]>();
    let calls = 0;
    const lookup: DestinationLookup = () => {
      calls += 1;
      return answers.promise;
    };
    const resolver = createDestinationResolver(lookup, { now: () => 0 });

    const first = resolver.resolve('api.github.com');
    const second = resolver.resolve('API.GITHUB.COM');
    expect(calls).toBe(1);
    answers.resolve([{ address: '2606:50c0::153', family: 6 }]);
    await expect(Promise.all([first, second])).resolves.toEqual([
      '2606:50c0::153',
      '2606:50c0::153',
    ]);
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    expect(calls).toBe(1);
  });

  it('evicts expired entries and then the oldest entry in insertion order when full', async () => {
    let clock = 0;
    let calls = 0;
    const lookup: DestinationLookup = async () => {
      calls += 1;
      return [{ address: `2606:50c0::${calls}`, family: 6 }];
    };
    const resolver = createDestinationResolver(lookup, {
      ttlMs: 100,
      maxEntries: 2,
      now: () => clock,
    });

    await expect(resolver.resolve('a.github.com')).resolves.toBe('2606:50c0::1');
    await expect(resolver.resolve('b.github.com')).resolves.toBe('2606:50c0::2');
    clock = 10;
    // Accessing `a` must not refresh its insertion position: it is still the oldest entry.
    await expect(resolver.resolve('a.github.com')).resolves.toBe('2606:50c0::1');
    await expect(resolver.resolve('c.github.com')).resolves.toBe('2606:50c0::3');
    await expect(resolver.resolve('b.github.com')).resolves.toBe('2606:50c0::2');
    expect(calls).toBe(3);
    await expect(resolver.resolve('a.github.com')).resolves.toBe('2606:50c0::4');
    expect(calls).toBe(4);

    // An entry past its TTL is replaced instead of surviving behind a newer entry.
    clock = 110;
    await expect(resolver.resolve('c.github.com')).resolves.toBe('2606:50c0::5');
    await expect(resolver.resolve('b.github.com')).resolves.toBe('2606:50c0::6');
    expect(calls).toBe(6);
  });

  it.each([{ ttlMs: 0 }, { maxEntries: 0 }])('disables caching for %o', async options => {
    let calls = 0;
    const lookup: DestinationLookup = async () => {
      calls += 1;
      return [{ address: calls === 1 ? '2606:50c0::153' : '2606:50c0::154', family: 6 }];
    };
    const resolver = createDestinationResolver(lookup, { ...options, now: () => 0 });

    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::154');
    expect(calls).toBe(2);
  });

  it('clears cached and in-flight entries when invalidated without a hostname', async () => {
    let calls = 0;
    const first = Promise.withResolvers<readonly LookupAddress[]>();
    const second = Promise.withResolvers<readonly LookupAddress[]>();
    const lookup: DestinationLookup = () => {
      calls += 1;
      if (calls === 1) return Promise.resolve([{ address: '2606:50c0::152', family: 6 }]);
      if (calls === 2) return first.promise;
      if (calls === 3) return Promise.resolve([{ address: '2606:50c0::153', family: 6 }]);
      if (calls === 4) return second.promise;
      throw new Error('unexpected lookup');
    };
    const resolver = createDestinationResolver(lookup, { now: () => 0 });

    await expect(resolver.resolve('cached.github.com')).resolves.toBe('2606:50c0::152');
    const stale = resolver.resolve('api.github.com');
    resolver.invalidate();
    await expect(resolver.resolve('cached.github.com')).resolves.toBe('2606:50c0::153');
    const fresh = resolver.resolve('api.github.com');
    expect(calls).toBe(4);
    first.resolve([{ address: '2606:50c0::153', family: 6 }]);
    await expect(stale).resolves.toBe('2606:50c0::153');
    const coalesced = resolver.resolve('api.github.com');
    expect(coalesced).toBe(fresh);
    expect(calls).toBe(4);
    second.resolve([{ address: '2606:50c0::154', family: 6 }]);
    await expect(Promise.all([fresh, coalesced])).resolves.toEqual([
      '2606:50c0::154',
      '2606:50c0::154',
    ]);
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::154');
    expect(calls).toBe(4);
  });

  it('drops a host cache and in-flight lookup without letting the stale lookup repopulate it', async () => {
    let calls = 0;
    const gates = [
      Promise.withResolvers<readonly LookupAddress[]>(),
      Promise.withResolvers<readonly LookupAddress[]>(),
    ];
    const lookup: DestinationLookup = () => {
      calls += 1;
      if (calls === 1) return Promise.resolve([{ address: '2606:50c0::151', family: 6 }]);
      const gate = gates[calls - 2];
      if (gate === undefined) throw new Error('unexpected lookup');
      return gate.promise;
    };
    const resolver = createDestinationResolver(lookup, { now: () => 0 });

    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::151');
    resolver.invalidate('API.GITHUB.COM');
    const stale = resolver.resolve('api.github.com');
    expect(calls).toBe(2);
    resolver.invalidate('API.GITHUB.COM');
    const fresh = resolver.resolve('api.github.com');
    expect(calls).toBe(3);
    gates[0].resolve([{ address: '2606:50c0::153', family: 6 }]);
    await expect(stale).resolves.toBe('2606:50c0::153');
    // The stale settlement must neither cache its address nor remove the newer in-flight lookup.
    const coalesced = resolver.resolve('api.github.com');
    expect(calls).toBe(3);
    gates[1].resolve([{ address: '2606:50c0::154', family: 6 }]);
    await expect(Promise.all([fresh, coalesced])).resolves.toEqual([
      '2606:50c0::154',
      '2606:50c0::154',
    ]);
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::154');
    expect(calls).toBe(3);
  });

  it('invalidates a cached host only for a matching address and leaves in-flight work running', async () => {
    let calls = 0;
    const gates = [
      Promise.withResolvers<readonly LookupAddress[]>(),
      Promise.withResolvers<readonly LookupAddress[]>(),
    ];
    const lookup: DestinationLookup = () => {
      const gate = gates[calls];
      calls += 1;
      if (gate === undefined) throw new Error('unexpected lookup');
      return gate.promise;
    };
    const resolver = createDestinationResolver(lookup, { now: () => 0 });

    const pending = resolver.resolve('api.github.com');
    resolver.invalidate('api.github.com', '2606:50c0::153');
    expect(resolver.resolve('API.GITHUB.COM')).toBe(pending);
    expect(calls).toBe(1);
    gates[0].resolve([{ address: '2606:50c0::153', family: 6 }]);
    await expect(pending).resolves.toBe('2606:50c0::153');

    resolver.invalidate('api.github.com', '2606:50c0::154');
    await expect(resolver.resolve('api.github.com')).resolves.toBe('2606:50c0::153');
    expect(calls).toBe(1);

    resolver.invalidate('API.GITHUB.COM', '2606:50c0::153');
    const refreshed = resolver.resolve('api.github.com');
    expect(calls).toBe(2);
    gates[1].resolve([{ address: '2606:50c0::154', family: 6 }]);
    await expect(refreshed).resolves.toBe('2606:50c0::154');
  });
});
