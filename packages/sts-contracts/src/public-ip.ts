/**
 * Canonical non-public/SSRF IP policy shared by every host validator.
 *
 * Pure TypeScript with no platform dependencies: IPv4 is a bounded uint32 range check and IPv6 is
 * parsed into eight 16-bit words, so classification allocates little and never uses BigInt.
 */

const ipv4Pattern =
  /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

function ipv4ToNumberUnchecked(address: string): number {
  const [a = 0, b = 0, c = 0, d = 0] = address.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function ipv4ToNumber(address: string): number | null {
  return ipv4Pattern.test(address) ? ipv4ToNumberUnchecked(address) : null;
}

type Ipv4Range = readonly [network: number, mask: number];

const IPV4_NON_PUBLIC: readonly Ipv4Range[] = (
  [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.31.196.0', 24],
    ['192.52.193.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['192.175.48.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ] as const
).map(([base, prefix]) => {
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return [(ipv4ToNumberUnchecked(base) & mask) >>> 0, mask] as const;
});

function normalizeIpLiteral(value: string): string {
  if (value.startsWith('[') && value.endsWith(']')) {
    return value.slice(1, -1);
  }
  return value;
}

function parseHexGroup(part: string): number {
  const length = part.length;
  if (length === 0 || length > 4) return -1;
  let value = 0;
  for (let index = 0; index < length; index += 1) {
    const code = part.charCodeAt(index);
    let digit: number;
    if (code >= 48 && code <= 57) {
      digit = code - 48;
    } else if (code >= 97 && code <= 102) {
      digit = code - 87;
    } else if (code >= 65 && code <= 70) {
      digit = code - 55;
    } else {
      return -1;
    }
    value = (value << 4) | digit;
  }
  return value;
}

function parseIpv6Parts(value: string): number[] | null {
  if (!value) return [];
  const parts = value.split(':');
  const values = new Array<number>(parts.length);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) return null;
    const parsed = parseHexGroup(part);
    if (parsed < 0) return null;
    values[index] = parsed;
  }
  return values;
}

function parseIpv6(address: string): number[] | null {
  const normalized = normalizeIpLiteral(address).toLowerCase();
  if (!normalized.includes(':')) return null;
  if (normalized.includes('.')) return null;
  const parts = normalized.split('::');
  if (parts.length > 2) return null;
  const left = parseIpv6Parts(parts[0] ?? '');
  if (!left) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const right = parseIpv6Parts(parts[1] ?? '');
  if (!right) return null;
  if (left.length + right.length >= 8) return null;
  const result = new Array<number>(8).fill(0);
  for (let index = 0; index < left.length; index += 1) {
    result[index] = left[index] ?? 0;
  }
  const offset = 8 - right.length;
  for (let index = 0; index < right.length; index += 1) {
    result[offset + index] = right[index] ?? 0;
  }
  return result;
}

type Ipv6PrefixCheck = readonly (readonly [word: number, mask: number, network: number])[];

const IPV6_WORD_MASKS: readonly number[] = Array.from({ length: 17 }, (_, bits) =>
  bits === 0 ? 0 : (0xffff << (16 - bits)) & 0xffff
);

function makeIpv6Prefix(prefixBits: number, words: readonly number[]): Ipv6PrefixCheck {
  const entries: Array<readonly [number, number, number]> = [];
  let remaining = prefixBits;
  for (let index = 0; index < 8 && remaining > 0; index += 1) {
    const bits = Math.min(remaining, 16);
    const mask = IPV6_WORD_MASKS[bits] ?? 0;
    entries.push([index, mask, ((words[index] ?? 0) & mask) >>> 0]);
    remaining -= bits;
  }
  return entries;
}

function ipv6Prefix(prefixBits: number, ...words: number[]): Ipv6PrefixCheck {
  return makeIpv6Prefix(prefixBits, words);
}

const IPV6_NON_PUBLIC: readonly Ipv6PrefixCheck[] = [
  ipv6Prefix(128, 0, 0, 0, 0, 0, 0, 0, 0),
  ipv6Prefix(128, 0, 0, 0, 0, 0, 0, 0, 1),
  // IPv4-mapped (::ffff:0:0/96); other embedded IPv4 forms are outside global unicast.
  ipv6Prefix(96, 0, 0, 0, 0, 0, 0xffff, 0, 0),
  ipv6Prefix(7, 0xfc00),
  ipv6Prefix(10, 0xfe80),
  ipv6Prefix(8, 0xff00),
  // IANA protocol assignments, benchmarking, ORCHID, Teredo and the rest of 2001::/23.
  ipv6Prefix(23, 0x2001),
  ipv6Prefix(32, 0x2001, 0xdb8),
  // 6to4 embeds an IPv4 address in its low 32 bits.
  ipv6Prefix(16, 0x2002),
  ipv6Prefix(20, 0x3fff),
];

const IPV6_GLOBAL_UNICAST = ipv6Prefix(3, 0x2000);

function matchesIpv6Prefix(address: readonly number[], prefix: Ipv6PrefixCheck): boolean {
  for (const [word, mask, network] of prefix) {
    if (((address[word] ?? 0) & mask) !== network) return false;
  }
  return true;
}

export function isIpAddress(value: string): boolean {
  return ipv4Pattern.test(value) || parseIpv6(value) !== null;
}

export function isPublicIp(address: string): boolean {
  const ipv4 = ipv4ToNumber(address);
  if (ipv4 !== null) {
    for (const [network, mask] of IPV4_NON_PUBLIC) {
      if ((ipv4 & mask) >>> 0 === network) return false;
    }
    return true;
  }

  const parsed = parseIpv6(address);
  if (!parsed) return false;
  for (const prefix of IPV6_NON_PUBLIC) {
    if (matchesIpv6Prefix(parsed, prefix)) return false;
  }
  return matchesIpv6Prefix(parsed, IPV6_GLOBAL_UNICAST);
}
