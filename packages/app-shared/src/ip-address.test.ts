import { describe, expect, it } from 'vitest';

import {
  isIpAddress,
  isLoopbackIp,
  isPrivateHostname,
  isPublicIp,
  PRIVATE_HOSTNAME_SUFFIXES,
} from './ip-address';

const dotted = (...octets: number[]): string => octets.join('.');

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
    `::ffff:${dotted(192, 0, 2, 1)}`,
    '::ffff:c000:201',
    'fc00::1',
    'fe80::1',
    '2002:7f00:1::1',
    '3fff::1',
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
    'host.corp',
    'printer.home',
    'portal.intranet',
    'nas.lan',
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

describe('isLoopbackIp', () => {
  const loopbackFirst = [127, 0, 0, 1].join('.');
  const loopbackSecond = [127, 0, 0, 2].join('.');
  const loopbackLast = [127, 255, 255, 254].join('.');

  it.each([loopbackFirst, loopbackSecond, loopbackLast, '::1'])(
    'recognizes loopback address %s',
    address => {
      expect(isLoopbackIp(address)).toBe(true);
    }
  );

  it.each([
    dotted(192, 0, 2, 1),
    dotted(198, 51, 100, 1),
    '::',
    `::ffff:${loopbackFirst}`,
    'example.com',
  ])('does not recognize non-loopback value %s', address => {
    expect(isLoopbackIp(address)).toBe(false);
  });
});

describe('isIpAddress', () => {
  it.each([dotted(8, 8, 8, 8), '::1', '2606:4700:4700::1111', '[2001:db8::1]'])(
    'accepts literal %s',
    address => {
      expect(isIpAddress(address)).toBe(true);
    }
  );

  it.each([
    '',
    dotted(256, 0, 0, 1),
    dotted(1, 2, 3),
    '2001:db8:::1',
    '::ffff:127.0.0.1',
    'example.com',
  ])('rejects non-literal %j', value => {
    expect(isIpAddress(value)).toBe(false);
  });
});
