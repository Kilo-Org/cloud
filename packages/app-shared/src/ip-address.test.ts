import { describe, expect, it } from 'vitest';

import {
  isIpAddress,
  isLocalNetworkHost,
  isPrivateHostname,
  isPublicIp,
  PRIVATE_HOSTNAME_SUFFIXES,
} from './ip-address';

const dotted = (...octets: number[]): string => octets.join('.');

describe('isLocalNetworkHost', () => {
  it.each([
    'localhost',
    'LOCALHOST',
    'service.localhost',
    'model.local',
    dotted(127, 0, 0, 1),
    dotted(10, 0, 0, 1),
    dotted(172, 16, 0, 1),
    dotted(172, 31, 255, 255),
    dotted(192, 168, 0, 1),
    '::1',
    '[::1]',
    'fc00::1',
    '[fc00::1]',
    'fd12::1',
    'fe80::1',
    'febf::1',
    `fe80::${dotted(192, 168, 1, 1)}`,
    'fe80::1%eth0',
    `::ffff:${dotted(127, 0, 0, 1)}`,
    `[::ffff:${dotted(10, 0, 0, 1)}]`,
  ])('accepts local host %s', hostname => {
    expect(isLocalNetworkHost(hostname)).toBe(true);
  });

  it.each([
    'example.com',
    'localhost.attacker.com',
    'model.local.attacker.com',
    'localhost.',
    'model.local.',
    'service.internal',
    'nas.localdomain',
    'router.home.arpa',
    'local',
    dotted(0, 0, 0, 0),
    dotted(100, 64, 0, 1),
    dotted(169, 254, 0, 1),
    dotted(172, 15, 0, 1),
    dotted(172, 32, 0, 1),
    dotted(192, 169, 0, 1),
    dotted(224, 0, 0, 1),
    '2001:db8::1',
    `::ffff:${dotted(8, 8, 8, 8)}`,
    `fe80::${dotted(256, 0, 0, 1)}`,
  ])('rejects non-local host %s', hostname => {
    expect(isLocalNetworkHost(hostname)).toBe(false);
  });
});

describe('isPublicIp', () => {
  it.each([
    dotted(8, 8, 8, 8),
    dotted(1, 1, 1, 1),
    dotted(223, 255, 255, 255),
    '2606:4700:4700::1111',
    '2001:200::1',
    '2001:1000::1',
    `2606:4700:4700::${dotted(8, 8, 8, 8)}`,
    '2606:4700:4700::1111%eth0',
  ])('accepts public address %s', address => {
    expect(isPublicIp(address)).toBe(true);
  });

  it('treats IPv4-mapped IPv6 addresses as non-public unless explicitly allowed', () => {
    expect(isPublicIp(`::ffff:${dotted(8, 8, 8, 8)}`)).toBe(false);
    expect(isPublicIp(`::ffff:${dotted(8, 8, 8, 8)}`, { allowIpv4Mapped: true })).toBe(true);
    expect(isPublicIp('::ffff:127.0.0.1', { allowIpv4Mapped: true })).toBe(false);
  });

  it.each(['fe80::1%', 'fe80::1%a%b', '2606:4700:4700::1111%]', '2606:4700:4700::1111%eth 0'])(
    'rejects malformed IPv6 zone suffix %j',
    address => {
      expect(isPublicIp(address)).toBe(false);
      expect(isIpAddress(address)).toBe(false);
    }
  );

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
    '::ffff:127.0.0.1',
    `::ffff:${dotted(8, 8, 8, 8)}`,
    `2606:4700:4700::${dotted(1000, 0, 1, 1)}`,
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
    'nas.lan',
    'service.home',
    'box.corp',
    'db.intranet',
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
  it.each([
    dotted(8, 8, 8, 8),
    '::1',
    '2606:4700:4700::1111',
    '[2001:db8::1]',
    '::ffff:127.0.0.1',
    'fe80::1%eth0',
  ])('accepts literal %s', address => {
    expect(isIpAddress(address)).toBe(true);
  });

  it.each([
    '',
    dotted(256, 0, 0, 1),
    dotted(1, 2, 3),
    '2001:db8:::1',
    'example.com',
    `::ffff:${dotted(1000, 0, 1, 1)}`,
  ])('rejects non-literal %j', value => {
    expect(isIpAddress(value)).toBe(false);
  });
});
