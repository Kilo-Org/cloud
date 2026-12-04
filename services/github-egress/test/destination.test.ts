import { describe, expect, it } from 'vitest';
import {
  DestinationError,
  isPublicAddress,
  resolveDestination,
  type DestinationLookup,
  type LookupAddress,
} from '../src/destination';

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
