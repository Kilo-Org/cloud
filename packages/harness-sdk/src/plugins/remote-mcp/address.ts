/**
 * Literal address classification for the remote MCP destination policy.
 *
 * Every check works on the address text itself: IPv4 ranges, IPv6 prefixes and
 * the embedded IPv4 forms those prefixes can carry. Nothing here resolves a
 * name or uses a platform API.
 */

type IPv4Octets = readonly [number, number, number, number];
type IPv4Range = readonly [number, number, number, number, number];

const IPV4_ALL_BITS = 4_294_967_295;
const IPV6_GLOBAL_UNICAST_MASK = 57_344;
const IPV6_GLOBAL_UNICAST_PREFIX = 8_192;

const blockedIPv4Ranges: readonly IPv4Range[] = [
  // This host.
  [0, 0, 0, 0, 8],
  // Private.
  [10, 0, 0, 0, 8],
  // Carrier-grade NAT.
  [100, 64, 0, 0, 10],
  // Loopback.
  [127, 0, 0, 0, 8],
  // Link-local and cloud metadata.
  [169, 254, 0, 0, 16],
  // Private.
  [172, 16, 0, 0, 12],
  // IETF protocol assignments.
  [192, 0, 0, 0, 24],
  // Documentation.
  [192, 0, 2, 0, 24],
  // AS112-v4 anycast.
  [192, 31, 196, 0, 24],
  // AMT anycast.
  [192, 52, 193, 0, 24],
  // Deprecated 6to4 relay anycast.
  [192, 88, 99, 0, 24],
  // Private.
  [192, 168, 0, 0, 16],
  // AS112-v4 reverse lookup.
  [192, 175, 48, 0, 24],
  // Benchmarking.
  [198, 18, 0, 0, 15],
  // Documentation.
  [198, 51, 100, 0, 24],
  // Documentation.
  [203, 0, 113, 0, 24],
  // Multicast.
  [224, 0, 0, 0, 4],
  // Reserved and broadcast.
  [240, 0, 0, 0, 4],
];

const parseOctet = (part: string): number | undefined => {
  if (!/^[0-9]{1,3}$/u.test(part)) {
    return undefined;
  }
  const octet = Number(part);
  return octet <= 255 ? octet : undefined;
};

const parseIPv4Octets = (value: string): IPv4Octets | undefined => {
  const parts = value.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const [first, second, third, fourth] = parts.map(parseOctet);
  if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
    return undefined;
  }
  return [first, second, third, fourth];
};

const ipv4Number = ([first, second, third, fourth]: IPv4Octets): number =>
  ((first << 24) | (second << 16) | (third << 8) | fourth) >>> 0;

const inIPv4Range = (value: number, range: IPv4Range): boolean => {
  const [first, second, third, fourth, prefix] = range;
  const mask = (IPV4_ALL_BITS << (32 - prefix)) >>> 0;
  const network = (ipv4Number([first, second, third, fourth]) & mask) >>> 0;
  return (value & mask) >>> 0 === network;
};

const isPublicIPv4 = (octets: IPv4Octets): boolean => {
  const value = ipv4Number(octets);
  return !blockedIPv4Ranges.some(range => inIPv4Range(value, range));
};

const stripBrackets = (hostname: string): string =>
  hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

const normalizeAddress = (value: string): string =>
  stripBrackets(value.toLowerCase().replace(/\.$/u, ''));

const ipv4TailHex = (tail: string): string | undefined => {
  const octets = parseIPv4Octets(tail);
  if (octets === undefined) {
    return undefined;
  }
  const high = ((octets[0] << 8) | octets[1]).toString(16);
  const low = ((octets[2] << 8) | octets[3]).toString(16);
  return `${high}:${low}`;
};

const expandIPv4Tail = (text: string): string | undefined => {
  if (!text.includes('.')) {
    return text;
  }
  const colon = text.lastIndexOf(':');
  if (colon === -1) {
    return undefined;
  }
  const hex = ipv4TailHex(text.slice(colon + 1));
  if (hex === undefined) {
    return undefined;
  }
  return `${text.slice(0, colon + 1)}${hex}`;
};

const parseIPv6Part = (part: string): readonly number[] | undefined => {
  if (part.length === 0) {
    return [];
  }
  const tokens = part.split(':');
  if (!tokens.every(token => /^[0-9a-f]{1,4}$/iu.test(token))) {
    return undefined;
  }
  return tokens.map(token => Number.parseInt(token, 16));
};

const fillIPv6Groups = (
  head: readonly number[],
  tail: readonly number[]
): readonly number[] | undefined => {
  const missing = 8 - head.length - tail.length;
  if (missing < 1) {
    return undefined;
  }
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
};

const expandIPv6Halves = (halves: readonly string[]): readonly number[] | undefined => {
  const head = parseIPv6Part(halves[0] ?? '');
  if (head === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return head.length === 8 ? head : undefined;
  }
  const tail = parseIPv6Part(halves[1] ?? '');
  if (tail === undefined) {
    return undefined;
  }
  return fillIPv6Groups(head, tail);
};

const parseIPv6Groups = (hostname: string): readonly number[] | undefined => {
  const text = expandIPv4Tail(hostname);
  if (text === undefined) {
    return undefined;
  }
  const halves = text.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  return expandIPv6Halves(halves);
};

const isGlobalUnicastIPv6 = (first: number): boolean =>
  (first & IPV6_GLOBAL_UNICAST_MASK) === IPV6_GLOBAL_UNICAST_PREFIX;

const isBlockedIPv6 = (first: number, second: number): boolean => {
  // IETF Protocol Assignments (2001::/23), documentation (2001:db8::/32),
  // 6to4 (2002::/16), and 3fff::/20.
  if (first === 8_193) {
    return second === 3_512 || (second & 65_024) === 0;
  }
  if (first === 8_194) {
    return true;
  }
  return first === 16_383 && (second & 61_440) === 0;
};

const isPublicIPv6 = (groups: readonly number[]): boolean => {
  const [first, second] = groups;
  if (first === undefined || second === undefined) {
    return false;
  }
  if (!isGlobalUnicastIPv6(first)) {
    return false;
  }
  return !isBlockedIPv6(first, second);
};

/**
 * Whether a host string is an IPv4 or IPv6 literal. Brackets and a trailing
 * dot are ignored, as they are when the URL parser reads a host.
 */
const isIpLiteral = (hostname: string): boolean => {
  const normalized = normalizeAddress(hostname);
  return parseIPv4Octets(normalized) !== undefined || normalized.includes(':');
};

/** Whether a literal is loopback: any `127.0.0.0/8` address or `::1`. */
const isLoopbackAddress = (hostname: string): boolean => {
  const normalized = normalizeAddress(hostname);
  const ipv4 = parseIPv4Octets(normalized);
  if (ipv4 !== undefined) {
    return ipv4[0] === 127;
  }
  const groups = parseIPv6Groups(normalized);
  return (
    groups !== undefined &&
    groups.every((group, index) => (index === 7 ? group === 1 : group === 0))
  );
};

/** Whether a literal address is publicly routable. Non-literals answer false. */
const isPublicAddress = (address: string): boolean => {
  const normalized = normalizeAddress(address);
  const ipv4 = parseIPv4Octets(normalized);
  if (ipv4 !== undefined) {
    return isPublicIPv4(ipv4);
  }
  if (!normalized.includes(':')) {
    return false;
  }
  const groups = parseIPv6Groups(normalized);
  return groups !== undefined && isPublicIPv6(groups);
};

export { isIpLiteral, isLoopbackAddress, isPublicAddress };
