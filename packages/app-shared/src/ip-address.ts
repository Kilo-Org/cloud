const ipv4Pattern =
  /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

function ipv4ToNumber(address: string): number | null {
  if (!ipv4Pattern.test(address)) return null;
  const [a = 0, b = 0, c = 0, d = 0] = address.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

type Ipv4Range = readonly [network: number, mask: number];

const IPV4_NON_PUBLIC: readonly Ipv4Range[] = (
  [
    [[0, 0, 0, 0], 8],
    [[10, 0, 0, 0], 8],
    [[100, 64, 0, 0], 10],
    [[127, 0, 0, 0], 8],
    [[169, 254, 0, 0], 16],
    [[172, 16, 0, 0], 12],
    [[192, 0, 0, 0], 24],
    [[192, 0, 2, 0], 24],
    [[192, 31, 196, 0], 24],
    [[192, 52, 193, 0], 24],
    [[192, 88, 99, 0], 24],
    [[192, 168, 0, 0], 16],
    [[198, 18, 0, 0], 15],
    [[198, 51, 100, 0], 24],
    [[192, 175, 48, 0], 24],
    [[203, 0, 113, 0], 24],
    [[224, 0, 0, 0], 4],
    [[240, 0, 0, 0], 4],
  ] as const
).map(([[a, b, c, d], prefix]) => {
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const base = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  return [(base & mask) >>> 0, mask] as const;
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
  const values: number[] = [];
  for (const part of parts) {
    const parsed = parseHexGroup(part);
    if (parsed < 0) return null;
    values.push(parsed);
  }
  return values;
}

const IPV6_ZONE_ID_PATTERN = /^[0-9a-z._~-]+$/i;

function expandEmbeddedIpv4(value: string): string | null {
  if (!value.includes('.')) return value;
  const lastColon = value.lastIndexOf(':');
  if (lastColon === -1) return null;
  const ipv4 = ipv4ToNumber(value.slice(lastColon + 1));
  if (ipv4 === null) return null;
  const high = ((ipv4 >>> 16) & 0xffff).toString(16);
  const low = (ipv4 & 0xffff).toString(16);
  return `${value.slice(0, lastColon + 1)}${high}:${low}`;
}

function parseIpv6(address: string, allowEmbeddedIpv4 = true): number[] | null {
  const normalized = normalizeIpLiteral(address).toLowerCase();
  const zoneIndex = normalized.indexOf('%');
  let value = normalized;
  if (zoneIndex !== -1) {
    const zone = normalized.slice(zoneIndex + 1);
    if (!IPV6_ZONE_ID_PATTERN.test(zone)) return null;
    value = normalized.slice(0, zoneIndex);
  }
  if (!value.includes(':')) return null;
  if (value.includes('.') && !allowEmbeddedIpv4) return null;
  const expanded = expandEmbeddedIpv4(value);
  if (expanded === null) return null;
  const parts = expanded.split('::');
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

const IPV4_MAPPED_IPV6 = ipv6Prefix(96, 0, 0, 0, 0, 0, 0xffff, 0, 0);

const IPV6_NON_PUBLIC: readonly Ipv6PrefixCheck[] = [
  ipv6Prefix(128, 0, 0, 0, 0, 0, 0, 0, 0),
  ipv6Prefix(128, 0, 0, 0, 0, 0, 0, 0, 1),
  ipv6Prefix(7, 0xfc00),
  ipv6Prefix(10, 0xfe80),
  ipv6Prefix(8, 0xff00),
  ipv6Prefix(32, 0x2001, 0xdb8),
  // IETF Protocol Assignments (2001::/23): Teredo, benchmarking, ORCHID and the
  // rest of the block are not publicly routable destinations.
  ipv6Prefix(23, 0x2001),
  // 6to4 embeds an IPv4 address, such as 2002:7f00:1:: for 127.0.0.1.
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

/** Hostname suffixes that name private, loopback, or reserved name spaces. */
export const PRIVATE_HOSTNAME_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'localdomain',
  'arpa',
  'corp',
  'home',
  'intranet',
  'lan',
] as const;

/**
 * True when `hostname` is a private or reserved name (`localhost`, `.local`,
 * `.internal`, `.localdomain`, `.arpa`, `.corp`, `.home`, `.intranet`, `.lan`),
 * matching an exact label or a dot-separated suffix, case-insensitively and
 * ignoring a single trailing dot.
 */
export function isPrivateHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return PRIVATE_HOSTNAME_SUFFIXES.some(
    suffix => normalized === suffix || normalized.endsWith(`.${suffix}`)
  );
}

const IPV6_LOCAL_NETWORK: readonly Ipv6PrefixCheck[] = [
  ipv6Prefix(128, 0, 0, 0, 0, 0, 0, 0, 1),
  ipv6Prefix(7, 0xfc00),
  ipv6Prefix(10, 0xfe80),
];

function isLocalIpv4(ipv4: number): boolean {
  const first = ipv4 >>> 24;
  const second = (ipv4 >>> 16) & 0xff;
  return (
    first === 127 ||
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function ipv4MappedAddress(ipv6: readonly number[]): number | null {
  if (
    ipv6[0] !== 0 ||
    ipv6[1] !== 0 ||
    ipv6[2] !== 0 ||
    ipv6[3] !== 0 ||
    ipv6[4] !== 0 ||
    ipv6[5] !== 0xffff
  ) {
    return null;
  }
  return (((ipv6[6] ?? 0) << 16) | (ipv6[7] ?? 0)) >>> 0;
}

/**
 * True when `hostname` is a local-only host eligible for HTTP approval:
 * `localhost`, `.localhost`, `.local`, loopback/private IPv4 ranges (including
 * IPv4-mapped IPv6), `::1`, `fc00::/7`, and `fe80::/10`. Matches
 * case-insensitively and accepts bracketed IPv6 literals and IPv6 zone
 * identifiers; does not normalize trailing dots or widen to other private
 * hostname or IP spaces.
 */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = normalizeIpLiteral(hostname).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  const zoneIndex = host.includes(':') ? host.indexOf('%') : -1;
  const address = zoneIndex === -1 ? host : host.slice(0, zoneIndex);
  const ipv4 = ipv4ToNumber(address);
  if (ipv4 !== null) {
    return isLocalIpv4(ipv4);
  }
  const ipv6 = parseIpv6(address, true);
  if (ipv6 === null) return false;
  const mapped = ipv4MappedAddress(ipv6);
  if (mapped !== null) {
    return isLocalIpv4(mapped);
  }
  return IPV6_LOCAL_NETWORK.some(prefix => matchesIpv6Prefix(ipv6, prefix));
}

/**
 * True for a public unicast IPv4 or IPv6 address. IPv4-mapped IPv6 addresses
 * are treated as non-public by default; callers that intentionally classify
 * them by their embedded IPv4 address may pass `{ allowIpv4Mapped: true }`.
 */
export function isPublicIp(
  address: string,
  options: { readonly allowIpv4Mapped?: boolean } = {}
): boolean {
  const ipv4 = ipv4ToNumber(address);
  if (ipv4 !== null) {
    for (const [network, mask] of IPV4_NON_PUBLIC) {
      if ((ipv4 & mask) >>> 0 === network) return false;
    }
    return true;
  }

  const parsed = parseIpv6(address);
  if (!parsed) return false;
  if (matchesIpv6Prefix(parsed, IPV4_MAPPED_IPV6)) {
    if (options.allowIpv4Mapped !== true) return false;
    const seventh = parsed[6] ?? 0;
    const eighth = parsed[7] ?? 0;
    const octets = [seventh >> 8, seventh & 255, eighth >> 8, eighth & 255];
    return isPublicIp(octets.join('.'));
  }
  for (const prefix of IPV6_NON_PUBLIC) {
    if (matchesIpv6Prefix(parsed, prefix)) return false;
  }
  return matchesIpv6Prefix(parsed, IPV6_GLOBAL_UNICAST);
}
