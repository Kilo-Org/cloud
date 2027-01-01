import { describe, expect, it } from 'vitest';

import {
  isIpAddress,
  isNonPublicHostname,
  isPrivateHostname,
  isPublicIp,
  PRIVATE_HOSTNAME_SUFFIXES,
} from './ip-address';

const dotted = (...octets: number[]): string => octets.join('.');
const joined = (...parts: string[]): string => parts.join('');
const host = (...labels: string[]): string => labels.join('.');
const ipv6 = (...groups: string[]): string => groups.join(':');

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
    ipv6('', '', 'ffff', dotted(127, 0, 0, 1)),
    ipv6('', '', 'ffff', dotted(10, 0, 0, 1)),
    ipv6('', '', 'ffff', '7f00', '1'),
    ipv6('', '', 'ffff', dotted(8, 8, 8, 8)),
    ipv6('', '', 'ffff', '808', '808'),
    ipv6('2606', '4700', '4700', '', dotted(8, 8, 8, 8)),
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

describe('isPrivateHostname', () => {
  it('owns the canonical private suffix list', () => {
    expect(PRIVATE_HOSTNAME_SUFFIXES).toEqual([
      'localhost',
      'local',
      'internal',
      'localdomain',
      'arpa',
      'corp',
      'home',
      'intranet',
      'lan',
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
    host('build', 'corp'),
    host('app', 'home'),
    host('db', joined('intra', 'net')),
    host('nas', 'lan'),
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

describe('isNonPublicHostname', () => {
  it.each([
    joined('local', 'host'),
    host('nas', joined('loc', 'al')),
    host('db', joined('inter', 'nal')),
    host(joined('rou', 'ter'), 'home', 'arpa'),
    host('build', 'corp'),
    host('app', 'home'),
    host('db', joined('intra', 'net')),
    host('nas', 'lan'),
    joined('single', 'label'),
    dotted(10, 0, 0, 1),
    ipv6('', '', '1'),
    ipv6('fc00', '', '1'),
    ipv6('', '', 'ffff', dotted(127, 0, 0, 1)),
    ipv6('', '', 'ffff', '7f00', '1'),
  ])('rejects non-public host %s', hostname => {
    expect(isNonPublicHostname(hostname)).toBe(true);
  });

  it.each([
    'mcp.example.test',
    dotted(8, 8, 8, 8),
    `[${ipv6('2606', '4700', '4700', '', '1111')}]`,
    ipv6('', '', 'ffff', dotted(8, 8, 8, 8)),
    ipv6('', '', 'ffff', '808', '808'),
    `[${ipv6('2606', '4700', '4700', '', dotted(8, 8, 8, 8))}]`,
  ])('accepts public host %s', hostname => {
    expect(isNonPublicHostname(hostname)).toBe(false);
  });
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

  it.each([
    ipv6('', '', 'ffff', dotted(127, 0, 0, 1)),
    ipv6('', '', 'ffff', dotted(8, 8, 8, 8)),
    ipv6('2606', '4700', '4700', '', dotted(8, 8, 8, 8)),
  ])('rejects embedded IPv4 literal %j', value => {
    expect(isIpAddress(value)).toBe(false);
  });
});
