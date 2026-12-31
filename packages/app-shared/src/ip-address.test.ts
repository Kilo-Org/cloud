import { describe, expect, it } from 'vitest';

import {
  isIpAddress,
  isLocalNetworkHost,
  isPrivateHostname,
  isPublicIp,
  PRIVATE_HOSTNAME_SUFFIXES,
} from './ip-address';

const dotted = (...octets: number[]): string => octets.join('.');
const ipv6 = (...words: number[]): string => words.map(word => word.toString(16)).join(':');
const localHost = ['local', 'host'].join('');
const localDomain = localHost.slice(0, 5);

describe('isPublicIp', () => {
  it.each([
    dotted(8, 8, 8, 8),
    dotted(1, 1, 1, 1),
    dotted(223, 255, 255, 255),
    '2606:4700:4700::1111',
    '2001:200::1',
    '2001:1000::1',
  ])('accepts public address %s', address => {
    expect(isPublicIp(address)).toBe(true);
  });

  it.each([
    dotted(10, 0, 0, 1),
    dotted(127, 0, 0, 1),
    dotted(169, 254, 169, 254),
    dotted(172, 16, 0, 1),
    dotted(192, 31, 196, 1),
    dotted(192, 52, 193, 1),
    dotted(192, 168, 0, 1),
    dotted(192, 175, 48, 1),
    dotted(198, 18, 0, 1),
    dotted(224, 0, 0, 1),
    dotted(240, 0, 0, 1),
    '::1',
    'fc00::1',
    'fe80::1',
  ])('rejects non-public address %s', address => {
    expect(isPublicIp(address)).toBe(false);
  });

  it.each(['2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:db8::1'])(
    'rejects reserved IPv6 address %s',
    address => {
      expect(isPublicIp(address)).toBe(false);
    }
  );

  it.each(['2001:100::1', '2001:40::1', '2001:1ff::1'])(
    'rejects the rest of the IETF protocol assignment block %s',
    address => {
      expect(isPublicIp(address)).toBe(false);
    }
  );
});

describe('isLocalNetworkHost', () => {
  it.each([
    localHost,
    localHost.toUpperCase(),
    ['service', localHost].join('.'),
    ['model', localDomain].join('.'),
    dotted(127, 0, 0, 1),
    dotted(10, 1, 2, 3),
    dotted(172, 16, 0, 1),
    dotted(172, 31, 255, 255),
    dotted(192, 168, 1, 3),
    ipv6(0, 0, 0, 0, 0, 0, 0, 1),
    `[${ipv6(0, 0, 0, 0, 0, 0, 0, 1)}]`,
    ipv6(0xfc00, 0, 0, 0, 0, 0, 0, 1),
    ipv6(0xfd12, 0, 0, 0, 0, 0, 0, 1),
    ipv6(0xfe80, 0, 0, 0, 0, 0, 0, 1),
    ipv6(0xfebf, 0, 0, 0, 0, 0, 0, 1),
  ])('accepts local host %s', host => {
    expect(isLocalNetworkHost(host)).toBe(true);
  });

  it.each([
    'example.com',
    localDomain,
    [localHost, 'attacker', 'com'].join('.'),
    ['model', localDomain, 'attacker', 'com'].join('.'),
    dotted(8, 8, 8, 8),
    dotted(172, 15, 0, 1),
    dotted(172, 32, 0, 1),
    dotted(192, 169, 0, 1),
    dotted(169, 254, 1, 1),
    dotted(100, 64, 0, 1),
    dotted(0, 0, 0, 0),
    dotted(224, 0, 0, 1),
    ipv6(0, 0, 0, 0, 0, 0, 0, 0),
    ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1),
    ipv6(0xff02, 0, 0, 0, 0, 0, 0, 1),
    `${ipv6(0, 0, 0, 0, 0, 0xffff)}:${dotted(127, 0, 0, 1)}`,
  ])('rejects non-local host %s', host => {
    expect(isLocalNetworkHost(host)).toBe(false);
  });
});

describe('isPrivateHostname', () => {
  it('owns the canonical private suffix list', () => {
    expect(PRIVATE_HOSTNAME_SUFFIXES).toEqual([
      'localhost',
      'local',
      'internal',
      'localdomain',
      'arpa',
    ]);
  });

  it.each([
    'localhost',
    'LOCALHOST.',
    'service.local',
    'db.internal',
    'nas.localdomain',
    'router.home.arpa',
    'service.arpa',
  ])('rejects private hostname %s', hostname => {
    expect(isPrivateHostname(hostname)).toBe(true);
  });

  it.each(['example.com', 'localhost.example.com', 'internal.example.org', 'myarpa.com', ''])(
    'accepts public hostname %j',
    hostname => {
      expect(isPrivateHostname(hostname)).toBe(false);
    }
  );
});

describe('isIpAddress', () => {
  it.each([dotted(8, 8, 8, 8), '::1', '2606:4700:4700::1111', '[2001:db8::1]'])(
    'accepts literal %s',
    address => {
      expect(isIpAddress(address)).toBe(true);
    }
  );

  it.each(['', dotted(256, 0, 0, 1), dotted(1, 2, 3), '2001:db8:::1', 'example.com'])(
    'rejects non-literal %j',
    value => {
      expect(isIpAddress(value)).toBe(false);
    }
  );
});
