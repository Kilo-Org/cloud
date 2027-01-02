import { describe, expect, test } from '@jest/globals';
import { isIpAddress, isPublicIp } from './ip-address';

const dotted = (...octets: number[]): string => octets.join('.');

describe('IP policy', () => {
  test('allows ordinary public IPv4 addresses', () => {
    expect(isPublicIp('8.8.8.8')).toBe(true);
    expect(isPublicIp('1.1.1.1')).toBe(true);
  });

  test.each([
    '0.0.0.1',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.31.196.1',
    '192.52.193.1',
    '192.88.99.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.51.100.1',
    '192.175.48.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
  ])('rejects non-public IPv4 %s', address => {
    expect(isPublicIp(address)).toBe(false);
  });

  test.each([
    ['100.127.255.255', false],
    ['100.128.0.1', true],
    ['172.31.255.255', false],
    ['172.32.0.1', true],
    ['198.19.255.255', false],
    ['198.20.0.1', true],
    ['223.255.255.255', true],
    ['239.255.255.255', false],
    ['0.255.255.255', false],
    ['1.0.0.0', true],
    ['192.0.0.255', false],
    ['192.0.1.0', true],
  ])('classifies IPv4 CIDR boundary %s as public=%s', (address, expected) => {
    expect(isPublicIp(address)).toBe(expected);
  });

  test('allows ordinary public IPv6 addresses and bracketed literals', () => {
    expect(isPublicIp('2606:4700:4700::1111')).toBe(true);
    expect(isPublicIp('[2606:4700:4700::1111]')).toBe(true);
    expect(isPublicIp(`2606:4700:4700::${dotted(8, 8, 8, 8)}`)).toBe(true);
    expect(isPublicIp(`::ffff:${dotted(8, 8, 8, 8)}`)).toBe(false);
    expect(isPublicIp(`::ffff:${dotted(8, 8, 8, 8)}`, { allowIpv4Mapped: true })).toBe(true);
    expect(isPublicIp('2606:4700:4700::1111%eth0')).toBe(true);
  });

  test.each([
    '::',
    '::1',
    '::ffff:0:0',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fd00::1',
    'fe80::1',
    'ff00::1',
    '2001:db8::1',
    '2001:0::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    '2002:7f00:1::',
    '2002:a9fe:a9fe::1',
    '3fff::1',
  ])('rejects non-public IPv6 %s', address => {
    expect(isPublicIp(address)).toBe(false);
  });

  test.each([
    ['2001:db7::1', true],
    ['2001:db8:ffff::1', false],
    ['2001:1000::1', true],
    ['2001:0fff::1', true],
    ['3fff:0fff::1', false],
    ['3fff:1000::1', true],
    ['2fff::1', true],
    ['1fff::1', false],
    ['4000::1', false],
    ['2001:DB8::1', false],
    ['2001:DB7::1', true],
  ])('classifies IPv6 CIDR boundary %s as public=%s', (address, expected) => {
    expect(isPublicIp(address)).toBe(expected);
  });

  test('rejects malformed IPv4 and IPv6 literals', () => {
    expect(isPublicIp('256.0.0.1')).toBe(false);
    expect(isPublicIp('1.2.3')).toBe(false);
    expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIp('2001:db8:::1')).toBe(false);
  });

  test('parses IPv6 without BigInt work', () => {
    const original = globalThis.BigInt;
    let calls = 0;
    globalThis.BigInt = ((value: Parameters<typeof BigInt>[0]) => {
      calls += 1;
      return original(value);
    }) as typeof BigInt;
    try {
      expect(isPublicIp('2606:4700:4700::1111')).toBe(true);
      expect(isPublicIp('2001:db8::1')).toBe(false);
      expect(isPublicIp('3fff::1')).toBe(false);
    } finally {
      globalThis.BigInt = original;
    }
    expect(calls).toBe(0);
  });
});

describe('isIpAddress', () => {
  test.each([
    '8.8.8.8',
    '0.0.0.0',
    '255.255.255.255',
    '::',
    '::1',
    '2606:4700:4700::1111',
    '[2606:4700:4700::1111]',
    '[::]',
    '2001:DB8::1',
    '1:2:3:4:5:6:7:8',
    '1:2:3:4:5:6:7::',
    '1::8',
    '::ffff:127.0.0.1',
    'fe80::1%eth0',
  ])('accepts valid literal %s', address => {
    expect(isIpAddress(address)).toBe(true);
  });

  test.each([
    '',
    '256.0.0.1',
    '1.2.3',
    '01.2.3.4',
    '1.2.3.4.5',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '1::2::3',
    '1:2:3:4:5:6:7:8::',
    'gggg::1',
    ':1',
    '1:',
    ':::',
    `::ffff:${dotted(1000, 0, 1, 1)}`,
    '[::1',
    '::1]',
    'fe80::1%',
    'fe80::1%a%b',
    '2606:4700:4700::1111%]',
  ])('rejects invalid literal %s', address => {
    expect(isIpAddress(address)).toBe(false);
  });
});
